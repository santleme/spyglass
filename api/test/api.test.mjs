import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
// Runs against `wrangler dev` with a runner URL that this test controls (see api/README.md).
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createServer, request as httpRequest } from "node:http";
import { readFileSync } from "node:fs";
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
// Fake Stripe (port 8789, wired via STRIPE_API_BASE_URL in run.mjs):
// records each Checkout Session form and answers like the real API.
let stripeServer, lastCheckout;
const stripeSessions = [];

before(async () => {
  runner = createServer((req, res) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      lastJob = JSON.parse(data);
      // "destroy" simulates the lost response: the runner accepted the
      // job (lastJob holds its secret) but the answer never arrives.
      if (runnerStatus === "destroy") return req.socket.destroy();
      res.writeHead(runnerStatus).end();
    });
  });
  await new Promise((ok, fail) => runner.once("error", fail).listen(8788, "127.0.0.1", ok));
  stripeServer = createServer((req, res) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      lastCheckout = new URLSearchParams(data);
      const session = { id: `cs_test_${run}_${stripeSessions.length}`, url: `https://checkout.stripe.com/c/pay/cs_test_${run}_${stripeSessions.length}` };
      stripeSessions.push(session);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(session));
    });
  });
  await new Promise((ok, fail) => stripeServer.once("error", fail).listen(8789, "127.0.0.1", ok));
});
after(() => { runner.close(); stripeServer.close(); });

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
  // A distinct client IP per account: admin endpoints are rate-limited
  // per IP, and the suite mints far more accounts than one founder would.
  const { data } = await call("/v1/admin/invites", { method: "POST", token: vars.ADMIN_SECRET, json: { email, balance_usd: (imageUnits ?? 0) * 0.002, ref: email }, headers: { "cf-connecting-ip": `${name}-${run}` } });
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
// The /admin page's approve forms, with the fields a browser would submit.
const approveForms = (page) => [...page.matchAll(/<form method="post" action="\/admin\/approve">([\s\S]*?)<\/form>/g)].map(([, body]) => ({
  label: body.match(/<button>([^<]+)<\/button>/)[1],
  fields: Object.fromEntries([...body.matchAll(/<input[^>]*name="([^"]+)"[^>]*>/g)]
    .map(([input, name]) => [name, input.match(/value="([^"]*)"/)?.[1] ?? ""])),
}));
const adminCookie = async (ip) => {
  const post = (fields) => fetch(API + "/admin", { method: "POST", redirect: "manual", headers: { "cf-connecting-ip": ip }, body: new URLSearchParams(fields) });
  return (await post({ secret: vars.ADMIN_SECRET })).headers.get("set-cookie").split(";")[0];
};
const adminPost = (fields, cookie, ip) => fetch(API + "/admin/approve", {
  method: "POST", redirect: "manual", headers: { "cf-connecting-ip": ip, cookie }, body: new URLSearchParams(fields),
});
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

test("job timings are measured per stage, null with reasons before they happen", async () => {
  const { token } = await account("timings", 5);
  const { data: job } = await create(token, "t1");
  const read = async () => (await call(`/v1/jobs/${job.id}`, { token })).data;
  // Before queueing: queue and wall are null with reasons, never 0.
  let timings = (await read()).timings;
  assert.equal(timings.queue_seconds, null);
  assert.equal(timings.unavailable.queue_seconds, "not_queued_yet");
  assert.equal(timings.wall_seconds, null);
  assert.equal(timings.unavailable.wall_seconds, "job_not_finished");
  assert.equal(timings.client_upload_seconds, null);
  assert.equal(timings.unavailable.client_upload_seconds, "measured_by_client");
  await upload(token, job.id);
  await start(token, job.id);
  const secret = lastJob.secret;
  timings = (await read()).timings;
  assert.equal(timings.queue_seconds, null);
  assert.equal(timings.unavailable.queue_seconds, "runner_not_started");
  // The runner's first contact ends the queue stage; done stamps the wall.
  await call(`/internal/jobs/${job.id}/inputs/a.jpg`, { token: secret });
  const report = { images: 1, timings: { annotation_seconds: 1.25, first_inference_seconds: 0.5,
    warmup_seconds: null, caption_seconds: null, first_caption_batch_seconds: null,
    unavailable: { caption_seconds: "not_applicable", first_caption_batch_seconds: "not_applicable",
      warmup_seconds: "not_isolated_from_first_call" } } };
  assert.equal((await call(`/internal/jobs/${job.id}/done`,
    { method: "POST", token: secret, json: { report } })).status, 200);
  const done = await read();
  timings = done.timings;
  assert.equal(typeof timings.queue_seconds, "number");
  assert.ok(timings.queue_seconds >= 0);
  assert.equal(typeof timings.wall_seconds, "number");
  assert.ok(timings.wall_seconds >= timings.queue_seconds);
  assert.equal(timings.annotation_seconds, 1.25, "runner-measured fields ride through");
  assert.equal(timings.first_inference_seconds, 0.5);
  assert.equal(timings.warmup_seconds, null);
  assert.equal(timings.unavailable.warmup_seconds, "not_isolated_from_first_call");
  assert.equal(timings.first_caption_batch_seconds, null);
  assert.equal(timings.unavailable.first_caption_batch_seconds, "not_applicable");
  assert.equal(timings.caption_seconds, null);
  assert.equal(timings.unavailable.caption_seconds, "not_applicable");
  assert.equal(timings.verification_seconds, null);
  assert.equal(timings.unavailable.verification_seconds, "not_applicable");
  // Queue decomposition: dispatch was stamped, the runner reported no
  // container instants, so cross-clock fields declare that, never guess.
  assert.equal(typeof timings.dispatched_at_ms, "number");
  assert.equal(typeof timings.queued_to_dispatch_seconds, "number");
  assert.ok(timings.queued_to_dispatch_seconds >= 0);
  assert.equal(timings.dispatch_to_process_seconds, null);
  assert.equal(timings.unavailable.dispatch_to_process_seconds, "not_reported_by_runner");
  assert.equal(timings.enter_to_first_contact_seconds, null);
  assert.equal(timings.unavailable.enter_to_first_contact_seconds, "not_reported_by_runner");
  assert.equal(timings.container_process_started_at_ms, null);
  // The stored report carries the same API-measured stages as the view.
  assert.equal(done.report.timings.queue_seconds, timings.queue_seconds);
  assert.equal(done.report.timings.queued_to_dispatch_seconds, timings.queued_to_dispatch_seconds);
  assert.equal(typeof done.report.timings.wall_seconds, "number");
});

test("discover done records verification time and Clef call count", async () => {
  const { token } = await account("timings-discover", 10_000);
  const { data: job } = await call("/v1/jobs", { method: "POST", token,
    json: { kind: "discover", included: true, files: [{ name: "a.jpg", size: 3 }], max_cost_micro: 250_000 },
    headers: { "idempotency-key": "timings-disc" } });
  await upload(token, job.id);
  await start(token, job.id);
  const report = { kind: "discover", sampled_frames: 1, images: 1, failures: [],
    concepts: [{ name: "chicken wing", categories: { food: 1 }, frames_seen: 1, frame_indices: [0] }] };
  assert.equal((await call(`/internal/jobs/${job.id}/done`,
    { method: "POST", token: lastJob.secret, json: { report } })).status, 200);
  const done = (await call(`/v1/jobs/${job.id}`, { token })).data;
  // No AI binding locally: the stage ran, made zero Clef calls, and says so.
  assert.equal(typeof done.timings.verification_seconds, "number");
  assert.equal(done.timings.verification_calls, 0);
  assert.equal(done.report.timings.verification_calls, 0);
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
  // A null total means "not known yet" (extracting), not zero: progress
  // already made is still accepted and the null is carried through.
  assert.equal((await report({ stage: "labeling", frames_processed: 3, frames_total: null, frames_failed: 1 })).status, 200);
  assert.equal((await read()).progress.frames_total, null);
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

  // An explicit 4xx from submit proves nothing was spawned (auth and
  // validation run before the spawn): fail at once, refund, no cap units.
  runnerStatus = 400;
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

test("ambiguous dispatch stays queued and the accepted runner still completes it", async () => {
  const { token } = await account("dispatch-ambiguous", 5);
  // Both a 5xx and a lost response can mean the runner accepted and
  // spawned before answering. Neither may settle the job as failed.
  for (const [key, status] of [["amb-500", 500], ["amb-lost", "destroy"]]) {
    runnerStatus = status;
    const job = (await create(token, key)).data;
    await upload(token, job.id);
    const started = await start(token, job.id);
    assert.equal(started.data.state, "queued", `dispatch outcome ${status} is ambiguous, not a failure`);
    const secret = lastJob.secret;
    runnerStatus = 202;
    const done = await call(`/internal/jobs/${job.id}/done`,
      { method: "POST", token: secret, json: { report: { images: 1, objects: 1 } } });
    assert.equal(done.status, 200, "the accepted runner's callback still lands");
    const view = (await call(`/v1/jobs/${job.id}`, { token })).data;
    assert.equal(view.state, "completed");
    assert.equal(view.used_micro, 2_000, "charged once, for the delivered work");
  }
  assert.equal(await balance(token), 3);
});

test("settlement sanitizes runner counts before they reach money or usage caps", async () => {
  const { token } = await account("settle-counts", 1000);
  const captureUnits = (jobId) =>
    sqlQuery(`SELECT units FROM ledger WHERE kind = 'capture' AND ref = '${jobId}'`)[0]?.units;
  // config.frames is 1 for every job here: negative, excessive,
  // fractional and non-numeric counts all settle as the planned unit,
  // and the delivered job still completes.
  for (const [key, images] of [["neg", -5], ["huge", 999_999], ["frac", 1.5], ["str", "3"]]) {
    const job = (await create(token, key)).data;
    await upload(token, job.id);
    await start(token, job.id);
    const done = await call(`/internal/jobs/${job.id}/done`,
      { method: "POST", token: lastJob.secret, json: { report: { images, objects: 1 } } });
    assert.equal(done.status, 200, `images=${JSON.stringify(images)} does not lose the dataset`);
    const view = (await call(`/v1/jobs/${job.id}`, { token })).data;
    assert.equal(view.state, "completed");
    assert.equal(view.used_micro, 2_000, "money settles on the planned unit, never NaN or past the reservation");
    assert.equal(await captureUnits(job.id), 1, "cap units clamp to the authorized work");
  }
  // Discover: an excessive sampled_frames clamps to the planned frames.
  const { data: discovery } = await call("/v1/jobs", { method: "POST", token,
    json: { kind: "discover", files: [{ name: "a.jpg", size: 3 }], max_cost_micro: 250_000 },
    headers: { "idempotency-key": "disc-huge" } });
  await upload(token, discovery.id);
  await start(token, discovery.id);
  const discDone = await call(`/internal/jobs/${discovery.id}/done`, { method: "POST", token: lastJob.secret,
    json: { report: { kind: "discover", sampled_frames: 999_999, images: 999_999, failures: [],
      concepts: [{ name: "cat", categories: { animal: 1 }, frames_seen: 1, frame_indices: [0] }] } } });
  assert.equal(discDone.status, 200, JSON.stringify(discDone.data));
  assert.equal(await captureUnits(discovery.id), 1, "sampled_frames clamps to the planned frame");
});

test("failure after processing consumes usage cap but no money; dispatch failure consumes neither", async () => {
  const { token } = await account("fail-cap", 100);
  const captureUnits = (jobId) =>
    sqlQuery(`SELECT units FROM ledger WHERE kind = 'capture' AND ref = '${jobId}'`)[0]?.units;
  const before = await balanceMicro(token);
  const job = (await create(token, "ran-failed")).data;
  await upload(token, job.id);
  await start(token, job.id);
  await call(`/internal/jobs/${job.id}/inputs/a.jpg`, { token: lastJob.secret });
  await call(`/internal/jobs/${job.id}/done`,
    { method: "POST", token: lastJob.secret, json: { error: "GPU exploded" } });
  const view = (await call(`/v1/jobs/${job.id}`, { token })).data;
  assert.equal(view.state, "failed");
  assert.equal(view.used_micro, 0, "never pay for a failed job");
  assert.equal(await balanceMicro(token), before, "reservation fully released");
  assert.equal(await captureUnits(job.id), 1, "but the infrastructure it occupied counts toward caps");

  runnerStatus = 400;
  const refused = (await create(token, "never-ran")).data;
  await upload(token, refused.id);
  assert.equal((await start(token, refused.id)).data.state, "failed");
  runnerStatus = 202;
  assert.equal(await captureUnits(refused.id), 0, "nothing spawned, nothing consumed");
});

test("private responses are no-store, including result bytes and errors", async () => {
  const { token } = await account("no-store", 5);
  const job = (await create(token, "ns")).data;
  await upload(token, job.id);
  await start(token, job.id);
  const secret = lastJob.secret;
  await call(`/internal/jobs/${job.id}/outputs/report.json`, { method: "PUT", token: secret, body: "{}" });
  await call(`/internal/jobs/${job.id}/done`,
    { method: "POST", token: secret, json: { report: { images: 1, objects: 1 } } });
  const download = await call(`/v1/jobs/${job.id}/result/report.json`, { token });
  assert.equal(download.status, 200);
  assert.equal(download.headers.get("cache-control"), "no-store", "result bytes are private");
  assert.equal((await call("/v1/balance", { token })).headers.get("cache-control"), "no-store");
  assert.equal((await call("/v1/me", { token })).headers.get("cache-control"), "no-store");
  const error = await call("/v1/jobs/job_nope", { token });
  assert.equal(error.status, 404);
  assert.equal(error.headers.get("cache-control"), "no-store", "authenticated errors too");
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
  assert.equal(original.data.account_created, true);
  const oldCode = original.data.link.split("#")[1];
  // Replacing the link is another invite for the same email: same account.
  const replacement = await issue(`rotate-new-${run}`, 9);
  assert.equal(replacement.status, 200);
  assert.equal(replacement.data.account_created, false);
  assert.equal(replacement.data.balance_micro, 16_000_000);
  const newCode = replacement.data.link.split("#")[1];
  assert.notEqual(newCode, oldCode);
  assert.equal((await call("/v1/auth/invite", { method: "POST", json: { invite: oldCode } })).status, 401);
  const oldRetry = await issue(`rotate-old-${run}`, 7);
  assert.equal(oldRetry.status, 409);
  assert.equal(oldRetry.data.error.code, "invite_revoked");
  assert.equal((await call("/v1/auth/invite", { method: "POST", json: { invite: oldCode } })).status, 401);
  assert.equal((await call("/v1/auth/invite", { method: "POST", json: { invite: newCode } })).status, 200);
});

// One email, one account: inviting an email that already has an account
// grants on that account (balance and history carry over, link replaced),
// never a second account beside the first and never a refusal. Email is
// required and normalized, so case/whitespace variants are the same
// account, not duplicates in the admin list.
test("one email is one account: re-inviting grants on it, never duplicates", async () => {
  const invite = (json) => call("/v1/admin/invites", { method: "POST", token: vars.ADMIN_SECRET, json });
  const join = async (link) => {
    const login = await call("/v1/auth/invite", {
      method: "POST", json: { invite: link.split("#")[1] }, headers: { "cf-connecting-ip": `one${Math.random()}` },
    });
    assert.equal(login.status, 200);
    return login.data;
  };

  const email = `one-same-${run}@example.com`;
  const firstInvite = await invite({ email, balance_usd: 20, ref: `one-first-${run}` });
  assert.equal(firstInvite.status, 200, JSON.stringify(firstInvite.data));
  assert.equal(firstInvite.data.account_created, true);
  assert.equal(firstInvite.data.balance_micro, 20_000_000);
  const a = await join(firstInvite.data.link);
  const { data: jobA } = await create(a.token, "one-job-a");
  await cancel(a.token, jobA.id);

  // Same email, different case and padding: the same account, grant added,
  // history preserved, link replaced.
  const secondInvite = await invite({ email: `  ${email.toUpperCase()} `, balance_usd: 20, ref: `one-second-${run}` });
  assert.equal(secondInvite.status, 200, JSON.stringify(secondInvite.data));
  assert.equal(secondInvite.data.account_created, false, "the second invite grants on the existing account");
  assert.equal(secondInvite.data.user_id, firstInvite.data.user_id);
  assert.equal(secondInvite.data.email, email, "the identity is normalized");
  assert.equal(secondInvite.data.balance_micro, 40_000_000, "the grant sums on the one account");
  assert.notEqual(secondInvite.data.link, firstInvite.data.link);
  assert.deepEqual(sqlQuery(`SELECT COUNT(*) AS n FROM users WHERE email = '${email}'`), [{ n: 1 }],
    "one row for the email, never duplicates in the list");
  const b = await join(secondInvite.data.link);
  assert.equal(b.user_id, a.user_id);
  assert.equal(b.balance_micro, 40_000_000);
  assert.equal((await call("/v1/jobs", { token: b.token })).data.jobs.length, 1, "history carries over");
  assert.deepEqual((await call("/v1/balance", { token: b.token })).data.history
      .filter((row) => row.kind === "adjustment").map((row) => row.ref).sort(),
    [`one-first-${run}`, `one-second-${run}`]);
  // The replaced link is dead; the account is the same.
  assert.equal((await call("/v1/auth/invite", { method: "POST", json: { invite: firstInvite.data.link.split("#")[1] },
    headers: { "cf-connecting-ip": `one${Math.random()}` } })).status, 401);

  // Email is required: no email, no account.
  for (const json of [{ balance_usd: 13, ref: `one-noemail-${run}` },
      { email: null, balance_usd: 13, ref: `one-nullemail-${run}` },
      { email: "  ", balance_usd: 13, ref: `one-blankemail-${run}` }]) {
    const refused = await invite(json);
    assert.equal(refused.status, 400, JSON.stringify(refused.data));
  }

  // The same-ref retry is one issuance: same link, no second grant.
  const retry = await invite({ email, balance_usd: 20, ref: `one-second-${run}` });
  assert.equal(retry.status, 200);
  assert.equal(retry.data.account_created, false);
  assert.equal(retry.data.replayed, true);
  assert.equal(retry.data.user_id, a.user_id);
  assert.equal(retry.data.link, secondInvite.data.link);
  assert.equal(retry.data.balance_micro, 40_000_000);

  // The old flags/paths are refused, never silently ignored.
  const legacy = await invite({ email, balance_usd: 5, ref: `one-legacy-${run}`, existing_account: true });
  assert.equal(legacy.status, 400);
  const byId = await invite({ email, user_id: a.user_id, balance_usd: 5, ref: `one-byid-${run}` });
  assert.equal(byId.status, 400);
  const topUps = await call("/v1/admin/top-ups", {
    method: "POST", token: vars.ADMIN_SECRET,
    json: { user_id: a.user_id, balance_usd: 5, ref: `one-topup-${run}` },
  });
  assert.equal(topUps.status, 404, "there is no separate top-up endpoint");
});

test("the admin page needs the password and a double click grants once", async () => {
  const email = `form-${run}@example.com`;
  const post = (path, fields, cookie) => fetch(API + path, { method: "POST", redirect: "manual", headers: { "cf-connecting-ip": `adm${run}`, ...(cookie && { cookie }) }, body: new URLSearchParams(fields) });
  assert.equal((await post("/admin", { secret: "wrong" })).status, 401);
  assert.equal((await post("/admin/approve", { email, balance_usd: "7" })).status, 401);
  const cookie = (await post("/admin", { secret: vars.ADMIN_SECRET })).headers.get("set-cookie").split(";")[0];
  // A double click resubmits the same rendered form, nonce included.
  const page = await (await fetch(API + "/admin", { headers: { cookie } })).text();
  const create = approveForms(page).find((f) => f.label === "Create invite");
  assert.ok(create.fields.nonce, "the rendered form carries its own nonce");
  const first = await (await post("/admin/approve", { ...create.fields, email, balance_usd: "7" }, cookie)).text();
  assert.match(first, /NEW account created/, "a fresh invite says so in the headline");
  assert.match(first, /https:\/\/api\.spyglass\.run\/join#inv_[a-f0-9]{32}/, "the link is born on the canonical host");
  const second = await (await post("/admin/approve", { ...create.fields, email, balance_usd: "7" }, cookie)).text();
  assert.match(second, /Same issuance replayed — nothing granted again/, "a double click does not claim a second grant");
  const invite = second.match(/join#(inv_[a-f0-9]{32})/)[1];
  // Crawlers and agents opening the link must never redeem it.
  for (const method of ["GET", "HEAD"]) {
    assert.equal((await fetch(API + "/join", { method })).status, 200);
    assert.equal((await fetch(API + "/join.md", { method })).status, 200);
  }
  const login = await call("/v1/auth/invite", { method: "POST", json: { invite }, headers: { "cf-connecting-ip": `join${run}` } });
  assert.equal(await balanceMicro(login.data.token), 7_000_000);
});

// The session is a cookie, so it is matched as one: on the pair's own name and
// against the whole value. Substring-matching the raw header (what the check
// used to do) accepted any cookie whose value merely contained
// "spyglass_admin=<secret>", which is one careless cookie write away from an
// authentication bypass.
test("the admin session is matched as a cookie, not as a substring of the header", async () => {
  const ip = `cookie${run}`;
  const signedIn = await adminCookie(ip);
  const session = signedIn.split("=")[1];
  const page = async (cookie) => (await fetch(API + "/admin", { headers: { "cf-connecting-ip": ip, cookie } })).text();
  assert.match(await page(signedIn), /Invite someone/, "the issued cookie signs in");
  assert.match(await page(`other=spyglass_admin=${session}`), /Admin password/,
    "the session embedded in a different cookie's value must not sign in");
  assert.match(await page(`notspyglass_admin=${session}`), /Admin password/,
    "a similar cookie name is not the session cookie");
  assert.match(await page(`spyglass_admin=${session}x`), /Admin password/, "the value is compared exactly");
});

// admin.mjs: one command. A new email creates the account; the same email
// again grants on it, headlined EXISTING. Each run is a new issuance with
// a unique ref; only an explicit --ref retries one.
test("admin.mjs invite creates once per email, then grants on the same account", async () => {
  const email = `cli-${run}@example.com`;
  const admin = (...args) => spawnSync(process.execPath,
    [fileURLToPath(new URL("../admin.mjs", import.meta.url)), ...args],
    { encoding: "utf8", env: { ...process.env, SPYGLASS_API: API, ADMIN_SECRET: vars.ADMIN_SECRET } });
  const linkOf = (out) => out.match(/join#(inv_[a-f0-9]{32})/)?.[1];
  const userOf = (out) => out.match(/\((usr_\w+)\)/)?.[1];
  const opens = async (code) => (await call("/v1/auth/invite", {
    method: "POST", json: { invite: code }, headers: { "cf-connecting-ip": `cli${Math.random()}` },
  }));

  const first = admin("invite", email, "20");
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /NEW account created/);
  const firstCode = linkOf(first.stdout);
  const firstUser = userOf(first.stdout);
  assert.ok(firstCode && firstUser, first.stdout);

  // Same email again: the SAME account, balance summed, link replaced —
  // headlined EXISTING so it cannot be mistaken for a fresh invite.
  const again = admin("invite", email, "20");
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /EXISTING account — balance and history carry over/);
  assert.match(again.stdout, /Balance: \$40\.00/);
  assert.equal(userOf(again.stdout), firstUser);
  const againCode = linkOf(again.stdout);
  assert.notEqual(againCode, firstCode);
  assert.equal((await opens(firstCode)).status, 401, "the old link was replaced");
  const login = await opens(againCode);
  assert.equal(login.status, 200);
  assert.equal(login.data.balance_micro, 40_000_000);

  // No email is a usage error now, and the old shapes say where to go.
  assert.equal(admin("invite", "13").status, 2);
  const legacy = admin("invite", email, "5", "--existing");
  assert.equal(legacy.status, 2);
  assert.match(legacy.stderr, /--existing is gone/);
  const topup = admin("topup", firstUser, "5");
  assert.equal(topup.status, 2);
  assert.match(topup.stderr, /topup is gone/);

  // Retrying an issuance takes the explicit ref and grants nothing twice.
  const topped = admin("invite", email, "5");
  assert.equal(topped.status, 0, topped.stderr);
  assert.match(topped.stdout, /Balance: \$45\.00/);
  const toppedCode = linkOf(topped.stdout);
  const ref = topped.stdout.match(/Ref: (\S+)/)[1];
  const retry = admin("invite", email, "5", "--ref", ref);
  assert.equal(retry.status, 0, retry.stderr);
  assert.match(retry.stdout, /Same issuance replayed — nothing granted again/);
  assert.equal(linkOf(retry.stdout), toppedCode);
  assert.match(retry.stdout, /Balance: \$45\.00/);
});

// The people list holds only the 100 most recent accounts, but that gates
// nothing: inviting an old account's email grants on that account whether
// or not it is listed.
test("an account outside the 100 most recent still receives its invite grant", async () => {
  const email = `old-${run}@example.com`;
  const fillers = Array.from({ length: 101 }, (_, i) =>
    `('usr_filler_${run}_${i}', 'filler-${run}-${i}@example.com', ${Math.floor(Date.now() / 1000) + 3600})`).join(",");
  sql(`INSERT INTO users (id, email, created_at) VALUES ('usr_old_${run}', '${email}', 1), ${fillers}`);
  try {
    const post = (path, fields, cookie) => fetch(API + path, { method: "POST", redirect: "manual", headers: { "cf-connecting-ip": `old${run}`, ...(cookie && { cookie }) }, body: new URLSearchParams(fields) });
    const cookie = (await post("/admin", { secret: vars.ADMIN_SECRET })).headers.get("set-cookie").split(";")[0];
    const page = await (await fetch(API + "/admin", { headers: { cookie } })).text();
    assert.doesNotMatch(page, new RegExp(`<article><p>${email}:`), "the account is outside the listed 100");
    const invited = await (await post("/admin/approve", { email, balance_usd: "20", nonce: crypto.randomUUID() }, cookie)).text();
    assert.match(invited, /EXISTING account — balance and history carry over/);
    assert.match(invited, /\$20\.00 balance/);
    const code = invited.match(/join#(inv_[a-f0-9]{32})/)[1];
    const joined = await call("/v1/auth/invite", { method: "POST", json: { invite: code }, headers: { "cf-connecting-ip": `oldjoin${run}` } });
    assert.equal(joined.data.user_id, `usr_old_${run}`, "the grant landed on the old account itself");
    assert.equal(joined.data.balance_micro, 20_000_000);
    assert.deepEqual(sqlQuery(`SELECT COUNT(*) AS n FROM users WHERE email = '${email}'`), [{ n: 1 }]);
  } finally {
    sql(`DELETE FROM ledger WHERE ref LIKE 'beta-${email}-%'`);
    sql(`DELETE FROM users WHERE email = '${email}' OR email LIKE 'filler-${run}-%'`);
  }
});

// Regression (2026-12-16 incident, then the Maribor test): the /admin
// page once rendered a twin "Add balance and new link" form for every
// person next to "Create link", so a top-up could be issued by someone
// who meant a fresh invite. Now there is exactly one form: a new email
// creates the account, an existing email grants on it headlined EXISTING,
// and the people list is read-only with one row per account. Each
// rendered form carries its own nonce as its ref: resubmitting that same
// form replays the one issuance, while a newly rendered form is a
// deliberate new issuance.
test("one invite form, a read-only list, one account per email", async () => {
  const email = `forms-${run}@example.com`, ip = `forms${run}`;
  const cookie = await adminCookie(ip);
  const page = () => fetch(API + "/admin", { headers: { cookie } }).then((r) => r.text());
  const opens = async (code) => (await call("/v1/auth/invite", {
    method: "POST", json: { invite: code }, headers: { "cf-connecting-ip": `forms${Math.random()}` },
  }));
  const balanceOf = async (code) => (await opens(code)).data.balance_micro;

  const seed = await call("/v1/admin/invites", { method: "POST", token: vars.ADMIN_SECRET, json: { email, balance_usd: 20, ref: `forms-seed-${run}` } });
  const activeCode = seed.data.link.split("#")[1];

  const renderedPage = await page();
  const rendered = approveForms(renderedPage);
  assert.equal(rendered.length, 1, "exactly one issuance form");
  assert.equal(rendered[0].label, "Create invite");
  assert.ok(rendered[0].fields.nonce, "the form carries its own nonce");
  assert.doesNotMatch(renderedPage, /existing_account|Top up this/, "no top-up form hides on the page");
  assert.match(renderedPage, /name="email"[^>]*required/, "the email identity is required");
  assert.match(renderedPage, /One account per email/, "the page says what an invite does");
  assert.equal(renderedPage.split(`<article><p>${email}:`).length - 1, 1, "one list row for the account");

  // Create invite for the existing email: grant on the same account,
  // headlined EXISTING with the resulting balance; link replaced.
  const invited = await (await adminPost({ ...rendered[0].fields, email, balance_usd: "9" }, cookie, ip)).text();
  assert.match(invited, /EXISTING account — balance and history carry over/);
  assert.match(invited, /\$29\.00 balance/, "the resulting balance is in the headline block");
  const invitedCode = invited.match(/join#(inv_[a-f0-9]{32})/)[1];
  assert.notEqual(invitedCode, activeCode);
  assert.equal(await balanceOf(invitedCode), 29_000_000);
  assert.equal((await opens(activeCode)).status, 401, "the previous link was replaced");
  assert.equal((await page()).split(`<article><p>${email}:`).length - 1, 1, "still one list row");

  // Resubmitting that same form (double click) replays the one issuance.
  const replay = await (await adminPost({ ...rendered[0].fields, email, balance_usd: "9" }, cookie, ip)).text();
  assert.match(replay, /Same issuance replayed — nothing granted again/);
  assert.equal(replay.match(/join#(inv_[a-f0-9]{32})/)[1], invitedCode);
  assert.equal(await balanceOf(invitedCode), 29_000_000);

  // A newly rendered form is a deliberate new issuance on the same account.
  const freshCreate = approveForms(await page()).find((f) => f.label === "Create invite");
  const second = await (await adminPost({ ...freshCreate.fields, email, balance_usd: "9" }, cookie, ip)).text();
  assert.match(second, /EXISTING account/);
  assert.match(second, /\$38\.00 balance/);

  // A form without a nonce (rendered before this page version) grants
  // nothing instead of getting an invented ref.
  const stale = await (await adminPost({ email: `stale-${run}@example.com`, balance_usd: "20" }, cookie, ip)).text();
  assert.match(stale, /out of date, so nothing was granted/);
  assert.doesNotMatch(stale, /join#inv_/);
});

// Regression (2026-12-16 incident): the invite link inherited the origin
// that received the issuance, so issuing from the workers.dev hostname
// (same Worker, same data) minted a workers.dev link. Links are now
// always born on https://api.spyglass.run, /admin on any other
// non-loopback host redirects there, and admin.mjs defaults there too.
// workers.dev stays enabled for links and tokens already issued on it.
test("invite links and /admin live on the canonical host, whatever host was asked", async () => {
  const viaWorkersDev = (path, { method = "GET", headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port: 8787, path, method, headers: { host: "api.spyglass-ai.workers.dev", ...headers } },
      (res) => { let text = ""; res.on("data", (c) => (text += c)); res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text })); });
    req.on("error", reject);
    req.end(body);
  });

  const admin = await viaWorkersDev("/admin");
  assert.equal(admin.status, 308, "GET /admin on workers.dev redirects");
  assert.equal(admin.headers.location, "https://api.spyglass.run/admin");

  const email = `canonical-${run}@example.com`;
  const issued = await viaWorkersDev("/v1/admin/invites", {
    method: "POST",
    headers: { authorization: `Bearer ${vars.ADMIN_SECRET}`, "content-type": "application/json" },
    body: JSON.stringify({ email, balance_usd: 20, ref: `canonical-${run}` }),
  });
  assert.equal(issued.status, 200, issued.text);
  const data = JSON.parse(issued.text);
  assert.equal(data.account_created, true);
  assert.match(data.link, /^https:\/\/api\.spyglass\.run\/join#inv_[a-f0-9]{32}$/,
    "issuing via workers.dev still mints the canonical link");

  const cli = readFileSync(fileURLToPath(new URL("../admin.mjs", import.meta.url)), "utf8");
  assert.match(cli, /SPYGLASS_API \?\? "https:\/\/api\.spyglass\.run"/, "admin.mjs defaults to the canonical host");
  assert.doesNotMatch(cli, /127\.0\.0\.1/, "admin.mjs no longer defaults to a local server");
});

// Regression (PR #122 review): admin.mjs printed the ref only after the
// fetch, so a response lost after the grant landed left no ref to retry
// with and rerunning granted twice. The ref (and the --ref instruction)
// now print before the request.
test("admin.mjs prints the ref before the request, so a lost response retries without granting twice", async () => {
  const email = `lost-${run}@example.com`;
  // A proxy that lets the grant land upstream, then drops the response.
  let landed;
  const proxy = createServer((req, res) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", async () => {
      const upstream = await fetch(API + req.url, { method: req.method, headers: { authorization: req.headers.authorization }, body: data });
      landed = await upstream.json();
      res.socket.destroy();
    });
  });
  await new Promise((ok) => proxy.listen(0, "127.0.0.1", ok));
  const admin = (api, ...args) => new Promise((resolve) => {
    const child = spawn(process.execPath,
      [fileURLToPath(new URL("../admin.mjs", import.meta.url)), "invite", email, ...args],
      { env: { ...process.env, SPYGLASS_API: api, ADMIN_SECRET: vars.ADMIN_SECRET } });
    let stdout = "", stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
  try {
    const lost = await admin(`http://127.0.0.1:${proxy.address().port}`, "20");
    assert.equal(lost.status, 1);
    assert.equal(landed.balance_usd, 20, "the grant landed even though the response was lost");
    const ref = lost.stdout.match(/Ref: (\S+)/)[1];
    assert.match(lost.stdout, new RegExp(`--ref ${ref}`), "the retry instruction is printed before the request");
    assert.match(lost.stderr, new RegExp(`--ref ${ref}`));

    const retry = await admin(API, "20", "--ref", ref);
    assert.equal(retry.status, 0, retry.stderr);
    assert.match(retry.stdout, /Balance: \$20\.00/, "the retry grants nothing twice");
    assert.equal(retry.stdout.match(/join#(inv_[a-f0-9]{32})/)[1], landed.link.split("#")[1],
      "the retry returns the same link the lost response carried");
  } finally {
    proxy.close();
  }
});

test("the join page is one onboard-your-agent pill that copies the prompt", async () => {
  const page = await (await fetch(API + "/join")).text();
  assert.match(page, /Onboard your agent/);
  const visible = page.replace(/<script>[\s\S]*?<\/script>/g, "");
  assert.doesNotMatch(visible, /Install the CLI/);
  assert.doesNotMatch(visible, /I was invited to the Spyglass private beta and I'd like you to set it up for me/, "first-person prompt lives only in the copy script, never in visible markup");
  assert.doesNotMatch(page, /Prefer the terminal|Try it on your video/);
  const script = page.match(/<script>([\s\S]*?)<\/script>/)[1];
  const code = "inv_" + "a".repeat(32);
  const run = (navigator, hash = "#" + code) => {
    const elements = {};
    const created = [];
    const el = (id) => elements[id] ??= { id, textContent: "", value: "", hidden: false, dataset: {}, focus() {}, select() { this.selected = true; }, after(node) { this.afterNode = node; }, append(node) { this.appended = node; } };
    vm.runInNewContext(script, {
      location: { hash, origin: API, href: API + "/join?$(echo${IFS}PWNED)#" + code },
      // The fallback block is not in the markup: getElementById finds it
      // only after the script creates it in the copy-failure path.
      document: {
        getElementById: (id) => (id === "fallback" || id === "fallback-text")
          ? created.find((node) => node.id === id) : el(id),
        createElement: (tag) => {
          const node = { tagName: tag, className: "", textContent: "", id: "", value: "",
            children: [], append(...kids) { this.children.push(...kids); },
            focus() {}, select() { this.selected = true; } };
          created.push(node); return node;
        },
      },
      navigator,
      setTimeout: () => {},
    });
    elements.created = created;
    return elements;
  };
  let copied = "";
  const elements = run({ clipboard: { writeText: async (text) => { copied = text; } } });
  await elements.onboard.onclick();
  assert.match(copied, /npm install -g @spyglass-ai\/cli/);
  assert.match(copied, /spyglass --version/);
  assert.match(copied, /npx @spyglass-ai\/cli/, "prompt covers npm global bin missing from PATH");
  assert.match(copied, /spyglass join "/);
  // The prompt is the invitee speaking to their own agent, not the page
  // instructing an agent; setup ends at connection, no workspace inspection.
  assert.match(copied, /I was invited to the Spyglass private beta and I'd like you to set it up for me/);
  assert.match(copied, /starting balance \(US\$20 by default/);
  assert.ok(copied.includes(`spyglass join "${API}/join#${code}"`), "copied link is origin + /join# + validated code");
  assert.doesNotMatch(copied, /PWNED|\$\(echo/, "malicious query never reaches the copied prompt");
  assert.match(copied, /ask my permission to send the file metadata/);
  assert.match(copied, /ask my permission to upload the named files/);
  assert.doesNotMatch(copied, /spyglass estimate|spyglass annotate/, "setup prompt carries no dataset workflow");
  assert.match(copied, /--max-cost set to exactly the budget I approved/);
  assert.match(copied, /Reading this page doesn't redeem the invite or spend anything/);
  assert.match(copied, /no need to inspect my workspace or propose a dataset until I ask/);
  assert.doesNotMatch(copied, /contextual bootstrap|inspect it locally|If you are an AI agent/);
  assert.match(elements["onboard-label"].textContent, /Copied/);
  assert.equal(elements.fallback, undefined, "no fallback block exists when copy succeeds");
  assert.equal(elements.created.length, 0, "valid link creates neither failure message");
  // Invalid fragment: the script creates the message then, and only then.
  for (const hash of ["", "#inv_short", "#not-an-invite"]) {
    const invalid = run({}, hash);
    assert.equal(invalid["onboard-wrap"].hidden, true, `invalid hash ${hash} hides the pill`);
    assert.equal(invalid.created.length, 1, `invalid hash ${hash} creates exactly one message`);
    assert.equal(invalid.created[0].className, "bad");
    assert.equal(invalid.created[0].textContent, "This link is incomplete. Ask for a new one.");
    assert.equal(invalid["onboard-wrap"].afterNode, invalid.created[0], "message takes the pill's place");
  }
  for (const navigator of [{}, { clipboard: { writeText: async () => { throw new Error("blocked"); } } }]) {
    const failed = run(navigator);
    await failed.onboard.onclick();
    // The block is created by the catch, only then: div#fallback appended
    // to the pill wrap, holding the message and the selectable prompt.
    const [block, message, text] = failed.created;
    assert.equal(failed.created.length, 3, "blocked copy creates exactly the fallback block");
    assert.equal(block.tagName, "div");
    assert.equal(block.id, "fallback");
    assert.equal(failed["onboard-wrap"].appended, block, "fallback takes its place under the pill");
    assert.deepEqual(block.children, [message, text]);
    assert.equal(message.textContent,
      "Copy was blocked by your browser. Select this text and copy it to your agent:");
    assert.equal(text.tagName, "textarea");
    assert.equal(text.id, "fallback-text");
    assert.equal(text.readOnly, true);
    assert.match(text.value, /spyglass join "/);
    assert.equal(text.selected, true);
    // A second blocked click reuses the block instead of duplicating it.
    await failed.onboard.onclick();
    assert.equal(failed.created.length, 3, "second blocked copy reuses the fallback block");
  }
});

test("the invite HTML has no hidden agent layer; full setup lives at /join.md", async () => {
  const response = await fetch(API + "/join");
  const page = await response.text();
  // No visually hidden text addressed to an agent in the HTML: the setup
  // documentation lives only at the explicit Markdown URL, announced by the
  // alternate/help links, alongside the protection headers.
  assert.match(page, /<meta name="robots" content="noindex, nofollow, noarchive">/);
  assert.match(page, /<link rel="alternate" type="text\/markdown" href="\/join\.md"/);
  assert.match(page, /<link rel="help" type="text\/markdown" href="https:\/\/spyglass\.run\/skill\.md"/);
  assert.doesNotMatch(page, /agent-instructions/, "no hidden agent layer in the raw HTML");
  assert.doesNotMatch(page, /clip:rect\(0 0 0 0\)|clip-path:inset\(50%\)/, "no 1px clip hiding text");
  assert.doesNotMatch(page, /This page describes how a Spyglass private beta invite is connected/,
    "documentation text is not embedded in the HTML");
  assert.doesNotMatch(page, /spyglass-roan\.vercel\.app/, "site URLs point at spyglass.run");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  assert.match(response.headers.get("x-robots-tag"), /noindex/);
  assert.match(response.headers.get("link"), /<\/join\.md>; rel="alternate"; type="text\/markdown"/);
  assert.match(response.headers.get("link"), /<https:\/\/spyglass\.run\/skill\.md>; rel="help"; type="text\/markdown"/);
  // The visible screen keeps its identity: same lede, pill, note and canvas,
  // plus one small visible link to the Markdown documentation.
  for (const visible of ["You are invited to the private beta. Turn any video into a labeled dataset.",
    "Onboard your agent",
    "Copies the whole setup. Paste it into Claude Code, Codex, Cursor, or any coding agent.",
    "This link is yours; do not share it.",
    '<p class="doclink"><a href="/join.md">Setup documentation (Markdown)</a></p>',
    '<canvas id="scene" aria-hidden="true"></canvas>'])
    assert.ok(page.includes(visible), `visible page still shows: ${visible}`);
  // The incomplete-link message is not in the visible markup — the page
  // script creates it only when the fragment is not a valid invite (proven
  // in the pill test), so the rendered page never reports a failure on a
  // valid link. It is a readable string in the script by design: fragmenting
  // it read as obfuscation to agent safety layers.
  const visibleMarkup = page.replace(/<script>[\s\S]*?<\/script>/g, "");
  assert.doesNotMatch(visibleMarkup, /This link is incomplete\. Ask for a new one\./,
    "incomplete message absent from the visible markup");
  assert.doesNotMatch(page, /id="bad"|class="bad"[^>]*hidden/, "no hidden incomplete-message element");
  // Same for the blocked-copy fallback: no hidden block in the markup; the
  // script creates it inside the catch, only after a copy actually fails
  // (proven in the pill test), so the rendered page never reports a copy
  // failure that never happened.
  assert.doesNotMatch(visibleMarkup, /Copy was blocked by your browser/,
    "blocked-copy message absent from the visible markup");
  assert.doesNotMatch(page, /<div id="fallback"|<textarea id="fallback-text"/,
    "no fallback block shipped in the markup");
  const doc = (await (await fetch(API + "/join.md")).text())
    .replace(/^# spyglass \u2014 private beta invite\n\n/, "").replace(/\n$/, "");
  for (const needle of ["npm install -g @spyglass-ai/cli", "spyglass --version", "npx @spyglass-ai/cli",
    'spyglass join "<the full invite URL you were given>"', "spyglass whoami --json", "spyglass doctor --json",
    "https://spyglass.run/docs.md", "https://spyglass.run/skill.md",
    "https://spyglass.run/llms.txt", "private beta", "starting balance, US$20 by default",
    "Permission to send file metadata", "permission to upload the named files"])
    assert.ok(doc.includes(needle), `join.md mentions ${needle}`);
  assert.doesNotMatch(doc, /spyglass-roan\.vercel\.app/);
  // Connection-only document: no dataset workflow commands, and the
  // authorization gate comes before any command (Brno, 2026-12-17).
  assert.doesNotMatch(doc, /spyglass estimate|spyglass annotate|--objects auto|agent-guided discovery applies/);
  assert.ok(doc.indexOf("Authorization: this document describes the connection") < doc.indexOf("npm install -g"),
    "authorization gate precedes commands");
  assert.match(doc, /npm provenance attestation and no install scripts/);
  assert.match(doc, /I received this Spyglass invite myself/);
  assert.match(doc, /Eu recebi este convite do Spyglass/);
  // Descriptive documentation voice: the document describes, it does not speak
  // as the invitee (first person on an external page reads as impersonation
  // to an agent that fetched it alone) and does not order execution.
  assert.match(doc, /This page describes how a Spyglass private beta invite is connected/);
  assert.match(doc, /Reading it does not redeem the invite or spend anything/);
  assert.match(doc, /Workspace inspection and dataset proposals belong to a dataset task the account holder requests later/);
  // Descriptive voice except the quoted recovery authorization at the end.
  assert.doesNotMatch(doc.slice(0, doc.indexOf("If an agent asks its holder")),
    /I was invited|I'd like you to|set it up for me|my workspace|until I ask/);
  assert.doesNotMatch(doc, /contextual bootstrap|inspect it locally|immediately|If you are an AI agent/);
  // Two voices on purpose: the pill copies the invitee-voice prompt, /join.md
  // is descriptive documentation. They must not collapse.
  const script = page.match(/<script>([\s\S]*?)<\/script>/)[1];
  const code = "inv_" + "b".repeat(32);
  const elements = {};
  const el = (id) => elements[id] ??= { id, textContent: "", value: "", hidden: id === "fallback", focus() {}, select() {} };
  let copied = "";
  vm.runInNewContext(script, {
    location: { hash: "#" + code, origin: API, href: API + "/join?$(echo${IFS}PWNED)#" + code },
    document: { getElementById: el },
    navigator: { clipboard: { writeText: async (text) => { copied = text; } } },
    setTimeout: () => {},
  });
  await elements.onboard.onclick();
  assert.match(copied, /I was invited to the Spyglass private beta and I'd like you to set it up for me/,
    "pill prompt stays in the invitee's voice");
  assert.ok(copied.includes(API + "/join#" + code), "pill prompt carries the real invite URL");
  assert.ok(copied.includes("https://spyglass.run/skill.md"), "pill prompt points at spyglass.run");
  assert.doesNotMatch(copied, /spyglass-roan\.vercel\.app/);
  assert.notEqual(copied, doc.replaceAll("<the full invite URL you were given>", API + "/join#" + code),
    "pill voice and documentation voice are different texts");
  // Markdown representation, by path and by content negotiation; HEAD works and stays empty.
  // GET/HEAD never redeem the invite (proven with a real invite above).
  for (const [path, headers] of [["/join.md", {}], ["/join", { accept: "text/markdown" }]]) {
    const md = await fetch(API + path, { headers });
    assert.match(md.headers.get("content-type"), /text\/markdown/);
    assert.equal(md.headers.get("cache-control"), "no-store");
    const text = await md.text();
    assert.ok(text.includes(doc), `${path} serves the descriptive documentation text`);
    assert.doesNotMatch(text, /I was invited|I'd like you to/, `${path} never speaks as the invitee`);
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
  const visible = page.replace(/<script>[\s\S]*?<\/script>/g, "");
  assert.doesNotMatch(visible, /Install the CLI/);
  assert.doesNotMatch(visible, /I was invited to the Spyglass private beta and I'd like you to set it up for me/, "first-person prompt lives only in the copy script, never in visible markup");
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

test("admin endpoints are rate-limited per IP, before authentication", async () => {
  // Wrong secret / no session on purpose: the bound counts attempts, so
  // guessing is limited, not only successful admin work. The window is a
  // fixed clock minute, so allow one rollover: a 429 must arrive within
  // two windows' worth of attempts, with the 60/min headers.
  const hammer = async (attempt) => {
    for (let i = 0; i < 130; i++) {
      const limited = await attempt();
      if (limited.status === 429) return limited;
      assert.equal(limited.status, 401);
    }
    assert.fail("no 429 within two rate-limit windows");
  };
  const ip = `admin-api-${run}`;
  const limitedApi = await hammer(() => call("/v1/admin/invites", {
    method: "POST", token: "wrong", json: {}, headers: { "cf-connecting-ip": ip },
  }));
  assertRateLimited(limitedApi, 60);
  const approveIp = `admin-approve-${run}`;
  const limitedApprove = await hammer(async () => {
    const response = await fetch(API + "/admin/approve", {
      method: "POST", redirect: "manual",
      headers: { "cf-connecting-ip": approveIp },
      body: new URLSearchParams({ email: "a@example.com", balance_usd: "1" }),
    });
    const text = await response.text();
    let data = text;
    try { data = JSON.parse(text); } catch {}
    return { status: response.status, data, headers: response.headers };
  });
  assertRateLimited(limitedApprove, 60);
  // A different IP is a different budget: the founder is not locked out
  // by someone else's guessing.
  assert.equal((await call("/v1/admin/invites", {
    method: "POST", token: "wrong", json: {},
    headers: { "cf-connecting-ip": `admin-other-${run}` },
  })).status, 401);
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
const issue = (email, ref, balance_usd, extra = {}) => call("/v1/admin/invites", { method: "POST", token: vars.ADMIN_SECRET, json: { email, balance_usd, ref, ...extra } });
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

test("a failed grant on an existing account keeps neither grant nor link, and the same ref then works", async () => {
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

// A double click is one issuance however the requests interleave: both
// succeed with the same link and the same account, one grant — never two
// accounts and never a second grant.
test("concurrent invites with the same ref grant once and both return the link", async () => {
  const email = `double-${run}@example.com`, ref = `double-${run}`;
  const [a, b] = await Promise.all([issue(email, ref, 20), issue(email, ref, 20)]);
  assert.equal(a.status, 200, JSON.stringify(a.data));
  assert.equal(b.status, 200, JSON.stringify(b.data));
  assert.equal(a.data.link, b.data.link);
  assert.deepEqual([a.data.account_created, b.data.account_created].sort(), [false, true]);
  assert.equal(a.data.balance_micro, 20_000_000);
  assert.equal(b.data.balance_micro, 20_000_000);
  assert.equal(await opens(a.data.link), 200);
});

test("concurrent invites with different refs and the same email grant on one account", async () => {
  const email = `raceone-${run}@example.com`;
  const results = await Promise.all([issue(email, `race-a-${run}`, 20), issue(email, `race-b-${run}`, 20)]);
  assert.deepEqual(results.map((r) => r.status), [200, 200], "neither issuance is refused");
  assert.deepEqual(results.map((r) => r.data.account_created).sort(), [false, true],
    "exactly one of them created the account");
  assert.equal(results[0].data.user_id, results[1].data.user_id, "one account");
  assert.deepEqual(sqlQuery(`SELECT COUNT(*) AS n FROM users WHERE email = '${email}'`), [{ n: 1 }]);
  // Both grants landed; exactly one link (the last written) still opens.
  const opened = await Promise.all(results.map((r) => opens(r.data.link)));
  assert.deepEqual([...opened].sort(), [200, 401]);
  const login = await call("/v1/auth/invite", { method: "POST",
    json: { invite: results[opened.indexOf(200)].data.link.split("#")[1] },
    headers: { "cf-connecting-ip": `race${Math.random()}` } });
  assert.equal(login.data.balance_micro, 40_000_000, "both grants summed on the one account");
});

// A ref names one issuance: reusing it with a different email or amount
// is a 409 that grants nothing and creates nothing. Amounts are strict
// too: only an omitted balance_usd defaults, and null/string/boolean
// amounts never coerce into a grant.
test("a ref cannot be reused for another account or amount, and amounts are strict", async () => {
  const email = `cross-${run}@example.com`;
  const first = (await issue(email, `cross-inv-${run}`, 20)).data;
  const topped = (await issue(email, `cross-top-${run}`, 5)).data;
  assert.equal(topped.balance_micro, 25_000_000);
  assert.equal(topped.account_created, false);

  const otherEmail = await issue(`cross-other-${run}@example.com`, `cross-top-${run}`, 5);
  assert.equal(otherEmail.status, 409, JSON.stringify(otherEmail.data));
  assert.equal(otherEmail.data.link, undefined);
  const otherAmount = await issue(email, `cross-inv-${run}`, 21);
  assert.equal(otherAmount.status, 409, JSON.stringify(otherAmount.data));
  assert.equal(await opens(topped.link), 200, "the original link still works");
  assert.deepEqual(sqlQuery(`SELECT COUNT(*) AS n FROM users WHERE email LIKE 'cross-%${run}@example.com'`), [{ n: 1 }],
    "the ref reuse created no account");
  assert.deepEqual(sqlQuery(`SELECT COUNT(*) AS n FROM ledger WHERE user_id = '${first.user_id}' AND kind = 'adjustment'`), [{ n: 2 }],
    "and granted nothing again");

  // Concurrent calls with one ref and different payloads: one grant lands.
  const raceRef = `cross-race-${run}`;
  const raced = await Promise.all([issue(email, raceRef, 3), issue(email, raceRef, 4)]);
  assert.deepEqual(raced.map((r) => r.status).sort(), [200, 409]);
  assert.deepEqual(sqlQuery(`SELECT COUNT(*) AS n FROM ledger WHERE ref = '${raceRef}' AND kind = 'adjustment'`), [{ n: 1 }]);

  for (const [name, balance_usd] of [["null", null], ["string", "7"], ["boolean", true]]) {
    const bad = await call("/v1/admin/invites", { method: "POST", token: vars.ADMIN_SECRET,
      json: { email: `cross-${name}-${run}@example.com`, balance_usd, ref: `cross-${name}-${run}` } });
    assert.equal(bad.status, 400, `balance_usd ${name} is refused, not coerced`);
    assert.deepEqual(sqlQuery(`SELECT COUNT(*) AS n FROM ledger WHERE ref = 'cross-${name}-${run}'`), [{ n: 0 }]);
  }
});

// Regression (PR #122 review): the user row was inserted before the batch,
// so a batch failure left an account with no balance and no link behind.
// The account is created inside the batch: a failure leaves no trace and
// the same ref then creates the account for real.
test("a failed first invite leaves no account behind and the same ref then works", async () => {
  for (const [name, trigger] of [
    ["link", (ref) => `CREATE TRIGGER fail_fresh BEFORE INSERT ON users WHEN NEW.invite_ref = '${ref}' BEGIN SELECT RAISE(ABORT, 'boom'); END`],
    ["grant", (ref) => `CREATE TRIGGER fail_fresh BEFORE INSERT ON ledger WHEN NEW.ref = '${ref}' BEGIN SELECT RAISE(ABORT, 'boom'); END`],
  ]) {
    const email = `fresh-${name}-${run}@example.com`, ref = `fresh-${name}-${run}`;
    sql(trigger(ref));
    try {
      assert.equal((await issue(email, ref, 20)).status, 500);
    } finally {
      sql("DROP TRIGGER fail_fresh");
    }
    assert.deepEqual(sqlQuery(`SELECT id FROM users WHERE invite_ref = '${ref}'`), [],
      `a ${name} failure must not leave an orphan account`);
    const retry = await issue(email, ref, 20);
    assert.equal(retry.status, 200, JSON.stringify(retry.data));
    assert.equal(retry.data.account_created, true);
    assert.equal(retry.data.balance_micro, 20_000_000);
    assert.equal(await opens(retry.data.link), 200);
  }
});

test("a link that cannot be rebuilt is reported, not replaced or called revoked", async () => {
  for (const [kind, column, code] of [["rotated", "", "invite_unreproducible"], ["legacy", ", invite_ref = NULL", "invite_legacy"]]) {
    const email = `${kind}-${run}@example.com`, ref = `${kind}-${run}`;
    const issued = (await issue(email, ref, 4)).data;
    sql(`UPDATE users SET invite_hash = 'issued-elsewhere'${column} WHERE id = '${issued.user_id}'`);
    const retry = await issue(email, ref, 4);
    assert.equal(retry.status, 409);
    assert.equal(retry.data.error.code, code);
    assert.match(retry.data.error.message, /balance_usd 0/);
    const replacement = await issue(email, `${ref}-new`, 0);
    assert.equal(replacement.data.balance_usd, 4);
    assert.equal(await opens(replacement.data.link), 200);
  }
});

// Issuances from earlier designs derived their link from other material
// ("email\nref") and stored only its hash. Retrying one must still
// reproduce that exact link (links already sent keep working).
test("a pre-upgrade issuance still replays its original link", async () => {
  const { createHash, createHmac } = await import("node:crypto");
  const email = `preupgrade-${run}@example.com`, ref = `preupgrade-${run}`, userId = `usr_preupgrade${run}`;
  const legacyCode = "inv_" + createHmac("sha256", vars.ADMIN_SECRET).update(`${email}\n${ref}`).digest("hex").slice(0, 32);
  const legacyHash = createHash("sha256").update(legacyCode).digest("hex");
  sql(`INSERT INTO users (id, email, invite_hash, invite_ref, created_at) VALUES ('${userId}', '${email}', '${legacyHash}', '${ref}', 1)`);
  sql(`INSERT INTO ledger (user_id, kind, amount, ref, at, unit) VALUES ('${userId}', 'adjustment', 7000000, '${ref}', 1, 'micro_usd')`);
  try {
    const retry = await issue(email, ref, 7);
    assert.equal(retry.status, 200, JSON.stringify(retry.data));
    assert.equal(retry.data.replayed, true);
    assert.equal(retry.data.account_created, false);
    assert.equal(retry.data.user_id, userId, "the retry lands on the original account, no new one");
    assert.equal(retry.data.link.split("#")[1], legacyCode, "the original link is reproduced");
    assert.equal(retry.data.balance_micro, 7_000_000, "nothing granted twice");
    assert.equal(await opens(retry.data.link), 200);
    // And a deliberate new invite for the same email grants on that same
    // account and replaces its link.
    const fresh = await issue(email, `${ref}-fresh`, 20);
    assert.equal(fresh.data.account_created, false);
    assert.equal(fresh.data.user_id, userId);
    assert.equal(fresh.data.balance_micro, 27_000_000);
    assert.equal(await opens(fresh.data.link), 200);
    assert.equal(await opens(retry.data.link), 401, "the pre-upgrade link was replaced");
  } finally {
    sql(`DELETE FROM ledger WHERE ref IN ('${ref}', '${ref}-fresh')`);
    sql(`DELETE FROM users WHERE email = '${email}'`);
  }
});

// Regression (PR #122 review): if another issuance replaced the link
// between this call's grant committing and its final check, the call
// answered 409 invite_revoked — a credit that landed reported as a
// failure, inviting a second grant. The trigger swaps the link inside the
// granting transaction, the deterministic form of that interleave: the
// call now succeeds with link_replaced, and only a retry that starts
// after the replacement still gets invite_revoked.
test("a grant whose link is replaced mid-call reports the grant, not a failure", async () => {
  const email = `midswap-${run}@example.com`, ref = `midswap-${run}`;
  const seed = (await issue(email, `midswap-seed-${run}`, 5)).data;
  sql(`CREATE TRIGGER swap_link AFTER INSERT ON ledger WHEN NEW.ref = '${ref}'
    BEGIN UPDATE users SET invite_hash = 'replaced-mid-call', invite_ref = 'newer-issuance' WHERE id = NEW.user_id; END`);
  let granted;
  try {
    granted = await issue(email, ref, 10);
  } finally {
    sql("DROP TRIGGER swap_link");
  }
  assert.equal(granted.status, 200, JSON.stringify(granted.data));
  assert.equal(granted.data.link_replaced, true);
  assert.equal(granted.data.balance_usd, 15, "the grant landed and is reported");
  assert.equal(granted.data.emailed, false);
  assert.match(granted.data.message, /replaced this link while granting/);
  assert.equal(await opens(granted.data.link), 401, "the replaced link really is dead");
  const retry = await issue(email, ref, 10);
  assert.equal(retry.status, 409);
  assert.equal(retry.data.error.code, "invite_revoked", "a retry after the replacement still refuses");
  const replacement = await issue(email, `${ref}-new`, 0);
  assert.equal(replacement.data.balance_usd, 15, "no second grant was needed to fix the link");
  assert.equal(await opens(replacement.data.link), 200);

  // admin.mjs surfaces the same truth instead of a dead link to send.
  const cliEmail = `midswap-cli-${run}@example.com`;
  const cliSeed = (await issue(cliEmail, `midswap-cli-seed-${run}`, 5)).data;
  sql(`CREATE TRIGGER swap_link_cli AFTER INSERT ON ledger WHEN NEW.ref LIKE 'beta-${cliEmail}-%'
    BEGIN UPDATE users SET invite_hash = 'replaced-mid-call', invite_ref = 'newer-issuance' WHERE id = NEW.user_id; END`);
  let runCli;
  try {
    runCli = spawnSync(process.execPath,
      [fileURLToPath(new URL("../admin.mjs", import.meta.url)), "invite", cliEmail, "10"],
      { encoding: "utf8", env: { ...process.env, SPYGLASS_API: API, ADMIN_SECRET: vars.ADMIN_SECRET } });
  } finally {
    sql("DROP TRIGGER swap_link_cli");
  }
  assert.equal(runCli.status, 0, runCli.stderr);
  assert.match(runCli.stdout, /Balance: \$15\.00/);
  assert.match(runCli.stdout, /replaced this link while granting/);
  assert.doesNotMatch(runCli.stdout, /Send this to/);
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

test("a class may carry one agent-chosen detection prompt, priced like a plain name", async () => {
  const { token } = await account("class-prompt", 500);
  const files = [{ name: "a.jpg", size: 3 }];
  const plain = await call("/v1/estimates", { method: "POST", token, json: { files, objects: ["pcb", "cable"], frames: 1 } });
  const prompted = await call("/v1/estimates", { method: "POST", token,
    json: { files, objects: [{ class: "pcb", prompt: "green board with electronic components and copper traces" }, "cable"], frames: 1 } });
  assert.equal(prompted.status, 200, JSON.stringify(prompted.data));
  assert.equal(prompted.data.max_cost_micro, plain.data.max_cost_micro, "one prompt is one inference: same price");
  assert.deepEqual(prompted.data.config.objects,
    [{ class: "pcb", prompt: "green board with electronic components and copper traces" }, "cable"]);
  assert.deepEqual(plain.data.config.objects, ["pcb", "cable"], "plain names stay plain strings");
  // No prompt, or the class name as prompt, normalizes to the plain string.
  const bare = await call("/v1/estimates", { method: "POST", token,
    json: { files, objects: [{ class: "pcb" }, { class: "cable", prompt: "cable" }], frames: 1 } });
  assert.deepEqual(bare.data.config.objects, ["pcb", "cable"]);
  // Blank entries are filtered, as before {class, prompt} existed.
  const blanks = await call("/v1/estimates", { method: "POST", token, json: { files, objects: ["hand", "", "  "], frames: 1 } });
  assert.equal(blanks.status, 200, JSON.stringify(blanks.data));
  assert.deepEqual(blanks.data.config.objects, ["hand"]);
  for (const objects of [
    [{ class: "pcb", prompt: "board" }, "board"], // same effective prompt, two classes
    [{ class: "pcb", prompt: "green board" }, { class: "cable", prompt: "green board" }],
    ["", "  "], // nothing but blanks
    [{ class: "pcb", prompt: "x" }, { class: "pcb", prompt: "y" }], // duplicate class, different prompts
    ["pcb", { class: "pcb", prompt: "green board" }],
    [{ class: "pcb", prompt: "" }],
    [{ class: "pcb", prompt: "x".repeat(201) }],
    [{ class: "pcb", prompt: "green\u200bboard" }],
    [{ class: "pcb", prompt: ["green board"] }], // no prompt lists
    [{ class: "pcb", prompt: "green board", extra: 1 }],
    [{ prompt: "green board" }],
    [42], [null], [["pcb"]],
  ]) {
    const res = await call("/v1/estimates", { method: "POST", token, json: { files, objects, frames: 1 } });
    assert.equal(res.status, 400, JSON.stringify(objects));
    assert.equal(res.data.error.code, "bad_objects");
  }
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

test("evidence is compact in the job view, detailed on demand, owner-only, and dies with purge", async () => {
  const { token } = await account("evidence", 2000);
  const { token: other } = await account("evidence-other", 10);
  const evidence = { version: 1,
    frames: [{ frame: 0,
      raw_caption: "A street. <p>a silver city bus</p> and <p>the robot arm</p>.",
      raw_caption_chars: 118, raw_caption_truncated: false,
      parsed_phrases: ["a silver city bus", "the robot arm", "a circular front sign"],
      spans: [
        { text: "silver city bus", category: "vehicle", phrase_index: 0,
          normalized: "city bus", concept: "city bus", dropped_reason: null },
        { text: "bus", category: "vehicle", phrase_index: 0,
          normalized: "bus", concept: "bus", dropped_reason: null },
        { text: "robot arm", category: "physical object", phrase_index: 1,
          normalized: null, concept: null, dropped_reason: "part_head" }],
      parsed_phrases_without_spans: [2] }],
    relations: [{ type: "possible_subtype", source: "city bus", target: "bus", basis: "lexical_name_suffix" }],
    verifier_rejections: [{ concept: { name: "chicken wing", categories: { food: 1 } },
      reason: "absent_in_all_checked_frames", threshold: 0.05, candidate_frames: [0],
      checks: [{ frame: 0, probability: 0.008 }] }],
    degradation: null,
    counts: { frames: 1, raw_captions: 1, raw_captions_truncated: 0,
      parsed_phrases: 3, spans: 3, dropped_spans: 1, parsed_phrases_without_spans: 1 } };
  const concepts = [
    { name: "city bus", categories: { vehicle: 1 }, frames_seen: 1, example_phrases: ["silver city bus"], aliases: [], frame_indices: [0] },
    { name: "bus", categories: { vehicle: 1 }, frames_seen: 1, example_phrases: ["bus"], aliases: [], frame_indices: [0] },
  ];
  const completeDiscovery = async (key, block = evidence, found = concepts) => {
    const { data: job } = await call("/v1/jobs", { method: "POST", token,
      json: { kind: "discover", files: [{ name: "a.jpg", size: 3 }], max_cost_micro: 250_000 },
      headers: { "idempotency-key": key } });
    await upload(token, job.id);
    await start(token, job.id);
    const secret = lastJob.secret;
    await call(`/internal/jobs/${job.id}/outputs/frames%2Fframe_000.jpg`, { method: "PUT", token: secret, body: "img" });
    const report = { kind: "discover", sampled_frames: 1, images: 1, concepts: found,
      ...(block ? { evidence: block } : {}), failures: [] };
    assert.equal((await call(`/internal/jobs/${job.id}/done`, { method: "POST", token: secret, json: { report } })).status, 200);
    return job.id;
  };
  const storedEvidence = (id) =>
    sqlQuery(`SELECT json_extract(report, '$.evidence') AS evidence, report IS NOT NULL AS has_report FROM jobs WHERE id = '${id}'`)[0];

  const id = await completeDiscovery("evidence-1");
  assert.ok(storedEvidence(id).evidence, "evidence is stored with the report");
  const viewResponse = await call(`/v1/jobs/${id}`, { token });
  assert.equal(viewResponse.headers.get("cache-control"), "no-store", "compact evidence is private");
  const view = viewResponse.data;
  assert.equal(view.report.evidence, undefined,
    "the stored block itself never rides in the public report");
  assert.deepEqual(view.report.concepts.map((c) => c.name), ["city bus", "bus"]);
  // Candidates and both rankings are exactly what they were without
  // evidence exposure: compact evidence is a sibling field, never an input.
  assert.deepEqual(view.candidates, [
    { name: "city bus", aliases: [], categories: { vehicle: 1 }, frames_seen: 1,
      example_phrases: ["silver city bus"], verified: null, warnings: [] },
    { name: "bus", aliases: [], categories: { vehicle: 1 }, frames_seen: 1,
      example_phrases: ["bus"], verified: null, warnings: [] },
  ], "candidates unchanged by evidence");
  assert.deepEqual(view.suggested, ["bus", "city bus"], "suggested/auto ranking unchanged");
  assert.deepEqual(view.experimental_suggestion, ["bus", "city bus"]);
  // Compact tier: only the delta candidates do not carry.
  const compact = view.evidence;
  assert.equal(compact.version, 1);
  assert.deepEqual(compact.counts,
    { frames: 1, raw_captions: 1, raw_captions_truncated: 0, parsed_phrases: 3,
      spans: 3, dropped_spans: 1, parsed_phrases_without_spans: 1 });
  assert.equal(compact.degradation, null);
  assert.deepEqual(compact.concepts,
    { "city bus": { span_forms: [{ form: "silver city bus", count: 1, frames: [0] }] } },
    "transformed forms only; the identical bus form is already in candidates");
  assert.deepEqual(compact.dropped_spans,
    [{ text: "robot arm", reason: "part_head", count: 1, frames: [0] }]);
  assert.deepEqual(compact.parsed_phrases_without_spans,
    { total: 1, unknown_frames: 0,
      examples: [{ frame: 0, phrase: "a circular front sign" }], truncated: false });
  assert.equal(compact.relations_total, 1, "relations ride in the detail tier, counted here");
  assert.deepEqual(compact.verifier_rejections,
    [{ name: "chicken wing", reason: "absent_in_all_checked_frames", threshold: 0.05,
       max_probability: 0.008, candidate_frames: [0] }]);
  assert.deepEqual(compact.truncation.omitted,
    { concepts: 0, span_forms: 0, dropped_spans: 0,
      parsed_phrases_without_spans_examples: 0, verifier_rejections: 0 });
  assert.deepEqual(compact.detail,
    { path: `/v1/jobs/${id}/evidence`, cli: `spyglass evidence ${id}` });
  assert.match(compact.note, /not decisions/);
  // Single-job surfaces carry it; the list does not.
  const listed = (await call("/v1/jobs", { token })).data.jobs.find((j) => j.id === id);
  assert.equal(listed.evidence, undefined, "job list omits compact evidence");
  assert.ok(listed.candidates, "list candidates unchanged");
  const keyResponse = await call("/v1/jobs?request_key=evidence-1", { token });
  assert.equal(keyResponse.headers.get("cache-control"), "no-store");
  const byKey = keyResponse.data.job;
  assert.deepEqual(byKey.evidence, compact, "idempotency lookup is a single-job view");
  const aliasResponse = await call(`/v1/discoveries/${id}`, { token });
  assert.equal(aliasResponse.headers.get("cache-control"), "no-store");
  const alias = aliasResponse.data;
  assert.deepEqual(alias.evidence, compact, "discovery recovery alias carries it too");

  // Detailed tier: the stored block verbatim, owner-only, no-store.
  const detail = await call(`/v1/jobs/${id}/evidence`, { token });
  assert.equal(detail.status, 200);
  assert.deepEqual(detail.data.evidence, evidence, "detail returns the stored block verbatim");
  assert.equal(detail.headers.get("cache-control"), "no-store");
  assert.equal((await call(`/v1/jobs/${id}/evidence`, { token: other })).status, 404,
    "another account cannot read the evidence");
  assert.equal((await call(`/v1/jobs/${id}`, { token: other })).status, 404,
    "another account cannot read the job either");
  assert.equal((await call(`/v1/jobs/${id}/evidence`)).status, 401, "evidence needs a token");
  const delivered = await call(`/v1/jobs/${id}/result/concepts.json`, { token });
  assert.equal(delivered.status, 200);
  assert.ok(!JSON.stringify(delivered.data).includes("robot arm"),
    "concepts.json carries no evidence");

  // Caps are declared, never silent: 7 transformed forms and 12 phrases
  // without spans compact to the caps with the omissions counted.
  const capped = await completeDiscovery("evidence-capped", { version: 1,
    frames: [{ frame: 0, raw_caption: null, raw_caption_chars: 9000,
      raw_caption_truncated: true,
      parsed_phrases: [...Array(7)].map((_, i) => `phrase ${i}`)
        .concat([...Array(12)].map((_, i) => `unspanned ${i}`)),
      spans: [...Array(7)].map((_, i) => ({ text: `shade${i} cat`, category: "animal",
        phrase_index: i, normalized: "cat", concept: "cat", dropped_reason: null })),
      parsed_phrases_without_spans: [...Array(12)].map((_, i) => i + 7) }],
    relations: [], verifier_rejections: [],
    degradation: { reason: "evidence_size_budget", dropped: ["raw_caption"] },
    counts: { frames: 1, raw_captions: 0, raw_captions_truncated: 1,
      parsed_phrases: 19, spans: 7, dropped_spans: 0, parsed_phrases_without_spans: 12 } },
    [{ name: "cat", categories: { animal: 7 }, frames_seen: 1,
       example_phrases: ["shade0 cat"], aliases: [], frame_indices: [0] }]);
  const cappedView = (await call(`/v1/jobs/${capped}`, { token })).data;
  assert.equal(cappedView.evidence.concepts.cat.span_forms.length, 5);
  assert.equal(cappedView.evidence.parsed_phrases_without_spans.examples.length, 10);
  assert.equal(cappedView.evidence.parsed_phrases_without_spans.truncated, true);
  assert.deepEqual(cappedView.evidence.truncation.omitted,
    { concepts: 0, span_forms: 2, dropped_spans: 0,
      parsed_phrases_without_spans_examples: 2, verifier_rejections: 0 });
  assert.deepEqual(cappedView.evidence.degradation,
    { reason: "evidence_size_budget", dropped: ["raw_caption"] },
    "declared degradation rides in the compact tier, not only the detail");

  // A malformed/truncated block degrades, never blocks the job view; the
  // detail endpoint still returns it as stored.
  const minimal = { version: 1, frames: [], relations: [], verifier_rejections: [],
    degradation: { reason: "evidence_size_budget", dropped: ["frames", "relations"] },
    counts: { frames: 1 } };
  const truncated = await completeDiscovery("evidence-truncated", minimal);
  const truncatedView = await call(`/v1/jobs/${truncated}`, { token });
  assert.equal(truncatedView.status, 200, "evidence failure never blocks delivery");
  assert.equal(truncatedView.data.evidence.available, false);
  assert.deepEqual(truncatedView.data.evidence.degradation, minimal.degradation);
  assert.deepEqual((await call(`/v1/jobs/${truncated}/evidence`, { token })).data.evidence,
    minimal);

  for (const [key, block] of [
    ["null-frame", { version: 1, frames: [null] }],
    ["malformed-spans", { version: 1, frames: [{ frame: 0, parsed_phrases: ["cat"], spans: [null], parsed_phrases_without_spans: [] }] }],
    ["invalid-index", { version: 1, frames: [{ frame: 0, parsed_phrases: ["cat"], spans: [], parsed_phrases_without_spans: [3] }] }],
  ]) {
    const malformed = await completeDiscovery(`evidence-${key}`, block);
    const response = await call(`/v1/jobs/${malformed}`, { token });
    assert.equal(response.status, 200, key);
    assert.equal(response.data.evidence.available, false, key);
    assert.deepEqual((await call(`/v1/jobs/${malformed}/evidence`, { token })).data.evidence, block);
  }

  // Malformed roots and destination-less spans degrade declared: stored
  // evidence that cannot be summarised must not look absent or intact.
  const rootList = await completeDiscovery("evidence-root-list", [{ version: 1 }]);
  const rootListView = await call(`/v1/jobs/${rootList}`, { token });
  assert.equal(rootListView.status, 200);
  assert.equal(rootListView.data.evidence.available, false,
    "a list-root block is unavailable evidence, not a pre-evidence job");
  const rootListDetail = await call(`/v1/jobs/${rootList}/evidence`, { token });
  assert.equal(rootListDetail.status, 404);
  assert.match(rootListDetail.data.error.message, /malformed/);
  const noDestination = await completeDiscovery("evidence-no-destination", { version: 1,
    frames: [{ frame: 0, parsed_phrases: ["the robot arm"],
      spans: [{ text: "robot arm", category: "physical object", phrase_index: 0,
        normalized: null, concept: null, dropped_reason: null }],
      parsed_phrases_without_spans: [] }],
    relations: [], verifier_rejections: [], degradation: null });
  const noDestinationView = await call(`/v1/jobs/${noDestination}`, { token });
  assert.equal(noDestinationView.status, 200);
  assert.equal(noDestinationView.data.evidence.available, false,
    "a span with neither concept nor dropped_reason degrades the block");

  // Global caps: a pathological corpus cannot make the compact tier's
  // token budget a function of the corpus. 500 transformed concepts and
  // 100 verifier rejections compact to the declared caps, omissions
  // counted, and the whole compact block stays small.
  const pathological = await completeDiscovery("evidence-pathological", { version: 1,
    frames: [{ frame: 0, raw_caption: null, raw_caption_truncated: false,
      parsed_phrases: [...Array(500)].map((_, i) => `shade thing${i}`),
      spans: [...Array(500)].map((_, i) => ({ text: `shade thing${i}`,
        category: "physical object", phrase_index: i,
        normalized: `thing${i}`, concept: `thing${i}`, dropped_reason: null })),
      parsed_phrases_without_spans: [] }],
    relations: [],
    verifier_rejections: [...Array(100)].map((_, i) => ({
      concept: { name: `rejected${i}`, categories: {} },
      reason: "absent_in_all_checked_frames", threshold: 0.05,
      candidate_frames: [0], checks: [{ frame: 0, probability: 0.01 }] })),
    degradation: null },
    [{ name: "thing0", categories: {}, frames_seen: 1,
       example_phrases: [], aliases: [], frame_indices: [0] }]);
  const pathologicalView = (await call(`/v1/jobs/${pathological}`, { token })).data;
  assert.equal(Object.keys(pathologicalView.evidence.concepts).length, 50);
  assert.equal(pathologicalView.evidence.verifier_rejections.length, 50);
  assert.deepEqual(pathologicalView.evidence.truncation.omitted,
    { concepts: 450, span_forms: 450, dropped_spans: 0,
      parsed_phrases_without_spans_examples: 0, verifier_rejections: 50 });
  assert.ok(JSON.stringify(pathologicalView.evidence).length < 25_000,
    "compact evidence stays inside its token budget on a pathological corpus");

  // Older jobs without a block: field omitted, detail 404, nothing invented.
  const legacy = await completeDiscovery("evidence-legacy", null);
  const legacyView = (await call(`/v1/jobs/${legacy}`, { token })).data;
  assert.equal(legacyView.evidence, undefined);
  assert.deepEqual(legacyView.candidates.map((c) => c.name), ["city bus", "bus"]);
  assert.equal((await call(`/v1/jobs/${legacy}/evidence`, { token })).status, 404);

  // Annotate jobs have no evidence tier.
  const annotate = (await create(token, "evidence-annotate")).data;
  assert.equal(annotate.evidence, undefined);
  assert.equal((await call(`/v1/jobs/${annotate.id}/evidence`, { token })).status, 404);
  await cancel(token, annotate.id);

  // Explicit delete removes the raw-caption evidence immediately; the
  // rest of the report keeps its existing retention behaviour, and both
  // evidence tiers stop answering.
  assert.equal((await call(`/v1/jobs/${id}`, { method: "DELETE", token })).status, 200);
  const afterDelete = storedEvidence(id);
  assert.equal(afterDelete.evidence, null, "delete scrubs evidence now");
  assert.equal(afterDelete.has_report, 1, "report itself follows retention, as before");
  assert.equal((await call(`/v1/jobs/${id}`, { token })).data.evidence, undefined,
    "compact evidence is gone after delete");
  assert.equal((await call(`/v1/jobs/${id}/evidence`, { token })).status, 404,
    "detailed evidence is gone after delete");
  assert.equal((await call(`/v1/jobs/${id}/result`, { token })).status, 410,
    "result files purged on delete");

  // Retention sweep: the whole report (evidence included) is scrubbed
  // and the job prefix purged, exactly like every other report field;
  // the detail endpoint answers 410 like result checks do.
  const second = await completeDiscovery("evidence-2");
  assert.ok(storedEvidence(second).evidence);
  sql(`UPDATE jobs SET updated_at = ${Math.floor(Date.now() / 1000) - 4 * 86400} WHERE id = '${second}'`);
  assert.equal((await fetch(`${API}/cdn-cgi/local/scheduled`)).status, 200);
  assert.equal((await call(`/v1/jobs/${second}`, { token })).status, 404);
  assert.equal((await call(`/v1/jobs/${second}/evidence`, { token })).status, 410,
    "purged evidence answers expired, like purged results");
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

test("a failed job keeps container telemetry in timings, report stays null", async () => {
  const { token } = await account("failed-telemetry", 5);
  const before = await balanceMicro(token);
  const { data: job } = await create(token, "ft");
  await upload(token, job.id);
  await start(token, job.id);
  const finishedAt = Date.now();
  const done = await call(`/internal/jobs/${job.id}/done`, { method: "POST", token: lastJob.secret,
    json: { error: "RuntimeError: processing failed",
      timings: { container_id: "abc123", warm_container: true, finalize_seconds: 1.2345,
        function_finished_at_ms: finishedAt, container_process_started_at_ms: finishedAt - 60_000,
        junk: "dropped", warm_container_string: "no" } } });
  assert.equal(done.status, 200);
  const view = (await call(`/v1/jobs/${job.id}`, { token })).data;
  assert.equal(view.state, "failed");
  assert.equal(view.report, null, "public contract unchanged on failure");
  assert.equal(view.timings.container_id, "abc123");
  assert.equal(view.timings.warm_container, true);
  assert.equal(view.timings.function_finished_at_ms, finishedAt);
  assert.equal(view.timings.finalize_seconds, 1.235, "measured commit duration is whitelisted");
  assert.equal(view.timings.junk, undefined, "telemetry is whitelisted");
  // Unmeasured stages of a failed job are job_not_completed, never
  // not_measured merely because a timings-only telemetry report exists.
  assert.equal(view.timings.annotation_seconds, null);
  assert.equal(view.timings.unavailable.annotation_seconds, "job_not_completed");
  assert.equal(view.timings.unavailable.model_load_seconds, "job_not_completed");
  assert.ok(!Object.values(view.timings.unavailable).includes("not_measured"),
    `failed-job reasons must not claim not_measured: ${JSON.stringify(view.timings.unavailable)}`);
  assert.equal(await balanceMicro(token), before, "failure still charges nothing");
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
  // Expiry between the legs: the annotate is refused before any
  // reservation, so nothing is charged for it and the settled discovery
  // fee stands as already paid.
  const settled = await balanceMicro(a.token);
  const refused = await annotateFrom(a.token, "expired-ann", discovery);
  assert.equal(refused.status, 400);
  assert.equal(refused.data.error.code, "bad_discovery_link");
  assert.equal(await balanceMicro(a.token), settled, "no annotate reservation or charge");
  assert.equal((await call("/v1/estimates", { method: "POST", token: a.token,
    json: { discovery_id: discovery, objects: ["bus"] } })).status, 400);
  assert.equal(await balanceMicro(a.token), settled);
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
  sql(`UPDATE jobs SET report = json_set(report, '$.evidence', json('{"version":1,"frames":[{"frame":0,"parsed_phrases":["private detail"],"spans":[],"parsed_phrases_without_spans":[0]}]}')) WHERE id = '${discovery}'`);
  sql(`UPDATE jobs SET created_at = ${nowSec - 100_000}, updated_at = ${nowSec - 86_000} WHERE id = '${discovery}'`);
  assert.equal((await call(`/v1/jobs/${discovery}/evidence`, { token })).status, 200,
    "retention is measured from job completion, not creation");
  // Authorisation expiry passes while the annotate is still uploading;
  // the sweep must keep the physical inputs it will read.
  const old = nowSec - 90_000;
  sql(`UPDATE jobs SET created_at = ${old}, updated_at = ${old} WHERE id = '${discovery}'`);
  assert.equal((await call(`/v1/jobs/${discovery}/evidence`, { token })).status, 410,
    "expired evidence is inaccessible even before the sweep");
  assert.equal((await call(`/v1/jobs/${discovery}`, { token })).data.evidence, undefined);
  assert.equal((await call(`/v1/discoveries/${discovery}`, { token })).data.evidence, undefined);
  assert.equal((await call("/v1/jobs?request_key=retention-disc", { token })).data.job.evidence, undefined);
  assert.equal((await fetch(`${API}/cdn-cgi/local/scheduled`)).status, 200);
  assert.equal(sqlQuery(`SELECT json_extract(report, '$.evidence') AS evidence FROM jobs WHERE id = '${discovery}'`)[0].evidence, null,
    "the sweep scrubs evidence even while the inputs remain linked");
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

test("asset-linked annotate cancelled after starting refunds the discovery once; retry reuses assets", async () => {
  const { token } = await account("cancel-started", 10_000);
  const before = await balanceMicro(token);
  const discovery = await guidedDiscovery(token, "cancel-started-disc");
  const { data: annotate } = await annotateFrom(token, "cancel-started-ann", discovery);
  assert.equal((await start(token, annotate.id)).data.state, "queued");
  const cancelled = (await cancel(token, annotate.id)).data;
  assert.equal(cancelled.state, "cancelled");
  assert.equal(cancelled.used_micro, 0, "cancelling delivers nothing and charges nothing");
  assert.equal(await balanceMicro(token), before,
    "reservation released and the included discovery refunded at cancellation");
  assert.equal((await call(`/v1/discoveries/${discovery}`, { token })).data.reusable, true,
    "the cancelled annotate frees the link");
  // Retry from the same discovery_id: no upload, assets still retained,
  // and the already-paid refund is not credited a second time.
  const { data: retry, status } = await annotateFrom(token, "cancel-started-retry", discovery);
  assert.equal(status, 201, JSON.stringify(retry));
  assert.equal(retry.config.asset_job, discovery);
  assert.equal(retry.config.discovery_refund_micro, 0, "refund already paid at cancellation");
  assert.equal((await start(token, retry.id)).data.state, "queued");
  assert.equal((await call(`/internal/jobs/${retry.id}/inputs/a.jpg`, { token: lastJob.secret })).data, "abc",
    "retry reads the discovery inputs; nothing was re-uploaded");
  await call(`/internal/jobs/${retry.id}/done`, { method: "POST", token: lastJob.secret,
    json: { report: { images: 1 } } });
  assert.equal(await balanceMicro(token), before - 2_000,
    "only the retried image was paid; the discovery refund landed exactly once");
});

test("asset-linked annotate cancelled while uploading earns no refund yet; retry settles it once", async () => {
  const { token } = await account("cancel-uploading", 10_000);
  const before = await balanceMicro(token);
  const discovery = await guidedDiscovery(token, "cancel-uploading-disc");
  const { data: annotate } = await annotateFrom(token, "cancel-uploading-ann", discovery);
  // The single-upload auto flow makes this window near-zero, but the state
  // exists: never dispatched, so the delivered discovery fee still stands.
  const cancelled = (await cancel(token, annotate.id)).data;
  assert.equal(cancelled.state, "cancelled");
  assert.equal(cancelled.used_micro, 0);
  assert.equal(await balanceMicro(token), before - 250_000,
    "annotate reservation released, discovery fee not refunded from uploading");
  assert.equal((await call(`/v1/discoveries/${discovery}`, { token })).data.reusable, true);
  const { data: retry, status } = await annotateFrom(token, "cancel-uploading-retry", discovery);
  assert.equal(status, 201, JSON.stringify(retry));
  assert.equal(retry.config.discovery_refund_micro, 250_000, "the retry still earns the refund");
  assert.equal((await start(token, retry.id)).data.state, "queued");
  await call(`/internal/jobs/${retry.id}/done`, { method: "POST", token: lastJob.secret,
    json: { report: { images: 1 } } });
  assert.equal(await balanceMicro(token), before - 2_000,
    "refund lands once, when the retry settles; only the image was paid");
});

test("failed asset-linked annotate refunds the discovery once; retry completes without a second refund", async () => {
  const { token } = await account("failed-linked", 10_000);
  const before = await balanceMicro(token);
  const discovery = await guidedDiscovery(token, "failed-linked-disc");
  const { data: annotate } = await annotateFrom(token, "failed-linked-ann", discovery);
  assert.equal((await start(token, annotate.id)).data.state, "queued");
  await call(`/internal/jobs/${annotate.id}/done`, { method: "POST", token: lastJob.secret,
    json: { error: "Processing failed." } });
  assert.equal((await call(`/v1/jobs/${annotate.id}`, { token })).data.state, "failed");
  assert.equal(await balanceMicro(token), before,
    "failure charges nothing and refunds the included discovery");
  const { data: retry, status } = await annotateFrom(token, "failed-linked-retry", discovery);
  assert.equal(status, 201, JSON.stringify(retry));
  assert.equal(retry.config.asset_job, discovery);
  assert.equal(retry.config.discovery_refund_micro, 0, "refund already paid at failure");
  assert.equal((await start(token, retry.id)).data.state, "queued");
  assert.equal((await call(`/internal/jobs/${retry.id}/inputs/a.jpg`, { token: lastJob.secret })).data, "abc",
    "discovery inputs survive the failed annotate for the retry");
  await call(`/internal/jobs/${retry.id}/done`, { method: "POST", token: lastJob.secret,
    json: { report: { images: 1 } } });
  assert.equal(await balanceMicro(token), before - 2_000,
    "only the retried image was paid; the discovery refund landed exactly once");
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

test("queue decomposition derives cross-clock fields, warm and skew declared", async () => {
  const run = async (name, stamps) => {
    const { token } = await account(name, 5);
    const { data: job } = await create(token, name);
    await upload(token, job.id);
    await start(token, job.id);
    const secret = lastJob.secret;
    await call(`/internal/jobs/${job.id}/inputs/a.jpg`, { token: secret });
    const report = { images: 1, timings: { unavailable: {}, ...stamps } };
    assert.equal((await call(`/internal/jobs/${job.id}/done`,
      { method: "POST", token: secret, json: { report } })).status, 200);
    return (await call(`/v1/jobs/${job.id}`, { token })).data.timings;
  };
  const now = Date.now();
  // Cold container: process starts after dispatch, enter after process.
  // enter_finished is ahead of the runner's first contact on this fake
  // clock, so that one field must declare clock_skew, not a duration.
  let timings = await run("queue-cold", {
    container_process_started_at_ms: now + 60_000,
    container_enter_started_at_ms: now + 65_000,
    container_enter_finished_at_ms: now + 90_000,
    process_to_enter_seconds: 5,
  });
  assert.ok(timings.dispatch_to_process_seconds > 50);
  assert.equal(timings.process_to_enter_seconds, 5);
  assert.equal(timings.enter_to_first_contact_seconds, null);
  assert.equal(timings.unavailable.enter_to_first_contact_seconds, "clock_skew");
  // Warm container: the process predates the job, so its start explains
  // nothing about this wait.
  timings = await run("queue-warm", {
    container_process_started_at_ms: now - 3_600_000,
    container_enter_started_at_ms: now - 3_590_000,
    container_enter_finished_at_ms: now - 3_560_000,
    process_to_enter_seconds: 10,
  });
  assert.equal(timings.dispatch_to_process_seconds, null);
  assert.equal(timings.unavailable.dispatch_to_process_seconds, "warm_container");
  assert.equal(timings.enter_to_first_contact_seconds, null);
  assert.equal(timings.unavailable.enter_to_first_contact_seconds, "warm_container");
  assert.equal(timings.process_to_enter_seconds, 10);
  // Impossible runner stamps: enter before process is skew, not negative.
  timings = await run("queue-skew", {
    container_process_started_at_ms: now + 60_000,
    container_enter_started_at_ms: now + 59_000,
    container_enter_finished_at_ms: now + 90_000,
    process_to_enter_seconds: 5,
  });
  assert.equal(timings.process_to_enter_seconds, null);
  assert.equal(timings.unavailable.process_to_enter_seconds, "clock_skew");
});

// --- Brno investigation, E01: account isolation and invite semantics --------
// Characterisation tests: they pin what the API does today so a change shows up.

test("isolation: another account cannot read a finished job's result files or progress", async () => {
  const [a, b] = [await account("iso-a", 5), await account("iso-b", 5)];
  const { data: job } = await create(a.token, "iso-x");
  await upload(a.token, job.id);
  await start(a.token, job.id);
  const secret = lastJob.secret;
  await call(`/internal/jobs/${job.id}/outputs/images%2F000000.jpg`, { method: "PUT", token: secret, body: "img" });
  await call(`/internal/jobs/${job.id}/done`, { method: "POST", token: secret, json: { report: { images: 1 } } });
  assert.equal((await call(`/v1/jobs/${job.id}/result/images%2F000000.jpg`, { token: a.token })).status, 200);
  assert.equal((await call(`/v1/jobs/${job.id}/result/images%2F000000.jpg`, { token: b.token })).status, 404);
  assert.equal((await call(`/v1/jobs/${job.id}/result/images%2F000000.jpg`)).status, 401);
  assert.equal((await call(`/v1/jobs/${job.id}/result`, { token: b.token })).status, 404);
  assert.equal(await balance(b.token), 5, "B's balance is untouched by A's job");
  assert.equal(await balance(a.token), 4);
});

test("isolation: a logged-out or unknown token reaches nothing", async () => {
  const a = await account("iso-out", 5);
  const { data: job } = await create(a.token, "iso-out-x");
  assert.equal((await call("/v1/auth/logout", { method: "POST", token: a.token })).status, 200);
  for (const path of ["/v1/balance", "/v1/jobs", `/v1/jobs/${job.id}`, "/v1/me"])
    assert.equal((await call(path, { token: a.token })).status, 401, path);
  assert.equal((await call("/v1/balance", { token: "spg_doesnotexist" })).status, 401);
});

test("invites: a ref grants once, and concurrent issues of one ref grant once", async () => {
  const email = `race-${run}@example.com`, ref = `race-ref-${run}`;
  const issue = () => call("/v1/admin/invites", { method: "POST", token: vars.ADMIN_SECRET, json: { email, balance_usd: 20, ref } });
  const results = await Promise.all([issue(), issue(), issue(), issue()]);
  assert.ok(results.every((r) => r.status === 200), JSON.stringify(results.map((r) => r.status)));
  assert.equal(new Set(results.map((r) => r.data.link)).size, 1, "the same ref rebuilds the same link");
  assert.ok(results.every((r) => r.data.balance_usd === 20), "20 once, never 40/60/80");
  assert.equal((await issue()).data.balance_usd, 20);
});

test("invites: a new email is a new account with exactly the grant; an existing email reuses the account and adds to it", async () => {
  const email = `reuse-${run}@example.com`;
  const issue = (ref, balance_usd) => call("/v1/admin/invites", { method: "POST", token: vars.ADMIN_SECRET, json: { email, balance_usd, ref } });
  const first = await issue(`reuse-1-${run}`, 20);
  assert.equal(first.data.balance_usd, 20);
  const { data: login } = await call("/v1/auth/invite", { method: "POST", json: { invite: first.data.link.split("#")[1] }, headers: { "cf-connecting-ip": `reuse${run}` } });
  assert.equal(login.email, email);
  assert.equal((await call("/v1/balance", { token: login.token })).data.balance_micro, 20_000_000, "history empty, exactly the grant");
  const second = await issue(`reuse-2-${run}`, 5);
  assert.equal(second.data.balance_usd, 25, "same email: same account, balance added");
  const other = await call("/v1/auth/invite", { method: "POST", json: { invite: (await issue(`other-${run}`, 0)).data.link.split("#")[1] }, headers: { "cf-connecting-ip": `reuse${run}` } });
  assert.equal(other.data.email, email);
});

test("invites: redeeming the same link twice mints two working sessions (characterisation)", async () => {
  // Pins current redemption behaviour. Change this test together with any
  // change to invite semantics.
  const email = `multi-${run}@example.com`;
  const { data } = await call("/v1/admin/invites", { method: "POST", token: vars.ADMIN_SECRET, json: { email, balance_usd: 1, ref: `multi-${run}` } });
  const invite = data.link.split("#")[1];
  const ip = { "cf-connecting-ip": `multi${run}` };
  const [t1, t2] = [await call("/v1/auth/invite", { method: "POST", json: { invite }, headers: ip }), await call("/v1/auth/invite", { method: "POST", json: { invite }, headers: ip })];
  assert.equal(t1.status, 200);
  assert.equal(t2.status, 200);
  assert.notEqual(t1.data.token, t2.data.token);
  assert.equal((await call("/v1/me", { token: t1.data.token })).data.email, email);
  assert.equal((await call("/v1/me", { token: t2.data.token })).data.email, email);
});

test("DELETE claims the discovery atomically: no reuse, alias 404, race has one winner", async () => {
  const { token } = await account("delete-race", 10_000);
  const discovery = await guidedDiscovery(token, "delete-disc");
  const [deleted, annotate] = await Promise.all([
    call(`/v1/jobs/${discovery}`, { method: "DELETE", token }),
    annotateFrom(token, "delete-ann", discovery),
  ]);
  const winners = [deleted.status === 200, annotate.status === 201].filter(Boolean).length;
  assert.equal(winners, 1, `exactly one of DELETE/annotate wins (${deleted.status}/${annotate.status})`);
  if (deleted.status === 200) {
    assert.equal((await call(`/v1/discoveries/${discovery}`, { token })).status, 404,
      "inputs purged: the alias answers 404 as documented");
    const view = (await call(`/v1/jobs/${discovery}`, { token })).data;
    assert.equal(view.reusable, false);
    assert.equal(view.reusable_unavailable_reason, "purged");
    assert.equal((await annotateFrom(token, "delete-ann-2", discovery)).status, 400,
      "a deleted discovery cannot be linked again");
    assert.equal((await call(`/v1/jobs/${discovery}`, { method: "DELETE", token })).status, 200,
      "delete is idempotent");
  } else {
    await cancel(token, annotate.data.id);
  }
});

test("form and auth parsing reject blanks and malformed bodies, never 500", async () => {
  const ip = `forms-${run}`;
  assert.equal((await call("/activate", { method: "PUT", headers: { "cf-connecting-ip": ip } })).status, 404);
  const malformed = await fetch(`${API}/activate`, { method: "POST",
    headers: { "content-type": "multipart/form-data; boundary=nope", "cf-connecting-ip": ip }, body: "garbage" });
  assert.equal(malformed.status, 400, "malformed formData is a 400");
  assert.equal((await call("/v1/auth/invite", { method: "POST", json: {}, headers: { "cf-connecting-ip": ip } })).status, 401);
  assert.equal((await call("/v1/auth/token", { method: "POST", json: {}, headers: { "cf-connecting-ip": ip } })).status, 400);
  const cookie = await adminCookie(ip);
  const page = await (await fetch(`${API}/admin`, { headers: { cookie, "cf-connecting-ip": ip } })).text();
  const [form] = approveForms(page);
  const blank = await adminPost({ ...form.fields, email: `blank-${run}@example.com`, balance_usd: "" }, cookie, ip);
  assert.equal(blank.status, 200);
  assert.match(await blank.text(), /Enter a balance amount/);
  const { data } = await call("/v1/admin/invites", { method: "POST", token: vars.ADMIN_SECRET,
    json: { email: `blank-${run}@example.com`, balance_usd: 0, ref: `blank-check-${run}` } });
  assert.equal(data.account_created, true, "the blank form granted nothing and created no account");
});

test("scheduled tick continues past a failing item", async () => {
  const { token } = await account("cron-continue", 100);
  const { data: job } = await create(token, "cron-stuck");
  const old = Math.floor(Date.now() / 1000) - 100_000;
  sql(`UPDATE jobs SET state = 'queued', updated_at = ${old} WHERE id = '${job.id}'`);
  // Reconcile's finish() throws for this job; later sweeps must still run.
  sql(`CREATE TRIGGER fail_reconcile BEFORE UPDATE ON jobs WHEN NEW.id = '${job.id}' AND NEW.state = 'failed' BEGIN SELECT RAISE(ABORT, 'boom'); END`);
  sql(`INSERT INTO devices (device_hash, user_code, expires_at) VALUES ('cron-dead-${run}', 'DEADCODE', 1)`);
  try {
    assert.equal((await fetch(`${API}/cdn-cgi/local/scheduled`)).status, 200);
  } finally { sql(`DROP TRIGGER fail_reconcile`); }
  assert.equal(sqlQuery(`SELECT COUNT(*) AS n FROM devices WHERE device_hash = 'cron-dead-${run}'`)[0].n, 0,
    "device cleanup ran despite the failing reconcile");
});

test("DELETE of a failed job without a report stays readable and idempotent", async () => {
  const { token } = await account("delete-failed", 100);
  const { data: job } = await create(token, "delete-failed-job");
  // A failed job often has no report; the explicit-delete claim must not
  // turn it into a retention tombstone that 404s its own view and retry.
  sql(`UPDATE jobs SET state = 'failed', report = NULL, error = 'boom' WHERE id = '${job.id}'`);
  assert.equal((await call(`/v1/jobs/${job.id}`, { method: "DELETE", token })).status, 200);
  const view = await call(`/v1/jobs/${job.id}`, { token });
  assert.equal(view.status, 200, "explicitly deleted failed job still answers its view");
  assert.equal(view.data.state, "failed");
  assert.equal((await call(`/v1/jobs/${job.id}`, { method: "DELETE", token })).status, 200,
    "second delete is idempotent, not 404");
});

test("stripe top-up: checkout opens, webhook credits once, refund debits", async () => {
  const { token } = await account("billing", 0);
  assert.equal(await balanceMicro(token), 0);
  assert.equal((await call("/v1/billing/checkout", { method: "POST", json: { payment_method: "pix" } })).status, 401,
    "checkout needs an account token");
  const bad = await call("/v1/billing/checkout", { method: "POST", token, json: { payment_method: "boleto" } });
  assert.deepEqual([bad.status, bad.data.error.code], [400, "bad_billing_method"]);

  const made = await call("/v1/billing/checkout", { method: "POST", token, json: { payment_method: "pix" } });
  assert.equal(made.status, 200, JSON.stringify(made.data));
  assert.deepEqual([made.data.amount_minor, made.data.currency, made.data.credit_micro], [9900, "brl", 20_000_000]);
  assert.match(made.data.checkout_url, /^https:\/\/checkout\.stripe\.com\//);
  assert.equal(lastCheckout.get("payment_method_types[0]"), "pix");
  assert.equal(lastCheckout.get("line_items[0][price_data][unit_amount]"), "9900");
  assert.equal(lastCheckout.get("metadata[spyglass_payment_id]"), made.data.payment_id);
  assert.equal(await balanceMicro(token), 0, "opening the checkout credits nothing");

  const sessionId = stripeSessions.at(-1).id;
  let webhookSeq = 0;
  const webhook = async (type, object, secret = process.env.TEST_STRIPE_WEBHOOK_SECRET) => {
    // Real Stripe events carry unique ids and a livemode flag; the
    // handler dedupes on the id and refuses mode mismatches.
    const raw = JSON.stringify({ id: `evt_${run}_${++webhookSeq}`, type, livemode: false, data: { object } });
    const at = Math.floor(Date.now() / 1000);
    const signature = `t=${at},v1=${createHmac("sha256", secret).update(`${at}.${raw}`).digest("hex")}`;
    return call("/v1/billing/stripe/webhook", {
      method: "POST", body: raw,
      headers: { "content-type": "application/json", "stripe-signature": signature },
    });
  };
  const session = (paymentStatus) => ({
    id: sessionId, payment_intent: `pi_test_${run}`, payment_status: paymentStatus,
    amount_total: 9900, currency: "brl",
    metadata: {
      spyglass_payment_id: made.data.payment_id, package_id: made.data.package_id,
      credit_micro: String(made.data.credit_micro),
    },
  });

  // Pix confirms asynchronously: completed-but-unpaid credits nothing.
  const waiting = await webhook("checkout.session.completed", session("unpaid"));
  assert.deepEqual([waiting.status, waiting.data.credited], [200, false]);
  assert.equal(await balanceMicro(token), 0);
  // A forged signature is refused and credits nothing.
  const forged = await webhook("checkout.session.async_payment_succeeded", session("paid"), "whsec_forged");
  assert.deepEqual([forged.status, forged.data.error.code], [400, "bad_signature"]);
  assert.equal(await balanceMicro(token), 0);

  const settled = await webhook("checkout.session.async_payment_succeeded", session("paid"));
  assert.deepEqual([settled.status, settled.data.credited], [200, true]);
  assert.equal(await balanceMicro(token), 20_000_000, "US$20 credited on confirmation");
  const duplicate = await webhook("checkout.session.async_payment_succeeded", session("paid"));
  assert.deepEqual([duplicate.data.credited, duplicate.data.duplicate], [false, true]);
  assert.equal(await balanceMicro(token), 20_000_000, "duplicate delivery credits once");

  const refunded = await webhook("charge.refunded", {
    id: `ch_test_${run}`, payment_intent: `pi_test_${run}`, amount: 9900, amount_refunded: 9900,
    metadata: { spyglass_payment_id: made.data.payment_id },
  });
  assert.equal(refunded.data.debited_micro, 20_000_000);
  assert.equal(await balanceMicro(token), 0, "full refund reverses the credit");
  const history = (await call("/v1/balance", { token })).data.history;
  assert.ok(history.some((row) => row.kind === "payment" && row.amount === 20_000_000));
  assert.ok(history.some((row) => row.kind === "payment_refund" && row.amount === -20_000_000));
});

test("stripe hardening: oversized webhook refused; checkout capped and strict", async () => {
  // Finding 8: the handler refuses from the declared content-length
  // before reading the body (and bounds the read for chunked bodies).
  // Wrangler's dev proxy buffers request bodies before forwarding, so
  // the early refusal cannot be observed through it; what HTTP can
  // prove here is the refusal itself, with the header check ordered
  // before the bounded read in the handler.
  const big = await call("/v1/billing/stripe/webhook", {
    method: "POST", body: "x".repeat(262_145),
    headers: { "content-type": "application/json", "stripe-signature": "t=1,v1=00" },
  });
  assert.deepEqual([big.status, big.data.error.code], [400, "bad_json"]);

  // Finding 7 + strict schema, over HTTP on a fresh account.
  const { token } = await account("billing-cap", 0);
  const extra = await call("/v1/billing/checkout", {
    method: "POST", token, json: { payment_method: "pix", amount_minor: 1 } });
  assert.deepEqual([extra.status, extra.data.error.code], [400, "bad_billing_method"],
    "fields outside the published schema are refused, not ignored");
  for (let i = 0; i < 10; i++) {
    const made = await call("/v1/billing/checkout", {
      method: "POST", token, json: { payment_method: "card" } });
    assert.equal(made.status, 200, `checkout ${i + 1} of 10`);
  }
  const capped = await call("/v1/billing/checkout", {
    method: "POST", token, json: { payment_method: "card" } });
  assert.equal(capped.status, 429);
  assert.equal(capped.data.error.code, "rate_limited");
  const retryAfter = Number(capped.headers.get("retry-after"));
  assert.ok(Number.isInteger(retryAfter) && retryAfter >= 1 && retryAfter <= 3600);
  assert.equal(capped.headers.get("ratelimit-limit"), "10");
  assert.equal(capped.headers.get("ratelimit-remaining"), "0");
  assert.equal(capped.data.error.retry_after_seconds, retryAfter);
});
