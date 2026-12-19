// Stripe billing unit tests: the real billing.ts against a real SQLite
// database (node:sqlite, the same engine D1 is built on) behind a thin
// D1-shaped stub, a fake Stripe fetch, and webhooks signed exactly the
// way Stripe signs them. The wrangler integration tests cover the same
// flow through HTTP; these cover the branches HTTP cannot reach without
// a second worker (no keys configured, stale signatures, disputes).
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { build } from "esbuild";

const bundled = await build({
  entryPoints: [new URL("../src/billing.ts", import.meta.url).pathname],
  bundle: true, write: false, format: "esm", platform: "neutral",
});
const { createCheckout, handleStripeWebhook, reconcilePayments, verifyStripeSignature, BillingFail } =
  await import(`data:text/javascript,${encodeURIComponent(bundled.outputFiles[0].text)}`);

const schema = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");
const SECRET = "sk_test_unit";
const WEBHOOK_SECRET = "whsec_unit";

/** Minimal D1 surface over node:sqlite: prepare/bind/run/first/batch. */
function fakeDb() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(schema);
  sqlite.prepare("INSERT INTO users (id, email, created_at) VALUES ('usr_1', 'a@example.com', 1)").run();
  const statement = (sql, params = []) => ({
    bind: (...values) => statement(sql, values),
    run: async () => ({ meta: { changes: Number(sqlite.prepare(sql).run(...params).changes) } }),
    first: async () => sqlite.prepare(sql).get(...params) ?? null,
    all: async () => ({ results: sqlite.prepare(sql).all(...params) }),
    _sql: sql, _params: params,
  });
  let batchQueue = Promise.resolve();
  return {
    sqlite,
    prepare: (sql) => statement(sql),
    batch: (statements) => {
      const run = async () => {
        sqlite.exec("BEGIN");
        try {
          const results = [];
          for (const entry of statements) results.push(await entry.run());
          sqlite.exec("COMMIT");
          return results;
        } catch (error) { sqlite.exec("ROLLBACK"); throw error; }
      };
      const result = batchQueue.then(run, run);
      batchQueue = result.catch(() => {});
      return result;
    },
  };
}

const envWith = (db, extra = {}) => ({
  DB: db, STRIPE_SECRET_KEY: SECRET, STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET, ...extra,
});
const me = { id: "usr_1", email: "a@example.com" };
const balanceMicro = (db) =>
  db.sqlite.prepare("SELECT COALESCE(SUM(amount), 0) AS b FROM ledger WHERE user_id = 'usr_1' AND unit = 'micro_usd'").get().b;
const sign = (raw, secret = WEBHOOK_SECRET, at = Math.floor(Date.now() / 1000)) =>
  `t=${at},v1=${createHmac("sha256", secret).update(`${at}.${raw}`).digest("hex")}`;
let eventSeq = 0;
const event = (type, object, extra = {}) =>
  JSON.stringify({ id: `evt_${++eventSeq}`, type, livemode: false, data: { object }, ...extra });

/** Fake Stripe: records the form, answers a session like the real API. */
function fakeStripe({ fail = false } = {}) {
  const calls = [];
  let n = 0;
  const fetchFn = async (url, init) => {
    calls.push({ url, init, form: new URLSearchParams(init.body) });
    if (fail) return Response.json({ error: { type: "api_error", code: "x" } }, { status: 500 });
    n += 1;
    const sessionId = `cs_test_${n}_${Math.random().toString(36).slice(2, 8)}`;
    return Response.json({ id: sessionId, url: `https://checkout.stripe.com/c/pay/${sessionId}` });
  };
  return { calls, fetchFn };
}

async function checkout(db, method = "pix") {
  const stripe = fakeStripe();
  const made = await createCheckout(envWith(db), me, { payment_method: method }, stripe.fetchFn);
  return { made, stripe };
}
const sessionObject = (made, extra = {}) => ({
  id: made.checkout_url.split("/").at(-1), payment_intent: "pi_test_1", payment_status: "paid",
  amount_total: made.amount_minor, currency: made.currency,
  metadata: {
    spyglass_payment_id: made.payment_id, spyglass_user_id: "usr_1",
    package_id: made.package_id, credit_micro: String(made.credit_micro),
  },
  ...extra,
});

