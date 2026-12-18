/** `spyglass topup --pix|--card` against a fake API: the command mints a
 *  hosted checkout URL and nothing more. No real Stripe, no real network —
 *  the fake records what was sent so the wire contract is asserted, and the
 *  not-yet-enabled deployment (503 billing_not_configured) is a first-class
 *  answer an agent must be able to act on, not a crash. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
let server, api;
const seen = [];

const checkout = (method) => ({
  payment_id: "pay_test123",
  checkout_url: `https://checkout.stripe.com/c/pay/cs_test_${method}`,
  package_id: "balance_20usd",
  payment_method: method,
  amount_minor: method === "pix" ? 9900 : 2000,
  currency: method === "pix" ? "brl" : "usd",
  credit_micro: 20_000_000,
  credit_usd: 20,
  note: "Balance is credited when the payment confirms, not when this checkout opens. Pix confirms asynchronously.",
});

function handler(req, res) {
  const reply = (status, body) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  let raw = "";
  req.on("data", (chunk) => { raw += chunk; });
  req.on("end", () => {
    seen.push({ method: req.method, url: req.url, authorization: req.headers.authorization, body: raw ? JSON.parse(raw) : null });
    if (req.headers.authorization !== "Bearer test-token")
      return reply(401, { error: { code: "not_authenticated", message: "bad token" } });
    if (req.url !== "/v1/billing/checkout" || req.method !== "POST")
      return reply(404, { error: { code: "not_found", message: "missing" } });
    const method = seen.at(-1).body?.payment_method;
    if (method === "pix" || method === "card") return reply(200, checkout(method));
    return reply(400, { error: { code: "bad_input", message: "payment_method must be pix or card" } });
  });
}

before(async () => {
  server = createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  api = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

function run(args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(root, "dist/index.js"), ...args], {
      cwd: root, env: { ...process.env, SPYGLASS_API: api, SPYGLASS_TOKEN: "test-token", ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", (c) => { stdout += c; });
    child.stderr.setEncoding("utf8").on("data", (c) => { stderr += c; });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("topup --pix mints a Pix checkout and prints it as JSON for agents", async () => {
  seen.length = 0;
  const result = await run(["topup", "--pix"]);
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const data = JSON.parse(result.stdout);
  assert.deepEqual(data, checkout("pix"));
  assert.equal(seen.length, 1);
  assert.equal(seen[0].method, "POST");
  assert.equal(seen[0].url, "/v1/billing/checkout");
  assert.equal(seen[0].authorization, "Bearer test-token");
  assert.deepEqual(seen[0].body, { payment_method: "pix" });
});

test("topup --card mints a card checkout; human text names price, credit and URL", async () => {
  const card = await run(["topup", "--card"]);
  assert.equal(card.code, 0, card.stdout + card.stderr);
  assert.deepEqual(JSON.parse(card.stdout), checkout("card"));

  const human = await run(["--no-json", "topup", "--pix"]);
  assert.equal(human.code, 0, human.stdout + human.stderr);
  assert.match(human.stdout, /Top up \$20\.00 of balance for R\$99\.00 \(Pix\)\./);
  assert.ok(human.stdout.split("\n").includes("https://checkout.stripe.com/c/pay/cs_test_pix"),
    "the checkout URL stands alone on its own line, copyable as-is");
  assert.match(human.stdout, /Nothing is credited yet/);
  assert.match(human.stdout, /Pix confirms asynchronously/);
  assert.match(human.stdout, /spyglass balance/);
});

test("the payment method is never a default: neither flag, or both, is usage", async () => {
  seen.length = 0;
  for (const args of [["topup"], ["topup", "--pix", "--card"]]) {
    const result = await run(args);
    assert.equal(result.code, 2, args.join(" "));
    const detail = JSON.parse(result.stdout);
    assert.equal(detail.error.code, "bad_input");
    assert.match(detail.error.message, /--pix.*--card/);
  }
  assert.equal(seen.length, 0, "a usage error never reaches the API");
});

test("503 billing_not_configured is honest: not enabled yet, no charge, next step", async () => {
  // The fake keys the 503 off a header the CLI never sends, so drive it
  // through a second fake that always answers billing_not_configured.
  const off = createServer((req, res) => res.writeHead(503, { "content-type": "application/json" })
    .end(JSON.stringify({ error: { code: "billing_not_configured", message: "Payments are not configured yet. No charge was made." } })));
  await new Promise((resolve) => off.listen(0, "127.0.0.1", resolve));
  try {
    const result = await run(["--api", `http://127.0.0.1:${off.address().port}`, "topup", "--pix"]);
    assert.equal(result.code, 1);
    const detail = JSON.parse(result.stdout);
    assert.equal(detail.error.code, "billing_not_configured");
    assert.match(detail.error.message, /No charge was made/);
    assert.match(detail.error.hint, /not enabled/);
    assert.match(detail.error.hint, /do not retry/);
    assert.equal(detail.error.next, "spyglass balance");
    const human = await run(["--no-json", "--api", `http://127.0.0.1:${off.address().port}`, "topup", "--card"]);
    assert.equal(human.code, 1);
    assert.match(human.stderr, /error: Payments are not configured yet/);
    assert.match(human.stderr, /Next: spyglass balance/);
  } finally {
    off.close();
  }
});

test("auth and network failures keep the standard CLI error contract", async () => {
  const auth = await run(["topup", "--card"], { SPYGLASS_TOKEN: "wrong" });
  assert.equal(auth.code, 3);
  const authDetail = JSON.parse(auth.stdout);
  assert.equal(authDetail.error.code, "not_authenticated");
  assert.match(authDetail.error.next, /spyglass join/);

  const down = await run(["--api", "http://127.0.0.1:59999", "topup", "--pix"]);
  assert.equal(down.code, 1);
  const downDetail = JSON.parse(down.stdout);
  assert.equal(downDetail.error.code, "network");
  assert.match(downDetail.error.message, /ECONNREFUSED/);
  assert.equal(downDetail.error.next, "spyglass doctor");
});

test("a checkout URL off checkout.stripe.com is refused, never printed", async () => {
  // https alone is not enough: the payer must land on Stripe's hosted
  // checkout, not on whatever host a bad API reply names.
  const evil = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      const method = JSON.parse(raw).payment_method;
      const url = method === "pix"
        ? "https://evil.example/c/pay/cs_test_pix"
        : "https://checkout.stripe.com.evil.example/c/pay/cs_test_card";
      res.writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ ...checkout(method), checkout_url: url }));
    });
  });
  await new Promise((resolve) => evil.listen(0, "127.0.0.1", resolve));
  try {
    for (const flag of ["--pix", "--card"]) {
      const result = await run(["--api", `http://127.0.0.1:${evil.address().port}`, "topup", flag]);
      assert.equal(result.code, 1, flag);
      const detail = JSON.parse(result.stdout);
      assert.equal(detail.error.code, "stripe_unavailable");
      assert.ok(!result.stdout.includes("evil.example"),
        "the hostile URL never reaches the payer");
    }
  } finally {
    evil.close();
  }
});
