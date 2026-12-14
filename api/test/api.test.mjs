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
  return { status: response.status, data };
};

async function account(name, credits) {
  const email = `${name}-${run}@example.com`;
  const { data } = await call("/v1/admin/invites", { method: "POST", token: vars.ADMIN_SECRET, json: { email, credits: credits ?? 0, ref: email } });
  const invite = data.link.split("#")[1];
  const { data: device } = await call("/v1/auth/device", { method: "POST", headers: { "cf-connecting-ip": name + run } });
  const clientIp = `${name}-${run}`;
  assert.equal((await call("/v1/auth/token", { method: "POST", json: { device_code: device.device_code }, headers: { "cf-connecting-ip": clientIp } })).status, 202);
  await call("/activate", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": clientIp }, body: new URLSearchParams({ code: device.user_code, invite }).toString() });
  const { data: login } = await call("/v1/auth/token", { method: "POST", json: { device_code: device.device_code }, headers: { "cf-connecting-ip": clientIp } });
  assert.equal((await call("/v1/auth/token", { method: "POST", json: { device_code: device.device_code }, headers: { "cf-connecting-ip": clientIp } })).status, 400, "a device code works once");
  return { token: login.token, email };
}

const request = { files: [{ name: "a.jpg", size: 3 }], objects: ["cat"], max_credits: 5 };
const create = (token, key, extra = {}, headers = {}) => call("/v1/jobs", { method: "POST", token, json: { ...request, ...extra }, headers: { "idempotency-key": key, ...headers } });
const resume = { "x-spyglass-resume-sequence": "1" };
const balance = async (token) => (await call("/v1/credits", { token })).data.balance;
const upload = (token, id) => call(`/v1/jobs/${id}/files/a.jpg`, { method: "PUT", token, body: "abc" });
const start = (token, id) => call(`/v1/jobs/${id}/start`, { method: "POST", token });
const cancel = (token, id) => call(`/v1/jobs/${id}/cancel`, { method: "POST", token });

test("needs a token, and admin needs the admin secret", async () => {
  assert.equal((await call("/v1/credits")).status, 401);
  assert.equal((await call("/v1/admin/grants", { method: "POST", token: "wrong", json: {} })).status, 401);
});

test("rejects bad input and unaffordable or over-budget jobs", async () => {
  const { token } = await account("input", 1);
  assert.equal((await create(token, "a", { files: [{ name: "../x.jpg", size: 3 }] })).status, 400);
  assert.equal((await create(token, "b", { files: [{ name: "x.exe", size: 3 }] })).status, 400);
  assert.equal((await create(token, "c", { files: [{ name: "v.mp4", size: 3 }], frames: 100 })).data.error.code, "over_max_cost");
  assert.equal((await create(token, "d", { files: [{ name: "v.mp4", size: 3 }], frames: 4 })).data.error.code, "insufficient_credits");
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
  assert.equal((await create(token, "5")).status, 429);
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

test("failures are free; cancelling is free before processing and charged after", async () => {
  const { token } = await account("cancel", 5);
  const first = (await create(token, "1")).data;
  assert.equal((await cancel(token, first.id)).data.used, 0);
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
  assert.equal((await cancel(token, third.id)).data.used, 1);
  assert.equal(await balance(token), 4);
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
  const invite = () => call("/v1/admin/invites", { method: "POST", token: vars.ADMIN_SECRET, json: { email: `Guest-${run}@example.com`, credits: 30, ref: `beta-${run}` } });
  const malformedRef = await call("/v1/admin/invites", { method: "POST", token: vars.ADMIN_SECRET,
    json: { email: `Bad-${run}@example.com`, credits: 1, ref: `bad\nref-${run}` } });
  assert.equal(malformedRef.status, 400);
  const first = (await invite()).data;
  assert.equal(first.balance, 30);
  const again = (await invite()).data;
  assert.equal(again.balance, 30);
  assert.equal(again.link, first.link, "a retry must preserve the original working invite link");
  const exchange = await call("/v1/auth/invite", { method: "POST", json: { invite: first.link.split("#")[1] } });
  assert.equal(exchange.status, 200, "the retried link must still authorize an account");
  assert.match(again.message, /\/join#inv_/);
  const conflict = await call("/v1/admin/invites", { method: "POST", token: vars.ADMIN_SECRET,
    json: { email: `Guest-${run}@example.com`, credits: 31, ref: `beta-${run}` } });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.data.error.code, "invite_ref_conflict");
});

test("reissuing a replaced invite cannot revive the revoked link", async () => {
  const email = `rotate-${run}@example.com`;
  const issue = (ref, credits) => call("/v1/admin/invites", {
    method: "POST", token: vars.ADMIN_SECRET, json: { email, credits, ref },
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
  assert.equal((await post("/admin/approve", { email, credits: "7" })).status, 401);
  const cookie = (await post("/admin", { secret: vars.ADMIN_SECRET })).headers.get("set-cookie").split(";")[0];
  await post("/admin/approve", { email, credits: "7" }, cookie);
  const second = await (await post("/admin/approve", { email, credits: "7" }, cookie)).text();
  const invite = second.match(/join#(inv_[a-f0-9]{32})/)[1];
  const login = await call("/v1/auth/invite", { method: "POST", json: { invite }, headers: { "cf-connecting-ip": `join${run}` } });
  assert.equal(await balance(login.data.token), 7);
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
  assert.match(copied, /spyglass join "/);
  assert.match(copied, /--objects auto --discover-frames 5 --frames 50 --max-credits 100/);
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

test("cancelling a queued job is charged: the GPU was already called", async () => {
  const { token } = await account("queued", 3);
  const { data: job } = await create(token, "q");
  await upload(token, job.id);
  await start(token, job.id);
  assert.equal((await cancel(token, job.id)).data.used, 1);
  assert.equal(await balance(token), 2);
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
  assert.equal(limited.status, 429);
  assert.equal(limited.data.error.code, "rate_limited");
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
  assert.equal(limited.status, 429);
});

// Reaches into the local database, to set up states the API itself never leaves behind.
const sql = (command) => {
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("../node_modules/wrangler/bin/wrangler.js", import.meta.url)), "d1", "execute", "spyglass", "--local", "--command", command], { cwd: fileURLToPath(new URL("..", import.meta.url)), encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
};
const issue = (email, ref, credits) => call("/v1/admin/invites", { method: "POST", token: vars.ADMIN_SECRET, json: { email, credits, ref } });
const opens = async (link) => (await call("/v1/auth/invite", { method: "POST", json: { invite: link.split("#")[1] }, headers: { "cf-connecting-ip": `open${Math.random()}` } })).status;

test("retention removes terminal job metadata even after a prolonged cron outage", async () => {
  const { token } = await account("retention", 5);
  const job = (await create(token, "retention-old")).data;
  await cancel(token, job.id);
  const old = Math.floor(Date.now() / 1000) - 4 * 86400;
  sql(`UPDATE jobs SET updated_at = ${old} WHERE id = '${job.id}'`);
  const before = (await call("/v1/credits", { token })).data.balance;
  const scheduled = await fetch(`${API}/cdn-cgi/local/scheduled`);
  assert.equal(scheduled.status, 200);
  assert.equal((await call(`/v1/jobs/${job.id}`, { token })).status, 404);
  assert.equal((await call("/v1/credits", { token })).data.balance, before, "billing ledger is retained");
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
  assert.equal(retry.data.balance, 15);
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
    assert.equal(replacement.data.balance, 4);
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

test("discover jobs reserve per sampled frame and settle on the actual count", async () => {
  const { token } = await account("discover", 500);
  const estimate = await call("/v1/estimates", { method: "POST", token,
    json: { kind: "discover", files: [{ name: "v.mp4", size: 3 }], frames: 5 } });
  assert.equal(estimate.data.max_credits, 50);
  assert.equal(estimate.data.config.kind, "discover");
  const tooMany = await call("/v1/estimates", { method: "POST", token,
    json: { kind: "discover", files: [{ name: "v.mp4", size: 3 }], frames: 21 } });
  assert.equal(tooMany.status, 400);

  // Photo-only input: one photo can sample at most one frame, so the
  // default 20-frame cap must not reserve 200 credits.
  const photoEstimate = await call("/v1/estimates", { method: "POST", token,
    json: { kind: "discover", files: [{ name: "a.jpg", size: 3 }] } });
  assert.equal(photoEstimate.data.max_credits, 10);
  assert.equal(photoEstimate.data.config.frames, 1);
  const { data: job } = await call("/v1/jobs", { method: "POST", token,
    json: { kind: "discover", files: [{ name: "a.jpg", size: 3 }], max_credits: 10 },
    headers: { "idempotency-key": "disc-1" } });
  assert.equal(job.reserved, 10, "accepted at the real maximum, not the frame cap");
  assert.equal(await balance(token), 490);
  const byKey = await call("/v1/jobs?request_key=disc-1", { token });
  assert.equal(byKey.data.job.id, job.id, "idempotency lookup finds the job without creating");
  const missing = await call("/v1/jobs?request_key=nope", { token });
  assert.equal(missing.data.job, null);
  await upload(token, job.id);
  assert.equal((await start(token, job.id)).data.state, "queued");
  assert.equal(lastJob.config.kind, "discover", "discover jobs route to the discover service");
  const secret = lastJob.secret;
  await call(`/internal/jobs/${job.id}/outputs/frames%2Fframe_000.jpg`, { method: "PUT", token: secret, body: "img" });
  const report = { kind: "discover", sampled_frames: 1, credits: 10, images: 10,
    concepts: [{ name: "cat", categories: { animal: 1 }, frames_seen: 1, example_phrases: ["a cat"], frame_indices: [0] }],
    failures: [] };
  assert.equal((await call(`/internal/jobs/${job.id}/done`, { method: "POST", token: secret, json: { report } })).status, 200);
  const done = (await call(`/v1/jobs/${job.id}`, { token })).data;
  assert.equal(done.used, 10, "settled on sampled frames, not the reservation");
  assert.equal(await balance(token), 490);
  assert.equal(done.report.concepts[0].name, "cat");
  assert.equal(done.report.concepts[0].verified, null, "unambiguous concepts are not verified");
  const files = (await call(`/v1/jobs/${job.id}/result`, { token })).data.files;
  assert.ok(files.includes("concepts.json"));
  assert.ok(files.includes("frames/frame_000.jpg"));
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
    const third = await create(token, "cap-c", { files: [{ name: "v.mp4", size: 3 }], frames: 300, max_credits: 300 });
    assert.equal(third.status, 429, "19,800 purged units + 300 exceeds the 20,000 monthly cap");
    assert.equal(third.data.error.code, "limit_reached");
  } finally {
    sql(`UPDATE ledger SET units = CASE kind WHEN 'reservation' THEN 1 ELSE 0 END WHERE ref IN ('${jobs[0]}', '${jobs[1]}') AND kind IN ('reservation', 'capture')`);
  }
});
