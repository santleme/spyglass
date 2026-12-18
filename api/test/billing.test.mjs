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
const { createCheckout, handleStripeWebhook, verifyStripeSignature, BillingFail } =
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
  return {
    sqlite,
    prepare: (sql) => statement(sql),
    batch: async (statements) => {
      sqlite.exec("BEGIN");
      try {
        const results = [];
        for (const entry of statements) results.push(await entry.run());
        sqlite.exec("COMMIT");
        return results;
      } catch (error) { sqlite.exec("ROLLBACK"); throw error; }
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
const event = (type, object) => JSON.stringify({ id: `evt_${Math.random()}`, type, data: { object } });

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
  const dispute = { id: "dp_test_1", charge: "ch_test_1", payment_intent: "pi_test_1",
    metadata: { spyglass_payment_id: made.payment_id } };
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