test("without keys both endpoints answer billing_not_configured and nothing breaks", async () => {
  const db = fakeDb();
  const bare = { DB: db };
  await assert.rejects(createCheckout(bare, me, { payment_method: "pix" }),
    (error) => error instanceof BillingFail && error.status === 503 && error.code === "billing_not_configured");
  const raw = event("checkout.session.completed", {});
  await assert.rejects(handleStripeWebhook(bare, raw, sign(raw)),
    (error) => error.code === "billing_not_configured");
  assert.equal(balanceMicro(db), 0);
});

test("checkout pix charges R$99 in BRL and card charges US$20 in USD, metadata attached", async () => {
  const db = fakeDb();
  const { made, stripe } = await checkout(db, "pix");
  assert.equal(made.amount_minor, 9900);
  assert.equal(made.currency, "brl");
  assert.equal(made.credit_micro, 20_000_000);
  const form = stripe.calls[0].form;
  assert.equal(form.get("mode"), "payment");
  assert.equal(form.get("payment_method_types[0]"), "pix");
  assert.equal(form.get("line_items[0][price_data][unit_amount]"), "9900");
  assert.equal(form.get("line_items[0][price_data][currency]"), "brl");
  assert.equal(form.get("client_reference_id"), made.payment_id);
  assert.equal(form.get("metadata[spyglass_user_id]"), "usr_1");
  assert.equal(form.get("payment_intent_data[metadata][spyglass_payment_id]"), made.payment_id);
  assert.equal(stripe.calls[0].init.headers["idempotency-key"], made.payment_id);
  const row = db.sqlite.prepare("SELECT * FROM payments WHERE id = ?").get(made.payment_id);
  assert.equal(row.status, "pending");
  assert.match(row.stripe_session_id, /^cs_test_/);
  assert.equal(balanceMicro(db), 0, "opening a checkout credits nothing");

  const card = await checkout(db, "card");
  assert.equal(card.made.amount_minor, 2000);
  assert.equal(card.made.currency, "usd");
  assert.equal(card.stripe.calls[0].form.get("payment_method_types[0]"), "card");

  await assert.rejects(createCheckout(envWith(db), me, { payment_method: "boleto" }, fakeStripe().fetchFn),
    (error) => error.code === "bad_billing_method");
});

test("a Stripe failure marks the payment and answers stripe_unavailable", async () => {
  const db = fakeDb();
  await assert.rejects(
    createCheckout(envWith(db), me, { payment_method: "card" }, fakeStripe({ fail: true }).fetchFn),
    (error) => error.status === 502 && error.code === "stripe_unavailable");
  const row = db.sqlite.prepare("SELECT status FROM payments").get();
  assert.equal(row.status, "checkout_failed");
  assert.equal(balanceMicro(db), 0);
});

test("signature verification: valid passes, wrong secret and stale timestamp fail", async () => {
  const raw = event("checkout.session.completed", {});
  assert.equal(await verifyStripeSignature(raw, sign(raw), WEBHOOK_SECRET), true);
  assert.equal(await verifyStripeSignature(raw, sign(raw, "whsec_other"), WEBHOOK_SECRET), false);
  const stale = Math.floor(Date.now() / 1000) - 301;
  assert.equal(await verifyStripeSignature(raw, sign(raw, WEBHOOK_SECRET, stale), WEBHOOK_SECRET), false);
  assert.equal(await verifyStripeSignature(raw, null, WEBHOOK_SECRET), false);
  // Rotation: one bad v1 beside the good one still accepts.
  const good = sign(raw).split("v1=")[1];
  const at = Math.floor(Date.now() / 1000);
  assert.equal(await verifyStripeSignature(raw, `t=${at},v1=${"0".repeat(64)},v1=${good}`, WEBHOOK_SECRET), true);

  const db = fakeDb();
  await assert.rejects(handleStripeWebhook(envWith(db), raw, sign(raw, "whsec_other")),
    (error) => error.status === 400 && error.code === "bad_signature");
});

