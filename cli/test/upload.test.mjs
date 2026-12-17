import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, open, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

// The multipart path moves up to 2 GB per job and had no coverage: a
// missing part index, a retried part overwriting done[], or the 50 MiB
// part size drifting from the API would break large uploads silently.
// These tests drive the real CLI against a fake API that enforces the
// same contract the Worker does (use_parts / size_mismatch) and delays
// part responses so parts complete out of order.

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const PART = 50 * 1024 ** 2; // must match the API's part size
let server, api, dir, bigFile, smallFile;
let events, partsSeen, completeBody, failMode;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "spyglass-upload-test-"));
  // Sparse 2 parts + a tail: 100 MiB + 123 bytes, with a marker byte at
  // each part boundary so the server can prove which range it received.
  bigFile = join(dir, "big.mp4");
  const handle = await open(bigFile, "w");
  await handle.write(Buffer.from([0x11]), 0, 1, 0);
  await handle.write(Buffer.from([0x22]), 0, 1, PART);
  await handle.write(Buffer.from([0x33]), 0, 1, 2 * PART + 122);
  await handle.close();
  // 2 MiB + 123 bytes: under the CLI's 50 MiB fallback, so only an API
  // that shrank its part size (use_parts, then part_size 1 MiB) sends it
  // in parts. Markers at each 1 MiB boundary prove the ranges followed
  // the API's part_size, not the hardcoded fallback.
  smallFile = join(dir, "small.mp4");
  const small = await open(smallFile, "w");
  await small.write(Buffer.from([0x44]), 0, 1, 0);
  await small.write(Buffer.from([0x55]), 0, 1, 1024 ** 2);
  await small.write(Buffer.from([0x66]), 0, 1, 2 * 1024 ** 2 + 122);
  await small.close();

  server = createServer((req, res) => {
    const json = (body, status = 200) =>
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    const url = new URL(req.url, "http://x");
    let bytes = 0, first = null, last = null;
    const chunks = [];
    req.on("data", (c) => {
      bytes += c.length;
      if (first === null) first = c[0];
      last = c[c.length - 1];
      if (bytes < 1_000_000) chunks.push(c);
    });
    req.on("end", () => {
      const body = (() => { try { return JSON.parse(Buffer.concat(chunks).toString()); } catch { return {}; } })();
      if (url.pathname === "/v1/estimates")
        return json({ max_cost_micro: 100_000, max_cost_usd: 0.1, balance_micro: 20_000_000,
          balance_usd: 20, affordable: true,
          breakdown: { video_frames: 10, images: 0, sampled_frames: 0, discovery_micro: 0 } });
      if (url.pathname === "/v1/jobs" && req.method === "POST") {
        events.push("create");
        return json({ id: "job_1", state: "uploading", reserved_micro: 100_000,
          reserved_usd: 0.1, used_micro: null, used_usd: null, error: null,
          report: null, config: body }, 201);
      }
      if (url.pathname === "/v1/jobs/job_1/files/big.mp4" || url.pathname === "/v1/jobs/job_1/files/small.mp4") {
        const small = url.pathname.endsWith("small.mp4");
        if (req.method === "PUT" && !url.searchParams.has("part")) {
          // Mirror the Worker: a file declared multi-part sent whole is refused.
          events.push("whole-put");
          return json({ error: { code: "use_parts", message: "Upload this file in parts." } }, 400);
        }
        if (req.method === "POST" && !url.searchParams.has("upload_id")) {
          events.push("start-multipart");
          if (small && failMode === "tiny-part-size")
            return json({ upload_id: "up_1", part_size: 1, parts: 2 * 1024 ** 2 + 123 });
          if (small && failMode === "bad-part-size")
            return json({ upload_id: "up_1", part_size: "banana", parts: 3 });
          if (small) return json({ upload_id: "up_1", part_size: 1024 ** 2, parts: 3 });
          return json({ upload_id: "up_1", parts: 3 });
        }
        if (req.method === "PUT") {
          const part = Number(url.searchParams.get("part"));
          const declared = Number(req.headers["content-length"]);
          const expected = part < 3 ? (small ? 1024 ** 2 : PART) : 123;
          if (declared !== expected || bytes !== expected)
            return json({ error: { code: "size_mismatch", message: "Unexpected part number or size." } }, 400);
          partsSeen.push({ part, bytes, first, last });
          // Part 1 answers last: completion order must not matter.
          const delay = failMode === "part-fails" && part === 2 ? 0 : (3 - part) * 60;
          return setTimeout(() => {
            events.push(`part-${part}-done`);
            if (failMode === "part-fails" && part === 2)
              return json({ error: { code: "size_mismatch", message: "Unexpected part number or size." } }, 400);
            json({ part, etag: `etag-${part}` });
          }, delay);
        }
        if (req.method === "POST") {
          events.push("complete");
          completeBody = body;
          return json({ ok: true });
        }
      }
      if (url.pathname === "/v1/jobs/job_1/start") {
        events.push("start-job");
        return json({ id: "job_1", state: "completed", reserved_micro: 100_000,
          reserved_usd: 0.1, used_micro: 100_000, used_usd: 0.1, error: null,
          report: { images: 10, objects: 1, failures: [] }, config: {} });
      }
      if (url.pathname === "/v1/jobs/job_1")
        return json({ id: "job_1", state: "completed", reserved_micro: 100_000,
          reserved_usd: 0.1, used_micro: 100_000, used_usd: 0.1, error: null,
          report: { images: 10, objects: 1, failures: [] }, config: {} });
      if (url.pathname === "/v1/jobs/job_1/result") return json({ files: ["report.json"] });
      if (url.pathname === "/v1/jobs/job_1/result/report.json")
        return res.writeHead(200).end("{}");
      return json({ error: { code: "not_found", message: "missing" } }, 404);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  api = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { server.close(); await rm(dir, { recursive: true, force: true }); });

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

test("a file over one part uploads as 3 parts, out of order, assembled by index", async () => {
  events = []; partsSeen = []; completeBody = null; failMode = null;
  const output = join(dir, "dataset");
  const result = await run(["annotate", bigFile, "--objects", "car",
    "--frames", "10", "--max-cost", "0.10", "--output", output]);
  assert.equal(result.code, 0, result.stdout + result.stderr);
  // Dry-run size check first: the multipart start is the first upload
  // request, never a whole-file PUT the API would refuse with use_parts.
  assert.deepEqual(events.slice(0, 2), ["create", "start-multipart"]);
  assert.ok(!events.includes("whole-put"));
  // Every part arrived with the exact range: sizes and boundary markers.
  assert.deepEqual(partsSeen.sort((a, b) => a.part - b.part), [
    { part: 1, bytes: PART, first: 0x11, last: 0 },
    { part: 2, bytes: PART, first: 0x22, last: 0 },
    { part: 3, bytes: 123, first: 0, last: 0x33 },
  ]);
  // Parts really completed out of order (1 answered last)...
  assert.ok(events.indexOf("part-3-done") < events.indexOf("part-1-done"), events.join(","));
  // ...and done[] was still assembled by index for the complete call.
  assert.deepEqual(completeBody.parts, [
    { part: 1, etag: "etag-1" }, { part: 2, etag: "etag-2" }, { part: 3, etag: "etag-3" },
  ]);
  assert.ok(events.indexOf("complete") < events.indexOf("start-job"));
});

test("a refused part stops the job: no complete, no start", async () => {
  events = []; partsSeen = []; completeBody = null; failMode = "part-fails";
  const output = join(dir, "dataset-failed");
  const result = await run(["annotate", bigFile, "--objects", "car",
    "--frames", "10", "--max-cost", "0.10", "--output", output]);
  assert.notEqual(result.code, 0, result.stdout);
  assert.match(result.stdout + result.stderr, /size_mismatch|Unexpected part/);
  assert.ok(!events.includes("complete"), events.join(","));
  assert.ok(!events.includes("start-job"), events.join(","));
});

test("an API with a smaller part size: use_parts, then ranges follow its part_size", async () => {
  events = []; partsSeen = []; completeBody = null; failMode = null;
  const result = await run(["annotate", smallFile, "--objects", "car",
    "--frames", "10", "--max-cost", "0.10", "--output", join(dir, "dataset-small")]);
  assert.equal(result.code, 0, result.stdout + result.stderr);
  // Whole PUT refused with use_parts, multipart started, parts at 1 MiB.
  assert.ok(events.indexOf("create") < events.indexOf("whole-put")
    && events.indexOf("whole-put") < events.indexOf("start-multipart"), events.join(","));
  assert.deepEqual(partsSeen.sort((a, b) => a.part - b.part), [
    { part: 1, bytes: 1024 ** 2, first: 0x44, last: 0 },
    { part: 2, bytes: 1024 ** 2, first: 0x55, last: 0 },
    { part: 3, bytes: 123, first: 0, last: 0x66 },
  ]);
  assert.deepEqual(completeBody.parts, [
    { part: 1, etag: "etag-1" }, { part: 2, etag: "etag-2" }, { part: 3, etag: "etag-3" },
  ]);
});

test("an inconsistent multipart plan is refused before any part is sent", async () => {
  events = []; partsSeen = []; completeBody = null; failMode = "bad-part-size";
  const result = await run(["annotate", smallFile, "--objects", "car",
    "--frames", "10", "--max-cost", "0.10", "--output", join(dir, "dataset-bad-plan")]);
  assert.notEqual(result.code, 0, result.stdout);
  assert.match(result.stdout + result.stderr, /inconsistent multipart plan/);
  assert.deepEqual(partsSeen, []);
  assert.ok(!events.includes("complete"), events.join(","));
  assert.ok(!events.includes("start-job"), events.join(","));
});

test("a degenerate tiny part_size plan is refused before sending any part", async () => {
  events = []; partsSeen = []; completeBody = null; failMode = "tiny-part-size";
  const result = await run(["annotate", smallFile, "--objects", "car",
    "--frames", "10", "--max-cost", "0.10", "--output", join(dir, "dataset-tiny-plan")]);
  assert.notEqual(result.code, 0, result.stdout);
  assert.match(result.stdout + result.stderr, /inconsistent multipart plan/);
  assert.deepEqual(partsSeen, []);
  assert.ok(!events.includes("complete"), events.join(","));
});
