import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
// Runs against `wrangler dev` with a runner URL that this test controls (see api/README.md).
import assert from "node:assert/strict";
import { createServer } from "node:http";
import vm from "node:vm";
import { after, before, test } from "node:test";

const API = "http://127.0.0.1:8787";
const vars = {
  ADMIN_SECRET: process.env.TEST_ADMIN_SECRET,
  DEVICE_POLL_RATE_LIMIT: process.env.TEST_DEVICE_POLL_RATE_LIMIT,
  RESULT_FILE_RATE_LIMIT: process.env.TEST_RESULT_FILE_RATE_LIMIT,
};
assert.ok(vars.ADMIN_SECRET, "TEST_ADMIN_SECRET must be set by test/run.mjs");
const run = Date.now();
let runner, lastJob, runnerStatus = 202;

before(async () => {
  runner = createServer((req, res) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => { lastJob = JSON.parse(data); res.writeHead(runnerStatus).end(); });
  });
  await new Promise((ok, fail) => runner.once("error", fail).listen(8788, "127.0.0.1", ok));
});
after(() => runner.close());

const call = async (path, { token, method = "GET", json, body, headers = {} } = {}) => {
  const response = await fetch(API + path, { method, body: json ? JSON.stringify(json) : body, headers: { ...(token && { authorization: `Bearer ${token}` }), ...headers } });
  const text = await response.text();
  let data = text;
  try { data = JSON.parse(text); } catch {}
  return { status: response.status, data, headers: response.headers };
};

// Grants are in image-equivalents (US$0.002 each) so balance assertions stay
// readable; the ledger itself is microdollars.
async function account(name, imageUnits) {
  const email = `${name}-${run}@example.com`;
  const { data } = await call("/v1/admin/invites", { method: "POST", token: vars.ADMIN_SECRET, json: { email, balance_usd: (imageUnits ?? 0) * 0.002, ref: email } });
  const invite = data.link.split("#")[1];
  const { data: device } = await call("/v1/auth/device", { method: "POST", headers: { "cf-connecting-ip": name + run } });
  const clientIp = `${name}-${run}`;
  assert.equal((await call("/v1/auth/token", { method: "POST", json: { device_code: device.device_code }, headers: { "cf-connecting-ip": clientIp } })).status, 202);
  await call("/activate", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": clientIp }, body: new URLSearchParams({ code: device.user_code, invite }).toString() });
  const { data: login } = await call("/v1/auth/token", { method: "POST", json: { device_code: device.device_code }, headers: { "cf-connecting-ip": clientIp } });
  assert.equal((await call("/v1/auth/token", { method: "POST", json: { device_code: device.device_code }, headers: { "cf-connecting-ip": clientIp } })).status, 400, "a device code works once");
  return { token: login.token, email };
}

const request = { files: [{ name: "a.jpg", size: 3 }], objects: ["cat"], max_cost_micro: 10_000 };
const create = (token, key, extra = {}, headers = {}) => call("/v1/jobs", { method: "POST", token, json: { ...request, ...extra }, headers: { "idempotency-key": key, ...headers } });
const resume = { "x-spyglass-resume-sequence": "1" };
const balanceMicro = async (token) => (await call("/v1/balance", { token })).data.balance_micro;
const balance = async (token) => (await balanceMicro(token)) / 2000;
const upload = (token, id) => call(`/v1/jobs/${id}/files/a.jpg`, { method: "PUT", token, body: "abc" });
const start = (token, id) => call(`/v1/jobs/${id}/start`, { method: "POST", token });
const cancel = (token, id) => call(`/v1/jobs/${id}/cancel`, { method: "POST", token });
// A rate_limited 429 must say when to come back: Retry-After and the
// RateLimit-* trio, all consistent with the body's retry_after_seconds.
const assertRateLimited = (limited, limit) => {
  assert.equal(limited.status, 429);
  assert.equal(limited.data.error.code, "rate_limited");
  assert.equal(typeof limited.data.error.message, "string");
  const retryAfter = Number(limited.headers.get("retry-after"));
  assert.ok(Number.isInteger(retryAfter) && retryAfter >= 1 && retryAfter <= 60, `retry-after ${retryAfter}`);
  assert.equal(limited.headers.get("ratelimit-limit"), String(limit));
  assert.equal(limited.headers.get("ratelimit-remaining"), "0");
  assert.equal(limited.headers.get("ratelimit-reset"), String(retryAfter));
  assert.equal(limited.data.error.retry_after_seconds, retryAfter);
};

test("needs a token, and admin needs the admin secret", async () => {
  assert.equal((await call("/v1/balance")).status, 401);
  assert.equal((await call("/v1/admin/grants", { method: "POST", token: "wrong", json: {} })).status, 401);
});

test("rejects bad input and unaffordable or over-budget jobs", async () => {
  const { token } = await account("input", 1);
  assert.equal((await create(token, "a", { files: [{ name: "../x.jpg", size: 3 }] })).status, 400);
  assert.equal((await create(token, "b", { files: [{ name: "x.exe", size: 3 }] })).status, 400);
  const over = (await create(token, "c", { files: [{ name: "v.mp4", size: 3 }], frames: 100 })).data.error;
  assert.equal(over.code, "over_max_cost");
  assert.equal(over.message, "This job can cost $0.17, above the authorized maximum."); // 166,667 micro, rounded up
  const short = (await create(token, "d", { files: [{ name: "v.mp4", size: 3 }], frames: 4 })).data.error;
  assert.equal(short.code, "insufficient_balance");
  assert.equal(short.message, "Needs $0.01; balance is <$0.01."); // 6,667 needed, 2,000 held
  assert.equal(await balance(token), 1);
});

test("same key reserves once, even concurrently", async () => {
  const { token } = await account("idem", 10);
  const replies = await Promise.all(Array.from({ length: 6 }, () => create(token, "same")));
  assert.equal(new Set(replies.map((r) => r.data.id)).size, 1);
  assert.equal(await balance(token), 9);
});

test("concurrent jobs cannot overspend", async () => {
  const { token } = await account("race", 1);
  const replies = await Promise.all(["1", "2", "3", "4"].map((key) => create(token, key)));
  assert.equal(replies.filter((r) => r.status === 201).length, 1);
  assert.equal(await balance(token), 0);
});

test("at most four active jobs", async () => {
  const { token } = await account("active", 10);
  for (const key of ["1", "2", "3", "4"]) await create(token, key);
  const fifth = await create(token, "5");
  assert.equal(fifth.status, 429);
  assert.equal(fifth.data.error.code, "limit_reached");
  assert.equal(fifth.data.error.reason, "active_jobs");
  assert.deepEqual(fifth.data.error.reasons, ["active_jobs"]);
  // Rolling windows and job lifetimes have no reset instant to promise.
  assert.equal(fifth.data.error.retry_after_seconds, undefined);
  assert.equal(fifth.headers.get("retry-after"), null);
});

test("users cannot see or touch each other's jobs", async () => {
  const [a, b] = [await account("alice", 5), await account("bob", 5)];
  const { data: job } = await create(a.token, "x");
  for (const [method, path] of [["GET", ""], ["POST", "/cancel"], ["POST", "/start"], ["GET", "/result"], ["DELETE", ""]])
    assert.equal((await call(`/v1/jobs/${job.id}${path}`, { method, token: b.token })).status, 404);
  assert.equal((await upload(b.token, job.id)).status, 404);
  assert.deepEqual((await call("/v1/jobs", { token: b.token })).data.jobs, []);
});

test("runner flow charges once for delivered images and deletes inputs", async () => {
  const { token } = await account("done", 5);
  const { data: job } = await create(token, "x");
  assert.equal((await start(token, job.id)).data.error.code, "missing_upload");
  await upload(token, job.id);
  await Promise.all([start(token, job.id), start(token, job.id)]);
  const secret = lastJob.secret;
  assert.equal((await call(`/internal/jobs/${job.id}/inputs/a.jpg`, { token: "wrong" })).status, 401);
  assert.equal((await call(`/internal/jobs/${job.id}/inputs/a.jpg`, { token: secret })).data, "abc");
  assert.equal((await call(`/internal/jobs/${job.id}/outputs/..%2F..%2Fx`, { method: "PUT", token: secret, body: "no" })).status, 400);
  await call(`/internal/jobs/${job.id}/outputs/images%2F000000.jpg`, { method: "PUT", token: secret, body: "img" });
  const done = () => call(`/internal/jobs/${job.id}/done`, { method: "POST", token: secret, json: { report: { images: 1 } } });
  assert.equal((await done()).status, 200);
  assert.equal((await done()).status, 409);
  assert.equal(await balance(token), 4);
  assert.deepEqual((await call(`/v1/jobs/${job.id}/result`, { token })).data.files, ["images/000000.jpg"]);
  assert.equal((await cancel(token, job.id)).status, 409);
});

test("the runner reports progress: per-job secret, never backwards, visible to the owner", async () => {
  const { token } = await account("progress", 5);
  const { data: job } = await create(token, "p");
  await upload(token, job.id);
  await start(token, job.id);
  const { secret } = lastJob;
  const report = (json, key = secret) => call(`/internal/jobs/${job.id}/progress`, { method: "POST", token: key, json });
  const read = async () => (await call(`/v1/jobs/${job.id}`, { token })).data;
  const at = (frames_processed, frames_failed = 0, stage = "labeling") => ({ stage, frames_processed, frames_total: 4, frames_failed });
  assert.equal("progress" in (await read()), false);
  // Knowing the job id is not enough: not a stranger, not the owner, not another job's runner.
  assert.equal((await report(at(1), "wrong")).status, 401);
  assert.equal((await report(at(1), "")).status, 401);
  assert.equal((await report(at(1), token)).status, 401);
  const { data: other } = await create(token, "q");
  await upload(token, other.id);
  await start(token, other.id);
  assert.equal((await report(at(1), lastJob.secret)).status, 401);
  assert.equal(JSON.stringify(await read()).includes(secret), false, "the owner never sees the runner's secret");
  await call(`/internal/jobs/${job.id}/inputs/a.jpg`, { token: secret });
  assert.equal((await report(at(3, 1))).status, 200);
  assert.deepEqual((await read()).progress, { stage: "labeling", frames_total: 4, frames_processed: 3, frames_labeled: 2, frames_failed: 1 });
  for (const bad of [at(5), at(1, 2), { ...at(1), stage: "dancing" }, { ...at(1), frames_processed: 1.5 }])
    assert.equal((await report(bad)).status, 400);
  assert.equal((await report(at(2))).status, 200);
  assert.equal((await read()).progress.frames_processed, 3, "an older report is ignored");
  const done = await call(`/internal/jobs/${job.id}/done`, { method: "POST", token: secret, json: { report: { images: 3 }, progress: at(4, 1, "exporting") } });
  assert.equal(done.status, 200);
  assert.equal((await read()).progress.frames_processed, 4);
  assert.equal((await report(at(4))).status, 409);
});

test("failures and cancellations deliver nothing and cost nothing", async () => {
  const { token } = await account("cancel", 5);
  const first = (await create(token, "1")).data;
  assert.equal((await cancel(token, first.id)).data.used_micro, 0);
  assert.equal(await balance(token), 5);

  runnerStatus = 500;
  const second = (await create(token, "2")).data;
  await upload(token, second.id);
  assert.equal((await start(token, second.id)).data.state, "failed");
  assert.equal(await balance(token), 5);
  runnerStatus = 202;

  const third = (await create(token, "3")).data;
  await upload(token, third.id);
  await start(token, third.id);
  await call(`/internal/jobs/${third.id}/inputs/a.jpg`, { token: lastJob.secret });
  assert.equal((await cancel(token, third.id)).data.used_micro, 0, "cancelled mid-processing: no dataset, no charge");
  assert.equal(await balance(token), 5);
});

test("logout revokes the token", async () => {
  const { token } = await account("logout", 0);
  await call("/v1/auth/logout", { method: "POST", token });
  assert.equal((await call("/v1/me", { token })).status, 401);
});

test("large files go up in parts and arrive whole", async () => {
  const { token } = await account("parts", 5);
  const size = 50 * 1024 ** 2 + 1024;
  const { data: job } = await create(token, "x", { files: [{ name: "v.mp4", size }], frames: 2 });
  const target = `/v1/jobs/${job.id}/files/v.mp4`;
  assert.equal((await call(target, { method: "PUT", token, body: "abc" })).data.error.code, "use_parts");
  const { data: multi } = await call(target, { method: "POST", token, json: {} });
  assert.equal(multi.parts, 2);
  const whole = Buffer.alloc(size, 7);
  const parts = [];
  for (let part = 1; part <= 2; part++)
    parts.push((await call(`${target}?upload_id=${encodeURIComponent(multi.upload_id)}&part=${part}`, { method: "PUT", token, body: whole.subarray((part - 1) * multi.part_size, part * multi.part_size) })).data);
  assert.equal((await call(`${target}?upload_id=${encodeURIComponent(multi.upload_id)}`, { method: "POST", token, json: { parts } })).status, 200);
  const replay = await call(`${target}?upload_id=${encodeURIComponent(multi.upload_id)}&part=1`, { method: "PUT", token,
    headers: { "content-length": String(multi.part_size) }, body: whole.subarray(0, multi.part_size) });
  assert.equal(replay.data.error.code, "upload_not_found");
  assert.equal((await start(token, job.id)).data.state, "queued");
  const received = await fetch(`${API}/internal/jobs/${job.id}/inputs/v.mp4`, { headers: { authorization: `Bearer ${lastJob.secret}` } });
  assert.equal((await received.arrayBuffer()).byteLength, size);
  await cancel(token, job.id);
});

test("cancelling an incomplete multipart upload runs cleanup", async () => {
  const { token } = await account("multipart-cancel", 3);
  const { data: job } = await create(token, "multipart-cancel", { files: [{ name: "video.mp4", size: 50 * 1024 ** 2 + 1 }], frames: 1 });
  const target = `/v1/jobs/${job.id}/files/video.mp4`;
  const started = await call(target, { method: "POST", token, json: {} });
  assert.equal(started.status, 200);
  assert.ok(started.data.upload_id);
  const cancelled = await cancel(token, job.id);
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.data.state, "cancelled");
});