test("paid session credits once; the repeated webhook credits nothing", async () => {
  const db = fakeDb();
  const { made } = await checkout(db, "card");
  const raw = event("checkout.session.completed", sessionObject(made));
  const first = await handleStripeWebhook(envWith(db), raw, sign(raw));
  assert.deepEqual([first.credited, first.duplicate], [true, false]);
  assert.equal(balanceMicro(db), 20_000_000);
  const again = await handleStripeWebhook(envWith(db), raw, sign(raw));
  assert.deepEqual([again.credited, again.duplicate], [false, true]);
  assert.equal(balanceMicro(db), 20_000_000, "duplicate delivery never credits twice");
  const row = db.sqlite.prepare("SELECT status, stripe_payment_intent_id FROM payments WHERE id = ?").get(made.payment_id);
  assert.deepEqual([row.status, row.stripe_payment_intent_id], ["credited", "pi_test_1"]);
});

test("Pix unpaid completes without credit; async success credits", async () => {
  const db = fakeDb();
  const { made } = await checkout(db, "pix");
  const unpaid = event("checkout.session.completed", sessionObject(made, { payment_status: "unpaid" }));
  const waiting = await handleStripeWebhook(envWith(db), unpaid, sign(unpaid));
  assert.deepEqual([waiting.credited, waiting.awaiting_payment], [false, true]);
  assert.equal(balanceMicro(db), 0);
  assert.equal(db.sqlite.prepare("SELECT status FROM payments").get().status, "awaiting_payment");

  const settled = event("checkout.session.async_payment_succeeded", sessionObject(made));
  assert.equal((await handleStripeWebhook(envWith(db), settled, sign(settled))).credited, true);
  assert.equal(balanceMicro(db), 20_000_000);
});

test("async failure marks the payment failed and credits nothing", async () => {
  const db = fakeDb();
  const { made } = await checkout(db, "pix");
  const raw = event("checkout.session.async_payment_failed", sessionObject(made, { payment_status: "unpaid" }));
  assert.equal((await handleStripeWebhook(envWith(db), raw, sign(raw))).failed, true);
  assert.equal(db.sqlite.prepare("SELECT status FROM payments").get().status, "failed");
  assert.equal(balanceMicro(db), 0);
});

test("a session that does not match the recorded payment never credits", async () => {
  const db = fakeDb();
  const { made } = await checkout(db, "pix");
  const tampered = event("checkout.session.completed", sessionObject(made, { amount_total: 100 }));
  await assert.rejects(handleStripeWebhook(envWith(db), tampered, sign(tampered)),
    (error) => error.code === "stripe_mismatch");
  assert.equal(balanceMicro(db), 0);
  // A foreign session on the same Stripe account is ignored, not retried.
  const foreign = event("checkout.session.completed",
    { id: "cs_other", payment_status: "paid", amount_total: 500, currency: "usd", metadata: {} });
  assert.equal((await handleStripeWebhook(envWith(db), foreign, sign(foreign))).ignored, "unknown_session");
});

test("refund debits proportionally, once per step, capped at the credit", async () => {
  const db = fakeDb();
  const { made } = await checkout(db, "pix");
  const paid = event("checkout.session.completed", sessionObject(made));
  await handleStripeWebhook(envWith(db), paid, sign(paid));
  const charge = (refunded) => event("charge.refunded", {
    id: "ch_test_1", payment_intent: "pi_test_1", amount: 9900, amount_refunded: refunded,
    metadata: { spyglass_payment_id: made.payment_id },
  });
  const half = charge(4950);
  assert.equal((await handleStripeWebhook(envWith(db), half, sign(half))).debited_micro, 10_000_000);
  assert.equal(balanceMicro(db), 10_000_000);
  assert.equal((await handleStripeWebhook(envWith(db), half, sign(half))).debited_micro, 0,
    "the same refund step delivered twice debits once");
  const full = charge(9900);
  assert.equal((await handleStripeWebhook(envWith(db), full, sign(full))).debited_micro, 10_000_000);
  assert.equal(balanceMicro(db), 0);
  assert.equal(db.sqlite.prepare("SELECT status FROM payments").get().status, "refunded");
});

