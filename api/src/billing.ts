/**
 * Stripe top-ups: one prepaid balance package (see TOPUP_PACKAGE in
 * pricing.ts), sold through hosted Stripe Checkout — Pix in BRL for
 * Brazilian customers, card in USD for everyone else. The balance is
 * credited ONLY by a signature-verified webhook with a confirmed
 * payment, never by the checkout redirect: Pix confirms asynchronously,
 * so `checkout.session.completed` with `payment_status: "unpaid"` waits
 * for `checkout.session.async_payment_succeeded`.
 *
 * Money invariants, same as the rest of the API: the ledger is integer
 * microdollars and append-only; a payment credits through a ledger row
 * whose (ref, kind) is unique per Stripe session, so a repeated webhook
 * can never credit twice. Refunds and disputes debit through their own
 * unique ledger rows, capped at the credited amount, so a refund after
 * a dispute (or the reverse) never reverses more than was granted.
 * Every webhook event id is recorded in stripe_events in the same batch
 * as its effects (guarded by a per-delivery claim token), so a replay —
 * even after the payment state has moved on — is a complete no-op.
 * Reversals compare-and-swap on payments.reversed_micro and derive the
 * already-reversed total from the ledger, so concurrent refund/dispute
 * deliveries cannot debit past the credit. Events whose livemode does
 * not match the secret key's mode are refused before anything moves.
 *
 * Without STRIPE_SECRET_KEY / STRIPE_WEBHOOK_SECRET both endpoints answer
 * 503 billing_not_configured and the rest of the API is untouched: the
 * code can deploy before the Stripe account exists. Setup and sandbox
 * steps live in api/STRIPE.md.
 */

import { TOPUP_PACKAGE, usd } from "./pricing.js";

export interface BillingEnv {
  DB: D1Database;
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  /** Test seam only; production leaves this unset (api.stripe.com).
   *  When set it must be a loopback origin, and plain http only with a
   *  test-mode key — see stripeBase(). */
  STRIPE_API_BASE_URL?: string;
  BILLING_SUCCESS_URL?: string;
  BILLING_CANCEL_URL?: string;
}

/** Structured billing error; index.ts maps it onto the API error shape. */
export class BillingFail extends Error {
  constructor(public status: number, public code: string, message: string,
    public detail: { retry_after_seconds?: number; headers?: Record<string, string> } = {}) {
    super(message);
  }
}

/**
 * The Stripe API version this integration is written and tested against.
 * Sent as the Stripe-Version header on every request so an account-default
 * upgrade in the dashboard can never silently change request/response
 * shapes under us; the webhook endpoint must be pinned to the same
 * version at creation (api/STRIPE.md). Bump deliberately, with the
 * sandbox pass, never by drift. (Current version per Stripe's versioning
 * docs, checked 2026-12-18.)
 */
export const STRIPE_API_VERSION = "2026-11-18.endive";

/** Checkout sessions one account may mint per rolling hour. A payer needs
 *  one; ten leaves room for abandoned Pix/card switches and retries while
 *  bounding session spam against Stripe and the payments table. */
export const CHECKOUT_SESSIONS_PER_HOUR = 10;

export type PaymentMethod = "pix" | "card";

type Payment = {
  id: string;
  user_id: string;
  package_id: string;
  payment_method: string;
  amount_minor: number;
  currency: string;
  credit_micro: number;
  stripe_session_id: string | null;
  stripe_payment_intent_id: string | null;
  stripe_charge_id: string | null;
  status: string;
  refunded_minor: number;
  reversed_micro: number;
};

const now = () => Math.floor(Date.now() / 1000);
const paymentId = () => `pay_${crypto.randomUUID().replaceAll("-", "")}`;

const notConfigured = () =>
  new BillingFail(503, "billing_not_configured", "Payments are not configured yet. No charge was made.");

function returnUrl(configured: string | undefined, fallback: string): string {
  if (!configured?.trim()) return fallback;
  let url: URL;
  try { url = new URL(configured.trim()); }
  catch { throw new BillingFail(503, "billing_not_configured", "Payments are misconfigured. No charge was made."); }
  // Loopback http is the sandbox/dev case; anywhere else must be https so
  // a checkout can never bounce a payer to a plaintext page.
  if (url.protocol !== "https:" && !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))
    throw new BillingFail(503, "billing_not_configured", "Payments are misconfigured. No charge was made.");
  return url.toString();
}

/**
 * Create a hosted Checkout Session for the top-up package and record the
 * pending payment first, so the webhook always has a local row to settle
 * against. The payment id doubles as the Stripe idempotency key and rides
 * in the session + payment-intent metadata, which is how refunds and
 * disputes (charge events, no session) find their way back to the account.
 */
