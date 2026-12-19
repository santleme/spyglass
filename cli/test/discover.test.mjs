import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
let server, api, input, jobs, keys, balance, resumeHeaders, expired, uploads, uploadsByJob, estimateRequests, expireBetweenLegs;
// One 429 on the next idempotency lookup, so a test can prove the retry keeps
// the caller's headers and waits what the response asked for.
let rateLimitLookup = 0;
let discoveredConceptsOverride = null;
let nextEstimateError = null;

const concepts = [
  { name: "cat", categories: { animal: 2 }, frames_seen: 2, example_phrases: ["two cats"], verified: null },
  { name: "chicken wing", categories: { food: 1 }, frames_seen: 1, example_phrases: ["fried chicken wings"], verified: false },
  { name: "couch", categories: { furniture: 1 }, frames_seen: 1, example_phrases: ["a couch"], verified: true },
];

before(async () => {
  jobs = new Map(); keys = new Map(); balance = 20_000_000; resumeHeaders = []; expired = new Set(); uploads = 0; uploadsByJob = {}; estimateRequests = []; expireBetweenLegs = false;
  server = createServer((req, res) => {
    const json = (body, status = 200) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      let body = {}; try { body = data ? JSON.parse(data) : {}; } catch {}
      if (req.url === "/v1/estimates") {
        if (nextEstimateError) {
          const { status, error } = nextEstimateError;
          nextEstimateError = null;
          return json({ error }, status);
        }
        estimateRequests.push(body);
        const max = body.kind === "discover" ? 250_000 : body.frames * 2_000;
        return json({ max_cost_micro: max, max_cost_usd: max / 1_000_000, balance_micro: balance,
          ...(body.discovery_id ? { budget: { upfront_micro: max, upfront_usd: max / 1_000_000,
            conditional_refund_micro: 250_000, conditional_refund_usd: 0.25,
            refund_condition: "refunded when the linked annotate settles",
            final_cost_micro: max, final_cost_usd: max / 1_000_000,
            temporarily_required_balance_micro: max, temporarily_required_balance_usd: max / 1_000_000,
            total_temporarily_required_balance_micro: max + 250_000,
            total_temporarily_required_balance_usd: (max + 250_000) / 1_000_000 } } : {}),
          balance_usd: balance / 1_000_000, affordable: balance >= max, config: body,
          breakdown: { video_frames: 0, images: body.kind === "discover" ? 0 : body.frames,
            sampled_frames: body.kind === "discover" ? body.frames : 0, discovery_micro: max && body.kind === "discover" ? max : 0 } });
      }
      if (req.url.startsWith("/v1/jobs?request_key=")) {
        resumeHeaders.push(req.headers["x-spyglass-resume-sequence"]);
        if (rateLimitLookup > 0) {
          rateLimitLookup -= 1;
          // The deployed API answers with Retry-After, and the same seconds in
          // the body; one second keeps the test fast without hiding a client
          // that ignores both.
          return res.writeHead(429, { "content-type": "application/json", "retry-after": "1" })
            .end(JSON.stringify({ error: { code: "rate_limited", message: "Too many requests. Wait a minute.", retry_after_seconds: 1 } }));
        }
        const key = decodeURIComponent(req.url.slice("/v1/jobs?request_key=".length));
        return json({ job: keys.has(key) ? jobs.get(keys.get(key)) : null });
      }
      if (req.url === "/v1/jobs" && req.method === "POST") {
        resumeHeaders.push(req.headers["x-spyglass-resume-sequence"]);
        const key = req.headers["idempotency-key"];
        if (keys.has(key)) return json(jobs.get(keys.get(key)));
        // The 24-hour window closes after discovery completes but before
        // the annotate leg is created: the real API refuses it outright.
        if (body.discovery_id && expireBetweenLegs) {
          expireBetweenLegs = false;
          return json({ error: { code: "bad_discovery_link",
            message: "included_discovery_job must be your completed included discovery from the last 24 hours." } }, 400);
        }
        const id = `job_${jobs.size + 1}`;
        const reserved = body.kind === "discover" ? 250_000 : body.frames * 2_000;
        // Mirror the real API: a discovery_id annotate is stored without
        // files/discovery_id, linked to the discovery for refund and assets.
        const config = body.discovery_id
          ? { kind: "annotate", objects: body.objects, format: body.format, frames: body.frames,
              dedup: body.dedup ?? null, interval: body.interval ?? null,
              included_discovery_job: body.discovery_id, asset_job: body.discovery_id,
              discovery_refund_micro: 250_000 }
          : body;
        const job = { id, state: "uploading", reserved_micro: reserved, used_micro: null,
          reserved_usd: reserved / 1_000_000, used_usd: null, error: null, report: null, config };
        jobs.set(id, job); keys.set(key, id);
        return json(job, 201);
      }
      const match = req.url.match(/^\/v1\/jobs\/(job_\d+)(\/files\/.+|\/start|\/evidence|\/result(\/.+)?)?$/);
      if (match) {
        const job = jobs.get(match[1]);
        if (match[2]?.startsWith("/files/")) { uploads++; uploadsByJob[job.id] = (uploadsByJob[job.id] ?? 0) + 1; return json({ ok: true }); }
        if (match[2] === "/start") {
          job.state = "completed";
          if (job.config.kind === "discover") {
            const activeConcepts = discoveredConceptsOverride ?? concepts;
            job.used_micro = job.reserved_micro; job.used_usd = job.reserved_usd;
            job.report = { kind: "discover", sampled_frames: 2, images: 2, concepts: activeConcepts, failures: [] };
            Object.assign(job, { discovery_id: job.id, reusable: true, max_classes: 10,
              expires_at: Math.floor(Date.now() / 1000) + 86_400,
              candidates: activeConcepts.map((c) => ({ ...c, aliases: [], warnings: c.verified === false ? ["unverified"] : [] })),
              suggested: ["cat", "couch"], experimental_suggestion: ["couch", "cat"],
              evidence: { version: 1, counts: { frames: 2, raw_captions: 2, raw_captions_truncated: 0, parsed_phrases: 3, spans: 3, dropped_spans: 1, parsed_phrases_without_spans: 1 },
                concepts: { cat: { span_forms: [{ form: "two cats", count: 1, frames: [0] }] } },
                dropped_spans: [{ text: "cat tail", reason: "part_head", count: 1, frames: [1] }],
                detail: { path: `/v1/jobs/${job.id}/evidence`, cli: `spyglass evidence ${job.id}` } } });
          } else {
            job.used_micro = job.reserved_micro; job.used_usd = job.reserved_usd;
            job.report = { images: job.config.frames, objects: job.config.objects.length, failures: [] };
          }
          return json(job);
        }
        if (match[2] === "/evidence") {
          if (!job?.evidence) return json({ error: { code: "not_found", message: "No evidence is stored for this job." } }, 404);
          return json({ id: job.id, discovery_id: job.id, evidence: { version: 1,
            frames: [{ frame: 0, raw_caption: "<p>two cats</p>", parsed_phrases: ["two cats"], spans: [], parsed_phrases_without_spans: [] }],
            relations: [], verifier_rejections: [], counts: job.evidence.counts } });
        }
        if (match[2] === "/result" && expired.has(job.id)) return json({ error: { code: "expired", message: "expired" } }, 410);
        if (match[2] === "/result") return json({ files: ["report.json"] });
        if (match[2]?.startsWith("/result/")) return res.writeHead(200).end("{}");
        return json(job);
      }
      return json({ error: { code: "not_found", message: "missing" } }, 404);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  api = `http://127.0.0.1:${server.address().port}`;
  const dir = await mkdtemp(join(tmpdir(), "spyglass-cli-test-"));
  input = join(dir, "a.jpg");
  await writeFile(input, "abc");
});
after(() => server.close());

function run(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(root, "dist/index.js"), ...args], {
      cwd: root, env: { ...process.env, SPYGLASS_API: api, SPYGLASS_TOKEN: "test-token" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", (c) => { stdout += c; });
    child.stderr.setEncoding("utf8").on("data", (c) => { stderr += c; });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("a nonwritable output parent is rejected before creating or uploading a job", async (t) => {
  if (process.platform === "win32" || process.getuid?.() === 0) return t.skip("needs POSIX permissions without root");
  const folder = await mkdtemp(join(tmpdir(), "spyglass-unwritable-"));
  await chmod(folder, 0o555);
  const before = jobs.size, beforeUploads = uploads;
  try {
    const result = await run(["annotate", input, "--objects", "cat", "--frames", "3", "--max-cost", "0.01", "--output", join(folder, "new-dataset")]);
    assert.notEqual(result.code, 0);
    assert.equal(jobs.size, before);
    assert.equal(uploads, beforeUploads);
  } finally {
    await chmod(folder, 0o755);
    await rm(folder, { recursive: true, force: true });
  }
});

test("a dangling output parent symlink is rejected before creating a job", async (t) => {
  if (process.platform === "win32") return t.skip("creating directory symlinks needs Windows privileges");
  const folder = await mkdtemp(join(tmpdir(), "spyglass-dangling-"));
  const parent = join(folder, "parent");
  await symlink(join(folder, "missing"), parent, "dir");
  const before = jobs.size;
  try {
    const result = await run(["annotate", input, "--objects", "cat", "--frames", "3", "--max-cost", "0.01", "--output", join(parent, "dataset")]);
    assert.notEqual(result.code, 0);
    assert.equal(jobs.size, before);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test("a symlink named directly as input is refused, never followed", async (t) => {
  if (process.platform === "win32") return t.skip("creating symlinks needs Windows privileges");
  const folder = await mkdtemp(join(tmpdir(), "spyglass-link-"));
  const link = join(folder, "linked.jpg");
  await symlink(input, link);
  const beforeRequests = estimateRequests.length, beforeUploads = uploads, beforeJobs = jobs.size;
  try {
    const result = await run(["estimate", link, "--objects", "cat"]);
    assert.equal(result.code, 2, result.stdout + result.stderr);
    assert.match(result.stdout + result.stderr, /symlink/i);
    assert.equal(estimateRequests.length, beforeRequests, "nothing reaches the API");
    assert.equal(uploads, beforeUploads);
    assert.equal(jobs.size, beforeJobs);
    // A symlinked folder is refused the same way, not read through.
    const dirLink = join(folder, "linked-dir");
    await symlink(folder, dirLink, "dir");
    const viaDir = await run(["estimate", dirLink, "--objects", "cat"]);
    assert.equal(viaDir.code, 2, viaDir.stdout + viaDir.stderr);
    assert.match(viaDir.stdout + viaDir.stderr, /symlink/i);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test("estimate sends filenames, sizes, class names and settings, but neither media nor a job", async () => {
  const beforeRequests = estimateRequests.length, beforeUploads = uploads, beforeJobs = jobs.size;
  const result = await run(["estimate", input, "--objects", "car,bus", "--format", "yolo", "--frames", "30"]);
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const sent = estimateRequests.slice(beforeRequests);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].files, [{ name: "a.jpg", size: 3 }]);
  assert.deepEqual(sent[0].objects, ["car", "bus"]);
  assert.equal(sent[0].format, "yolo");
  assert.equal(sent[0].frames, 30);
  assert.equal(uploads, beforeUploads);
  assert.equal(jobs.size, beforeJobs);
});

test("estimate --prompt sends {class, prompt} only for the prompted class", async () => {
  const before = estimateRequests.length;
  const result = await run(["estimate", input, "--objects", "pcb,cable",
    "--prompt", "pcb=green board with electronic components and copper traces"]);
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.deepEqual(estimateRequests[before].objects,
    [{ class: "pcb", prompt: "green board with electronic components and copper traces" }, "cable"]);
  for (const args of [
    ["estimate", input, "--objects", "pcb", "--prompt", "cable=wire"],
    ["estimate", input, "--objects", "pcb", "--prompt", "pcb=board", "--prompt", "pcb=other board"],
    ["estimate", input, "--objects", "pcb", "--prompt", "pcb="],
    ["estimate", input, "--objects", "pcb", "--prompt", `pcb=${"x".repeat(201)}`],
    ["estimate", input, "--objects", "auto", "--prompt", "pcb=board"],
    ["estimate", input, "--objects", "pcb,board", "--prompt", "pcb=board"],
    ["estimate", input, "--objects", "pcb,board", "--prompt", "pcb=green board", "--prompt", "board=green board"],
  ]) {
    const bad = await run(args);
    assert.equal(bad.code, 2, args.join(" "));
  }
  assert.equal(estimateRequests.length, before + 1, "invalid prompts never reach the API");
});

test("discover prints concepts with categories and verified state", async () => {
  const result = await run(["discover", input, "--frames", "5", "--max-cost", "0.25"]);
  assert.equal(result.code, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.deepEqual(data.concepts.map((c) => c.name), ["cat", "chicken wing", "couch"]);
  assert.equal(data.config.included, true, "discovery is included by default");
  assert.equal(data.discovery_id, data.id);
  assert.deepEqual(data.candidates.map((c) => c.name), ["cat", "chicken wing", "couch"]);
  assert.deepEqual(data.suggested, ["cat", "couch"]);
  assert.deepEqual(data.experimental_suggestion, ["couch", "cat"]);
  assert.equal(data.reusable, true);
  assert.equal(data.max_classes, 10);
  assert.ok(data.expires_at > Math.floor(Date.now() / 1000));
  assert.equal(data.cost_used_micro, 250_000);
  assert.equal(data.cost_used_usd, 0.25);
  // Final JSON carries merged stage timings: client upload and command
  // wall measured here, download not applicable, server fields explicit.
  assert.equal(typeof data.timings.client_upload_seconds, "number");
  assert.equal(data.timings.client_download_seconds, null);
  assert.equal(data.timings.unavailable.client_download_seconds, "not_applicable");
  assert.ok(data.timings.wall_seconds >= data.timings.client_upload_seconds);
  assert.equal(data.timings.queue_seconds, null);
  assert.equal(data.timings.unavailable.queue_seconds, "not_reported_by_server");
  assert.equal(data.timings.first_caption_batch_seconds, null);
  assert.equal(data.timings.unavailable.first_caption_batch_seconds, "not_reported_by_server");
  assert.equal(data.timings.first_inference_seconds, null);
  assert.equal(data.timings.unavailable.first_inference_seconds, "not_reported_by_server");
  const again = await run(["discover", input, "--frames", "5", "--max-cost", "0.25"]);
  assert.equal(JSON.parse(again.stdout).id, data.id, "same command resumes, never double-bills");
  assert.ok(resumeHeaders.length > 0 && resumeHeaders.every((h) => h === "1"), "CLI opts into sequence resolution on create and lookup");
});

test("discover carries compact evidence; the evidence command fetches the full block", async () => {
  const result = await run(["discover", input, "--frames", "6", "--max-cost", "0.25"]);
  assert.equal(result.code, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.deepEqual(data.evidence.concepts.cat.span_forms,
    [{ form: "two cats", count: 1, frames: [0] }], "compact evidence rides in discover output");
  assert.deepEqual(data.evidence.dropped_spans,
    [{ text: "cat tail", reason: "part_head", count: 1, frames: [1] }]);
  assert.equal(data.evidence.detail.cli, `spyglass evidence ${data.id}`);
  const detail = await run(["evidence", data.id]);
  assert.equal(detail.code, 0, detail.stderr);
  const full = JSON.parse(detail.stdout);
  assert.equal(full.id, data.id);
  assert.deepEqual(full.evidence.frames[0].parsed_phrases, ["two cats"],
    "the evidence command prints the full stored block");
  const human = await run(["--no-json", "evidence", data.id]);
  assert.equal(human.code, 0, human.stderr);
  assert.match(human.stdout, /evidence: 3 parsed phrases, 3 spans, 1 dropped/);
  const missing = await run(["evidence", "job_999"]);
  assert.notEqual(missing.code, 0, "unknown job fails instead of inventing evidence");
});

test("estimate --objects auto shows discover + annotate + total", async () => {
  const result = await run(["estimate", input, "--objects", "auto", "--frames", "30", "--discover-frames", "5"]);
  assert.equal(result.code, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.equal(data.discover_max_cost_micro, 250_000, "discovery hold, refunded on annotation");
  assert.equal(data.net_max_cost_micro, data.annotate_max_cost_micro);
  assert.equal(data.annotate_max_cost_micro, 60_000);
  assert.equal(data.max_cost_micro, 310_000, "authorized total includes the hold");
  assert.equal(data.max_cost_usd, 0.31);
  assert.equal(data.budget.upfront_micro, 310_000);
  assert.equal(data.budget.conditional_refund_micro, 250_000);
  assert.equal(data.budget.final_cost_micro, 60_000);
  assert.equal(data.budget.temporarily_required_balance_micro, 310_000);
  assert.match(data.budget.refund_condition, /cancelled while uploading/);
});

test("annotate --objects auto discovers, skips verified-absent, annotates within budget", async () => {
  const dir = await mkdtemp(join(tmpdir(), "spyglass-cli-out-"));
  const output = join(dir, "dataset");
  const beforeJobs = new Set(jobs.keys()), beforeUploads = uploads;
  const result = await run(["annotate", input, "--objects", "auto", "--frames", "30",
    "--discover-frames", "5", "--max-cost", "0.31", "--output", output]);
  assert.equal(result.code, 0, result.stderr + result.stdout);
  const data = JSON.parse(result.stdout);
  assert.deepEqual(data.discovered_objects, ["cat", "couch"]);
  const created = [...jobs.values()].filter((j) => !beforeJobs.has(j.id));
  const annotateJob = created.find((j) => j.config.objects?.includes("cat"));
  assert.deepEqual(annotateJob.config.objects, ["cat", "couch"]);
  assert.ok(annotateJob.config.included_discovery_job, "annotate links the discovery for its refund");
  assert.equal(annotateJob.config.asset_job, annotateJob.config.included_discovery_job,
    "auto annotate reuses the discovery assets, like agent-guided");
  assert.equal(annotateJob.config.files, undefined, "annotate leg sends no file specs");
  assert.equal(uploads - beforeUploads, 1, "the single input is uploaded once, for discovery only");
  assert.equal(uploadsByJob[annotateJob.id] ?? 0, 0, "nothing is uploaded to the annotate job");
  // Annotate timings merge client upload/download/wall; the discovery job
  // keeps its own timings beside them, clocks never fused.
  assert.equal(typeof data.timings.client_upload_seconds, "number");
  assert.equal(typeof data.timings.client_download_seconds, "number");
  assert.ok(data.timings.wall_seconds >= data.timings.client_upload_seconds);
  assert.ok(data.timings.wall_seconds >= data.timings.client_download_seconds);
  assert.equal(typeof data.discovery_timings.client_upload_seconds, "number");
  assert.equal(data.discovery_timings.client_download_seconds, null);
  assert.equal(data.discovery_timings.unavailable.client_download_seconds, "not_applicable");
});

test("annotate --objects auto keeps the paid annotation when only the discovery expired", async () => {
  const output = join(await mkdtemp(join(tmpdir(), "spyglass-cli-out-")), "dataset");
  const args = ["annotate", input, "--objects", "auto", "--frames", "31",
    "--discover-frames", "3", "--max-cost", "0.312", "--output", output, "--no-wait"];
  const first = await run(args);
  assert.equal(first.code, 0, first.stdout + first.stderr);
  const annotation = JSON.parse(first.stdout);
  const discovery = annotation.config.included_discovery_job;
  expired.add(discovery);
  const before = jobs.size;
  const again = await run(args);
  assert.equal(again.code, 0, again.stdout + again.stderr);
  assert.equal(JSON.parse(again.stdout).id, annotation.id);
  assert.equal(jobs.size, before, "discovery is not redone at all");
});

test("annotate --objects auto refuses when the total exceeds --max-cost", async () => {
  const before = jobs.size;
  const result = await run(["annotate", input, "--objects", "auto", "--frames", "30",
    "--discover-frames", "5", "--max-cost", "0.30", "--output", join(tmpdir(), "spyglass-never")]);
  assert.equal(result.code, 4);
  assert.equal(JSON.parse(result.stdout).error.code, "over_max_cost");
  assert.equal(jobs.size, before, "nothing was created or charged");
});

test("annotate --objects auto refuses upfront when balance cannot cover annotation", async () => {
  balance = 300_000; // hold + annotation need $0.31; the cap allows it, the balance does not
  const before = jobs.size;
  const result = await run(["annotate", input, "--objects", "auto", "--frames", "30",
    "--discover-frames", "4", "--max-cost", "0.31", "--output", join(tmpdir(), "spyglass-never-2")]);
  assert.equal(result.code, 4, result.stdout + result.stderr);
  assert.equal(JSON.parse(result.stdout).error.code, "insufficient_balance");
  assert.equal(jobs.size, before, "nothing was created or charged");
  balance = 20_000_000;
});

test("annotate --objects auto resumes a paid discovery without demanding its balance again", async () => {
  balance = 60_000; // annotation leg only; the discovery hold makes it unaffordable
  const dir = await mkdtemp(join(tmpdir(), "spyglass-cli-out-"));
  const result = await run(["annotate", input, "--objects", "auto", "--frames", "30",
    "--discover-frames", "5", "--max-cost", "0.31", "--output", join(dir, "dataset")]);
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).discovered_objects, ["cat", "couch"]);
  balance = 20_000_000;
});

test("the printed estimate is a cap that --max-cost accepts", async () => {
  const estimate = await run(["--no-json", "estimate", input, "--objects", "cat", "--frames", "6"]);
  assert.equal(estimate.code, 0, estimate.stderr);
  const [, cap] = estimate.stdout.match(/Up to \$([\d.]+)/);
  assert.equal(cap, "0.02", "12,000 micro is quoted rounded up");
  const result = await run(["annotate", input, "--objects", "cat", "--frames", "6", "--max-cost", cap, "--no-wait"]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).config.max_cost_micro, 20_000);
});

test("--max-cost parses dollars exactly and rejects unrepresentable amounts", async () => {
  for (const bad of ["0", "-1", "1.1234567", "abc", "1,00"]) {
    const result = await run(["discover", input, "--max-cost", bad]);
    assert.equal(result.code, 2, bad);
    assert.equal(JSON.parse(result.stdout).error.code, "usage", bad);
  }
  const ok = await run(["discover", input, "--frames", "5", "--max-cost", "0.250000"]);
  assert.equal(ok.code, 0, ok.stdout + ok.stderr);
});

test("repeating auto after discovery expiry finds the annotation, never re-discovers", async () => {
  const dir = await mkdtemp(join(tmpdir(), "spyglass-cli-out-"));
  const args = ["annotate", input, "--objects", "auto", "--frames", "25",
    "--discover-frames", "3", "--max-cost", "0.31"];
  const first = await run([...args, "--output", join(dir, "dataset")]);
  assert.equal(first.code, 0, first.stdout + first.stderr);
  const firstData = JSON.parse(first.stdout);
  const jobsAfterFirst = jobs.size;
  // Expire the discovery job: its key now resolves to a purged attempt, and
  // the balance no longer covers a fresh hold plus annotation.
  for (const [key, id] of keys) if (jobs.get(id).config.kind === "discover" && jobs.get(id).config.frames === 3) keys.delete(key);
  balance = 0;
  await rm(join(dir, "dataset"), { recursive: true });
  const repeat = await run([...args, "--output", join(dir, "dataset")]);
  balance = 20_000_000;
  assert.equal(repeat.code, 0, repeat.stdout + repeat.stderr);
  assert.equal(JSON.parse(repeat.stdout).id, firstData.id, "same annotation resumed");
  assert.equal(jobs.size, jobsAfterFirst, "no new discovery, no second annotation");
});

test("auto key distinguishes replaced media at the same source", async () => {
  const dir = await mkdtemp(join(tmpdir(), "spyglass-cli-out-"));
  const media = join(dir, "clip.jpg");
  await writeFile(media, "abc");
  const args = ["annotate", media, "--objects", "auto", "--frames", "24",
    "--discover-frames", "2", "--max-cost", "0.31", "--output", join(dir, "dataset"), "--no-wait"];
  const first = await run(args);
  assert.equal(first.code, 0, first.stdout + first.stderr);
  const firstData = JSON.parse(first.stdout);
  assert.deepEqual(firstData.discovered_objects, ["cat", "couch"]);
  const repeat = await run(args);
  assert.equal(JSON.parse(repeat.stdout).id, firstData.id, "unchanged media resumes");
  assert.deepEqual(JSON.parse(repeat.stdout).discovered_objects, ["cat", "couch"],
    "resumed --no-wait still reports discovered objects");
  // Replace the media with different bytes at the same path, same mtime:
  // size is part of the identity, so this is a new run, not a resume.
  const { stat, utimes } = await import("node:fs/promises");
  const before = await stat(media);
  await writeFile(media, "abcdef");
  await utimes(media, before.atime, before.mtime);
  const swapped = await run(args);
  assert.equal(swapped.code, 0, swapped.stdout + swapped.stderr);
  assert.notEqual(JSON.parse(swapped.stdout).id, firstData.id, "replaced media creates a new annotation");
});

test("historical all-OOM discovery is retried, paid empty discovery is resumed", async () => {
  const first = await run(["discover", input, "--frames", "7", "--max-cost", "0.25"]);
  const firstId = JSON.parse(first.stdout).id;
  // Historical report: no caption_failed, every sampled frame OOMed.
  jobs.get(firstId).report = { kind: "discover", sampled_frames: 2, images: 2, concepts: [],
    failures: [{ frame: 0, error: "OutOfMemoryError: CUDA out of memory" },
               { frame: 1, error: "OutOfMemoryError: CUDA out of memory" }] };
  const retried = await run(["discover", input, "--frames", "7", "--max-cost", "0.25"]);
  assert.notEqual(JSON.parse(retried.stdout).id, firstId, "dead attempt re-runs instead of refusing forever");

  const empty = await run(["discover", input, "--frames", "8", "--max-cost", "0.25"]);
  const emptyId = JSON.parse(empty.stdout).id;
  // Paid empty discovery: one truncated JPEG (decode failure, with frame)
  // and one valid frame with no concepts. Ambiguous: preserve, never re-bill.
  jobs.get(emptyId).report = { kind: "discover", sampled_frames: 1, images: 1, concepts: [],
    failures: [{ frame: 0, error: "UnidentifiedImageError: cannot identify image file" }] };
  const resumed = await run(["discover", input, "--frames", "8", "--max-cost", "0.25"]);
  assert.equal(JSON.parse(resumed.stdout).id, emptyId, "paid empty result resumes, no second charge");
});

test("discover --standalone opts out of the included refund; human output names the next step", async () => {
  const standalone = await run(["discover", input, "--frames", "6", "--max-cost", "0.25", "--standalone"]);
  assert.equal(standalone.code, 0, standalone.stdout + standalone.stderr);
  assert.equal(JSON.parse(standalone.stdout).config.included, false);
  const human = await run(["--no-json", "discover", input, "--frames", "6", "--max-cost", "0.25"]);
  assert.equal(human.code, 0, human.stdout + human.stderr);
  assert.match(human.stdout, /spyglass annotate --discovery-id job_\d+ --objects "cat,couch"/);
  assert.match(human.stdout, /Reusable until/);
});

test("annotate --discovery-id needs no input and uploads nothing", async () => {
  const discovered = await run(["discover", input, "--frames", "9", "--max-cost", "0.25"]);
  assert.equal(discovered.code, 0, discovered.stdout + discovered.stderr);
  const discoveryId = JSON.parse(discovered.stdout).discovery_id;
  const output = join(await mkdtemp(join(tmpdir(), "spyglass-cli-out-")), "dataset");
  const args = ["annotate", "--discovery-id", discoveryId, "--objects", "bus,car",
    "--frames", "30", "--max-cost", "0.10", "--output", output];
  const uploadsBefore = uploads;
  const submitted = await run([...args, "--no-wait"]);
  assert.equal(submitted.code, 0, submitted.stdout + submitted.stderr);
  const job = JSON.parse(submitted.stdout);
  assert.equal(job.discovery_id, discoveryId);
  assert.equal(job.config.asset_job, discoveryId, "server points the job at the discovery assets");
  assert.equal(job.config.included_discovery_job, discoveryId);
  assert.deepEqual(job.config.objects, ["bus", "car"]);
  assert.equal(job.config.files, undefined, "no file specs: the server reuses the discovery media");
  const again = await run([...args, "--no-wait"]);
  assert.equal(JSON.parse(again.stdout).id, job.id, "same command resumes the same job");
  const done = await run(args);
  assert.equal(done.code, 0, done.stdout + done.stderr);
  assert.equal(JSON.parse(done.stdout).discovery_id, discoveryId);
  assert.equal(uploads, uploadsBefore, "annotate from a discovery uploads nothing");
});

test("estimate --discovery-id prices the annotate leg without an input", async () => {
  const result = await run(["estimate", "--discovery-id", "job_1", "--objects", "bus,car", "--frames", "30"]);
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.equal(JSON.parse(result.stdout).max_cost_micro, 60_000);
});

test("annotate input and --discovery-id are mutually exclusive; auto cannot combine", async () => {
  for (const args of [
    ["annotate", input, "--discovery-id", "job_1", "--objects", "bus", "--max-cost", "0.10"],
    ["annotate", "--discovery-id", "job_1", "--objects", "auto", "--max-cost", "0.10"],
    ["annotate", "--objects", "bus", "--max-cost", "0.10"],
    ["estimate", "--discovery-id", "job_1", "--objects", "auto"],
  ]) {
    const result = await run(args);
    assert.equal(result.code, 2, args.join(" ") + result.stdout);
    assert.equal(JSON.parse(result.stdout).error.code, "bad_input", args.join(" "));
  }
});

test("pre-upgrade standalone discover repeats resume instead of re-charging", async () => {
  // Before included-by-default, plain discover sent included:false; that is
  // exactly what --standalone sends now, so it seeds the legacy key.
  const legacy = await run(["discover", input, "--frames", "11", "--max-cost", "0.25", "--standalone"]);
  assert.equal(legacy.code, 0, legacy.stdout + legacy.stderr);
  const legacyData = JSON.parse(legacy.stdout);
  assert.equal(legacyData.config.included, false);
  const before = jobs.size;
  const repeat = await run(["discover", input, "--frames", "11", "--max-cost", "0.25"]);
  assert.equal(repeat.code, 0, repeat.stdout + repeat.stderr);
  assert.equal(JSON.parse(repeat.stdout).id, legacyData.id, "same paid discovery resumed");
  assert.equal(JSON.parse(repeat.stdout).config.included, false, "legacy standalone terms kept, visible");
  assert.equal(jobs.size, before, "no re-execution, no second charge");
});

test("estimate --discovery-id surfaces final vs upfront vs refund", async () => {
  const result = await run(["estimate", "--discovery-id", "job_1", "--objects", "bus,car", "--frames", "30"]);
  const data = JSON.parse(result.stdout);
  assert.equal(data.budget.final_cost_micro, 60_000);
  assert.equal(data.budget.conditional_refund_micro, 250_000);
  assert.equal(data.budget.total_temporarily_required_balance_micro, 310_000);
  const human = await run(["--no-json", "estimate", "--discovery-id", "job_1", "--objects", "bus,car", "--frames", "30"]);
  assert.match(human.stdout, /Final cost up to \$0\.06/);
  assert.match(human.stdout, /temporarily required/);
});

test("expect-files binds the approved set: added or swapped files are refused before any request", async () => {
  const dir = await mkdtemp(join(tmpdir(), "spyglass-expect-"));
  const a = join(dir, "a.jpg");
  await writeFile(a, "abc");
  const est = await run(["estimate", dir, "--objects", "car"]);
  assert.equal(est.code, 0, est.stdout + est.stderr);
  const manifest = join(dir, "approved.json");
  await writeFile(manifest, JSON.stringify(JSON.parse(est.stdout).approved_files));
  // Exact set passes.
  const ok = await run(["estimate", dir, "--objects", "car", "--expect-files", manifest]);
  assert.equal(ok.code, 0, ok.stdout + ok.stderr);
  // A file added after approval is refused, with no estimate request sent.
  await writeFile(join(dir, "b.jpg"), "xyz");
  const before = estimateRequests.length;
  const added = await run(["estimate", dir, "--objects", "car", "--expect-files", manifest]);
  assert.notEqual(added.code, 0);
  assert.match(added.stdout + added.stderr, /files_changed|changed since approval/);
  assert.equal(estimateRequests.length, before, "no metadata sent for the unapproved set");
  await rm(join(dir, "b.jpg"));
  // A swapped file (same name, different size) is refused too.
  await writeFile(a, "abcdef");
  const swapped = await run(["annotate", dir, "--objects", "car", "--max-cost", "1", "--expect-files", manifest]);
  assert.notEqual(swapped.code, 0);
  assert.match(swapped.stdout + swapped.stderr, /files_changed|changed since approval/);
});

test("non-printable Unicode class names are rejected before estimate, like the engine", async () => {
  const before = estimateRequests.length;
  for (const name of ["car\u200b", "city\u202fbus", "car\u007f"]) {
    const result = await run(["estimate", input, "--objects", name]);
    assert.notEqual(result.code, 0, name);
    assert.match(result.stdout + result.stderr, /printable/);
  }
  assert.equal(estimateRequests.length, before, "nothing sent for unrepresentable classes");
});

test("auto uploads each file exactly once and repeating the command uploads nothing", async () => {
  const media = await mkdtemp(join(tmpdir(), "spyglass-auto-media-"));
  await writeFile(join(media, "a.jpg"), "abc");
  await writeFile(join(media, "b.jpg"), "xyz");
  const output = join(await mkdtemp(join(tmpdir(), "spyglass-cli-out-")), "dataset");
  const args = ["annotate", media, "--objects", "auto", "--frames", "10",
    "--discover-frames", "5", "--max-cost", "0.27", "--output", output];
  const beforeJobs = new Set(jobs.keys()), beforeUploads = uploads;
  const first = await run(args);
  assert.equal(first.code, 0, first.stdout + first.stderr);
  const created = [...jobs.values()].filter((j) => !beforeJobs.has(j.id));
  const discovery = created.find((j) => j.config.kind === "discover");
  const annotate = created.find((j) => j.config.kind !== "discover");
  assert.equal(uploads - beforeUploads, 2, "two files, two uploads in total");
  assert.equal(uploadsByJob[discovery.id], 2, "both files went to the discovery job");
  assert.equal(uploadsByJob[annotate.id] ?? 0, 0, "the annotate leg uploaded nothing");
  assert.equal(annotate.config.asset_job, discovery.id);
  assert.equal(annotate.config.included_discovery_job, discovery.id);
  assert.equal(annotate.config.files, undefined);
  // Repeating the same command finds the paid annotation before any
  // discovery: no new job, no upload, no second charge.
  await rm(output, { recursive: true });
  const jobsAfterFirst = jobs.size, uploadsAfterFirst = uploads;
  const repeat = await run(args);
  assert.equal(repeat.code, 0, repeat.stdout + repeat.stderr);
  assert.equal(JSON.parse(repeat.stdout).id, JSON.parse(first.stdout).id);
  assert.equal(jobs.size, jobsAfterFirst);
  assert.equal(uploads, uploadsAfterFirst);
});

test("resuming an asset-linked auto annotate in uploading uploads nothing", async () => {
  const output = join(await mkdtemp(join(tmpdir(), "spyglass-cli-out-")), "dataset");
  const args = ["annotate", input, "--objects", "auto", "--frames", "11",
    "--discover-frames", "5", "--max-cost", "0.272", "--output", output, "--no-wait"];
  const first = await run(args);
  assert.equal(first.code, 0, first.stdout + first.stderr);
  const annotate = jobs.get(JSON.parse(first.stdout).id);
  assert.ok(annotate.config.asset_job, "annotate is asset-linked");
  // The CLI died after creating the annotate but before /start.
  annotate.state = "uploading";
  const beforeUploads = uploads;
  const resumed = await run(args);
  assert.equal(resumed.code, 0, resumed.stdout + resumed.stderr);
  assert.equal(JSON.parse(resumed.stdout).id, annotate.id, "same job resumed");
  assert.equal(uploads, beforeUploads, "start verifies discovery assets; nothing re-uploads");
  assert.notEqual(annotate.state, "uploading", "the resumed job was started");
});

test("resuming a legacy classic auto annotate in uploading still receives its files", async () => {
  const output = join(await mkdtemp(join(tmpdir(), "spyglass-cli-out-")), "dataset");
  const args = ["annotate", input, "--objects", "auto", "--frames", "12",
    "--discover-frames", "5", "--max-cost", "0.274", "--output", output, "--no-wait"];
  const first = await run(args);
  assert.equal(first.code, 0, first.stdout + first.stderr);
  const annotate = jobs.get(JSON.parse(first.stdout).id);
  // A job created by a pre-single-upload CLI: linked for the refund, but it
  // reads its own uploaded copy, so it has no asset_job.
  delete annotate.config.asset_job;
  annotate.state = "uploading";
  const beforeUploads = uploads;
  const resumed = await run(args);
  assert.equal(resumed.code, 0, resumed.stdout + resumed.stderr);
  assert.equal(JSON.parse(resumed.stdout).id, annotate.id, "same legacy job resumed, not recreated");
  assert.equal(uploads, beforeUploads + 1, "the legacy job still gets its file uploaded");
  assert.notEqual(annotate.state, "uploading", "the resumed job was started");
});

test("retrying auto after the annotate leg failed reuses discovery assets, no upload", async () => {
  const output = join(await mkdtemp(join(tmpdir(), "spyglass-cli-out-")), "dataset");
  const args = ["annotate", input, "--objects", "auto", "--frames", "13",
    "--discover-frames", "5", "--max-cost", "0.276", "--output", output, "--no-wait"];
  const first = await run(args);
  assert.equal(first.code, 0, first.stdout + first.stderr);
  const failed = jobs.get(JSON.parse(first.stdout).id);
  const discovery = failed.config.asset_job;
  failed.state = "failed"; // server-side failure frees the discovery link
  const beforeUploads = uploads;
  const retry = await run(args);
  assert.equal(retry.code, 0, retry.stdout + retry.stderr);
  const retried = jobs.get(JSON.parse(retry.stdout).id);
  assert.notEqual(retried.id, failed.id, "a new attempt replaces the failed annotate");
  assert.equal(retried.config.asset_job, discovery, "same discovery assets, discovery not redone");
  assert.equal(uploads, beforeUploads, "the retry uploads nothing");
});

test("retrying auto after the annotate leg was cancelled reuses discovery assets, no upload", async () => {
  const output = join(await mkdtemp(join(tmpdir(), "spyglass-cli-out-")), "dataset");
  const args = ["annotate", input, "--objects", "auto", "--frames", "14",
    "--discover-frames", "5", "--max-cost", "0.278", "--output", output, "--no-wait"];
  const first = await run(args);
  assert.equal(first.code, 0, first.stdout + first.stderr);
  const cancelled = jobs.get(JSON.parse(first.stdout).id);
  const discovery = cancelled.config.asset_job;
  cancelled.state = "cancelled"; // cancellation frees the discovery link
  const beforeUploads = uploads, beforeJobs = jobs.size;
  const retry = await run(args);
  assert.equal(retry.code, 0, retry.stdout + retry.stderr);
  const retried = jobs.get(JSON.parse(retry.stdout).id);
  assert.notEqual(retried.id, cancelled.id, "a new attempt replaces the cancelled annotate");
  assert.equal(jobs.size, beforeJobs + 1, "only the annotate attempt is recreated");
  assert.equal(retried.config.asset_job, discovery, "same discovery assets, discovery not redone");
  assert.equal(uploads, beforeUploads, "the retry uploads nothing");
});

test("auto stops with a declared error when the discovery expires between legs", async () => {
  const output = join(await mkdtemp(join(tmpdir(), "spyglass-cli-out-")), "dataset");
  const args = ["annotate", input, "--objects", "auto", "--frames", "15",
    "--discover-frames", "5", "--max-cost", "0.28", "--output", output, "--no-wait"];
  const beforeUploads = uploads, beforeJobs = new Set(jobs.keys());
  expireBetweenLegs = true; // window closes after discovery, before annotate
  const result = await run(args);
  assert.notEqual(result.code, 0, result.stdout + result.stderr);
  assert.equal(JSON.parse(result.stdout).error.code, "bad_discovery_link",
    "the expiry is declared, not silently worked around");
  const created = [...jobs.values()].filter((j) => !beforeJobs.has(j.id));
  assert.equal(created.length, 1, "no annotate job was created or charged");
  assert.equal(created[0].config.kind, "discover");
  assert.equal(created[0].state, "completed");
  assert.equal(created[0].used_micro, 250_000, "the discovery fee stands as settled");
  assert.equal(uploads, beforeUploads + 1,
    "the file uploaded once, for discovery; the refused leg uploaded nothing");
});

// A 429 is retried with the request the caller built, not a rebuilt one: the
// resume header decides which attempt the API answers (a tombstone versus the
// paid later one), so dropping it silently changes what the CLI resumes. The
// wait comes from Retry-After; the old fixed 30 s sleep would fail the timing
// assertion below while looking identical in the output.
test("a rate-limited lookup is retried with its headers, after Retry-After", async () => {
  const before = resumeHeaders.length;
  rateLimitLookup = 1;
  const started = Date.now();
  const result = await run(["discover", input, "--frames", "2", "--max-cost", "0.25"]);
  const elapsed = Date.now() - started;
  rateLimitLookup = 0;
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const sent = resumeHeaders.slice(before);
  assert.ok(sent.length >= 2, `the lookup ran again after the 429: ${JSON.stringify(sent)}`);
  assert.deepEqual(sent.slice(0, 2), ["1", "1"],
    "the retried request kept x-spyglass-resume-sequence; rebuilding headers drops it");
  assert.ok(elapsed < 15_000, `waited ${elapsed}ms: Retry-After (1 s) was not honoured`);
});

test("annotate --objects auto preserves commas inside discovered concept names", async () => {
  const output = join(await mkdtemp(join(tmpdir(), "spyglass-cli-out-")), "comma");
  discoveredConceptsOverride = [
    { name: "salt, pepper", categories: { food: 2 }, frames_seen: 2, example_phrases: ["salt and pepper"], verified: true },
    { name: "cat", categories: { animal: 1 }, frames_seen: 1, example_phrases: ["a cat"], verified: true },
  ];
  try {
    const result = await run(["annotate", input, "--objects", "auto", "--frames", "16",
      "--discover-frames", "5", "--max-cost", "0.30", "--output", output, "--no-wait"]);
    assert.equal(result.code, 0, result.stdout + result.stderr);
    const created = JSON.parse(result.stdout);
    assert.deepEqual(created.config.objects, ["salt, pepper", "cat"]);
    assert.deepEqual(created.discovered_objects, ["salt, pepper", "cat"]);
  } finally { discoveredConceptsOverride = null; }
});

test("JSON error output preserves reason, reasons, and retry_after_seconds from the API", async () => {
  try {
    nextEstimateError = {
      status: 429,
      error: {
        code: "limit_reached",
        message: "Daily cap reached.",
        reason: "daily_cap",
        reasons: ["active_jobs", "daily_cap"],
      },
    };
    const limited = await run(["estimate", input, "--objects", "cat"]);
    assert.equal(limited.code, 1, limited.stdout + limited.stderr);
    const limitedErr = JSON.parse(limited.stdout).error;
    assert.equal(limitedErr.code, "limit_reached");
    assert.equal(limitedErr.reason, "daily_cap");
    assert.deepEqual(limitedErr.reasons, ["active_jobs", "daily_cap"]);
    assert.equal("retry_after_seconds" in limitedErr, false);

    nextEstimateError = {
      status: 429,
      error: { code: "rate_limited", message: "Slow down.", retry_after_seconds: 17 },
    };
    const throttled = await run(["estimate", input, "--objects", "cat"]);
    assert.equal(throttled.code, 1, throttled.stdout + throttled.stderr);
    const throttledErr = JSON.parse(throttled.stdout).error;
    assert.equal(throttledErr.code, "rate_limited");
    assert.equal(throttledErr.retry_after_seconds, 17);
    assert.equal("reason" in throttledErr, false);
    assert.equal("reasons" in throttledErr, false);

    nextEstimateError = {
      status: 400,
      error: { code: "bad_objects", message: "Invalid objects." },
    };
    const badObj = await run(["estimate", input, "--objects", "cat"]);
    assert.equal(badObj.code, 2, badObj.stdout + badObj.stderr);
    const badObjErr = JSON.parse(badObj.stdout).error;
    assert.equal(badObjErr.code, "bad_objects");
    assert.ok(badObjErr.hint && badObjErr.hint.length > 10);
  } finally { nextEstimateError = null; }
});