test("dispute debits the credit; winning it restores exactly once", async () => {
  const db = fakeDb();
  const { made } = await checkout(db, "card");
  const paid = event("checkout.session.completed", sessionObject(made));
  await handleStripeWebhook(envWith(db), paid, sign(paid));
  // Real dispute shape: no metadata, amount/currency/status present.
  const dispute = { id: "dp_test_1", charge: "ch_test_1", payment_intent: "pi_test_1",
    amount: 2000, currency: "usd", status: "needs_response" };
  const created = event("charge.dispute.created", dispute);
  assert.equal((await handleStripeWebhook(envWith(db), created, sign(created))).debited_micro, 20_000_000);
  assert.equal(balanceMicro(db), 0);
  assert.equal((await handleStripeWebhook(envWith(db), created, sign(created))).debited_micro, 0);
  const won = event("charge.dispute.closed", { ...dispute, status: "won" });
  assert.equal((await handleStripeWebhook(envWith(db), won, sign(won))).restored_micro, 20_000_000);
  assert.equal(balanceMicro(db), 20_000_000);
  await handleStripeWebhook(envWith(db), won, sign(won));
  assert.equal(balanceMicro(db), 20_000_000, "a repeated dispute-won delivery restores once");
});

// --- Review findings 1-6 (PR #142): reversal replay/concurrency,
// warning disputes, out-of-order charge events, livemode, reconcile. ---

const paymentRow = (db, id) => db.sqlite.prepare("SELECT * FROM payments WHERE id = ?").get(id);
const deliver = (db, raw, fetchFn) => handleStripeWebhook(envWith(db), raw, sign(raw), fetchFn);
const disputeObject = (extra = {}) => ({
  id: "dp_test_1", charge: "ch_test_1", payment_intent: "pi_test_1",
  amount: 2000, currency: "usd", status: "needs_response", ...extra,
});
const refundObject = (made, refunded, amount = 2000) => ({
  id: "ch_test_1", payment_intent: "pi_test_1", amount, amount_refunded: refunded,
  metadata: { spyglass_payment_id: made.payment_id },
});
async function paidCard(db) {
  const { made } = await checkout(db, "card");
  const paid = event("checkout.session.completed", sessionObject(made));
  await deliver(db, paid);
  assert.equal(balanceMicro(db), 20_000_000);
  return made;
}

test("finding 1: replayed dispute.created after the dispute is won cannot block the refund", async () => {
  const db = fakeDb();
  const made = await paidCard(db);
  const created = event("charge.dispute.created", disputeObject());
  assert.equal((await deliver(db, created)).debited_micro, 20_000_000);
  const won = event("charge.dispute.closed", disputeObject({ status: "won" }));
  assert.equal((await deliver(db, won)).restored_micro, 20_000_000);
  assert.equal(balanceMicro(db), 20_000_000);
  // Same delivery again (Stripe retry / dashboard resend, fresh signature).
  const replay = await deliver(db, created);
  assert.deepEqual([replay.duplicate, replay.debited_micro], [true, 0]);
  // And the same step under a brand-new event id is still a no-op.
  const replayNewId = event("charge.dispute.created", disputeObject());
  assert.equal((await deliver(db, replayNewId)).debited_micro, 0);
  assert.equal(balanceMicro(db), 20_000_000);
  assert.equal(paymentRow(db, made.payment_id).reversed_micro, 0);
  assert.equal(paymentRow(db, made.payment_id).status, "credited");
  // The refund that follows still debits: no balance plus money back.
  const refund = event("charge.refunded", refundObject(made, 2000));
  assert.equal((await deliver(db, refund)).debited_micro, 20_000_000);
  assert.equal(balanceMicro(db), 0);
  // Mirror: replaying the won close after the refund restores nothing.
  assert.equal((await deliver(db, won)).duplicate, true);
  const wonNewId = event("charge.dispute.closed", disputeObject({ status: "won" }));
  assert.equal((await deliver(db, wonNewId)).restored_micro, 0);
  assert.equal(balanceMicro(db), 0);
  assert.equal(paymentRow(db, made.payment_id).status, "refunded");
});