export async function createCheckout(
  env: BillingEnv,
  me: { id: string; email: string | null },
  input: unknown,
  fetchFn: typeof fetch = fetch,
) {
  if (!env.STRIPE_SECRET_KEY?.trim()) throw notConfigured();
  // The published schema is additionalProperties:false, and the server
  // holds the same line (as it does for {class, prompt} objects): an
  // agent that sends amount/currency/package fields is working from a
  // wrong model of this endpoint and must hear so, not be silently
  // charged the package price.
  const fields = (input && typeof input === "object" && !Array.isArray(input))
    ? Object.keys(input) : [];
  const method = (input as { payment_method?: unknown } | null)?.payment_method;
  if (fields.some((field) => field !== "payment_method") ||
      (method !== "pix" && method !== "card"))
    throw new BillingFail(400, "bad_billing_method",
      'Send exactly {"payment_method": "pix"} or {"payment_method": "card"}; no other fields.');
  const amountMinor = method === "pix" ? TOPUP_PACKAGE.pix_amount_minor : TOPUP_PACKAGE.card_amount_minor;
  const currency = method === "pix" ? TOPUP_PACKAGE.pix_currency : TOPUP_PACKAGE.card_currency;
  // Validate everything configuration-shaped BEFORE the payment row
  // exists: a bad return URL or a non-loopback API base must refuse
  // cleanly, never leave an orphan pending row behind.
  const successUrl = returnUrl(env.BILLING_SUCCESS_URL, "https://spyglass.run/?billing=success");
  const cancelUrl = returnUrl(env.BILLING_CANCEL_URL, "https://spyglass.run/?billing=cancelled");
  const base = stripeBase(env);
  const id = paymentId();
  const at = now();
  // The hourly cap is enforced inside the insert itself, so concurrent
  // requests cannot both slip past a count-then-insert check: at most
  // CHECKOUT_SESSIONS_PER_HOUR rows per account per rolling hour, and a
  // refused checkout writes nothing and never reaches Stripe.
  const inserted = await env.DB.prepare(
    `INSERT INTO payments (id, user_id, package_id, payment_method, amount_minor, currency,
       credit_micro, status, created_at, updated_at)
     SELECT ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?
     WHERE (SELECT COUNT(*) FROM payments WHERE user_id = ? AND created_at > ?) < ?`)
    .bind(id, me.id, TOPUP_PACKAGE.package_id, method, amountMinor, currency,
      TOPUP_PACKAGE.credit_micro, at, at,
      me.id, at - 3600, CHECKOUT_SESSIONS_PER_HOUR).run();
  if ((inserted.meta.changes ?? 0) === 0) {
    const oldest = await env.DB.prepare(
      "SELECT MIN(created_at) AS first_at FROM payments WHERE user_id = ? AND created_at > ?")
      .bind(me.id, at - 3600).first<{ first_at: number | null }>();
    const retryAfter = Math.min(3600, Math.max(1, (oldest?.first_at ?? at) + 3600 - at));
    throw new BillingFail(429, "rate_limited",
      `Too many checkouts: at most ${CHECKOUT_SESSIONS_PER_HOUR} per hour per account. ` +
      "Reuse an open checkout or wait; no charge was made.",
      { retry_after_seconds: retryAfter, headers: {
        "retry-after": String(retryAfter),
        "ratelimit-limit": String(CHECKOUT_SESSIONS_PER_HOUR),
        "ratelimit-remaining": "0",
        "ratelimit-reset": String(retryAfter),
      } });
  }

  const metadata: Record<string, string> = {
    spyglass_payment_id: id,
    spyglass_user_id: me.id,
    package_id: TOPUP_PACKAGE.package_id,
    credit_micro: String(TOPUP_PACKAGE.credit_micro),
  };
  const form = new URLSearchParams({
    mode: "payment",
    client_reference_id: id,
    success_url: successUrl,
    cancel_url: cancelUrl,
    "payment_method_types[0]": method,
    "line_items[0][quantity]": "1",
    "line_items[0][price_data][currency]": currency,
    "line_items[0][price_data][unit_amount]": String(amountMinor),
    "line_items[0][price_data][product_data][name]": "spyglass processing balance (US$20)",
    "line_items[0][price_data][product_data][description]":
      "Prepaid balance for spyglass annotation jobs. Credited when the payment confirms.",
  });
  for (const [key, value] of Object.entries(metadata)) {
    form.set(`metadata[${key}]`, value);
    form.set(`payment_intent_data[metadata][${key}]`, value);
  }
  if (me.email) form.set("customer_email", me.email);

  let response: Response;
  try {
    response = await fetchFn(`${base}/v1/checkout/sessions`, {
      method: "POST",
      signal: AbortSignal.timeout(15_000),
      headers: {
        authorization: `Bearer ${env.STRIPE_SECRET_KEY.trim()}`,
        "content-type": "application/x-www-form-urlencoded",
        "idempotency-key": id,
        "stripe-version": STRIPE_API_VERSION,
      },
      body: form.toString(),
    });
  } catch (error) {
    console.error("Stripe checkout request failed:", String(error));
    await markStatus(env, id, "checkout_failed");
    throw new BillingFail(502, "stripe_unavailable", "The payment provider could not be reached. No charge was made; try again.");
  }
  const session = await response.json().catch(() => null) as
    { id?: unknown; url?: unknown; error?: { type?: unknown; code?: unknown } } | null;
  if (!response.ok || typeof session?.id !== "string" || typeof session?.url !== "string") {
    // Log the provider's error class only; its message can echo request
    // details and never reaches the client either way.
    console.error("Stripe checkout rejected:", response.status,
      typeof session?.error?.type === "string" ? session.error.type : "",
      typeof session?.error?.code === "string" ? session.error.code : "");
    await markStatus(env, id, "checkout_failed");
    throw new BillingFail(502, "stripe_unavailable", "The payment provider refused the checkout. No charge was made; try again.");
  }
  try {
    const recorded = await env.DB.prepare(
      "UPDATE payments SET stripe_session_id = ?, updated_at = ? WHERE id = ?")
      .bind(session.id, now(), id).run();
    if ((recorded.meta.changes ?? 0) === 0) throw new Error("payment row missing");
  } catch (error) {
    // Stripe minted a session we failed to record. The payer never sees
    // its URL (we answer 502), it expires unpaid, and if it were somehow
    // paid the webhook still settles it from the session metadata — but
    // the local row must say checkout_failed, never sit pending and
    // silent where reconciliation cannot tell it from a live checkout.
    console.error("Stripe session created but not recorded:", String(error));
    await markStatus(env, id, "checkout_failed");
    throw new BillingFail(502, "stripe_unavailable",
      "The checkout could not be recorded. No charge was made; try again.");
  }
  return {
    payment_id: id,
    checkout_url: session.url,
    package_id: TOPUP_PACKAGE.package_id,
    payment_method: method,
    amount_minor: amountMinor,
    currency,
    credit_micro: TOPUP_PACKAGE.credit_micro,
    credit_usd: usd(TOPUP_PACKAGE.credit_micro),
    note: "Balance is credited when the payment confirms, not when this checkout opens. Pix confirms asynchronously.",
  };
}

const markStatus = async (env: BillingEnv, id: string, status: string) => {
  await env.DB.prepare("UPDATE payments SET status = ?, updated_at = ? WHERE id = ? AND status = 'pending'")
    .bind(status, now(), id).run().catch(() => {});
};