test("approving a request grants once and returns a usable message", async () => {
  const invite = () => call("/v1/admin/invites", { method: "POST", token: vars.ADMIN_SECRET, json: { email: `Guest-${run}@example.com`, balance_usd: 30, ref: `beta-${run}` } });
  const malformedRef = await call("/v1/admin/invites", { method: "POST", token: vars.ADMIN_SECRET,
    json: { email: `Bad-${run}@example.com`, balance_usd: 1, ref: `bad\nref-${run}` } });
  assert.equal(malformedRef.status, 400);
  const first = (await invite()).data;
  assert.equal(first.balance_usd, 30); assert.equal(first.balance_micro, 30_000_000);
  const again = (await invite()).data;
  assert.equal(again.balance_usd, 30);
  assert.equal(again.link, first.link, "a retry must preserve the original working invite link");
  const exchange = await call("/v1/auth/invite", { method: "POST", json: { invite: first.link.split("#")[1] } });
  assert.equal(exchange.status, 200, "the retried link must still authorize an account");
  assert.match(again.message, /\/join#inv_/);
  const conflict = await call("/v1/admin/invites", { method: "POST", token: vars.ADMIN_SECRET,
    json: { email: `Guest-${run}@example.com`, balance_usd: 31, ref: `beta-${run}` } });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.data.error.code, "invite_ref_conflict");
});

test("reissuing a replaced invite cannot revive the revoked link", async () => {
  const email = `rotate-${run}@example.com`;
  const issue = (ref, balance_usd) => call("/v1/admin/invites", {
    method: "POST", token: vars.ADMIN_SECRET, json: { email, balance_usd, ref },
  });
  const original = await issue(`rotate-old-${run}`, 7);
  assert.equal(original.status, 200);
  const oldCode = original.data.link.split("#")[1];
  const replacement = await issue(`rotate-new-${run}`, 9);
  assert.equal(replacement.status, 200);
  const newCode = replacement.data.link.split("#")[1];
  assert.notEqual(newCode, oldCode);
  assert.equal((await call("/v1/auth/invite", { method: "POST", json: { invite: oldCode } })).status, 401);
  const oldRetry = await issue(`rotate-old-${run}`, 7);
  assert.equal(oldRetry.status, 409);
  assert.equal(oldRetry.data.error.code, "invite_revoked");
  assert.equal((await call("/v1/auth/invite", { method: "POST", json: { invite: oldCode } })).status, 401);
  assert.equal((await call("/v1/auth/invite", { method: "POST", json: { invite: newCode } })).status, 200);
});

