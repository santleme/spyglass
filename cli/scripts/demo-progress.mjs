#!/usr/bin/env node
/** SIMULATION. A scripted, deterministic stand-in for the API, to watch the CLI's progress without
 *  an account, credits or a GPU. It says nothing about the real backend.
 *
 *    npm run build && node scripts/demo-progress.mjs [success|fail|queued|stall|blip] [CLI flags...]
 *    node scripts/demo-progress.mjs success --progress compact
 */
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// "old" is an API from before frame counts: states only.
export const SCENARIOS = ["success", "fail", "queued", "stall", "blip", "old"];
export const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const TOTAL = 50;

/** What the job looks like `t` seconds after it started. */
function at(scenario, kind, t) {
  const total = kind === "discover" ? 20 : TOTAL;
  const stage = kind === "discover" ? "discovering" : "labeling";
  const report = (processed, failed = 0, name = stage) => ({ stage: name, frames_total: total, frames_processed: processed,
    frames_labeled: processed - failed, frames_failed: failed });
  // 4 s of timeline: at the tests' 6x speed that is a ~0.67 s real window for
  // a poll to catch "queued", so a loaded runner cannot skip the state.
  const queued = scenario === "queued" ? 10 : 4;
  if (t < queued) return { state: "queued" };
  if (t < queued + 2) return { state: "processing", progress: { stage: "extracting", frames_total: null, frames_processed: 0, frames_labeled: 0, frames_failed: 0 } };
  let run = t - queued - 2;
  if (scenario === "stall" && run > 5) run = run < 15 ? 5 : run - 10;
  const rate = total / 12;
  const processed = Math.min(total, Math.floor(run * rate));
  if (scenario === "fail" && processed >= total * 0.6) return { state: "failed", error: "RuntimeError: processing failed", progress: report(total * 0.6) };
  const failed = processed >= total * 0.8 ? 1 : 0;
  if (processed < total) return { state: "processing", progress: report(processed, failed) };
  if (run < 15) return { state: "processing", progress: report(total, 1, "exporting") };
  return { state: "completed", progress: report(total, 1, "exporting") };
}

export function mockApi({ scenario = "success", speed = 1, blipAt = 6 } = {}) {
  const jobs = new Map(), requests = [];
  let blips = scenario === "blip" ? 2 : 0, created = 0, polls = 0;
  const concepts = ["hand", "screwdriver"].map((name) => ({ name, categories: {}, frames_seen: 9, example_phrases: [], verified: true }));
  const files = Array.from({ length: 120 }, (_, i) => `images/${String(i).padStart(6, "0")}.jpg`);
  const view = (job) => {
    const now = job.startedAt === null ? { state: "uploading" } : at(scenario, job.kind, (Date.now() - job.startedAt) / 1000 * speed);
    const done = now.state === "completed";
    return {
      id: job.id, error: null, config: job.config, reserved_micro: 100_000, used_micro: done ? 100_000 : null,
      reserved_usd: 0.1, used_usd: done ? 0.1 : null, ...now, ...(scenario === "old" && { progress: undefined }),
      report: done ? { images: job.kind === "discover" ? 20 : TOTAL - 1, objects: 128, failures: [], concepts: job.kind === "discover" ? concepts : undefined, kind: job.kind } : null,
    };
  };
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    let data = "";
    req.on("data", (c) => { if (req.method === "POST") data += c; });
    req.on("end", () => {
      const json = (body, status = 200) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
      const path = req.url.split("?")[0];
      const match = path.match(/^\/v1\/jobs\/(job_\d+)(?:\/(.*))?$/);
      if (path === "/v1/estimates") return json({ max_cost_micro: 100_000, max_cost_usd: 0.1, balance_micro: 20_000_000, balance_usd: 20, affordable: true, breakdown: {} });
      if (path === "/v1/balance") return json({ balance_micro: 19_900_000, balance_usd: 19.9, history: [] });
      if (path === "/v1/jobs" && req.method === "POST") {
        const config = JSON.parse(data);
        const job = { id: `job_${++created}`, kind: config.kind ?? "annotate", config, startedAt: null };
        jobs.set(job.id, job);
        return json(view(job));
      }
      if (path === "/v1/jobs") return json(req.url.includes("request_key") ? { job: null } : { jobs: [...jobs.values()].map(view) });
      const job = match && jobs.get(match[1]);
      if (!job) return json({ error: { code: "not_found", message: "No such job." } }, 404);
      const rest = match[2] ?? "";
      if (rest === "start") { job.startedAt = Date.now(); return json(view(job)); }
      if (rest.startsWith("files/")) return json({ ok: true });
      if (rest === "result") return json({ files });
      if (rest.startsWith("result/")) return void setTimeout(() => res.writeHead(200).end("simulated"), 60 / speed);
      const now = view(job);
      // Counted in polls, not seconds, so a slow machine fails the same requests.
      if (blips && ++polls >= blipAt && now.state !== "completed") {
        blips--;
        return json({ error: { code: "internal", message: "Simulated server error." } }, 500);
      }
      return json(now);
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, requests, url: `http://127.0.0.1:${server.address().port}` })));
}

/** A folder with three stand-in videos and an empty config home. */
export async function sandbox() {
  const home = await mkdtemp(join(tmpdir(), "spyglass-demo-"));
  for (const name of ["a.mp4", "b.mp4", "c.mp4"]) await writeFile(join(home, name), "simulated");
  return { home, remove: () => rm(home, { recursive: true, force: true }) };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [first, ...more] = process.argv.slice(2);
  const scenario = SCENARIOS.includes(first) ? first : "success";
  const flags = SCENARIOS.includes(first) ? more : process.argv.slice(2);
  const { server, url } = await mockApi({ scenario, speed: Number(process.env.DEMO_SPEED ?? 1) });
  const { home, remove } = await sandbox();
  console.error(`\nSIMULATION (${scenario}): no account, no charge, no GPU, not the real backend.\n`);
  const objects = flags.includes("--objects") ? [] : ["--objects", "auto"];
  const child = spawn(process.execPath, [CLI, "--api", url, "annotate", home, ...objects, "--max-cost", "1", "--output", join(home, "dataset"), ...flags],
    { stdio: "inherit", env: { ...process.env, SPYGLASS_TOKEN: "simulated", XDG_CONFIG_HOME: home } });
  process.on("SIGINT", () => {}); // the CLI gets the signal too and ends first
  child.on("close", async (code, signal) => {
    server.closeAllConnections();
    server.close();
    await remove();
    process.exitCode = code ?? (signal === "SIGINT" ? 130 : 1);
  });
}
