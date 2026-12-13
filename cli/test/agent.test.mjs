import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
let server, api;

before(async () => {
  server = createServer((req, res) => {
    const json = (body) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (req.url === "/") return json({ service: "Spyglass API", version: "v1" });
    if (req.headers.authorization !== "Bearer test-token") return res.writeHead(401, { "content-type": "application/json" })
      .end(JSON.stringify({ error: { code: "not_authenticated", message: "bad token" } }));
    if (req.url === "/v1/me") return json({ email: "a@example.com" });
    if (req.url === "/v1/credits") return json({ balance: 42, unit: "image", history: [] });
    if (req.url === "/v1/jobs?active=1") return json({ jobs: [{ id: "job_1", state: "processing", reserved: 5, used: null, error: null, report: null }] });
    return res.writeHead(404).end(JSON.stringify({ error: { code: "not_found", message: "missing" } }));
  });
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

test("piped output is JSON without --json; --no-json forces text", async () => {
  const piped = await run(["whoami"]);
  assert.equal(piped.code, 0);
  assert.deepEqual(JSON.parse(piped.stdout), { email: "a@example.com" });
  const text = await run(["--no-json", "whoami"]);
  assert.equal(text.stdout.trim(), "a@example.com");
});

test("errors carry code, hint and next command", async () => {
  const failed = await run(["whoami"], { SPYGLASS_TOKEN: "wrong" });
  assert.equal(failed.code, 3);
  const detail = JSON.parse(failed.stdout);
  assert.equal(detail.error.code, "not_authenticated");
  assert.match(detail.error.hint, /token/);
  assert.match(detail.error.next, /spyglass join/);
});

test("limits and doctor orient an agent in one call", async () => {
  const limits = JSON.parse((await run(["limits"])).stdout);
  assert.equal(limits.balance, 42);
  assert.equal(limits.active_jobs, 1);
  assert.deepEqual(limits.active_job_ids, ["job_1"]);
  const doctor = await run(["doctor"]);
  assert.equal(doctor.code, 0);
  const checks = JSON.parse(doctor.stdout);
  assert.equal(checks.authenticated, true);
  assert.equal(checks.email, "a@example.com");
});

test("usage errors are JSON in JSON mode, text with --no-json", async () => {
  const missing = await run(["--json", "status"]);
  assert.equal(missing.code, 2);
  assert.equal(JSON.parse(missing.stdout).error.code, "usage");
  assert.match(JSON.parse(missing.stdout).error.message, /missing required argument/);
  const badOption = await run(["annotate", "x.jpg", "--frames", "0"]);
  assert.equal(badOption.code, 2);
  assert.equal(JSON.parse(badOption.stdout).error.code, "usage");
  const text = await run(["--no-json", "status"]);
  assert.equal(text.code, 2);
  assert.equal(text.stdout, "");
  assert.match(text.stderr, /missing required argument/);
});

test("doctor separates reachability from login", async () => {
  const noToken = await run(["doctor"], { SPYGLASS_TOKEN: "" });
  const checks = JSON.parse(noToken.stdout);
  assert.equal(checks.reachable, true);
  assert.equal(checks.authenticated, false);
  const down = await run(["--api", "http://127.0.0.1:1", "doctor"], { SPYGLASS_TOKEN: "" });
  const downChecks = JSON.parse(down.stdout);
  assert.equal(downChecks.reachable, false);
  assert.equal(downChecks.authenticated, false);
});

test("CLI version comes from package metadata", async () => {
  const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  const version = await run(["--version"]);
  assert.equal(version.code, 0);
  assert.equal(version.stdout.trim(), pkg.version);
});

test("direct file URLs cannot target loopback, private IPs, or localhost aliases", async () => {
  for (const url of ["http://127.0.0.1/photo.jpg", "http://192.168.1.20/photo.jpg", "http://[::1]/photo.jpg", "http://service.localhost/photo.jpg"]) {
    const result = await run(["estimate", url, "--objects", "cat"]);
    assert.equal(result.code, 2, url);
    assert.equal(JSON.parse(result.stdout).error.code, "unsafe_url", url);
  }
});