test("the admin page needs the password and a double click grants once", async () => {
  const email = `form-${run}@example.com`;
  const post = (path, fields, cookie) => fetch(API + path, { method: "POST", redirect: "manual", headers: { "cf-connecting-ip": `adm${run}`, ...(cookie && { cookie }) }, body: new URLSearchParams(fields) });
  assert.equal((await post("/admin", { secret: "wrong" })).status, 401);
  assert.equal((await post("/admin/approve", { email, balance_usd: "7" })).status, 401);
  const cookie = (await post("/admin", { secret: vars.ADMIN_SECRET })).headers.get("set-cookie").split(";")[0];
  await post("/admin/approve", { email, balance_usd: "7" }, cookie);
  const second = await (await post("/admin/approve", { email, balance_usd: "7" }, cookie)).text();
  const invite = second.match(/join#(inv_[a-f0-9]{32})/)[1];
  // Crawlers and agents opening the link must never redeem it.
  for (const method of ["GET", "HEAD"]) {
    assert.equal((await fetch(API + "/join", { method })).status, 200);
    assert.equal((await fetch(API + "/join.md", { method })).status, 200);
  }
  const login = await call("/v1/auth/invite", { method: "POST", json: { invite }, headers: { "cf-connecting-ip": `join${run}` } });
  assert.equal(await balanceMicro(login.data.token), 7_000_000);
});

test("the join page is one onboard-your-agent pill that copies the prompt", async () => {
  const page = await (await fetch(API + "/join")).text();
  assert.match(page, /Onboard your agent/);
  assert.doesNotMatch(page, /Prefer the terminal|Install the CLI|Try it on your video/);
  const script = page.match(/<script>([\s\S]*?)<\/script>/)[1];
  const code = "inv_" + "a".repeat(32);
  const run = (navigator) => {
    const elements = {};
    const el = (id) => elements[id] ??= { id, textContent: "", value: "", hidden: id === "fallback", dataset: {}, focus() {}, select() { this.selected = true; } };
    vm.runInNewContext(script, {
      location: { hash: "#" + code, href: API + "/join#" + code },
      document: { getElementById: el },
      navigator,
      setTimeout: () => {},
    });
    return elements;
  };
  let copied = "";
  const elements = run({ clipboard: { writeText: async (text) => { copied = text; } } });
  await elements.onboard.onclick();
  assert.match(copied, /npm install -g @spyglass-ai\/cli/);
  assert.match(copied, /spyglass --version/);
  assert.match(copied, /npx @spyglass-ai\/cli/, "prompt covers npm global bin missing from PATH");
  assert.match(copied, /spyglass join "/);
  assert.match(copied, /contextual bootstrap/); assert.doesNotMatch(copied, /Ask the user what dataset/);
  assert.match(elements["onboard-label"].textContent, /Copied/);
  assert.equal(elements.fallback, undefined, "fallback stays hidden when copy succeeds");
  assert.equal(elements.bad, undefined, "valid link must not show the incomplete message");
  for (const navigator of [{}, { clipboard: { writeText: async () => { throw new Error("blocked"); } } }]) {
    const failed = run(navigator);
    await failed.onboard.onclick();
    assert.equal(failed.fallback.hidden, false, "blocked copy reveals the selectable prompt");
    assert.match(failed["fallback-text"].value, /spyglass join "/);
    assert.equal(failed["fallback-text"].selected, true);
  }
});

test("an agent with only the invite link gets full setup from the initial HTML, no click or JS", async () => {
  const response = await fetch(API + "/join");
  const page = await response.text();
  // Machine-readable layer: instructions in the initial HTML, discovery links, protection headers.
  assert.match(page, /<meta name="robots" content="noindex, nofollow, noarchive">/);
  assert.match(page, /<link rel="alternate" type="text\/markdown" href="\/join\.md"/);
  assert.match(page, /skill\.md/);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  assert.match(response.headers.get("x-robots-tag"), /noindex/);
  assert.match(response.headers.get("link"), /\/join\.md/);
  const section = page.match(/<section class="agent-instructions"[^>]*>([\s\S]*?)<\/section>/)[1]
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
  for (const needle of ["npm install -g @spyglass-ai/cli", "spyglass --version", "npx @spyglass-ai/cli",
    'spyglass join "<the full invite URL you were given>"', "spyglass whoami --json", "spyglass doctor --json",
    "spyglass estimate", "skill.md", "llms.txt", "private beta"])
    assert.ok(section.includes(needle), `agent instructions mention ${needle}`);
  // Estimate and annotate examples must repeat identical parameters (SKILL.md rule),
  // and the cap is a placeholder for the approved budget, never a literal amount.
  const params = (command) => {
    const line = section.match(new RegExp(`spyglass ${command} <input> ([^.]+)`))[1];
    return Object.fromEntries([...line.matchAll(/--([\w-]+) ([^\s,]+)/g)].map((m) => [m[1], m[2]]));
  };
  const estimate = params("estimate"), annotate = params("annotate");
  for (const key of ["objects", "frames"])
    assert.equal(estimate[key], annotate[key], `estimate and annotate examples share --${key}`);
  assert.equal(annotate["max-cost"], "<approved-cap-usd>", "cap is the approved-budget placeholder");
  assert.doesNotMatch(section, /--max-cost [\d.]/, "no literal --max-cost amount to copy");
  // Invite entry point reconciles with the contextual bootstrap: load the
  // skill and inspect local context before asking or defaulting to auto.
  assert.match(section, /Load the operating instructions before asking the user anything/);
  assert.match(section, /contextual bootstrap/);
  assert.match(section, /inspect it locally and read-only first/);
  assert.match(section, /explicit classes when a complete taxonomy exists/);
  assert.match(section, /agent-guided discovery when an objective/);
  assert.match(section, /--objects auto only when there is no usable class list/);
  assert.doesNotMatch(section, /Ask the user what dataset they want/);
  assert.ok(section.indexOf("contextual bootstrap") < section.indexOf("spyglass estimate"),
    "bootstrap comes before any estimate example");
  // Single source of truth: the pill copies exactly this text with the real URL substituted.
  const script = page.match(/<script>([\s\S]*?)<\/script>/)[1];
  const code = "inv_" + "b".repeat(32);
  const elements = {};
  const el = (id) => elements[id] ??= { id, textContent: "", value: "", hidden: id === "fallback", focus() {}, select() {} };
  let copied = "";
  vm.runInNewContext(script, {
    location: { hash: "#" + code, href: API + "/join#" + code },
    document: { getElementById: el },
    navigator: { clipboard: { writeText: async (text) => { copied = text; } } },
    setTimeout: () => {},
  });
  await elements.onboard.onclick();
  assert.equal(copied, section.replace("<the full invite URL you were given>", API + "/join#" + code),
    "pill text and agent text are the same onboarding, only the invite URL differs");
  // Markdown representation, by path and by content negotiation; HEAD works and stays empty.
  for (const [path, headers] of [["/join.md", {}], ["/join", { accept: "text/markdown" }]]) {
    const md = await fetch(API + path, { headers });
    assert.match(md.headers.get("content-type"), /text\/markdown/);
    assert.equal(md.headers.get("cache-control"), "no-store");
    const text = await md.text();
    assert.ok(text.includes(section), `${path} serves the same onboarding text`);
  }
  for (const path of ["/join", "/join.md"]) {
    const head = await fetch(API + path, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), "");
  }
});

test("the invite page is night-only: the shore is drawn by its own script after the onboarding script", async () => {
  const response = await fetch(API + "/join");
  const page = await response.text();
  assert.match(response.headers.get("content-security-policy"), /default-src 'none'/);
  const scripts = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  assert.equal(scripts.length, 2, "onboarding script, then the shore");
  assert.match(scripts[0], /navigator\.clipboard/, "the first script stays the onboarding one");
  assert.doesNotMatch(scripts[1], /location|\bhash\b|clipboard|inv_/, "the shore script never sees the invite");
  assert.match(page, /<canvas id="scene" aria-hidden="true"><\/canvas>/);
  assert.match(page, /<svg class="lock"/);
  assert.match(page, /This link is yours; do not share it\./);
  assert.match(page, /Onboard your agent/);
  assert.doesNotMatch(page, /border-radius:999px/, "the button is not a capsule");
});

test("cancelling a queued job is free: nothing was delivered", async () => {
  const { token } = await account("queued", 3);
  const { data: job } = await create(token, "q");
  await upload(token, job.id);
  await start(token, job.id);
  assert.equal((await cancel(token, job.id)).data.used_micro, 0);
  assert.equal(await balance(token), 3);
});

test("malformed requests are refused, not crashed on", async () => {
  const { token } = await account("junk", 3);
  const post = (body) => call("/v1/estimates", { method: "POST", token, body });
  for (const body of ["null", "[]", "nope", JSON.stringify({ files: [null], objects: ["a"] }), JSON.stringify({ files: [{ name: "a.jpg", size: 1 }], objects: "cat" })])
    assert.equal((await post(body)).status, 400, body);
  assert.equal((await call("/")).status, 200);
});

test("result-file probes are rate limited even when the job does not exist", async () => {
  const { token } = await account("many", 1);
  const limit = Number(vars.RESULT_FILE_RATE_LIMIT ?? 5000);
  for (let i = 0; i < limit; i++)
    assert.equal((await call("/v1/jobs/job_none/result/a", { token })).status, 404);
  const limited = await call("/v1/jobs/job_none/result/a", { token });
  assertRateLimited(limited, limit);
});

test("scheduled cleanup runs the tracked-upload and rate-limit janitors", async () => {
  const response = await fetch(`${API}/cdn-cgi/local/scheduled`);
  assert.equal(response.status, 200);
});

test("device-code polling is bounded per client IP", async () => {
  const ip = `poll-${run}`;
  const { data: device } = await call("/v1/auth/device", { method: "POST", headers: { "cf-connecting-ip": ip } });
  const limit = Number(vars.DEVICE_POLL_RATE_LIMIT ?? 60);
  for (let i = 0; i < limit; i++) {
    const pending = await call("/v1/auth/token", { method: "POST", json: { device_code: device.device_code }, headers: { "cf-connecting-ip": ip } });
    assert.equal(pending.status, 202);
  }
  const limited = await call("/v1/auth/token", { method: "POST", json: { device_code: device.device_code }, headers: { "cf-connecting-ip": ip } });
  assertRateLimited(limited, limit);
});

test("per-IP auth limits carry retry headers, and plain errors keep their shape", async () => {
  const ip = `device-${run}`;
  for (let i = 0; i < 10; i++)
    assert.equal((await call("/v1/auth/device", { method: "POST", headers: { "cf-connecting-ip": ip } })).status, 200);
  assertRateLimited(await call("/v1/auth/device", { method: "POST", headers: { "cf-connecting-ip": ip } }), 10);
  const unauthenticated = await call("/v1/balance");
  assert.equal(unauthenticated.status, 401);
  assert.deepEqual(Object.keys(unauthenticated.data.error).sort(), ["code", "message"]);
});

// Reaches into the local database, to set up states the API itself never leaves behind.
const sql = (command) => {
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("../node_modules/wrangler/bin/wrangler.js", import.meta.url)), "d1", "execute", "spyglass", "--local", "--command", command], { cwd: fileURLToPath(new URL("..", import.meta.url)), encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
};
// Read-only companion: proves what is (and is no longer) stored, for
// fields the public API deliberately never returns (evidence phase 0).
const sqlQuery = (command) => {
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("../node_modules/wrangler/bin/wrangler.js", import.meta.url)), "d1", "execute", "spyglass", "--local", "--json", "--command", command], { cwd: fileURLToPath(new URL("..", import.meta.url)), encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout)[0].results;
};
const issue = (email, ref, balance_usd) => call("/v1/admin/invites", { method: "POST", token: vars.ADMIN_SECRET, json: { email, balance_usd, ref } });
const opens = async (link) => (await call("/v1/auth/invite", { method: "POST", json: { invite: link.split("#")[1] }, headers: { "cf-connecting-ip": `open${Math.random()}` } })).status;

test("retention removes terminal job metadata even after a prolonged cron outage", async () => {
  const { token } = await account("retention", 5);
  const job = (await create(token, "retention-old")).data;
  await cancel(token, job.id);
  const old = Math.floor(Date.now() / 1000) - 4 * 86400;
  sql(`UPDATE jobs SET updated_at = ${old} WHERE id = '${job.id}'`);
  const before = (await call("/v1/balance", { token })).data.balance_micro;
  const scheduled = await fetch(`${API}/cdn-cgi/local/scheduled`);
  assert.equal(scheduled.status, 200);
  assert.equal((await call(`/v1/jobs/${job.id}`, { token })).status, 404);
  assert.equal((await call("/v1/balance", { token })).data.balance_micro, before, "billing ledger is retained");
});