test("finding 2: concurrent reversals never debit past the credit", async () => {
  const db = fakeDb();
  const made = await paidCard(db);
  const half = event("charge.refunded", refundObject(made, 1000));
  const full = event("charge.refunded", refundObject(made, 2000));
  const [a, b] = await Promise.all([deliver(db, half), deliver(db, full)]);
  assert.equal(a.debited_micro + b.debited_micro, 20_000_000,
    "half + full refund racing debit the credit once in total");
  assert.equal(balanceMicro(db), 0, "never below zero on a US$20 payment");
  assert.equal(paymentRow(db, made.payment_id).reversed_micro, 20_000_000);

  const db2 = fakeDb();
  const made2 = await paidCard(db2);
  const refund = event("charge.refunded", refundObject(made2, 2000));
  const dispute = event("charge.dispute.created", disputeObject());
  const [c, d] = await Promise.all([deliver(db2, refund), deliver(db2, dispute)]);
  assert.equal(c.debited_micro + d.debited_micro, 20_000_000,
    "refund + dispute racing debit the credit once in total");
  assert.equal(balanceMicro(db2), 0);
});

test("finding 3: warning disputes debit nothing; escalation and partial disputes debit proportionally", async () => {
  const db = fakeDb();
  const made = await paidCard(db);
  const warning = event("charge.dispute.created", disputeObject({ status: "warning_needs_response" }));
  const warned = await deliver(db, warning);
  assert.deepEqual([warned.warning, warned.debited_micro], [true, 0]);
  assert.equal(balanceMicro(db), 20_000_000, "an inquiry withdraws no funds");
  const closed = event("charge.dispute.closed", disputeObject({ status: "warning_closed" }));
  assert.equal((await deliver(db, closed)).restored_micro, 0);
  assert.equal(balanceMicro(db), 20_000_000);
  assert.notEqual(paymentRow(db, made.payment_id).status, "dispute_lost");

  // Escalation arrives as dispute.updated with a real status: debit then,
  // proportionally to the dispute amount (half the charge here).
  const escalated = event("charge.dispute.updated",
    disputeObject({ id: "dp_test_2", amount: 1000, status: "needs_response" }));
  assert.equal((await deliver(db, escalated)).debited_micro, 10_000_000);
  assert.equal(balanceMicro(db), 10_000_000);
  const lost = event("charge.dispute.closed",
    disputeObject({ id: "dp_test_2", amount: 1000, status: "lost" }));
  assert.equal((await deliver(db, lost)).debited_micro, 0, "closing lost does not debit twice");
  assert.equal(balanceMicro(db), 10_000_000);
  assert.equal(paymentRow(db, made.payment_id).status, "dispute_lost");
});

test("finding 4: dispute before the checkout webhook resolves via the PaymentIntent", async () => {
  const db = fakeDb();
  const { made } = await checkout(db, "card");
  // No checkout webhook yet: the row does not know the intent id, and the
  // dispute object carries no metadata. The lookup asks Stripe for the
  // PaymentIntent, whose metadata names the payment.
  const lookups = [];
  const fetchFn = async (url) => {
    lookups.push(url);
    return Response.json({ id: "pi_test_1", metadata: { spyglass_payment_id: made.payment_id } });
  };
  const created = event("charge.dispute.created", disputeObject());
  assert.equal((await deliver(db, created, fetchFn)).debited_micro, 20_000_000);
  assert.match(lookups[0], /\/v1\/payment_intents\/pi_test_1$/);
  assert.equal(balanceMicro(db), -20_000_000, "debit recorded before the credit lands");
  const paid = event("checkout.session.completed", sessionObject(made));
  assert.equal((await deliver(db, paid)).credited, true);
  assert.equal(balanceMicro(db), 0, "credit and dispute net out");

  // Unresolvable lookup is retryable and records nothing: the same
  // delivery succeeds once Stripe answers.
  const db2 = fakeDb();
  const second = await checkout(db2, "card");
  const raw = event("charge.dispute.created", disputeObject());
  const down = async () => Response.json({ error: { type: "api_error" } }, { status: 500 });
  await assert.rejects(deliver(db2, raw, down),
    (error) => error.status === 500 && error.code === "stripe_lookup_failed");
  const up = async () =>
    Response.json({ id: "pi_test_1", metadata: { spyglass_payment_id: second.made.payment_id } });
  assert.equal((await deliver(db2, raw, up)).debited_micro, 20_000_000,
    "the retried delivery is processed, not deduped away");

  // A foreign intent (no spyglass metadata) is ignored, not retried.
  const foreign = event("charge.dispute.created", disputeObject({ id: "dp_foreign", charge: "ch_foreign", payment_intent: "pi_other" }));
  const foreignFetch = async () => Response.json({ id: "pi_other", metadata: {} });
  assert.equal((await deliver(db2, foreign, foreignFetch)).ignored, "foreign_dispute");
});

