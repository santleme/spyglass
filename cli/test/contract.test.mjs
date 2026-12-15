/** What scripts and agents read without a TTY: stdout, stderr and exit code of the work commands.
 *  fixtures/contract.json was recorded from main. To record again from another build:
 *  SPYGLASS_RECORD=/path/to/dist/index.js node --test test/contract.test.mjs */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const CLI = process.env.SPYGLASS_RECORD ?? fileURLToPath(new URL("../dist/index.js", import.meta.url));
const FIXTURE = new URL("fixtures/contract.json", import.meta.url);
const job = { id: "job_1", state: "completed", reserved_micro: 2_000, used_micro: 2_000, reserved_usd: 0.002, used_usd: 0.002, error: null, config: { frames: 1 },
  report: { images: 1, objects: 2, failures: [], preview: "preview.jpg" } };
const concepts = [{ name: "cat", categories: { animal: 1 }, frames_seen: 1, example_phrases: [], verified: null }];
let server, api, home, found = concepts;

before(async () => {
  home = await mkdtemp(join(tmpdir(), "spyglass-contract-"));
  writeFileSync(join(home, "a.jpg"), "abc");
  server = createServer((req, res) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      const json = (body, status = 200) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
      const body = req.headers["content-type"] === "application/json" ? JSON.parse(data) : {};
      const path = req.url.split("?")[0];
      if (path === "/v1/estimates") {
        const max = body.kind === "discover" ? (body.included ? 0 : 250_000) : body.frames > 500 ? 10_000_000 : 2_000;
        return json({ max_cost_micro: max, max_cost_usd: max / 1_000_000, balance_micro: 20_000_000,
          balance_usd: 20, affordable: max <= 20_000_000,
          breakdown: { video_frames: 0, images: body.kind === "discover" ? 0 : 1,
            sampled_frames: body.kind === "discover" ? body.frames : 0, discovery_micro: 0 } });
      }
      if (path === "/v1/jobs" && req.method === "POST") {
        if (body.max_cost_micro < 1) return json({ error: { code: "over_max_cost", message: "Too costly." } }, 402);
        const report = body.kind === "discover" ? { ...job.report, kind: "discover", concepts: found } : job.report;
        return json({ ...job, report });
      }
      if (path === "/v1/jobs") return json(req.url.includes("request_key") ? { job: null } : { jobs: [job] });
      if (path === "/v1/jobs/job_1/result") return json({ files: ["report.json", "preview.jpg"] });
      if (path.startsWith("/v1/jobs/job_1/result/")) return res.writeHead(200).end("{}");
      if (path === "/v1/jobs/job_1") return json({ ...job, report: { ...job.report, kind: "discover", concepts: found } });
      if (path === "/v1/jobs/job_1/cancel") return json({ ...job, state: "cancelled", used_micro: 0, used_usd: 0 });
      return json({ error: { code: "not_found", message: "Unknown job." } }, 404);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  api = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { server.close(); await rm(home, { recursive: true, force: true }); });

const run = (args) => new Promise((resolve) => {
  const child = spawn(process.execPath, [CLI, "--api", api, ...args],
    { cwd: home, env: { HOME: home, XDG_CONFIG_HOME: home, SPYGLASS_TOKEN: "token" } });
  let stdout = "", stderr = "";
  child.stdout.on("data", (c) => (stdout += c));
  child.stderr.on("data", (c) => (stderr += c));
  const stable = (text) => text.replaceAll(home, "<home>").replaceAll(api, "<api>").replace(/elapsed_seconds":\d+/g, 'elapsed_seconds":0');
  child.on("close", (code) => resolve({ code, stdout: stable(stdout), stderr: stable(stderr) }));
});

test("work commands without a TTY answer exactly as on main", async () => {
  const auto = ["a.jpg", "--objects", "auto"];
  const cases = {
    estimate: ["estimate", "a.jpg", "--objects", "cat"],
    estimateAuto: ["estimate", ...auto],
    discover: ["discover", "a.jpg", "--max-cost", "0.25"],
    annotate: ["annotate", "a.jpg", "--objects", "cat", "--max-cost", "0.01", "--output", "one"],
    annotateAuto: ["annotate", ...auto, "--max-cost", "0.01", "--output", "two"],
    annotateNoWait: ["annotate", "a.jpg", "--objects", "cat", "--max-cost", "0.01", "--no-wait"],
    overCap: ["annotate", ...auto, "--frames", "900", "--max-cost", "0.01"],
    noMaxCost: ["annotate", "a.jpg", "--objects", "cat"],
    badNumber: ["estimate", "a.jpg", "--objects", "cat", "--frames", "no"],
    missingInput: ["estimate", "nothing.mp4", "--objects", "cat"],
    jobs: ["jobs"],
    status: ["status", "job_1"],
    unknownJob: ["status", "job_9"],
    download: ["download", "job_1", "--output", "three"],
    cancel: ["cancel", "job_1"],
  };
  const results = {};
  for (const [name, args] of Object.entries(cases)) results[name] = await run(args);
  found = [];
  results.nothingFound = await run(["annotate", ...auto, "--max-cost", "0.01", "--output", "four"]);
  if (process.env.SPYGLASS_RECORD) return writeFileSync(FIXTURE, JSON.stringify(results, null, 2) + "\n");
  assert.deepEqual(results, JSON.parse(readFileSync(FIXTURE, "utf8")));
});