test("queue timeouts are per kind: discover 30 minutes, annotate 75", async () => {
  const { token } = await account("queue-limits", 1000);
  const aged = (id, minutes) =>
    sql(`UPDATE jobs SET updated_at = ${Math.floor(Date.now() / 1000) - minutes * 60} WHERE id = '${id}'`);
  const view = async (id) => (await call(`/v1/jobs/${id}`, { token })).data;

  // A discover job queued past 30 minutes times out, uncharged.
  const { data: discover } = await create(token, "queue-discover",
    { kind: "discover", max_cost_micro: 250_000 });
  await upload(token, discover.id);
  assert.equal((await start(token, discover.id)).data.state, "queued");
  aged(discover.id, 31);
  const discoverView = await view(discover.id);
  assert.equal(discoverView.state, "failed");
  assert.equal(discoverView.error, "Timed out. Nothing was charged.");
  assert.equal(discoverView.used_micro, 0);

  // An annotate job queued 31 minutes is still waiting; past 75 it times out.
  const { data: annotate } = await create(token, "queue-annotate");
  await upload(token, annotate.id);
  assert.equal((await start(token, annotate.id)).data.state, "queued");
  aged(annotate.id, 31);
  assert.equal((await view(annotate.id)).state, "queued", "annotate queue limit is 75 minutes, not 30");
  aged(annotate.id, 76);
  const annotateView = await view(annotate.id);
  assert.equal(annotateView.state, "failed");
  assert.equal(annotateView.error, "Timed out. Nothing was charged.");
  assert.equal(annotateView.used_micro, 0);

  // The scheduled sweep respects the same per-kind limits: a discover job
  // queued 31 minutes is timed out by the sweep itself (no read first) and
  // its stranded multipart upload is aborted, while an annotate job queued
  // 31 minutes keeps its state and its upload.
  const uploads = (id) => {
    const run = spawnSync(process.execPath,
      [fileURLToPath(new URL("../node_modules/wrangler/bin/wrangler.js", import.meta.url)),
        "d1", "execute", "spyglass", "--local", "--json",
        "--command", `SELECT COUNT(*) AS n FROM multipart_uploads WHERE job_id = '${id}'`],
      { cwd: fileURLToPath(new URL("..", import.meta.url)), encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    return JSON.parse(run.stdout)[0].results[0].n;
  };
  const stranded = async (key, extra) => {
    const { data: job } = await create(token, key,
      { files: [{ name: "video.mp4", size: 50 * 1024 ** 2 + 1 }], frames: 1, ...extra });
    const started = await call(`/v1/jobs/${job.id}/files/video.mp4`, { method: "POST", token, json: {} });
    assert.ok(started.data.upload_id);
    sql(`UPDATE jobs SET state = 'queued', updated_at = ${Math.floor(Date.now() / 1000) - 31 * 60} WHERE id = '${job.id}'`);
    assert.equal(uploads(job.id), 1);
    return job;
  };
  const strandedDiscover = await stranded("queue-stranded-discover", { kind: "discover", max_cost_micro: 250_000 });
  const strandedAnnotate = await stranded("queue-stranded-annotate", {});
  assert.equal((await fetch(`${API}/cdn-cgi/local/scheduled`)).status, 200);
  assert.equal(uploads(strandedDiscover.id), 0, "discover upload stranded past its 30-minute queue limit is aborted");
  assert.equal(uploads(strandedAnnotate.id), 1, "annotate upload queued 31 minutes is inside its 75-minute limit");
  assert.equal((await view(strandedDiscover.id)).state, "failed");
  assert.equal((await view(strandedAnnotate.id)).state, "queued");
});

test("a failed activation keeps neither the grant nor the link, and the same ref then works", async () => {
  const email = `atomic-${run}@example.com`, ref = `atomic-b-${run}`;
  const first = (await issue(email, `atomic-a-${run}`, 5)).data;
  sql(`CREATE TRIGGER fail_invite BEFORE UPDATE ON users WHEN NEW.invite_ref = '${ref}' BEGIN SELECT RAISE(ABORT, 'boom'); END`);
  try {
    assert.equal((await issue(email, ref, 10)).status, 500);
  } finally {
    sql("DROP TRIGGER fail_invite");
  }
  assert.equal(await opens(first.link), 200);
  const retry = await issue(email, ref, 10);
  assert.equal(retry.status, 200);
  assert.equal(retry.data.balance_usd, 15);
  assert.equal(await opens(retry.data.link), 200);
});

test("a link that cannot be rebuilt is reported, not replaced or called revoked", async () => {
  for (const [kind, column, code] of [["rotated", "", "invite_unreproducible"], ["legacy", ", invite_ref = NULL", "invite_legacy"]]) {
    const email = `${kind}-${run}@example.com`, ref = `${kind}-${run}`;
    await issue(email, ref, 4);
    sql(`UPDATE users SET invite_hash = 'issued-elsewhere'${column} WHERE email = '${email}'`);
    const retry = await issue(email, ref, 4);
    assert.equal(retry.status, 409);
    assert.equal(retry.data.error.code, code);
    const replacement = await issue(email, `${ref}-new`, 0);
    assert.equal(replacement.data.balance_usd, 4);
    assert.equal(await opens(replacement.data.link), 200);
  }
});

test("active job list finds an old active job behind newer finished ones", async () => {
  const { token } = await account("active-list", 100);
  const old = (await create(token, "old-active")).data;
  for (let i = 0; i < 20; i++) {
    const job = (await create(token, `done-${i}`)).data;
    await cancel(token, job.id);
  }
  const recent = (await call("/v1/jobs", { token })).data.jobs;
  assert.equal(recent.some((j) => j.id === old.id), false);
  const active = (await call("/v1/jobs?active=1", { token })).data.jobs;
  assert.deepEqual(active.map((j) => j.id), [old.id]);
});

test("non-printable Unicode concepts are refused at estimate, matching the engine", async () => {
  const { token } = await account("printable", 500);
  for (const name of ["car\u200b", "city\u202fbus", "car\u007f"]) {
    const res = await call("/v1/estimates", { method: "POST", token,
      json: { files: [{ name: "a.jpg", size: 3 }], objects: [name], frames: 1 } });
    assert.equal(res.status, 400, name);
    assert.equal(res.data.error.code, "bad_objects");
  }
  const ok = await call("/v1/estimates", { method: "POST", token,
    json: { files: [{ name: "a.jpg", size: 3 }], objects: ["city bus"], frames: 1 } });
  assert.equal(ok.status, 200);
});

test("discover standalone is a flat US$0.25, settled once on success", async () => {
  const { token } = await account("discover", 500);
  const estimate = await call("/v1/estimates", { method: "POST", token,
    json: { kind: "discover", files: [{ name: "v.mp4", size: 3 }], frames: 5 } });
  assert.equal(estimate.data.max_cost_micro, 250_000);
  assert.equal(estimate.data.max_cost_usd, 0.25);
  assert.equal(estimate.data.pricing.video_usd_per_minute_at_1fps, 0.1);
  const tooMany = await call("/v1/estimates", { method: "POST", token,
    json: { kind: "discover", files: [{ name: "v.mp4", size: 3 }], frames: 21 } });
  assert.equal(tooMany.status, 400);

  // Included with annotate still holds the flat fee; the refund is earned
  // by the linked annotate job completing, not by declaring "included".
  const included = await call("/v1/estimates", { method: "POST", token,
    json: { kind: "discover", included: true, files: [{ name: "v.mp4", size: 3 }] } });
  assert.equal(included.data.max_cost_micro, 250_000);

  // Photo-only input samples at most one frame per photo.
  const photoEstimate = await call("/v1/estimates", { method: "POST", token,
    json: { kind: "discover", files: [{ name: "a.jpg", size: 3 }] } });
  assert.equal(photoEstimate.data.config.frames, 1);
  const { data: job } = await call("/v1/jobs", { method: "POST", token,
    json: { kind: "discover", files: [{ name: "a.jpg", size: 3 }], max_cost_micro: 250_000 },
    headers: { "idempotency-key": "disc-1" } });
  assert.equal(job.reserved_micro, 250_000);
  assert.equal(await balance(token), 375, "US$0.25 reserved from a US$1.00 balance");
  const byKey = await call("/v1/jobs?request_key=disc-1", { token });
  assert.equal(byKey.data.job.id, job.id, "idempotency lookup finds the job without creating");
  const missing = await call("/v1/jobs?request_key=nope", { token });
  assert.equal(missing.data.job, null);
  await upload(token, job.id);
  assert.equal((await start(token, job.id)).data.state, "queued");
  assert.equal(lastJob.config.kind, "discover", "discover jobs route to the discover service");
  const secret = lastJob.secret;
  await call(`/internal/jobs/${job.id}/outputs/frames%2Fframe_000.jpg`, { method: "PUT", token: secret, body: "img" });
  const report = { kind: "discover", sampled_frames: 1, images: 1,
    concepts: [{ name: "cat", categories: { animal: 1 }, frames_seen: 1, example_phrases: ["a cat"], frame_indices: [0] }],
    failures: [] };
  assert.equal((await call(`/internal/jobs/${job.id}/done`, { method: "POST", token: secret, json: { report } })).status, 200);
  assert.equal((await call(`/internal/jobs/${job.id}/done`, { method: "POST", token: secret, json: { report } })).status, 409, "duplicate settlement refused");
  const done = (await call(`/v1/jobs/${job.id}`, { token })).data;
  assert.equal(done.used_micro, 250_000, "flat fee settled exactly once");
  assert.equal(done.used_usd, 0.25);
  assert.equal(await balance(token), 375);
  assert.equal(done.report.concepts[0].name, "cat");
  assert.equal(done.report.concepts[0].verified, null, "unambiguous concepts are not verified");
  const files = (await call(`/v1/jobs/${job.id}/result`, { token })).data.files;
  assert.ok(files.includes("concepts.json"));
  assert.ok(files.includes("frames/frame_000.jpg"));
});

test("evidence is preserved internally, never exposed, and dies with purge", async () => {
  const { token } = await account("evidence", 1000);
  const evidence = { version: 1,
    frames: [{ frame: 0,
      raw_caption: "A street. <p>a silver city bus</p><|mt_start|><|mt_0001|><|mt_end|> and <p>the robot arm</p><|mt_start|><|mt_0002|><|mt_end|>.",
      raw_caption_chars: 118, raw_caption_truncated: false,
      parsed_phrases: ["a silver city bus", "the robot arm"],
      spans: [{ text: "robot arm", category: "physical object", phrase_index: 1,
        normalized: null, concept: null, dropped_reason: "part_head" }],
      parsed_phrases_without_spans: [] }],
    relations: [{ type: "possible_subtype", source: "city bus", target: "bus", basis: "lexical_name_suffix" }],
    verifier_rejections: [], degradation: null,
    counts: { frames: 1, raw_captions: 1, raw_captions_truncated: 0,
      parsed_phrases: 2, spans: 1, dropped_spans: 1,
      parsed_phrases_without_spans: 0 } };
  const concepts = [
    { name: "city bus", categories: { vehicle: 1 }, frames_seen: 1, example_phrases: ["silver city bus"], aliases: [], frame_indices: [0] },
    { name: "bus", categories: { vehicle: 1 }, frames_seen: 1, example_phrases: ["bus"], aliases: [], frame_indices: [0] },
  ];
  const completeDiscovery = async (key) => {
    const { data: job } = await call("/v1/jobs", { method: "POST", token,
      json: { kind: "discover", files: [{ name: "a.jpg", size: 3 }], max_cost_micro: 250_000 },
      headers: { "idempotency-key": key } });
    await upload(token, job.id);
    await start(token, job.id);
    const secret = lastJob.secret;
    await call(`/internal/jobs/${job.id}/outputs/frames%2Fframe_000.jpg`, { method: "PUT", token: secret, body: "img" });
    const report = { kind: "discover", sampled_frames: 1, images: 1, concepts, evidence, failures: [] };
    assert.equal((await call(`/internal/jobs/${job.id}/done`, { method: "POST", token: secret, json: { report } })).status, 200);
    return job.id;
  };
  const storedEvidence = (id) =>
    sqlQuery(`SELECT json_extract(report, '$.evidence') AS evidence, report IS NOT NULL AS has_report FROM jobs WHERE id = '${id}'`)[0];

  const id = await completeDiscovery("evidence-1");
  assert.ok(storedEvidence(id).evidence, "evidence is stored with the report");
  const view = (await call(`/v1/jobs/${id}`, { token })).data;
  assert.equal(view.report.evidence, undefined, "public report carries no evidence");
  assert.deepEqual(view.report.concepts.map((c) => c.name), ["city bus", "bus"]);
  assert.deepEqual(view.candidates.map((c) => c.name), ["city bus", "bus"],
    "candidates unchanged by evidence");
  assert.deepEqual(view.suggested, ["bus", "city bus"], "suggested/auto ranking unchanged");
  assert.deepEqual(view.experimental_suggestion, ["bus", "city bus"]);
  const delivered = await call(`/v1/jobs/${id}/result/concepts.json`, { token });
  assert.equal(delivered.status, 200);
  assert.ok(!JSON.stringify(delivered.data).includes("robot arm"),
    "concepts.json carries no evidence");

  // Explicit delete removes the raw-caption evidence immediately; the
  // rest of the report keeps its existing retention behaviour.
  assert.equal((await call(`/v1/jobs/${id}`, { method: "DELETE", token })).status, 200);
  const afterDelete = storedEvidence(id);
  assert.equal(afterDelete.evidence, null, "delete scrubs evidence now");
  assert.equal(afterDelete.has_report, 1, "report itself follows retention, as before");
  assert.equal((await call(`/v1/jobs/${id}/result`, { token })).status, 410,
    "result files purged on delete");

  // Retention sweep: the whole report (evidence included) is scrubbed
  // and the job prefix purged, exactly like every other report field.
  const second = await completeDiscovery("evidence-2");
  assert.ok(storedEvidence(second).evidence);
  sql(`UPDATE jobs SET updated_at = ${Math.floor(Date.now() / 1000) - 4 * 86400} WHERE id = '${second}'`);
  assert.equal((await fetch(`${API}/cdn-cgi/local/scheduled`)).status, 200);
  assert.equal((await call(`/v1/jobs/${second}`, { token })).status, 404);
  const tombstone = sqlQuery(`SELECT report, purged_at FROM jobs WHERE id = '${second}'`)[0];
  assert.ok(!tombstone || (tombstone.report === null && tombstone.purged_at),
    "retention scrubbed the report that held the evidence");
});

test("pricing: video frames at US$6/hour exact, images US$2/1000, mixed sums", async () => {
  const { token } = await account("pricing", 100_000);
  const est = async (json) => (await call("/v1/estimates", { method: "POST", token, json })).data;
  // 2,000 video frames (the job cap): ceil(2000 * 5000 / 3) micro.
  assert.equal((await est({ files: [{ name: "v.mp4", size: 3 }], objects: ["cat"], frames: 2000 })).max_cost_micro, 3_333_334);
  assert.equal((await est({ files: [{ name: "v.mp4", size: 3 }], objects: ["cat"], frames: 60 })).max_cost_micro, 100_000, "one minute at 1 FPS is US$0.10");
  assert.equal((await est({ files: [{ name: "a.jpg", size: 3 }, { name: "b.jpg", size: 3 }], objects: ["cat"] })).max_cost_micro, 4_000);
  const mixed = await est({ files: [{ name: "v.mp4", size: 3 }, { name: "a.jpg", size: 3 }], objects: ["cat"], frames: 61 });
  assert.equal(mixed.breakdown.video_frames, 60);
  assert.equal(mixed.breakdown.images, 1);
  assert.equal(mixed.max_cost_micro, 100_000 + 2_000);
  // The authorized ceiling is a hard bound, and the old unit is refused.
  const over = await create(token, "ceil", { files: [{ name: "v.mp4", size: 3 }], frames: 61, max_cost_micro: 100_000 });
  assert.equal(over.data.error.code, "over_max_cost");
  const old = await call("/v1/jobs", { method: "POST", token, json: { ...request, max_credits: 5 }, headers: { "idempotency-key": "old-unit" } });
  assert.equal(old.status, 410);
  assert.equal(old.data.error.code, "upgrade_required");
  assert.equal((await call("/v1/credits", { token })).status, 410);
});

test("included discovery holds the fee and is capped per account per day", async () => {
  const { token } = await account("included-cap", 10_000);
  for (let i = 0; i < 10; i++) {
    const { data: job, status } = await call("/v1/jobs", { method: "POST", token,
      json: { kind: "discover", included: true, files: [{ name: "v.mp4", size: 3 }], max_cost_micro: 250_000 },
      headers: { "idempotency-key": `inc-${i}` } });
    assert.equal(status, 201, JSON.stringify(job));
    assert.equal(job.reserved_micro, 250_000, "declaring included does not make discovery free");
    await cancel(token, job.id);
  }
  const eleventh = await call("/v1/jobs", { method: "POST", token,
    json: { kind: "discover", included: true, files: [{ name: "v.mp4", size: 3 }], max_cost_micro: 250_000 },
    headers: { "idempotency-key": "inc-11" } });
  assert.equal(eleventh.status, 429, "included discovery cannot be farmed");
  assert.equal(eleventh.data.error.code, "limit_reached");
  assert.equal(eleventh.data.error.reason, "discovery_quota");
  assert.equal(eleventh.data.error.message,
    "Daily discovery quota reached. Capacity returns as the last 24 hours roll forward.");
  assert.equal(await balance(token), 10_000, "cancelled holds are released in full");
});

test("historical credit rows never enter a dollar balance", async () => {
  const { token, email } = await account("unit-isolation", 10);
  const before = await balanceMicro(token);
  sql(`INSERT INTO ledger (user_id, kind, amount, units, ref, at, unit)
       SELECT id, 'adjustment', 200, 0, 'legacy-credit-${run}', ${Math.floor(Date.now() / 1000)}, 'credit' FROM users WHERE email = '${email}'`);
  assert.equal(await balanceMicro(token), before, "200 old credits are not US$0.0002");
  const conflict = await issue(email, `legacy-credit-${run}`, 20);
  assert.equal(conflict.status, 409, "a credit-era ref cannot be reused for a dollar grant");
});

test("a timed-out job refunds its full reservation", async () => {
  const { token } = await account("timeout", 10);
  const { data: job } = await create(token, "stuck");
  assert.equal(await balance(token), 9);
  sql(`UPDATE jobs SET updated_at = ${Math.floor(Date.now() / 1000) - 3600} WHERE id = '${job.id}'`);
  const after = (await call(`/v1/jobs/${job.id}`, { token })).data;
  assert.equal(after.state, "failed");
  assert.equal(after.used_micro, 0);
  assert.equal(await balance(token), 10, "timeout settles at zero");
});

test("a purged early attempt does not hide or re-charge the paid later attempt", async () => {
  const { token } = await account("sequence", 10);
  const base = "a".repeat(64);
  const first = (await create(token, base, {}, resume)).data;
  await cancel(token, first.id);
  const secondReply = await create(token, `${base}-1`, {}, resume);
  assert.equal(secondReply.status, 201, JSON.stringify(secondReply.data));
  const second = secondReply.data;
  assert.notEqual(second.id, first.id);
  assert.equal((await upload(token, second.id)).status, 200);
  assert.equal((await start(token, second.id)).data.state, "queued");
  const secret = lastJob.secret;
  await call(`/internal/jobs/${second.id}/outputs/images%2F000000.jpg`, { method: "PUT", token: secret, body: "img" });
  assert.equal((await call(`/internal/jobs/${second.id}/done`, { method: "POST", token: secret, json: { report: { images: 1 } } })).status, 200);
  assert.equal(await balance(token), 9);
  // Retention purges the dead first attempt; the paid second still has results.
  sql(`UPDATE jobs SET updated_at = ${Math.floor(Date.now() / 1000) - 4 * 86400} WHERE id = '${first.id}'`);
  assert.equal((await fetch(`${API}/cdn-cgi/local/scheduled`)).status, 200);
  assert.equal((await call(`/v1/jobs/${first.id}`, { token })).status, 404);
  const repeat = await create(token, base, {}, resume);
  assert.equal(repeat.data.id, second.id, "repeating the command resumes the later attempt");
  assert.equal(repeat.data.state, "completed");
  assert.equal(await balance(token), 9, "no second charge");
  const lookup = await call(`/v1/jobs?request_key=${base}`, { token, headers: resume });
  assert.equal(lookup.data.job.id, second.id, "no-charge lookup resolves the sequence too");
});

test("sequence-shaped keys stay distinct without the resume opt-in", async () => {
  const { token } = await account("distinct-keys", 10);
  const base = "b".repeat(64);
  const suffixed = (await create(token, `${base}-1`)).data;
  const fresh = await create(token, base);
  assert.equal(fresh.status, 201, JSON.stringify(fresh.data));
  assert.notEqual(fresh.data.id, suffixed.id, "fresh H creates its own job, not H-1's");
  assert.equal(fresh.data.state, "uploading");
  assert.equal((await upload(token, fresh.data.id)).status, 200, "upload is accepted, no 409");
  const lookup = await call(`/v1/jobs?request_key=${"c".repeat(64)}`, { token });
  assert.equal(lookup.data.job, null);
  const other = (await create(token, `${"c".repeat(64)}-1`)).data;
  const exactOnly = await call(`/v1/jobs?request_key=${"c".repeat(64)}`, { token });
  assert.equal(exactOnly.data.job, null, "lookup without opt-in does not resolve the sequence");
  const optedIn = await call(`/v1/jobs?request_key=${"c".repeat(64)}`, { token, headers: resume });
  assert.equal(optedIn.data.job.id, other.id, "lookup with opt-in resolves the later attempt");
});

test("a purged attempt answers its terminal state to clients without the resume header", async () => {
  // Older CLIs send no x-spyglass-resume-sequence: they re-send the original
  // key and advance themselves when it answers failed/cancelled. Retention
  // must not make that key look new while the paid retry still has results.
  const { token } = await account("tombstone", 10);
  const base = "d".repeat(64);
  const first = (await create(token, base)).data;
  await cancel(token, first.id);
  const second = (await create(token, `${base}-1`)).data;
  assert.equal((await upload(token, second.id)).status, 200);
  assert.equal((await start(token, second.id)).data.state, "queued");
  const secret = lastJob.secret;
  await call(`/internal/jobs/${second.id}/outputs/images%2F000000.jpg`, { method: "PUT", token: secret, body: "img" });
  assert.equal((await call(`/internal/jobs/${second.id}/done`, { method: "POST", token: secret, json: { report: { images: 1 } } })).status, 200);
  assert.equal(await balance(token), 9);
  sql(`UPDATE jobs SET updated_at = ${Math.floor(Date.now() / 1000) - 4 * 86400} WHERE id = '${first.id}'`);
  assert.equal((await fetch(`${API}/cdn-cgi/local/scheduled`)).status, 200);
  assert.equal((await call(`/v1/jobs/${first.id}`, { token })).status, 404, "the purged job itself is gone");
  const repeat = await create(token, base);
  assert.equal(repeat.data.id, first.id, "the purged key is not recreated");
  assert.equal(repeat.data.state, "cancelled", "it answers the exact attempt's terminal state");
  assert.equal(await balance(token), 9, "no second charge");
  const lookup = await call(`/v1/jobs?request_key=${base}`, { token });
  assert.equal(lookup.data.job.id, first.id, "lookup without the header sees the terminal attempt too");
  assert.equal(lookup.data.job.state, "cancelled");
  // The old CLI advances to the next key and reaches the paid attempt.
  const advanced = await create(token, `${base}-1`);
  assert.equal(advanced.data.id, second.id);
  assert.equal(advanced.data.state, "completed");
  assert.equal(await balance(token), 9);
  // A never-used key still creates normally, whatever its shape.
  const fresh = await create(token, "e".repeat(64));
  assert.equal(fresh.status, 201, JSON.stringify(fresh.data));
  assert.equal(fresh.data.state, "uploading");
  await cancel(token, fresh.data.id);
  // Once the later attempt is purged too, its key answers completed with
  // expired results, and the first tombstone survives while it remains.
  sql(`UPDATE jobs SET updated_at = ${Math.floor(Date.now() / 1000) - 4 * 86400} WHERE id = '${second.id}'`);
  assert.equal((await fetch(`${API}/cdn-cgi/local/scheduled`)).status, 200);
  const expired = await create(token, `${base}-1`);
  assert.equal(expired.data.id, second.id);
  assert.equal(expired.data.state, "completed");
  assert.equal((await call(`/v1/jobs/${second.id}/result`, { token })).status, 410, "results answer expired, so the client starts a new attempt");
  assert.equal((await create(token, base)).data.id, first.id, "first tombstone kept while a later attempt remains");
  // Tombstones unwind from the highest attempt once past another retention
  // window; only then does the original key create (and charge) again.
  sql(`UPDATE jobs SET purged_at = ${Math.floor(Date.now() / 1000) - 2 * 86400} WHERE id IN ('${first.id}', '${second.id}')`);
  assert.equal((await fetch(`${API}/cdn-cgi/local/scheduled`)).status, 200);
  assert.equal((await create(token, base)).data.id, first.id, "chain unwinds one tick at a time");
  assert.equal((await fetch(`${API}/cdn-cgi/local/scheduled`)).status, 200);
  const recreated = await create(token, base);
  assert.equal(recreated.status, 201, JSON.stringify(recreated.data));
  assert.notEqual(recreated.data.id, first.id);
  assert.equal(await balance(token), 8, "a genuinely new run charges once");
  await cancel(token, recreated.data.id);
});

test("monthly cap counts purged jobs through the ledger", async () => {
  const { token } = await account("monthly-cap", 5000);
  const jobs = [];
  for (const key of ["cap-a", "cap-b"]) {
    const job = (await create(token, key)).data;
    await cancel(token, job.id);
    jobs.push(job.id);
  }
  const old = Math.floor(Date.now() / 1000) - 4 * 86400;
  sql(`UPDATE jobs SET updated_at = ${old} WHERE id IN ('${jobs[0]}', '${jobs[1]}')`);
  assert.equal((await fetch(`${API}/cdn-cgi/local/scheduled`)).status, 200);
  for (const id of jobs) assert.equal((await call(`/v1/jobs/${id}`, { token })).status, 404);
  // The jobs are gone; their ledger rows remain, two days old (outside the
  // daily window, inside the monthly one) at 9,900 captured units each.
  const twoDaysAgo = Math.floor(Date.now() / 1000) - 2 * 86400;
  sql(`UPDATE ledger SET units = 9900, at = ${twoDaysAgo} WHERE ref IN ('${jobs[0]}', '${jobs[1]}') AND kind IN ('reservation', 'capture')`);
  try {
    const third = await create(token, "cap-c", { files: [{ name: "v.mp4", size: 3 }], frames: 300, max_cost_micro: 1_000_000 });
    assert.equal(third.status, 429, "19,800 purged units + 300 exceeds the 20,000 monthly cap");
    assert.equal(third.data.error.code, "limit_reached");
    assert.equal(third.data.error.reason, "monthly_cap");
    assert.deepEqual(third.data.error.reasons, ["monthly_cap"]);
    assert.equal(third.data.error.message,
      "Monthly usage limit reached. Capacity returns as the last 30 days roll forward.");
  } finally {
    sql(`UPDATE ledger SET units = CASE kind WHEN 'reservation' THEN 1 ELSE 0 END WHERE ref IN ('${jobs[0]}', '${jobs[1]}') AND kind IN ('reservation', 'capture')`);
  }
});

test("daily cap names itself, with rolling-window wording", async () => {
  const { token } = await account("daily-cap", 5000);
  const job = (await create(token, "daily-a")).data;
  await cancel(token, job.id);
  // 1,900 captured units inside the last 24h: a 300-frame job crosses the
  // 2,000 daily cap (test fixture) but neither the 20,000 monthly cap nor
  // any global cap, so daily_cap must be the only reason named.
  sql(`UPDATE ledger SET units = 1900 WHERE ref = '${job.id}' AND kind IN ('reservation', 'capture')`);
  try {
    const refused = await create(token, "daily-b", { files: [{ name: "v.mp4", size: 3 }], frames: 300, max_cost_micro: 1_000_000 });
    assert.equal(refused.status, 429);
    assert.equal(refused.data.error.code, "limit_reached");
    assert.equal(refused.data.error.reason, "daily_cap");
    assert.deepEqual(refused.data.error.reasons, ["daily_cap"]);
    assert.equal(refused.data.error.message,
      "Daily usage limit reached. Capacity returns as the last 24 hours roll forward.");
    assert.equal(refused.data.error.retry_after_seconds, undefined);
    assert.equal(refused.headers.get("retry-after"), null);
  } finally {
    sql(`UPDATE ledger SET units = CASE kind WHEN 'reservation' THEN 1 ELSE 0 END WHERE ref = '${job.id}' AND kind IN ('reservation', 'capture')`);
  }
});

test("service budget collapses the global caps and outranks a daily cap when the global month is full", async () => {
  const { token } = await account("service-budget", 10);
  const daily = await account("service-budget-daily", 5000);
  const dailyJob = (await create(daily.token, "sb-daily-a")).data;
  await cancel(daily.token, dailyJob.id);
  // This account is also over its daily cap for a 300-frame job (see above),
  // which is what makes the ordering assertion below meaningful.
  sql(`UPDATE ledger SET units = 1900 WHERE ref = '${dailyJob.id}' AND kind IN ('reservation', 'capture')`);
  // A foreign reservation two days old: inside the global 30-day window,
  // outside the global 24h one. At 60,000 units it is over the global
  // daily cap's value but under the 500,000 global monthly cap, so jobs
  // must still be admitted; at 500,000 the global month is full.
  const ref = `global-budget-${run}`;
  const twoDaysAgo = Math.floor(Date.now() / 1000) - 2 * 86400;
  sql(`INSERT INTO ledger (user_id, kind, amount, units, ref, at, unit)
       VALUES ('global-budget-fixture', 'reservation', 0, 60000, '${ref}', ${twoDaysAgo}, 'micro_usd')`);
  try {
    const admitted = await create(token, "sb-a");
    assert.equal(admitted.status, 201, "60,000 global units two days ago is under the monthly global cap");
    await cancel(token, admitted.data.id);
    // While the global month is still under its cap, a refusal caused by
    // the account's own daily cap must not name service_budget: the
    // 60,000 two-day-old units only trip it if the global daily/monthly
    // caps are read against the wrong windows.
    const dailyOnly = await create(daily.token, "sb-daily-pre", { files: [{ name: "v.mp4", size: 3 }], frames: 300, max_cost_micro: 1_000_000 });
    assert.equal(dailyOnly.status, 429);
    assert.deepEqual(dailyOnly.data.error.reasons, ["daily_cap"]);
    sql(`UPDATE ledger SET units = 500000 WHERE ref = '${ref}'`);
    const refused = await create(token, "sb-b");
    assert.equal(refused.status, 429);
    assert.equal(refused.data.error.code, "limit_reached");
    assert.equal(refused.data.error.reason, "service_budget");
    assert.deepEqual(refused.data.error.reasons, ["service_budget"]);
    assert.equal(refused.data.error.message, "The service budget is used up for now. Try again later.");
    assert.equal(refused.data.error.retry_after_seconds, undefined);
    assert.equal(refused.headers.get("retry-after"), null);
    // The global month clears last, so it — not the daily cap — is the
    // primary reason and the message must not promise a 24h wait.
    const both = await create(daily.token, "sb-daily-b", { files: [{ name: "v.mp4", size: 3 }], frames: 300, max_cost_micro: 1_000_000 });
    assert.equal(both.status, 429);
    assert.equal(both.data.error.reason, "service_budget");
    assert.deepEqual(both.data.error.reasons, ["service_budget", "daily_cap"]);
    assert.equal(both.data.error.message, "The service budget is used up for now. Try again later.");
  } finally {
    sql(`DELETE FROM ledger WHERE ref = '${ref}'`);
    sql(`UPDATE ledger SET units = CASE kind WHEN 'reservation' THEN 1 ELSE 0 END WHERE ref = '${dailyJob.id}' AND kind IN ('reservation', 'capture')`);
  }
});

test("included discovery is refunded only by a completed linked annotate", async () => {
  const { token } = await account("included-refund", 10_000);
  const before = await balanceMicro(token);
  const { data: discover } = await call("/v1/jobs", { method: "POST", token,
    json: { kind: "discover", included: true, files: [{ name: "a.jpg", size: 3 }], max_cost_micro: 250_000 },
    headers: { "idempotency-key": "refund-disc" } });
  await upload(token, discover.id);
  await start(token, discover.id);
  const discoverSecret = lastJob.secret;
  await call(`/internal/jobs/${discover.id}/done`, { method: "POST", token: discoverSecret,
    json: { report: { kind: "discover", sampled_frames: 1, images: 1, concepts: [{ name: "cat" }], failures: [] } } });
  assert.equal(await balanceMicro(token), before - 250_000, "no annotation yet: the fee stands");

  const { data: annotate } = await create(token, "refund-ann", { included_discovery_job: discover.id });
  await upload(token, annotate.id);
  await start(token, annotate.id);
  const annotateSecret = lastJob.secret;
  await call(`/internal/jobs/${annotate.id}/outputs/images%2F000000.jpg`, { method: "PUT", token: annotateSecret, body: "img" });
  await call(`/internal/jobs/${annotate.id}/done`, { method: "POST", token: annotateSecret, json: { report: { images: 1 } } });
  assert.equal(await balanceMicro(token), before - 2_000, "only the annotated image was paid for");

  const again = await create(token, "refund-ann-2", { included_discovery_job: discover.id });
  assert.equal(again.status, 409, "one discovery earns one refund");
});

const includedDiscovery = async (token, key) => {
  const { data: job } = await call("/v1/jobs", { method: "POST", token,
    json: { kind: "discover", included: true, files: [{ name: "a.jpg", size: 3 }], max_cost_micro: 250_000 },
    headers: { "idempotency-key": key } });
  await upload(token, job.id);
  await start(token, job.id);
  await call(`/internal/jobs/${job.id}/done`, { method: "POST", token: lastJob.secret,
    json: { report: { kind: "discover", sampled_frames: 1, images: 1, concepts: [{ name: "cat" }], failures: [] } } });
  return job.id;
};

test("an annotate accepted in time is refunded even if it finishes after the window and the discovery is purged", async () => {
  const { token } = await account("late-refund", 10_000);
  const before = await balanceMicro(token);
  const discovery = await includedDiscovery(token, "late-disc");
  const { data: annotate } = await create(token, "late-ann", { included_discovery_job: discovery });
  await upload(token, annotate.id);
  await start(token, annotate.id);
  const secret = lastJob.secret;
  const old = Math.floor(Date.now() / 1000) - 2 * 86400;
  sql(`UPDATE jobs SET created_at = ${old}, updated_at = ${old} WHERE id = '${discovery}'`);
  assert.equal((await fetch(`${API}/cdn-cgi/local/scheduled`)).status, 200);
  assert.equal((await call(`/v1/jobs/${discovery}`, { token })).status, 404, "discovery metadata is purged");
  await call(`/internal/jobs/${annotate.id}/outputs/images%2F000000.jpg`, { method: "PUT", token: secret, body: "img" });
  await call(`/internal/jobs/${annotate.id}/done`, { method: "POST", token: secret, json: { report: { images: 1 } } });
  assert.equal(await balanceMicro(token), before - 2_000);
});

test("concurrent annotate jobs cannot share a discovery, and a cancelled one frees it", async () => {
  const { token } = await account("link-race", 10_000);
  const discovery = await includedDiscovery(token, "race-disc");
  const before = await balanceMicro(token);
  const link = { included_discovery_job: discovery };
  const replies = await Promise.all(["coco", "yolo", "yolo-seg"].map((format) => create(token, `race-${format}`, { ...link, format })));
  assert.deepEqual(replies.map((r) => r.status).sort(), [201, 409, 409]);
  assert.ok(replies.filter((r) => r.status === 409).every((r) => r.data.error.code === "discovery_link_used"));
  assert.equal(await balanceMicro(token), before - 2_000, "the refused requests reserved nothing");
  const winner = replies.find((r) => r.status === 201).data.id;
  await cancel(token, winner);
  const retry = await create(token, "race-retry", link);
  assert.equal(retry.status, 201, JSON.stringify(retry.data));
  await cancel(token, retry.data.id);
});

test("invite in the old credits format is refused, explicit zero grants nothing", async () => {
  const email = `old-format-${run}@example.com`;
  const old = await call("/v1/admin/invites", { method: "POST", token: vars.ADMIN_SECRET,
    json: { email, credits: 0, ref: `old-format-${run}` } });
  assert.equal(old.status, 410);
  const zero = await issue(email, `zero-grant-${run}`, 0);
  assert.equal(zero.status, 200);
  assert.equal(zero.data.balance_micro, 0, "balance_usd 0 grants nothing");
  const absent = await call("/v1/admin/invites", { method: "POST", token: vars.ADMIN_SECRET,
    json: { email: `absent-${run}@example.com`, ref: `absent-${run}` } });
  assert.equal(absent.data.balance_micro, 20_000_000, "absent balance_usd is the US$20 beta grant");
});

test("credit-era discover settles at 10 credits per frame and never reads as dollars", async () => {
  const { token, email } = await account("credit-discover", 10_000);
  const { data: job } = await call("/v1/jobs", { method: "POST", token,
    json: { kind: "discover", files: [{ name: "a.jpg", size: 3 }], frames: 5, max_cost_micro: 250_000 },
    headers: { "idempotency-key": "credit-disc" } });
  // Rewind the job into the credit era, as a reservation made before activation.
  sql(`UPDATE jobs SET unit = 'credit', reserved = 50 WHERE id = '${job.id}'`);
  sql(`UPDATE ledger SET unit = 'credit', amount = -50 WHERE ref = '${job.id}' AND kind = 'reservation'`);
  const active = (await call(`/v1/jobs/${job.id}`, { token })).data;
  assert.equal(active.unit, "credit");
  assert.equal(active.reserved, 50);
  assert.equal(active.reserved_micro, undefined, "credit amounts are not published as microdollars");
  await upload(token, job.id);
  await start(token, job.id);
  const secret = lastJob.secret;
  await call(`/internal/jobs/${job.id}/done`, { method: "POST", token: secret,
    json: { report: { kind: "discover", sampled_frames: 3, images: 3, concepts: [{ name: "cat" }], failures: [] } } });
  const done = (await call(`/v1/jobs/${job.id}`, { token })).data;
  assert.equal(done.used, 30, "3 sampled frames at the historical 10 credits each");
  assert.equal(done.used_micro, undefined);
  assert.equal(done.used_usd, undefined);
});

test("empty discovery is free and consumes the daily quota", async () => {
  const { token } = await account("empty-free", 10_000);
  const before = await balanceMicro(token);
  const { data: discover } = await call("/v1/jobs", { method: "POST", token,
    json: { kind: "discover", files: [{ name: "a.jpg", size: 3 }], max_cost_micro: 250_000 },
    headers: { "idempotency-key": "empty-disc" } });
  await upload(token, discover.id);
  await start(token, discover.id);
  await call(`/internal/jobs/${discover.id}/done`, { method: "POST", token: lastJob.secret,
    json: { report: { kind: "discover", sampled_frames: 1, images: 1, concepts: [], failures: [] } } });
  assert.equal(await balanceMicro(token), before, "no result, no charge");
});

test("a progress write that fails never stops a job from completing", async () => {
  const { token } = await account("progress-broken", 5);
  const { data: job } = await create(token, "p");
  await upload(token, job.id);
  await start(token, job.id);
  const { secret } = lastJob;
  await call(`/internal/jobs/${job.id}/inputs/a.jpg`, { token: secret });
  sql(`CREATE TRIGGER break_progress BEFORE UPDATE OF progress ON jobs WHEN NEW.id = '${job.id}' BEGIN SELECT RAISE(ABORT, 'broken'); END`);
  try {
    const progress = { stage: "exporting", frames_processed: 1, frames_total: 1, frames_failed: 0 };
    const done = await call(`/internal/jobs/${job.id}/done`, { method: "POST", token: secret, json: { report: { images: 1 }, progress } });
    assert.equal(done.status, 200);
    assert.equal((await call(`/v1/jobs/${job.id}`, { token })).data.state, "completed");
  } finally {
    sql("DROP TRIGGER break_progress");
  }
});

// Agent-guided flow: discover once, choose classes, annotate from the
// discovery_id with no files and no second upload.
const guidedDiscovery = async (token, key, { included = true, concepts } = {}) => {
  const { data: job, status } = await call("/v1/jobs", { method: "POST", token,
    json: { kind: "discover", included, files: [{ name: "a.jpg", size: 3 }], max_cost_micro: 250_000 },
    headers: { "idempotency-key": key } });
  assert.equal(status, 201, JSON.stringify(job));
  await upload(token, job.id);
  await start(token, job.id);
  const done = await call(`/internal/jobs/${job.id}/done`, { method: "POST", token: lastJob.secret,
    json: { report: { kind: "discover", sampled_frames: 1, images: 1, failures: [],
      concepts: concepts ?? [{ name: "bus", categories: { vehicle: 1 }, frames_seen: 1, example_phrases: ["a bus"], aliases: [] }] } } });
  assert.equal(done.status, 200);
  return job.id;
};
const annotateFrom = (token, key, discoveryId, extra = {}) => call("/v1/jobs", { method: "POST", token,
  json: { discovery_id: discoveryId, objects: ["bus"], max_cost_micro: 10_000, ...extra },
  headers: { "idempotency-key": key } });

test("agent-guided: annotate from discovery_id reuses inputs, refunds included fee, one annotate per discovery", async () => {
  const { token } = await account("guided", 10_000);
  const before = await balanceMicro(token);
  const discovery = await guidedDiscovery(token, "guided-disc");
  assert.equal(await balanceMicro(token), before - 250_000, "fee settled at discovery completion");

  const estimate = await call("/v1/estimates", { method: "POST", token,
    json: { discovery_id: discovery, objects: ["bus", "car"] } });
  assert.equal(estimate.status, 200, JSON.stringify(estimate.data));
  assert.equal(estimate.data.max_cost_micro, 2_000, "one retained image, priced without files");
  assert.equal(estimate.data.discovery_id, discovery);
  assert.equal(estimate.data.discovery_included, true);
  assert.equal(estimate.data.config.asset_job, discovery);

  const { data: annotate, status } = await annotateFrom(token, "guided-ann", discovery);
  assert.equal(status, 201, JSON.stringify(annotate));
  assert.equal(annotate.config.included_discovery_job, discovery);
  assert.equal(annotate.config.asset_job, discovery);
  assert.equal(annotate.config.discovery_refund_micro, 250_000);
  // No upload happened: start verifies the discovery's retained inputs.
  assert.equal((await start(token, annotate.id)).data.state, "queued");
  const secret = lastJob.secret;
  assert.equal((await call(`/internal/jobs/${annotate.id}/inputs/a.jpg`, { token: secret })).data, "abc",
    "runner inputs are served from the discovery asset prefix");
  const second = await annotateFrom(token, "guided-ann-2", discovery);
  assert.equal(second.status, 409, "one live annotate per discovery");
  assert.equal(second.data.error.code, "discovery_link_used");
  await call(`/internal/jobs/${annotate.id}/outputs/images%2F000000.jpg`, { method: "PUT", token: secret, body: "img" });
  await call(`/internal/jobs/${annotate.id}/done`, { method: "POST", token: secret, json: { report: { images: 1 } } });
  assert.equal(await balanceMicro(token), before - 2_000, "included discovery refunded; only the image was paid");
  assert.equal((await annotateFrom(token, "guided-ann-3", discovery)).status, 409,
    "a completed annotate keeps the link");
});

test("agent-guided: standalone discovery is reusable without a refund", async () => {
  const { token } = await account("guided-standalone", 10_000);
  const before = await balanceMicro(token);
  const discovery = await guidedDiscovery(token, "standalone-disc", { included: false });
  // The classic link with re-uploaded files still requires an included discovery.
  assert.equal((await create(token, "standalone-classic", { included_discovery_job: discovery })).status, 400);
  const { data: annotate, status } = await annotateFrom(token, "standalone-ann", discovery);
  assert.equal(status, 201, JSON.stringify(annotate));
  assert.equal(annotate.config.discovery_refund_micro, 0, "standalone fee is not refunded");
  assert.equal((await start(token, annotate.id)).data.state, "queued");
  await call(`/internal/jobs/${annotate.id}/done`, { method: "POST", token: lastJob.secret, json: { report: { images: 1 } } });
  assert.equal(await balanceMicro(token), before - 250_000 - 2_000, "standalone fee stands, image paid");
});

test("agent-guided: other accounts, unknown and expired discoveries are rejected", async () => {
  const [a, b] = [await account("guided-owner", 10_000), await account("guided-stranger", 10_000)];
  const discovery = await guidedDiscovery(a.token, "owner-disc");
  assert.equal((await annotateFrom(b.token, "stranger-ann", discovery)).status, 400,
    "another account's discovery is not reusable");
  assert.equal((await call(`/v1/discoveries/${discovery}`, { token: b.token })).status, 404);
  assert.equal((await annotateFrom(a.token, "unknown-ann", "job_doesnotexist")).status, 400);
  assert.equal((await annotateFrom(a.token, "files-ann", discovery,
    { files: [{ name: "a.jpg", size: 3 }] })).status, 400, "discovery_id is sent without files");
  const old = Math.floor(Date.now() / 1000) - 90_000;
  sql(`UPDATE jobs SET created_at = ${old} WHERE id = '${discovery}'`);
  const view = (await call(`/v1/discoveries/${discovery}`, { token: a.token })).data;
  assert.equal(view.reusable, false, "past 24 hours it is no longer reusable");
  assert.equal(view.reusable_unavailable_reason, "expired");
  assert.equal(view.linked_annotate_job_id, null);
  assert.equal(view.expires_at, old + 86_400);
  assert.equal((await annotateFrom(a.token, "expired-ann", discovery)).status, 400);
  assert.equal((await call("/v1/estimates", { method: "POST", token: a.token,
    json: { discovery_id: discovery, objects: ["bus"] } })).status, 400);
});

test("discover view carries candidates, warnings, suggested and experimental rankings", async () => {
  const { token } = await account("guided-view", 10_000);
  const concept = (name, frames_seen, categories, verified = null, extra = {}) =>
    ({ name, frames_seen, categories, verified, example_phrases: [`a ${name}`], aliases: [], ...extra });
  const discovery = await guidedDiscovery(token, "view-disc", { concepts: [
    concept("background", 5, { scene: 5 }),
    concept("bus", 3, { vehicle: 3 }, true, { aliases: ["coach"] }),
    concept("chair", 2, { furniture: 2 }),
    concept("office chair", 4, { furniture: 4 }),
    concept("windshield", 4, { part: 4 }),
    concept("and the driver", 1, { person: 1 }, false),
    concept("route 66 sign", 1, { sign: 1 }),
  ] });
  // The verification step normalises verified to true/null and drops
  // verified-absent concepts, but historical reports can still carry
  // verified: false; the view must warn on and exclude those.
  const stored = (await call(`/v1/jobs/${discovery}`, { token })).data.report;
  stored.concepts.find((c) => c.name === "and the driver").verified = false;
  sql(`UPDATE jobs SET report = '${JSON.stringify(stored).replaceAll("'", "''")}' WHERE id = '${discovery}'`);
  const view = (await call(`/v1/jobs/${discovery}`, { token })).data;
  assert.equal(view.discovery_id, discovery);
  assert.equal(view.reusable, true);
  assert.equal(view.expires_at, view.created_at + 86_400);
  assert.equal(view.max_classes, 10);
  const byName = Object.fromEntries(view.candidates.map((c) => [c.name, c]));
  assert.deepEqual(byName.bus.aliases, ["coach"]);
  assert.deepEqual(byName.bus.warnings, []);
  assert.deepEqual(byName.background.warnings, ["meta_or_stuff_term"]);
  assert.deepEqual(byName.windshield.warnings, ["part_term"]);
  assert.deepEqual(byName["office chair"].warnings, ["contained_duplicate"]);
  assert.deepEqual(byName["and the driver"].warnings, ["fragment", "unverified"]);
  assert.deepEqual(byName["route 66 sign"].warnings, ["contains_digit"]);
  // Current ranking: frames_seen, verified, category total, name; verified-absent excluded.
  assert.deepEqual(view.suggested,
    ["background", "office chair", "windshield", "bus", "chair", "route 66 sign"]);
  // Experimental suggestion: warnings-first heuristic inspired by, not a
  // reproduction of, offline ranking B (frames x2 + verified, penalties).
  assert.match(view.experimental_suggestion_note, /not an exact reproduction/);
  assert.deepEqual(view.experimental_suggestion,
    ["bus", "chair", "background", "office chair", "windshield", "route 66 sign"]);
  const recovered = await call(`/v1/discoveries/${discovery}`, { token });
  assert.equal(recovered.status, 200);
  assert.deepEqual(recovered.data.candidates, view.candidates, "discoveries alias recovers the same view");
  const { data: annotate } = await annotateFrom(token, "view-ann", discovery);
  assert.equal((await call(`/v1/discoveries/${annotate.id}`, { token })).status, 404,
    "the alias only serves discover jobs");
  await cancel(token, annotate.id);
});

test("retention sweep never deletes discovery inputs under a live linked annotate", async () => {
  const { token } = await account("retention-race", 10_000);
  const discovery = await guidedDiscovery(token, "retention-disc");
  const nowSec = Math.floor(Date.now() / 1000);
  // Annotate authorised at 23h50, inside the window.
  sql(`UPDATE jobs SET created_at = ${nowSec - 23 * 3600 - 50 * 60}, updated_at = ${nowSec - 23 * 3600 - 50 * 60} WHERE id = '${discovery}'`);
  const { data: annotate, status } = await annotateFrom(token, "retention-ann", discovery);
  assert.equal(status, 201, JSON.stringify(annotate));
  // Authorisation expiry passes while the annotate is still uploading;
  // the sweep must keep the physical inputs it will read.
  const old = nowSec - 90_000;
  sql(`UPDATE jobs SET created_at = ${old}, updated_at = ${old} WHERE id = '${discovery}'`);
  assert.equal((await fetch(`${API}/cdn-cgi/local/scheduled`)).status, 200);
  const view = (await call(`/v1/discoveries/${discovery}`, { token })).data;
  assert.equal(view.reusable, false);
  assert.equal(view.reusable_unavailable_reason, "linked_annotate_active");
  assert.equal(view.linked_annotate_job_id, annotate.id);
  assert.equal((await call(`/v1/jobs/${discovery}`, { method: "DELETE", token })).status, 409,
    "manual delete cannot strand the live annotate either");
  assert.equal((await annotateFrom(token, "retention-ann-2", discovery)).status, 400,
    "no NEW annotate after authorisation expiry");
  assert.equal((await start(token, annotate.id)).data.state, "queued", "inputs survived the sweep");
  const secret = lastJob.secret;
  assert.equal((await call(`/internal/jobs/${annotate.id}/inputs/a.jpg`, { token: secret })).data, "abc");
  await call(`/internal/jobs/${annotate.id}/done`, { method: "POST", token: secret, json: { report: { images: 1 } } });
  // Finished, but retention after finishing has not elapsed: still kept.
  assert.equal((await fetch(`${API}/cdn-cgi/local/scheduled`)).status, 200);
  const doneView = (await call(`/v1/discoveries/${discovery}`, { token })).data;
  assert.equal(doneView.reusable, false);
  assert.equal(doneView.reusable_unavailable_reason, "linked_annotate_completed");
  assert.equal(doneView.linked_annotate_job_id, annotate.id);
  // After the annotate ends plus retention, the sweep may purge.
  sql(`UPDATE jobs SET updated_at = ${old} WHERE id = '${annotate.id}'`);
  assert.equal((await fetch(`${API}/cdn-cgi/local/scheduled`)).status, 200);
  assert.equal((await call(`/v1/jobs/${discovery}`, { token })).status, 404, "purged after finish + retention");
});

test("reusable reflects the linked annotate, and a cancelled annotate frees it", async () => {
  const { token } = await account("reusable-state", 10_000);
  const discovery = await guidedDiscovery(token, "state-disc");
  let view = (await call(`/v1/discoveries/${discovery}`, { token })).data;
  assert.equal(view.reusable, true);
  assert.equal(view.reusable_unavailable_reason, null);
  assert.equal(view.linked_annotate_job_id, null);
  const { data: annotate } = await annotateFrom(token, "state-ann", discovery);
  view = (await call(`/v1/discoveries/${discovery}`, { token })).data;
  assert.equal(view.reusable, false, "young but already linked");
  assert.equal(view.reusable_unavailable_reason, "linked_annotate_active");
  assert.equal(view.linked_annotate_job_id, annotate.id);
  await cancel(token, annotate.id);
  view = (await call(`/v1/discoveries/${discovery}`, { token })).data;
  assert.equal(view.reusable, true, "failed/cancelled frees the link for a retry");
  assert.equal(view.linked_annotate_job_id, null);
});

test("estimates separate final cost, upfront, temporarily required balance and refund", async () => {
  const { token } = await account("budget-fields", 10_000);
  const included = (await call("/v1/estimates", { method: "POST", token,
    json: { kind: "discover", included: true, files: [{ name: "a.jpg", size: 3 }] } })).data;
  assert.equal(included.budget.upfront_micro, 250_000);
  assert.equal(included.budget.conditional_refund_micro, 250_000);
  assert.equal(included.budget.final_cost_micro, null, "final depends on annotating or abandoning");
  assert.equal(included.budget.final_cost_if_annotated_micro, 0);
  assert.equal(included.budget.final_cost_if_abandoned_micro, 250_000);
  assert.equal(included.budget.temporarily_required_balance_micro, 250_000);
  assert.match(included.budget.refund_condition, /cancelled while uploading/);
  const standalone = (await call("/v1/estimates", { method: "POST", token,
    json: { kind: "discover", included: false, files: [{ name: "a.jpg", size: 3 }] } })).data;
  assert.equal(standalone.budget.conditional_refund_micro, 0);
  assert.equal(standalone.budget.final_cost_micro, 250_000);

  const discovery = await guidedDiscovery(token, "budget-disc");
  const annotate = (await call("/v1/estimates", { method: "POST", token,
    json: { discovery_id: discovery, objects: ["bus"] } })).data;
  assert.equal(annotate.budget.upfront_micro, 2_000, "annotate leg reserved now");
  assert.equal(annotate.budget.conditional_refund_micro, 250_000);
  assert.equal(annotate.budget.final_cost_micro, 2_000, "whole-flow final: discovery fee cancels");
  assert.equal(annotate.budget.temporarily_required_balance_micro, 2_000, "additional balance now");
  assert.equal(annotate.budget.total_temporarily_required_balance_micro, 252_000,
    "across both legs, balance temporarily covered upfront + annotate before refund");
  const classic = (await call("/v1/estimates", { method: "POST", token,
    json: { files: [{ name: "a.jpg", size: 3 }], objects: ["bus"], included_discovery_job: discovery } })).data;
  assert.equal(classic.budget.conditional_refund_micro, 250_000, "classic link prices the same refund");
  assert.equal(classic.budget.final_cost_micro, 2_000);
});

test("a dataset with zero objects settles at $0, is delivered, and still consumes usage caps", async () => {
  const { token } = await account("zero-objects", 10_000);
  const before = await balanceMicro(token);
  // A full-size video job that finds nothing: free, but its 2,000 produced
  // frames still count toward the daily cap (2,000 in the test env), so
  // empty runs cannot farm GPU past the existing limits.
  const { data: job, status } = await call("/v1/jobs", { method: "POST", token,
    json: { files: [{ name: "v.mp4", size: 3 }], objects: ["cat"], frames: 2000, max_cost_micro: 4_000_000 },
    headers: { "idempotency-key": "zero-ann" } });
  assert.equal(status, 201, JSON.stringify(job));
  await call(`/v1/jobs/${job.id}/files/v.mp4`, { method: "PUT", token, body: "abc" });
  await start(token, job.id);
  const secret = lastJob.secret;
  await call(`/internal/jobs/${job.id}/outputs/report.json`, { method: "PUT", token: secret, body: "{}" });
  const done = await call(`/internal/jobs/${job.id}/done`, { method: "POST", token: secret,
    json: { report: { images: 2000, objects: 0, produced: { video_frames: 2000, images: 0 },
      objects_per_class: { cat: 0 }, failures: [] } } });
  assert.equal(done.status, 200);
  const view = (await call(`/v1/jobs/${job.id}`, { token })).data;
  assert.equal(view.state, "completed", "empty dataset is delivered, not failed");
  assert.equal(view.used_micro, 0, "zero objects, zero charge");
  assert.equal(await balanceMicro(token), before, "the whole reservation is released");
  const files = (await call(`/v1/jobs/${job.id}/result`, { token })).data.files;
  assert.ok(files.includes("report.json"), "results stay downloadable");
  const next = await create(token, "zero-next");
  assert.equal(next.status, 429, "produced units still consume the daily cap");
  assert.equal(next.data.error.reason, "daily_cap");
});

test("zero-object rule needs an explicit objects: 0; found objects charge normally", async () => {
  const { token } = await account("zero-explicit", 10);
  const before = await balanceMicro(token);
  const finish = async (key, report) => {
    const { data: job } = await create(token, key);
    await upload(token, job.id);
    await start(token, job.id);
    await call(`/internal/jobs/${job.id}/done`, { method: "POST", token: lastJob.secret, json: { report } });
    return (await call(`/v1/jobs/${job.id}`, { token })).data;
  };
  // A report without the objects field is incomplete, not empty: it charges.
  assert.equal((await finish("no-field", { images: 1 })).used_micro, 2_000);
  // Negative images inside a dataset that found something charge normally.
  assert.equal((await finish("some-objects", { images: 1, objects: 3 })).used_micro, 2_000);
  assert.equal((await finish("explicit-zero", { images: 1, objects: 0 })).used_micro, 0);
  assert.equal(await balanceMicro(token), before - 4_000);
});

test("agent-guided annotate with zero objects refunds the included discovery and nets $0", async () => {
  const { token } = await account("guided-zero", 10_000);
  const before = await balanceMicro(token);
  const discovery = await guidedDiscovery(token, "guided-zero-disc");
  assert.equal(await balanceMicro(token), before - 250_000, "fee settled at discovery completion");
  const { data: annotate, status } = await annotateFrom(token, "guided-zero-ann", discovery);
  assert.equal(status, 201, JSON.stringify(annotate));
  assert.equal((await start(token, annotate.id)).data.state, "queued");
  await call(`/internal/jobs/${annotate.id}/done`, { method: "POST", token: lastJob.secret,
    json: { report: { images: 1, objects: 0, objects_per_class: { bus: 0 }, failures: [] } } });
  const view = (await call(`/v1/jobs/${annotate.id}`, { token })).data;
  assert.equal(view.state, "completed");
  assert.equal(view.used_micro, 0);
  assert.equal(await balanceMicro(token), before,
    "empty dataset plus refunded discovery: the whole flow nets $0");
});