test("finding 4b: refund before the credit lands nets out when the session settles", async () => {
  const db = fakeDb();
  const { made } = await checkout(db, "card");
  const refund = event("charge.refunded", refundObject(made, 2000));
  assert.equal((await deliver(db, refund)).debited_micro, 20_000_000);
  const paid = event("checkout.session.completed", sessionObject(made));
  assert.equal((await deliver(db, paid)).credited, true);
  assert.equal(balanceMicro(db), 0);
  assert.equal(paymentRow(db, made.payment_id).status, "refunded",
    "the late credit does not resurrect a refunded payment");
});

test("finding 5: livemode must match the secret key mode", async () => {
  const db = fakeDb();
  const { made } = await checkout(db, "card");
  const liveEvent = event("checkout.session.completed", sessionObject(made), { livemode: true });
  await assert.rejects(deliver(db, liveEvent),
    (error) => error.status === 400 && error.code === "livemode_mismatch");
  assert.equal(balanceMicro(db), 0, "a live event under a test key credits nothing");
  const noMode = JSON.stringify({ id: "evt_nomode", type: "checkout.session.completed",
    data: { object: sessionObject(made) } });
  await assert.rejects(deliver(db, noMode), (error) => error.code === "livemode_mismatch");
  // And the mirror: test event under a live key.
  const testEvent = event("checkout.session.completed", sessionObject(made));
  await assert.rejects(
    handleStripeWebhook(envWith(db, { STRIPE_SECRET_KEY: "sk_live_unit" }), testEvent, sign(testEvent)),
    (error) => error.code === "livemode_mismatch");
  assert.equal(balanceMicro(db), 0, "test payments never credit real balance");
  // The matching-mode delivery still works afterwards.
  assert.equal((await deliver(db, testEvent)).credited, true);
  assert.equal(balanceMicro(db), 20_000_000);
});

test("finding 6: reconciliation settles a paid session whose webhook was lost", async () => {
  const db = fakeDb();
  const { made } = await checkout(db, "pix");
  const unpaid = event("checkout.session.completed", sessionObject(made, { payment_status: "unpaid" }));
  await deliver(db, unpaid);
  assert.equal(balanceMicro(db), 0);
  // Age the row past the reconcile threshold; Stripe now says paid.
  db.sqlite.prepare("UPDATE payments SET updated_at = updated_at - 3600").run();
  const sessionId = made.checkout_url.split("/").at(-1);
  const fetchFn = async (url) => {
    assert.match(url, new RegExp(`/v1/checkout/sessions/${sessionId}$`));
    return Response.json(sessionObject(made));
  };
  const result = await reconcilePayments(envWith(db), fetchFn);
  assert.deepEqual([result.checked, result.credited, result.errors], [1, 1, 0]);
  assert.equal(balanceMicro(db), 20_000_000, "the lost webhook's credit lands via reconcile");
  assert.equal(paymentRow(db, made.payment_id).status, "credited");
  const again = await reconcilePayments(envWith(db), fetchFn);
  assert.deepEqual([again.checked, again.credited], [0, 0], "settled payments leave the sweep");
  assert.equal(balanceMicro(db), 20_000_000, "reconcile never credits twice");

  // Expired sessions are marked failed; still-unpaid ones keep waiting;
  // a Stripe outage counts as an error and changes nothing.
  const db2 = fakeDb();
  const expired = await checkout(db2, "pix");
  const waiting = await checkout(db2, "pix");
  db2.sqlite.prepare("UPDATE payments SET updated_at = updated_at - 3600").run();
  const bySession = new Map([
    [expired.made.checkout_url.split("/").at(-1),
      { id: expired.made.checkout_url.split("/").at(-1), status: "expired", payment_status: "unpaid" }],
    [waiting.made.checkout_url.split("/").at(-1),
      sessionObject(waiting.made, { status: "complete", payment_status: "unpaid" })],
  ]);
  const mixed = await reconcilePayments(envWith(db2),
    async (url) => Response.json(bySession.get(url.split("/").at(-1))));
  assert.deepEqual([mixed.checked, mixed.failed, mixed.waiting, mixed.credited], [2, 1, 1, 0]);
  assert.equal(paymentRow(db2, expired.made.payment_id).status, "failed");
  const down = await reconcilePayments(envWith(db2),
    async () => Response.json({ error: { type: "api_error" } }, { status: 500 }));
  assert.deepEqual([down.checked, down.errors], [1, 1]);
  assert.equal(balanceMicro(db2), 0);
  // No secret key: the sweep is a no-op.
  assert.equal((await reconcilePayments({ DB: db2 })).skipped, true);
});