/** Constant-time string comparison for equal-length hex digests. */
function equalHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * Stripe webhook signature: `t=<unix>,v1=<hex hmac>` over
 * `${t}.${rawBody}` keyed with the endpoint secret, 300 s tolerance
 * (Stripe's default) against replay. Multiple v1 values appear during
 * secret rotation; any one matching accepts.
 */
export async function verifyStripeSignature(
  rawBody: string, header: string | null, secret: string, atSeconds = now(),
): Promise<boolean> {
  if (!header) return false;
  let timestamp = NaN;
  const signatures: string[] = [];
  for (const part of header.split(",")) {
    const [key, value] = part.split("=", 2).map((piece) => piece.trim());
    if (key === "t") timestamp = Number(value);
    else if (key === "v1" && value) signatures.push(value);
  }
  if (!Number.isInteger(timestamp) || Math.abs(atSeconds - timestamp) > 300 || !signatures.length)
    return false;
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const digest = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${timestamp}.${rawBody}`));
  const expected = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return signatures.some((signature) => equalHex(signature, expected));
}

type StripeObject = Record<string, unknown>;
const str = (value: unknown) => (typeof value === "string" && value ? value : null);
const int = (value: unknown) => (typeof value === "number" && Number.isInteger(value) ? value : null);
const metadataOf = (object: StripeObject): Record<string, string> => {
  const raw = object.metadata;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  return Object.fromEntries(Object.entries(raw).filter(([, v]) => typeof v === "string")) as Record<string, string>;
};

async function findPayment(env: BillingEnv, object: StripeObject): Promise<Payment | null> {
  const metadata = metadataOf(object);
  const byId = str(metadata.spyglass_payment_id);
  if (byId) {
    const row = await env.DB.prepare("SELECT * FROM payments WHERE id = ?").bind(byId).first<Payment>();
    if (row) return row;
  }
  const sessionId = str(object.id)?.startsWith("cs_") ? str(object.id) : null;
  if (sessionId) {
    const row = await env.DB.prepare("SELECT * FROM payments WHERE stripe_session_id = ?")
      .bind(sessionId).first<Payment>();
    if (row) return row;
  }
  const intentId = str(object.payment_intent);
  if (intentId) {
    const row = await env.DB.prepare("SELECT * FROM payments WHERE stripe_payment_intent_id = ?")
      .bind(intentId).first<Payment>();
    if (row) return row;
  }
  const chargeId = str(object.charge) ?? (str(object.id)?.startsWith("ch_") ? str(object.id) : null);
  if (chargeId) {
    const row = await env.DB.prepare("SELECT * FROM payments WHERE stripe_charge_id = ?")
      .bind(chargeId).first<Payment>();
    if (row) return row;
  }
  return null;
}

/**
 * Where Stripe API calls go. Unset means api.stripe.com, always. The
 * override exists only so tests can point at a fake Stripe on this
 * machine, so it is locked to a bare loopback origin: a stray or hostile
 * STRIPE_API_BASE_URL in production can never redirect the secret key
 * (sent as the Authorization header) to another host. Plain http is
 * narrower still — test-mode keys only (sk_test_/rk_test_) — so a live
 * key is never sent over a plaintext override, even to loopback.
 * Anything else is a misconfiguration and billing refuses, exactly like
 * a bad return URL.
 */
function stripeBase(env: BillingEnv): string {
  const configured = env.STRIPE_API_BASE_URL?.trim();
  if (!configured) return "https://api.stripe.com";
  let url: URL;
  try { url = new URL(configured); }
  catch {
    throw new BillingFail(503, "billing_not_configured", "Payments are misconfigured. No charge was made.");
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") ||
      !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
      url.username || url.password || url.search || url.hash ||
      (url.pathname !== "" && url.pathname !== "/"))
    throw new BillingFail(503, "billing_not_configured", "Payments are misconfigured. No charge was made.");
  const key = env.STRIPE_SECRET_KEY?.trim() ?? "";
  if (url.protocol === "http:" && !key.startsWith("sk_test_") && !key.startsWith("rk_test_"))
    throw new BillingFail(503, "billing_not_configured", "Payments are misconfigured. No charge was made.");
  return url.origin;
}

/** GET one Stripe object; provider failures throw a retryable 500. */
async function stripeGet(env: BillingEnv, path: string, fetchFn: typeof fetch): Promise<StripeObject> {
  let response: Response;
  try {
    response = await fetchFn(`${stripeBase(env)}${path}`, {
      signal: AbortSignal.timeout(15_000),
      headers: { authorization: `Bearer ${env.STRIPE_SECRET_KEY?.trim()}`,
        "stripe-version": STRIPE_API_VERSION },
    });
  } catch (error) {
    console.error("Stripe lookup request failed:", String(error));
    throw new BillingFail(500, "stripe_lookup_failed", "Could not reach Stripe to resolve this event; retry.");
  }
  const body = await response.json().catch(() => null) as StripeObject | null;
  if (!response.ok || !body) {
    const stripeError = (body?.error && typeof body.error === "object")
      ? body.error as StripeObject : {};
    console.error("Stripe lookup rejected:", response.status,
      typeof stripeError.type === "string" ? stripeError.type : "",
      typeof stripeError.code === "string" ? stripeError.code : "");
    throw new BillingFail(500, "stripe_lookup_failed", "Stripe could not resolve this event; retry.");
  }
  return body;
}

/**
 * Resolve a charge/dispute event to its payment. The real Dispute object
 * carries no PaymentIntent metadata — only `charge` and
 * `payment_intent` — and the payment row may not know the intent id yet
 * if this event beats the checkout webhook. So when the local lookups
 * miss, ask Stripe for the PaymentIntent (whose metadata we set at
 * checkout) and follow spyglass_payment_id from there. This account is
 * dedicated to spyglass: an intent with no spyglass metadata is foreign
 * and safely ignored, but anything we cannot resolve is a retryable
 * 500, never a 200 that loses a debit forever.
 */
async function resolveChargePayment(
  env: BillingEnv, object: StripeObject, fetchFn: typeof fetch,
): Promise<Payment | null> {
  const local = await findPayment(env, object);
  if (local) return local;
  const claimedId = str(metadataOf(object).spyglass_payment_id);
  let intentId = str(object.payment_intent);
  const chargeId = str(object.charge) ?? (str(object.id)?.startsWith("ch_") ? str(object.id) : null);
  if (!intentId && chargeId) {
    const charge = await stripeGet(env, `/v1/charges/${encodeURIComponent(chargeId)}`, fetchFn);
    intentId = str(charge.payment_intent);
    const chargePaymentId = str(metadataOf(charge).spyglass_payment_id);
    if (chargePaymentId) {
      const row = await env.DB.prepare("SELECT * FROM payments WHERE id = ?")
        .bind(chargePaymentId).first<Payment>();
      if (row) return row;
      throw new BillingFail(500, "unknown_payment", "Charge names a payment we do not have; retry.");
    }
  }
  if (!intentId) {
    if (claimedId)
      throw new BillingFail(500, "unknown_payment", "Event names a payment we do not have; retry.");
    throw new BillingFail(500, "unknown_payment", "Event carries no payment identifiers; retry.");
  }
  const intent = await stripeGet(env, `/v1/payment_intents/${encodeURIComponent(intentId)}`, fetchFn);
  const paymentId = str(metadataOf(intent).spyglass_payment_id);
  if (!paymentId) return null; // foreign charge on the account: ignore
  const row = await env.DB.prepare("SELECT * FROM payments WHERE id = ?")
    .bind(paymentId).first<Payment>();
  if (!row)
    throw new BillingFail(500, "unknown_payment", "PaymentIntent names a payment we do not have; retry.");
  return row;
}

/**
 * A session whose local row is missing (database restored, row lost) is
 * rebuilt from its own metadata — but only after every field is checked
 * against the package constants and the account exists. Anything else is
 * a foreign session on the same Stripe account and is ignored, so Stripe
 * stops retrying it.
 */
async function rebuildPayment(env: BillingEnv, session: StripeObject): Promise<Payment | null> {
  const metadata = metadataOf(session);
  const id = str(metadata.spyglass_payment_id);
  const userId = str(metadata.spyglass_user_id);
  if (!id || !userId || metadata.package_id !== TOPUP_PACKAGE.package_id ||
      metadata.credit_micro !== String(TOPUP_PACKAGE.credit_micro)) return null;
  const amount = int(session.amount_total);
  const currency = str(session.currency);
  const method = currency === TOPUP_PACKAGE.pix_currency ? "pix"
    : currency === TOPUP_PACKAGE.card_currency ? "card" : null;
  const expected = method === "pix" ? TOPUP_PACKAGE.pix_amount_minor : TOPUP_PACKAGE.card_amount_minor;
  if (!method || amount !== expected) return null;
  const user = await env.DB.prepare("SELECT id FROM users WHERE id = ?").bind(userId).first();
  if (!user) return null;
  const at = now();
  await env.DB.prepare(
    `INSERT OR IGNORE INTO payments (id, user_id, package_id, payment_method, amount_minor, currency,
       credit_micro, stripe_session_id, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`)
    .bind(id, userId, TOPUP_PACKAGE.package_id, method, amount, currency,
      TOPUP_PACKAGE.credit_micro, str(session.id), at, at).run();
  return findPayment(env, session);
}

/**
 * One webhook delivery's claim on its event id. The stripe_events row is
 * inserted in the same batch as the event's effects, and every effect
 * statement is guarded on this delivery's claim token matching the row:
 * a concurrent or later replay inserts nothing (the id is taken), its
 * guard matches nothing, and it changes no state at all. Events that
 * throw retryable errors never record a claim, so Stripe's retry
 * reprocesses them from scratch.
 */
type EventClaim = { id: string; type: string; token: string };

const claimStatement = (env: BillingEnv, claim: EventClaim) =>
  env.DB.prepare("INSERT OR IGNORE INTO stripe_events (id, type, claim, processed_at) VALUES (?, ?, ?, ?)")
    .bind(claim.id, claim.type, claim.token, now());

/** SQL guard + bind params restricting a statement to the claim winner. */
const claimGuard = (claim: EventClaim | null): { sql: string; params: string[] } => claim
  ? { sql: "EXISTS (SELECT 1 FROM stripe_events WHERE id = ? AND claim = ?)", params: [claim.id, claim.token] }
  : { sql: "1 = 1", params: [] };

/** Record an event with no money effect; returns true if it was a replay. */
async function recordEventOnly(env: BillingEnv, claim: EventClaim): Promise<boolean> {
  const result = await claimStatement(env, claim).run();
  return (result.meta.changes ?? 0) === 0;
}

/**
 * How much of a payment's credit the ledger says is currently reversed:
 * refund/dispute debits minus dispute-won restorations. This — not the
 * payments.reversed_micro cache — is what reversal decisions read, so a
 * lost or stale cache update can never resurrect or double a debit.
 */
async function derivedReversedMicro(env: BillingEnv, paymentId: string): Promise<number> {
  const prefixes = [
    ["payment_refund", `stripe-refund:${paymentId}:`],
    ["payment_dispute", `stripe-dispute:${paymentId}:`],
    ["payment_dispute_won", `stripe-dispute-won:${paymentId}:`],
  ] as const;
  const row = await env.DB.prepare(
    `SELECT COALESCE(-SUM(amount), 0) AS reversed FROM ledger WHERE unit = 'micro_usd' AND (
       (kind = ? AND substr(ref, 1, ?) = ?) OR
       (kind = ? AND substr(ref, 1, ?) = ?) OR
       (kind = ? AND substr(ref, 1, ?) = ?))`)
    .bind(...prefixes.flatMap(([kind, prefix]) => [kind, prefix.length, prefix]))
    .first<{ reversed: number }>();
  return Math.max(0, row?.reversed ?? 0);
}

/** Status only ever advances; a replayed older step cannot downgrade it. */
const STATUS_RANK: Record<string, number> = {
  pending: 0, awaiting_payment: 0, checkout_failed: 0, failed: 0,
  credited: 1, partially_refunded: 2, disputed: 2, refunded: 3, dispute_lost: 4,
};
const advancedStatus = (current: string, next: string) =>
  (STATUS_RANK[next] ?? 0) > (STATUS_RANK[current] ?? 0) ? next : current;

async function creditPayment(
  env: BillingEnv, payment: Payment, session: StripeObject, claim: EventClaim | null,
) {
  // The webhook is signed, but the session still has to be the purchase
  // this row describes: amount, currency, package and account all match
  // before any balance moves.
  const metadata = metadataOf(session);
  if (int(session.amount_total) !== payment.amount_minor ||
      str(session.currency) !== payment.currency ||
      (metadata.spyglass_user_id && metadata.spyglass_user_id !== payment.user_id) ||
      (metadata.package_id && metadata.package_id !== payment.package_id) ||
      (metadata.credit_micro && metadata.credit_micro !== String(payment.credit_micro)))
    throw new BillingFail(400, "stripe_mismatch", "Checkout session does not match the recorded payment.");
  const sessionId = str(session.id) ?? payment.stripe_session_id ?? payment.id;
  const intentId = str(session.payment_intent);
  const derived = await derivedReversedMicro(env, payment.id);
  const at = now();
  const guard = claimGuard(claim);
  const statements = [
    ...(claim ? [claimStatement(env, claim)] : []),
    env.DB.prepare(
      `INSERT OR IGNORE INTO ledger (user_id, kind, amount, ref, at, unit)
       SELECT ?, 'payment', ?, ?, ?, 'micro_usd' WHERE ${guard.sql}`)
      .bind(payment.user_id, payment.credit_micro, `stripe:${sessionId}`, at, ...guard.params),
    env.DB.prepare(
      `UPDATE payments SET status = CASE WHEN ? > 0 THEN status ELSE 'credited' END,
         stripe_session_id = COALESCE(stripe_session_id, ?),
         stripe_payment_intent_id = COALESCE(stripe_payment_intent_id, ?),
         credited_at = COALESCE(credited_at, ?), updated_at = ?
       WHERE id = ? AND ${guard.sql}`)
      .bind(derived, sessionId, intentId, at, at, payment.id, ...guard.params),
  ];
  const results = await env.DB.batch(statements);
  const offset = claim ? 1 : 0;
  if (claim && (results[0]?.meta.changes ?? 0) === 0) return false; // replay
  return (results[offset]?.meta.changes ?? 0) > 0;
}

type Reversal = { debited_micro: number; duplicate: boolean };

/**
 * Reverse part or all of a payment's credit (refund, dispute).
 * `cumulative` targets a total reversed amount (charge.refunded reports
 * a cumulative amount_refunded); `step` adds one reversal step on top of
 * whatever is already reversed (a dispute amount). Either way the total
 * is capped at the credit, the already-reversed total is derived from
 * the ledger, and the move is compare-and-swap on reversed_micro with
 * the ledger insert tied to this delivery's claim: concurrent reversals
 * serialize through the CAS (the loser deletes its event claim, re-reads
 * and recomputes), and a replayed step whose ledger row already exists
 * repairs the cache and debits nothing. The balance may go negative if
 * the credit was already spent; that is the honest state and new jobs
 * simply require a positive balance again.
 */
async function reversePayment(
  env: BillingEnv, claim: EventClaim, paymentId: string,
  mode: "cumulative" | "step", micro: number, kind: string, ref: string, status: string,
): Promise<Reversal> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const payment = await env.DB.prepare("SELECT * FROM payments WHERE id = ?")
      .bind(paymentId).first<Payment>();
    if (!payment) throw new BillingFail(500, "unknown_payment", "Payment row vanished; retry.");
    const derived = await derivedReversedMicro(env, paymentId);
    const target = Math.min(payment.credit_micro,
      mode === "cumulative" ? Math.max(derived, micro) : derived + Math.max(0, micro));
    const delta = target - derived;
    const at = now();
    const guard = claimGuard(claim);
    if (delta <= 0) {
      // No money moves. Sync the cache to the ledger truth and let the
      // status advance, both only for the claim winner and only against
      // the state we just read; a concurrent change retries the loop.
      const results = await env.DB.batch([
        claimStatement(env, claim),
        env.DB.prepare(
          `UPDATE payments SET reversed_micro = ?, status = ?, updated_at = ?
           WHERE id = ? AND reversed_micro = ? AND status = ? AND ${guard.sql}`)
          .bind(derived, advancedStatus(payment.status, status), at,
            paymentId, payment.reversed_micro, payment.status, ...guard.params),
      ]);
      if ((results[0]?.meta.changes ?? 0) === 0) return { debited_micro: 0, duplicate: true };
      if ((results[1]?.meta.changes ?? 0) === 0) {
        await env.DB.prepare("DELETE FROM stripe_events WHERE id = ? AND claim = ?")
          .bind(claim.id, claim.token).run();
        continue;
      }
      return { debited_micro: 0, duplicate: false };
    }
    const results = await env.DB.batch([
      claimStatement(env, claim),
      env.DB.prepare(
        `UPDATE payments SET reversed_micro = ?, reversal_claim = ?, status = ?, updated_at = ?
         WHERE id = ? AND reversed_micro = ? AND ${guard.sql}`)
        .bind(target, claim.token, advancedStatus(payment.status, status), at,
          paymentId, payment.reversed_micro, ...guard.params),
      env.DB.prepare(
        `INSERT OR IGNORE INTO ledger (user_id, kind, amount, ref, at, unit)
         SELECT ?, ?, ?, ?, ?, 'micro_usd'
         WHERE ${guard.sql}
           AND EXISTS (SELECT 1 FROM payments WHERE id = ? AND reversal_claim = ?)`)
        .bind(payment.user_id, kind, -delta, ref, at, ...guard.params, paymentId, claim.token),
    ]);
    if ((results[0]?.meta.changes ?? 0) === 0) return { debited_micro: 0, duplicate: true };
    if ((results[1]?.meta.changes ?? 0) === 0) {
      // Lost the CAS race to a concurrent reversal: un-record the event
      // and recompute against the new ledger state.
      await env.DB.prepare("DELETE FROM stripe_events WHERE id = ? AND claim = ?")
        .bind(claim.id, claim.token).run();
      continue;
    }
    if ((results[2]?.meta.changes ?? 0) === 0) {
      // This exact step is already in the ledger (replayed under a new
      // event id after the state moved on): undo the cache/status move
      // so the delivery is a complete no-op.
      await env.DB.prepare(
        `UPDATE payments SET reversed_micro = ?, status = ?, updated_at = ?
         WHERE id = ? AND reversal_claim = ?`)
        .bind(derived, payment.status, now(), paymentId, claim.token).run();
      return { debited_micro: 0, duplicate: true };
    }
    return { debited_micro: delta, duplicate: false };
  }
  throw new BillingFail(500, "reversal_conflict", "Concurrent reversals did not settle; retry.");
}

/**
 * Undo one dispute's debit when the dispute closes in our favour (won,
 * or a warning that closes without a chargeback after an earlier debit).
 * Restores exactly the dispute step's ledger amount, once: a replayed
 * close — same event or a new one — finds the restoration row already
 * there and moves nothing, whatever refunds landed in between.
 */
async function restoreDispute(
  env: BillingEnv, claim: EventClaim, paymentId: string, disputeId: string,
): Promise<{ restored_micro: number; duplicate: boolean }> {
  const disputeRef = `stripe-dispute:${paymentId}:${disputeId}`;
  const wonRef = `stripe-dispute-won:${paymentId}:${disputeId}`;
  for (let attempt = 0; attempt < 5; attempt++) {
    const payment = await env.DB.prepare("SELECT * FROM payments WHERE id = ?")
      .bind(paymentId).first<Payment>();
    if (!payment) throw new BillingFail(500, "unknown_payment", "Payment row vanished; retry.");
    const debit = await env.DB.prepare(
      "SELECT amount FROM ledger WHERE ref = ? AND kind = 'payment_dispute'")
      .bind(disputeRef).first<{ amount: number }>();
    const already = await env.DB.prepare(
      "SELECT amount FROM ledger WHERE ref = ? AND kind = 'payment_dispute_won'")
      .bind(wonRef).first<{ amount: number }>();
    const restore = debit && !already ? -debit.amount : 0;
    const derived = await derivedReversedMicro(env, paymentId);
    const at = now();
    const guard = claimGuard(claim);
    if (restore <= 0) {
      const results = await env.DB.batch([
        claimStatement(env, claim),
        env.DB.prepare(
          `UPDATE payments SET reversed_micro = ?, updated_at = ?
           WHERE id = ? AND reversed_micro = ? AND ${guard.sql}`)
          .bind(derived, at, paymentId, payment.reversed_micro, ...guard.params),
      ]);
      if ((results[0]?.meta.changes ?? 0) === 0) return { restored_micro: 0, duplicate: true };
      if ((results[1]?.meta.changes ?? 0) === 0) {
        await env.DB.prepare("DELETE FROM stripe_events WHERE id = ? AND claim = ?")
          .bind(claim.id, claim.token).run();
        continue;
      }
      return { restored_micro: 0, duplicate: Boolean(already) };
    }
    const target = Math.max(0, derived - restore);
    const results = await env.DB.batch([
      claimStatement(env, claim),
      env.DB.prepare(
        `UPDATE payments SET reversed_micro = ?, reversal_claim = ?,
           status = CASE WHEN ? = 0 THEN 'credited' ELSE status END, updated_at = ?
         WHERE id = ? AND reversed_micro = ? AND ${guard.sql}`)
        .bind(target, claim.token, target, at, paymentId, payment.reversed_micro, ...guard.params),
      env.DB.prepare(
        `INSERT OR IGNORE INTO ledger (user_id, kind, amount, ref, at, unit)
         SELECT ?, 'payment_dispute_won', ?, ?, ?, 'micro_usd'
         WHERE ${guard.sql}
           AND EXISTS (SELECT 1 FROM payments WHERE id = ? AND reversal_claim = ?)`)
        .bind(payment.user_id, restore, wonRef, at, ...guard.params, paymentId, claim.token),
    ]);
    if ((results[0]?.meta.changes ?? 0) === 0) return { restored_micro: 0, duplicate: true };
    if ((results[1]?.meta.changes ?? 0) === 0) {
      await env.DB.prepare("DELETE FROM stripe_events WHERE id = ? AND claim = ?")
        .bind(claim.id, claim.token).run();
      continue;
    }
    if ((results[2]?.meta.changes ?? 0) === 0) {
      await env.DB.prepare(
        `UPDATE payments SET reversed_micro = ?, status = ?, updated_at = ?
         WHERE id = ? AND reversal_claim = ?`)
        .bind(derived, payment.status, now(), paymentId, claim.token).run();
      return { restored_micro: 0, duplicate: true };
    }
    return { restored_micro: restore, duplicate: false };
  }
  throw new BillingFail(500, "reversal_conflict", "Concurrent reversals did not settle; retry.");
}

/** Proportional credit for a minor-unit amount of the payment's charge. */
const proportionalMicro = (payment: Payment, amountMinor: number) =>
  amountMinor >= payment.amount_minor
    ? payment.credit_micro
    : Math.floor(payment.credit_micro * Math.max(0, amountMinor) / payment.amount_minor);

/**
 * Handle one verified Stripe webhook delivery. Returns a small receipt
 * for logs/tests; the route answers 200 for everything handled or safely
 * ignored, 400 for a bad signature, a livemode mismatch or a mismatched
 * session, and 500 (retryable, nothing recorded) for events we cannot
 * resolve yet or database failures, so Stripe redelivers them.
 */
export async function handleStripeWebhook(
  env: BillingEnv, rawBody: string, signatureHeader: string | null,
  fetchFn: typeof fetch = fetch,
): Promise<Record<string, unknown>> {
  if (!env.STRIPE_WEBHOOK_SECRET?.trim() || !env.STRIPE_SECRET_KEY?.trim()) throw notConfigured();
  if (!await verifyStripeSignature(rawBody, signatureHeader, env.STRIPE_WEBHOOK_SECRET.trim()))
    throw new BillingFail(400, "bad_signature", "Webhook signature verification failed.");
  let event: { id?: unknown; type?: unknown; livemode?: unknown; data?: { object?: unknown } };
  try { event = JSON.parse(rawBody); }
  catch { throw new BillingFail(400, "bad_signature", "Webhook body is not JSON."); }
  const type = str(event.type) ?? "";
  const object = (event.data?.object && typeof event.data.object === "object" && !Array.isArray(event.data.object))
    ? event.data.object as StripeObject : {};

  // Test-mode keys must never credit real balance and live keys must
  // never settle test events: the event's livemode has to match the
  // secret key's mode, checked before any state is read or written.
  const secret = env.STRIPE_SECRET_KEY.trim();
  const keyLive = secret.startsWith("sk_live_") || secret.startsWith("rk_live_") ? true
    : secret.startsWith("sk_test_") || secret.startsWith("rk_test_") ? false : null;
  if (keyLive === null || event.livemode !== keyLive) {
    console.error("Stripe webhook livemode mismatch:",
      `event livemode=${String(event.livemode)} key mode=${keyLive === null ? "unknown" : keyLive ? "live" : "test"}`);
    throw new BillingFail(400, "livemode_mismatch",
      "Webhook livemode does not match the configured Stripe key. Nothing was credited.");
  }

  const eventId = str(event.id);
  if (!eventId)
    throw new BillingFail(400, "bad_signature", "Webhook event carries no id.");
  const claim: EventClaim = { id: eventId, type, token: crypto.randomUUID() };
  const seen = await env.DB.prepare("SELECT id FROM stripe_events WHERE id = ?")
    .bind(eventId).first();
  if (seen)
    return { received: true, duplicate: true, credited: false, debited_micro: 0, restored_micro: 0 };

  if (type === "checkout.session.completed" || type === "checkout.session.async_payment_succeeded") {
    const payment = await findPayment(env, object) ?? await rebuildPayment(env, object);
    if (!payment) {
      await recordEventOnly(env, claim);
      return { received: true, ignored: "unknown_session" };
    }
    if (str(object.payment_status) !== "paid") {
      // Pix (and other delayed methods) complete the session before the
      // money confirms. Record the wait; credit nothing yet.
      const guard = claimGuard(claim);
      const results = await env.DB.batch([
        claimStatement(env, claim),
        env.DB.prepare(
          `UPDATE payments SET status = 'awaiting_payment',
             stripe_session_id = COALESCE(stripe_session_id, ?),
             stripe_payment_intent_id = COALESCE(stripe_payment_intent_id, ?), updated_at = ?
           WHERE id = ? AND status IN ('pending', 'awaiting_payment') AND ${guard.sql}`)
          .bind(str(object.id), str(object.payment_intent), now(), payment.id, ...guard.params),
      ]);
      if ((results[0]?.meta.changes ?? 0) === 0)
        return { received: true, duplicate: true, credited: false };
      return { received: true, credited: false, awaiting_payment: true };
    }
    const credited = await creditPayment(env, payment, object, claim);
    return { received: true, credited, duplicate: !credited };
  }

  if (type === "checkout.session.async_payment_failed" || type === "checkout.session.expired") {
    const payment = await findPayment(env, object);
    if (!payment) {
      await recordEventOnly(env, claim);
      return { received: true, failed: false, ignored: "unknown_session" };
    }
    const guard = claimGuard(claim);
    const results = await env.DB.batch([
      claimStatement(env, claim),
      env.DB.prepare(
        `UPDATE payments SET status = 'failed', updated_at = ?
         WHERE id = ? AND status IN ('pending', 'awaiting_payment') AND ${guard.sql}`)
        .bind(now(), payment.id, ...guard.params),
    ]);
    if ((results[0]?.meta.changes ?? 0) === 0)
      return { received: true, duplicate: true, failed: false };
    return { received: true, failed: (results[1]?.meta.changes ?? 0) > 0 };
  }

  if (type === "charge.refunded") {
    const payment = await resolveChargePayment(env, object, fetchFn);
    if (!payment) {
      await recordEventOnly(env, claim);
      return { received: true, ignored: "foreign_charge" };
    }
    const amount = int(object.amount) ?? payment.amount_minor;
    const refunded = int(object.amount_refunded) ?? amount;
    // Monotonic audit fields; safe even if the reversal below retries.
    await env.DB.prepare(
      `UPDATE payments SET refunded_minor = MAX(refunded_minor, ?),
         stripe_charge_id = COALESCE(stripe_charge_id, ?),
         stripe_payment_intent_id = COALESCE(stripe_payment_intent_id, ?), updated_at = ?
       WHERE id = ?`)
      .bind(refunded, str(object.id), str(object.payment_intent), now(), payment.id).run();
    // Proportional reversal: a half refund reverses half the credit.
    const target = amount > 0
      ? proportionalMicro(payment, Math.min(refunded, amount) * payment.amount_minor / amount)
      : 0;
    const status = refunded >= amount ? "refunded" : "partially_refunded";
    const reversal = await reversePayment(env, claim, payment.id, "cumulative", target,
      "payment_refund", `stripe-refund:${payment.id}:${refunded}`, status);
    return { received: true, refunded_minor: refunded, ...reversal };
  }

  if (type === "charge.dispute.created" || type === "charge.dispute.updated") {
    const payment = await resolveChargePayment(env, object, fetchFn);
    if (!payment) {
      await recordEventOnly(env, claim);
      return { received: true, ignored: "foreign_dispute" };
    }
    const disputeStatus = str(object.status) ?? "";
    if (disputeStatus.startsWith("warning_") || disputeStatus === "charge_refunded") {
      // An inquiry (warning_*) withdraws no funds; debiting it would
      // zero a balance Stripe never took. If it escalates, Stripe sends
      // charge.dispute.updated with a real status and we debit then.
      // charge_refunded means the refund path already reversed it.
      const duplicate = await recordEventOnly(env, claim);
      return { received: true, disputed: true, warning: disputeStatus.startsWith("warning_"),
        debited_micro: 0, duplicate };
    }
    await env.DB.prepare(
      `UPDATE payments SET stripe_charge_id = COALESCE(stripe_charge_id, ?),
         stripe_payment_intent_id = COALESCE(stripe_payment_intent_id, ?), updated_at = ?
       WHERE id = ?`)
      .bind(str(object.charge), str(object.payment_intent), now(), payment.id).run();
    const disputeAmount = int(object.amount);
    const step = disputeAmount === null || (str(object.currency) && str(object.currency) !== payment.currency)
      ? payment.credit_micro
      : proportionalMicro(payment, disputeAmount);
    const reversal = await reversePayment(env, claim, payment.id, "step", step,
      "payment_dispute", `stripe-dispute:${payment.id}:${str(object.id) ?? payment.id}`, "disputed");
    return { received: true, disputed: true, ...reversal };
  }

  if (type === "charge.dispute.closed") {
    const payment = await resolveChargePayment(env, object, fetchFn);
    if (!payment) {
      await recordEventOnly(env, claim);
      return { received: true, ignored: "foreign_dispute" };
    }
    const disputeId = str(object.id) ?? payment.id;
    const disputeStatus = str(object.status) ?? "";
    if (disputeStatus === "won" || disputeStatus === "warning_closed") {
      const restored = await restoreDispute(env, claim, payment.id, disputeId);
      return { received: true, dispute_won: disputeStatus === "won",
        warning_closed: disputeStatus === "warning_closed", ...restored };
    }
    // Lost (or any other terminal close): make sure the debit landed —
    // a dispute can close lost without an updated event we debited on —
    // then advance the status. reversePayment caps at the credit, so a
    // dispute already debited at creation debits nothing more here.
    const disputeAmount = int(object.amount);
    const step = disputeAmount === null || (str(object.currency) && str(object.currency) !== payment.currency)
      ? payment.credit_micro
      : proportionalMicro(payment, disputeAmount);
    const alreadyDebited = await env.DB.prepare(
      "SELECT amount FROM ledger WHERE ref = ? AND kind = 'payment_dispute'")
      .bind(`stripe-dispute:${payment.id}:${disputeId}`).first();
    const reversal = alreadyDebited
      ? await reversePayment(env, claim, payment.id, "cumulative", 0,
          "payment_dispute", `stripe-dispute:${payment.id}:${disputeId}`, "dispute_lost")
      : await reversePayment(env, claim, payment.id, "step", step,
          "payment_dispute", `stripe-dispute:${payment.id}:${disputeId}`, "dispute_lost");
    return { received: true, dispute_lost: true, ...reversal };
  }

  await recordEventOnly(env, claim);
  return { received: true, ignored: type || "unknown_event" };
}

/**
 * Reconcile payments whose webhook never landed: ask Stripe about every
 * stale pending/awaiting session and settle it through the same
 * idempotent credit path the webhook uses, so a lost
 * async_payment_succeeded cannot strand a paying customer without
 * balance. Runs from the scheduled sweep; a no-op without a secret key.
 * Bounded per run, oldest first, so a backlog drains over ticks.
 */
export async function reconcilePayments(
  env: BillingEnv, fetchFn: typeof fetch = fetch,
  options: { olderThanSeconds?: number; limit?: number; nowSeconds?: number } = {},
): Promise<Record<string, unknown>> {
  if (!env.STRIPE_SECRET_KEY?.trim())
    return { skipped: true, checked: 0, credited: 0, failed: 0, waiting: 0, errors: 0, orphaned: 0 };
  const cutoff = (options.nowSeconds ?? now()) - (options.olderThanSeconds ?? 900);
  const stale = await env.DB.prepare(
    `SELECT * FROM payments
     WHERE status IN ('pending', 'awaiting_payment') AND stripe_session_id IS NOT NULL
       AND updated_at <= ?
     ORDER BY updated_at LIMIT ?`)
    .bind(cutoff, options.limit ?? 20).all<Payment>();
  const orphaned = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM payments
     WHERE status = 'pending' AND stripe_session_id IS NULL AND created_at <= ?`)
    .bind(cutoff).first<{ n: number }>();
  let credited = 0, failed = 0, waiting = 0, errors = 0;
  for (const payment of stale.results) {
    try {
      const session = await stripeGet(env,
        `/v1/checkout/sessions/${encodeURIComponent(payment.stripe_session_id!)}`, fetchFn);
      if (str(session.payment_status) === "paid") {
        if (await creditPayment(env, payment, session, null)) credited++;
        else waiting++; // already credited by a webhook that raced us
      } else if (str(session.status) === "expired") {
        const result = await env.DB.prepare(
          `UPDATE payments SET status = 'failed', updated_at = ?
           WHERE id = ? AND status IN ('pending', 'awaiting_payment')`)
          .bind(now(), payment.id).run();
        if ((result.meta.changes ?? 0) > 0) failed++;
      } else {
        waiting++;
      }
    } catch (error) {
      errors++;
      console.error(`billing reconcile failed for ${payment.id}:`,
        error instanceof Error ? error.message : String(error));
    }
  }
  if ((orphaned?.n ?? 0) > 0)
    console.error(`billing reconcile: ${orphaned!.n} pending payment(s) never got a Stripe session; ` +
      "check payments where status='pending' and stripe_session_id is null");
  return { checked: stale.results.length, credited, failed, waiting, errors, orphaned: orphaned?.n ?? 0 };
}
