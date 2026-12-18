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
  /** Test seam only; production leaves this unset (api.stripe.com). */
  STRIPE_API_BASE_URL?: string;
  BILLING_SUCCESS_URL?: string;
  BILLING_CANCEL_URL?: string;
}

/** Structured billing error; index.ts maps it onto the API error shape. */
export class BillingFail extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}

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
  const method = (input as { payment_method?: unknown } | null)?.payment_method;
  if (method !== "pix" && method !== "card")
    throw new BillingFail(400, "bad_billing_method", 'Send {"payment_method": "pix"} or {"payment_method": "card"}.');
  const amountMinor = method === "pix" ? TOPUP_PACKAGE.pix_amount_minor : TOPUP_PACKAGE.card_amount_minor;
  const currency = method === "pix" ? TOPUP_PACKAGE.pix_currency : TOPUP_PACKAGE.card_currency;
  const id = paymentId();
  const at = now();
  await env.DB.prepare(
    `INSERT INTO payments (id, user_id, package_id, payment_method, amount_minor, currency,
       credit_micro, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`)
    .bind(id, me.id, TOPUP_PACKAGE.package_id, method, amountMinor, currency,
      TOPUP_PACKAGE.credit_micro, at, at).run();

  const metadata: Record<string, string> = {
    spyglass_payment_id: id,
    spyglass_user_id: me.id,
    package_id: TOPUP_PACKAGE.package_id,
    credit_micro: String(TOPUP_PACKAGE.credit_micro),
  };
  const form = new URLSearchParams({
    mode: "payment",
    client_reference_id: id,
    success_url: returnUrl(env.BILLING_SUCCESS_URL, "https://spyglass.run/?billing=success"),
    cancel_url: returnUrl(env.BILLING_CANCEL_URL, "https://spyglass.run/?billing=cancelled"),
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

  const base = (env.STRIPE_API_BASE_URL?.trim() || "https://api.stripe.com").replace(/\/$/, "");
  let response: Response;
  try {
    response = await fetchFn(`${base}/v1/checkout/sessions`, {
      method: "POST",
      signal: AbortSignal.timeout(15_000),
      headers: {
        authorization: `Bearer ${env.STRIPE_SECRET_KEY.trim()}`,
        "content-type": "application/x-www-form-urlencoded",
        "idempotency-key": id,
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
  await env.DB.prepare("UPDATE payments SET stripe_session_id = ?, updated_at = ? WHERE id = ?")
    .bind(session.id, now(), id).run();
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
  return null;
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

async function creditPayment(env: BillingEnv, payment: Payment, session: StripeObject) {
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
  const at = now();
  const results = await env.DB.batch([
    env.DB.prepare(
      `INSERT OR IGNORE INTO ledger (user_id, kind, amount, ref, at, unit)
       VALUES (?, 'payment', ?, ?, ?, 'micro_usd')`)
      .bind(payment.user_id, payment.credit_micro, `stripe:${sessionId}`, at),
    env.DB.prepare(
      `UPDATE payments SET status = CASE WHEN reversed_micro > 0 THEN status ELSE 'credited' END,
         stripe_session_id = COALESCE(stripe_session_id, ?),
         stripe_payment_intent_id = COALESCE(stripe_payment_intent_id, ?),
         credited_at = COALESCE(credited_at, ?), updated_at = ?
       WHERE id = ?`)
      .bind(sessionId, intentId, at, at, payment.id),
  ]);
  return (results[0]?.meta.changes ?? 0) > 0;
}

/**
 * Reverse up to `targetMicro` of a payment's credit (refund, dispute).
 * The ledger row is unique per reversal step and the payment row tracks
 * how much has been reversed in total, so duplicates and refund/dispute
 * overlaps can never debit more than was credited. The balance may go
 * negative if the credit was already spent; that is the honest state and
 * new jobs simply require a positive balance again.
 */
async function reversePayment(
  env: BillingEnv, payment: Payment, targetMicro: number, kind: string, ref: string, status: string,
) {
  const target = Math.min(payment.credit_micro, Math.max(payment.reversed_micro, targetMicro));
  const delta = target - payment.reversed_micro;
  const at = now();
  if (delta > 0) {
    await env.DB.batch([
      env.DB.prepare(
        `INSERT OR IGNORE INTO ledger (user_id, kind, amount, ref, at, unit)
         VALUES (?, ?, ?, ?, ?, 'micro_usd')`)
        .bind(payment.user_id, kind, -delta, ref, at),
      env.DB.prepare(
        `UPDATE payments SET reversed_micro = MAX(reversed_micro, ?), status = ?, updated_at = ?
         WHERE id = ?`)
        .bind(target, status, at, payment.id),
    ]);
  } else {
    await env.DB.prepare("UPDATE payments SET status = ?, updated_at = ? WHERE id = ?")
      .bind(status, at, payment.id).run();
  }
  return delta;
}

/**
 * Handle one verified Stripe webhook delivery. Returns a small receipt
 * for logs/tests; the route answers 200 for everything handled or safely
 * ignored, 400 for a bad signature or a mismatched session, and lets
 * database failures throw so Stripe retries.
 */
export async function handleStripeWebhook(
  env: BillingEnv, rawBody: string, signatureHeader: string | null,
): Promise<Record<string, unknown>> {
  if (!env.STRIPE_WEBHOOK_SECRET?.trim()) throw notConfigured();
  if (!await verifyStripeSignature(rawBody, signatureHeader, env.STRIPE_WEBHOOK_SECRET.trim()))
    throw new BillingFail(400, "bad_signature", "Webhook signature verification failed.");
  let event: { id?: unknown; type?: unknown; data?: { object?: unknown } };
  try { event = JSON.parse(rawBody); }
  catch { throw new BillingFail(400, "bad_signature", "Webhook body is not JSON."); }
  const type = str(event.type) ?? "";
  const object = (event.data?.object && typeof event.data.object === "object" && !Array.isArray(event.data.object))
    ? event.data.object as StripeObject : {};

  if (type === "checkout.session.completed" || type === "checkout.session.async_payment_succeeded") {
    const payment = await findPayment(env, object) ?? await rebuildPayment(env, object);
    if (!payment) return { received: true, ignored: "unknown_session" };
    if (str(object.payment_status) !== "paid") {
      // Pix (and other delayed methods) complete the session before the
      // money confirms. Record the wait; credit nothing yet.
      await env.DB.prepare(
        `UPDATE payments SET status = 'awaiting_payment',
           stripe_session_id = COALESCE(stripe_session_id, ?),
           stripe_payment_intent_id = COALESCE(stripe_payment_intent_id, ?), updated_at = ?
         WHERE id = ? AND status IN ('pending', 'awaiting_payment')`)
        .bind(str(object.id), str(object.payment_intent), now(), payment.id).run();
      return { received: true, credited: false, awaiting_payment: true };
    }
    const credited = await creditPayment(env, payment, object);
    return { received: true, credited, duplicate: !credited };
  }

  if (type === "checkout.session.async_payment_failed" || type === "checkout.session.expired") {
    const payment = await findPayment(env, object);
    if (payment)
      await env.DB.prepare(
        "UPDATE payments SET status = 'failed', updated_at = ? WHERE id = ? AND status IN ('pending', 'awaiting_payment')")
        .bind(now(), payment.id).run();
    return { received: true, failed: Boolean(payment) };
  }

  if (type === "charge.refunded") {
    const payment = await findPayment(env, object);
    if (!payment) return { received: true, ignored: "unknown_charge" };
    const amount = int(object.amount) ?? payment.amount_minor;
    const refunded = int(object.amount_refunded) ?? amount;
    await env.DB.prepare(
      `UPDATE payments SET refunded_minor = MAX(refunded_minor, ?),
         stripe_charge_id = COALESCE(stripe_charge_id, ?),
         stripe_payment_intent_id = COALESCE(stripe_payment_intent_id, ?), updated_at = ?
       WHERE id = ?`)
      .bind(refunded, str(object.id), str(object.payment_intent), now(), payment.id).run();
    // Proportional reversal: a half refund reverses half the credit.
    const target = amount > 0 ? Math.floor(payment.credit_micro * Math.min(refunded, amount) / amount) : 0;
    const status = refunded >= amount ? "refunded" : "partially_refunded";
    const debited = await reversePayment(env, payment, target, "payment_refund",
      `stripe-refund:${payment.id}:${refunded}`, status);
    return { received: true, refunded_minor: refunded, debited_micro: debited };
  }

  if (type === "charge.dispute.created") {
    const payment = await findPayment(env, object);
    if (!payment) return { received: true, ignored: "unknown_dispute" };
    await env.DB.prepare(
      `UPDATE payments SET stripe_charge_id = COALESCE(stripe_charge_id, ?),
         stripe_payment_intent_id = COALESCE(stripe_payment_intent_id, ?), updated_at = ?
       WHERE id = ?`)
      .bind(str(object.charge), str(object.payment_intent), now(), payment.id).run();
    const debited = await reversePayment(env, payment, payment.credit_micro, "payment_dispute",
      `stripe-dispute:${str(object.id) ?? payment.id}`, "disputed");
    return { received: true, disputed: true, debited_micro: debited };
  }

  if (type === "charge.dispute.closed") {
    const payment = await findPayment(env, object);
    if (!payment) return { received: true, ignored: "unknown_dispute" };
    if (str(object.status) === "won") {
      // Funds came back: re-credit what the dispute reversed, once. A
      // refund that also landed stays reversed — only the dispute step
      // is undone, tracked by its own ledger ref.
      const disputeRef = `stripe-dispute:${str(object.id) ?? payment.id}`;
      const reversed = await env.DB.prepare(
        "SELECT amount FROM ledger WHERE ref = ? AND kind = 'payment_dispute'")
        .bind(disputeRef).first<{ amount: number }>();
      const restore = reversed ? -reversed.amount : 0;
      if (restore > 0) {
        const at = now();
        await env.DB.batch([
          env.DB.prepare(
            `INSERT OR IGNORE INTO ledger (user_id, kind, amount, ref, at, unit)
             VALUES (?, 'payment_dispute_won', ?, ?, ?, 'micro_usd')`)
            .bind(payment.user_id, restore, `stripe-dispute-won:${str(object.id) ?? payment.id}`, at),
          env.DB.prepare(
            `UPDATE payments SET reversed_micro = MAX(0, reversed_micro - ?),
               status = 'credited', updated_at = ? WHERE id = ?`)
            .bind(restore, at, payment.id),
        ]);
      }
      return { received: true, dispute_won: true, restored_micro: restore };
    }
    await env.DB.prepare("UPDATE payments SET status = 'dispute_lost', updated_at = ? WHERE id = ?")
      .bind(now(), payment.id).run();
    return { received: true, dispute_lost: true };
  }

  return { received: true, ignored: type || "unknown_event" };
}