// --- Review findings 7-9 + nits (PR #142): checkout abuse/misconfig
// guards, pinned Stripe API version, strict request shape. ---

test("finding 7: checkout is capped at 10 sessions per account per hour", async () => {
  const db = fakeDb();
  const stripe = fakeStripe();
  for (let i = 0; i < 10; i++)
    await createCheckout(envWith(db), me, { payment_method: "card" }, stripe.fetchFn);
  await assert.rejects(
    createCheckout(envWith(db), me, { payment_method: "card" }, stripe.fetchFn),
    (error) => error.status === 429 && error.code === "rate_limited"
      && error.detail?.retry_after_seconds >= 1
      && error.detail?.headers?.["retry-after"] === String(error.detail.retry_after_seconds));
  assert.equal(stripe.calls.length, 10, "the refused checkout never reaches Stripe");
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM payments").get().n, 10,
    "the refused checkout leaves no payment row");
  // The window slides: rows older than an hour no longer count.
  db.sqlite.prepare("UPDATE payments SET created_at = created_at - 3601").run();
  await createCheckout(envWith(db), me, { payment_method: "card" }, stripe.fetchFn);
  assert.equal(stripe.calls.length, 11);
});

test("finding 7: a bad return URL is refused before any payment row exists", async () => {
  const db = fakeDb();
  const stripe = fakeStripe();
  for (const extra of [
    { BILLING_SUCCESS_URL: "http://evil.example/ok" },
    { BILLING_CANCEL_URL: "not a url" },
  ]) {
    await assert.rejects(
      createCheckout(envWith(db, extra), me, { payment_method: "pix" }, stripe.fetchFn),
      (error) => error.status === 503 && error.code === "billing_not_configured");
  }
  assert.equal(stripe.calls.length, 0);
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM payments").get().n, 0,
    "no orphan pending row for a misconfigured return URL");
});

test("finding 7: if recording the session id fails, the row is marked checkout_failed", async () => {
  const db = fakeDb();
  const failingDb = {
    ...db,
    prepare: (sql) => sql.startsWith("UPDATE payments SET stripe_session_id")
      ? { bind: () => ({ run: async () => { throw new Error("d1 down"); } }) }
      : db.prepare(sql),
  };
  await assert.rejects(
    createCheckout(envWith(failingDb), me, { payment_method: "card" }, fakeStripe().fetchFn),
    (error) => error.status === 502 && error.code === "stripe_unavailable");
  const row = db.sqlite.prepare("SELECT status, stripe_session_id FROM payments").get();
  assert.deepEqual([row.status, row.stripe_session_id], ["checkout_failed", null],
    "never a silent pending orphan after Stripe minted a session");
});

test("finding 7: STRIPE_API_BASE_URL only ever points at loopback", async () => {
  const db = fakeDb();
  const stripe = fakeStripe();
  for (const base of ["https://evil.example", "https://api.stripe.com",
    "http://127.0.0.1.evil.example", "http://user@127.0.0.1:8789", "not a url"]) {
    await assert.rejects(
      createCheckout(envWith(db, { STRIPE_API_BASE_URL: base }), me,
        { payment_method: "card" }, stripe.fetchFn),
      (error) => error.status === 503 && error.code === "billing_not_configured", base);
  }
  assert.equal(stripe.calls.length, 0, "the secret key is never sent to a non-loopback override");
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM payments").get().n, 0);
  const made = await createCheckout(
    envWith(db, { STRIPE_API_BASE_URL: "http://127.0.0.1:8789" }), me,
    { payment_method: "card" }, stripe.fetchFn);
  assert.ok(made.checkout_url);
  assert.match(stripe.calls[0].url, /^http:\/\/127\.0\.0\.1:8789\/v1\/checkout\/sessions$/);
});

test("a plaintext loopback override never carries a live key", async () => {
  const db = fakeDb();
  const stripe = fakeStripe();
  // http loopback is the fake-Stripe seam and only ever carries a
  // test-mode key: a live (or unrecognised) key over plaintext is a
  // misconfiguration, refused before any payment row or request.
  for (const key of ["sk_live_unit", "rk_live_unit", "not_a_stripe_key"]) {
    await assert.rejects(
      createCheckout(envWith(db, {
        STRIPE_SECRET_KEY: key, STRIPE_API_BASE_URL: "http://127.0.0.1:8789",
      }), me, { payment_method: "card" }, stripe.fetchFn),
      (error) => error.status === 503 && error.code === "billing_not_configured", key);
  }
  assert.equal(stripe.calls.length, 0, "the live key is never sent over http");
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM payments").get().n, 0);
  // A restricted test key is still a test key: the seam keeps working.
  const made = await createCheckout(
    envWith(db, { STRIPE_SECRET_KEY: "rk_test_unit", STRIPE_API_BASE_URL: "http://[::1]:8789" }),
    me, { payment_method: "card" }, stripe.fetchFn);
  assert.ok(made.checkout_url);
});

test("finding 9: every Stripe request pins the API version header", async () => {
  const db = fakeDb();
  const { stripe } = await checkout(db, "card");
  assert.equal(stripe.calls[0].init.headers["stripe-version"], "2026-11-18.endive");
  // Lookups (webhook resolution / reconcile) pin the same version.
  const lookups = [];
  const fetchFn = async (url, init) => {
    lookups.push({ url, init });
    return Response.json({ id: "pi_test_1", metadata: {} });
  };
  const dispute = event("charge.dispute.created", disputeObject({ payment_intent: "pi_test_1" }));
  db.sqlite.prepare("UPDATE payments SET stripe_payment_intent_id = NULL").run();
  await deliver(db, dispute, fetchFn);
  assert.equal(lookups[0].init.headers["stripe-version"], "2026-11-18.endive");
});

test("nit: checkout rejects fields outside the published schema", async () => {
  const db = fakeDb();
  const stripe = fakeStripe();
  await assert.rejects(
    createCheckout(envWith(db), me, { payment_method: "pix", amount_minor: 1 }, stripe.fetchFn),
    (error) => error.status === 400 && error.code === "bad_billing_method");
  assert.equal(stripe.calls.length, 0);
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM payments").get().n, 0);
});

test("nit: replaying an old partial refund cannot downgrade a refunded payment", async () => {
  const db = fakeDb();
  const made = await paidCard(db);
  const half = event("charge.refunded", refundObject(made, 1000));
  assert.equal((await deliver(db, half)).debited_micro, 10_000_000);
  assert.equal(paymentRow(db, made.payment_id).status, "partially_refunded");
  const full = event("charge.refunded", refundObject(made, 2000));
  assert.equal((await deliver(db, full)).debited_micro, 10_000_000);
  assert.equal(paymentRow(db, made.payment_id).status, "refunded");
  // Same delivery again, and the same partial step under a new event id.
  assert.equal((await deliver(db, half)).debited_micro, 0);
  const halfNewId = event("charge.refunded", refundObject(made, 1000));
  assert.equal((await deliver(db, halfNewId)).debited_micro, 0);
  assert.equal(paymentRow(db, made.payment_id).status, "refunded",
    "status only advances; an old partial replay never downgrades it");
  assert.equal(balanceMicro(db), 0);
});
