import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
let server, api, scratch;
let failImageDownload = false;
let jobState = "completed";
let requests = 0;
const payload = Buffer.from("dataset image bytes");

before(async () => {
  scratch = await mkdtemp(join(tmpdir(), "spyglass-cli-test-"));
  server = createServer((req, res) => {
    requests += 1;
    if (req.headers.authorization !== "Bearer test-token") return res.writeHead(401).end();
    if (req.url === "/v1/jobs/job_test") return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      id: "job_test", state: jobState, reserved_micro: 2_000, used_micro: jobState === "completed" ? 2_000 : null,
      reserved_usd: 0.002, used_usd: jobState === "completed" ? 0.002 : null, error: null,
      report: jobState === "completed" ? { images: 1, objects: 1, failures: [] } : null,
    }));
    if (req.url === "/v1/jobs/job_test/result") return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ files: ["images/000000.jpg"] }));
    if (req.url === "/v1/jobs/job_test/result/images%2F000000.jpg") {
      if (failImageDownload) return res.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ error: { code: "upstream", message: "injected failure" } }));
      return res.writeHead(200).end(payload);
    }
    return res.writeHead(404).end(JSON.stringify({ error: { code: "not_found", message: "missing" } }));
  });
  await new Promise((resolve, reject) => server.listen(0, "127.0.0.1", (error) => error ? reject(error) : resolve()));
  api = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await rm(scratch, { recursive: true, force: true });
});

async function runDownload(output, extraEnv = {}) {
  return await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(root, "dist/index.js"), "download", "job_test", "--output", output], {
      cwd: root,
      env: { ...process.env, SPYGLASS_API: api, SPYGLASS_TOKEN: "test-token", ...extraEnv },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("download leaves an unrelated legacy .partial path untouched", async () => {
  const output = join(scratch, "dataset");
  const legacyPartial = `${output}.partial`;
  await mkdir(legacyPartial);
  await writeFile(join(legacyPartial, "keep.txt"), "user data");

  const result = await runDownload(output);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(await readFile(join(output, "images/000000.jpg")), payload);
  assert.equal(await readFile(join(legacyPartial, "keep.txt"), "utf8"), "user data");
});

test("published dataset root uses normal directory permissions under the process umask", async (t) => {
  if (process.platform === "win32") return t.skip("POSIX permission bits are not supported on Windows.");
  const previousUmask = process.umask(0o002);
  const output = join(scratch, "shared-dataset");
  try {
    const result = await runDownload(output);
    assert.equal(result.code, 0, result.stderr);
    assert.equal((await stat(output)).mode & 0o777, 0o775);
  } finally {
    process.umask(previousUmask);
  }
});

test("failed download removes its unique staging directory", async () => {
  failImageDownload = true;
  const output = join(scratch, "failed-dataset");
  try {
    const result = await runDownload(output);
    assert.notEqual(result.code, 0);
    const leftovers = await readdir(scratch);
    assert.ok(!leftovers.some((name) => name.startsWith(".failed-dataset.partial-")));
  } finally {
    failImageDownload = false;
  }
});

test("download lands in a folder holding only OS junk, and removes the junk", async () => {
  const output = join(scratch, "junk-dataset");
  await mkdir(output);
  await writeFile(join(output, ".DS_Store"), "finder junk");
  await writeFile(join(output, "Thumbs.db"), "explorer junk");

  const result = await runDownload(output);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(await readFile(join(output, "images/000000.jpg")), payload);
  assert.deepEqual((await readdir(output)).sort(), ["images"], "the junk is gone, only the dataset remains");
});

test("download still refuses a folder holding a real dotfile", async () => {
  const output = join(scratch, "git-dataset");
  await mkdir(join(output, ".git"), { recursive: true });
  await writeFile(join(output, ".git", "HEAD"), "ref: refs/heads/main");

  const result = await runDownload(output);
  assert.notEqual(result.code, 0);
  assert.match(result.stdout + result.stderr, /output_not_empty|not empty/);
  assert.equal(await readFile(join(output, ".git", "HEAD"), "utf8"), "ref: refs/heads/main", "nothing was touched");
});

test("download refuses an output path that is a file, untouched", async () => {
  const output = join(scratch, "a-file");
  await writeFile(output, "not a directory");

  const result = await runDownload(output);
  assert.notEqual(result.code, 0);
  assert.match(result.stdout + result.stderr, /not a usable directory/);
  assert.equal(await readFile(output, "utf8"), "not a directory");
});

test("a symlink output does not delete metadata from its target", async (t) => {
  if (process.platform === "win32") return t.skip("creating directory symlinks needs Windows privileges");
  const target = join(scratch, "symlink-target"), output = join(scratch, "symlink-output");
  await mkdir(target);
  await writeFile(join(target, ".DS_Store"), "original finder settings");
  await symlink(target, output, "dir");
  const result = await runDownload(output);
  assert.notEqual(result.code, 0);
  assert.equal(await readFile(join(target, ".DS_Store"), "utf8"), "original finder settings");
});

test("a publication failure restores the original directory and metadata", async () => {
  const output = join(scratch, "restore-dataset");
  await mkdir(output);
  await writeFile(join(output, ".DS_Store"), "original finder settings");
  const inject = join(scratch, "fail-publication.cjs");
  await writeFile(inject, `const fs = require('node:fs');
const { syncBuiltinESMExports } = require('node:module');
const rename = fs.promises.rename;
fs.promises.rename = async (from, to) => {
  if (to === process.env.SPYGLASS_TEST_OUTPUT && String(from).includes('.partial-'))
    throw Object.assign(new Error('injected publish failure'), { code: 'EACCES' });
  return rename(from, to);
};
syncBuiltinESMExports();\n`);
  const result = await runDownload(output, { NODE_OPTIONS: `--require=${inject}`, SPYGLASS_TEST_OUTPUT: output });
  assert.notEqual(result.code, 0);
  assert.equal(await readFile(join(output, ".DS_Store"), "utf8"), "original finder settings");
  assert.deepEqual(await readdir(output), [".DS_Store"]);
  assert.ok(!(await readdir(scratch)).some((name) => name.startsWith(".restore-dataset.backup-")));
});

test("a concurrent output preserves both the original and the new files", async () => {
  const output = join(scratch, "concurrent-dataset");
  await mkdir(output);
  await writeFile(join(output, ".DS_Store"), "original finder settings");
  const inject = join(scratch, "concurrent-publication.cjs");
  await writeFile(inject, `const fs = require('node:fs');
const { syncBuiltinESMExports } = require('node:module');
const rename = fs.promises.rename;
fs.promises.rename = async (from, to) => {
  if (to === process.env.SPYGLASS_TEST_OUTPUT && String(from).includes('.partial-')) {
    await fs.promises.mkdir(to);
    await fs.promises.writeFile(to + '/new-file.txt', 'concurrent user data');
    throw Object.assign(new Error('injected publish failure'), { code: 'EEXIST' });
  }
  return rename(from, to);
};
syncBuiltinESMExports();\n`);
  const result = await runDownload(output, { NODE_OPTIONS: `--require=${inject}`, SPYGLASS_TEST_OUTPUT: output });
  assert.notEqual(result.code, 0);
  assert.equal(await readFile(join(output, "new-file.txt"), "utf8"), "concurrent user data");
  const backup = (await readdir(scratch)).find((name) => name.startsWith(".concurrent-dataset.backup-"));
  assert.ok(backup, "original must remain available for recovery");
  assert.equal(await readFile(join(scratch, backup, "original", ".DS_Store"), "utf8"), "original finder settings");
  assert.match(result.stdout, /output_restore_failed/);
  assert.ok(result.stdout.includes(backup));
});

test("a cleanup failure keeps the original and reports the backup in JSON progress", async () => {
  const output = join(scratch, "cleanup-dataset");
  await mkdir(output);
  await writeFile(join(output, ".DS_Store"), "original finder settings");
  const inject = join(scratch, "fail-cleanup.cjs");
  await writeFile(inject, `const fs = require('node:fs');
const { syncBuiltinESMExports } = require('node:module');
const rm = fs.promises.rm;
fs.promises.rm = async (path, options) => {
  if (String(path).includes('.cleanup-dataset.backup-') && String(path).endsWith('.DS_Store'))
    throw Object.assign(new Error('injected cleanup failure'), { code: 'EACCES' });
  return rm(path, options);
};
syncBuiltinESMExports();\n`);
  const result = await runDownload(output, { NODE_OPTIONS: `--require=${inject}` });
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(await readFile(join(output, "images/000000.jpg")), payload);
  const events = result.stderr.trim().split("\n").map((line) => JSON.parse(line));
  const warning = events.find((event) => event.event === "output_backup_retained");
  assert.ok(warning?.path);
  assert.equal(await readFile(join(warning.path, ".DS_Store"), "utf8"), "original finder settings");
});

test("a failed staging cleanup reports the retained temporary directory", async () => {
  const output = join(scratch, "staging-cleanup-dataset");
  const inject = join(scratch, "fail-staging-cleanup.cjs");
  await writeFile(inject, `const fs = require('node:fs');
const { syncBuiltinESMExports } = require('node:module');
const rm = fs.promises.rm;
fs.promises.rm = async (path, options) => {
  if (String(path).includes('.staging-cleanup-dataset.partial-'))
    throw Object.assign(new Error('injected cleanup failure'), { code: 'EACCES' });
  return rm(path, options);
};
syncBuiltinESMExports();\n`);
  failImageDownload = true;
  try {
    const result = await runDownload(output, { NODE_OPTIONS: `--require=${inject}` });
    assert.notEqual(result.code, 0);
    const events = result.stderr.trim().split("\n").map((line) => JSON.parse(line));
    const warning = events.find((event) => event.event === "output_staging_retained");
    assert.ok(warning?.path);
    assert.equal((await stat(warning.path)).isDirectory(), true);
  } finally { failImageDownload = false; }
});

test("download rejects an unusable output directory before waiting on a running job", async () => {
  const occupied = join(scratch, "occupied-before-wait");
  await mkdir(occupied);
  await writeFile(join(occupied, "keep.txt"), "existing");
  const filePath = join(scratch, "file-before-wait");
  await writeFile(filePath, "not a dir");
  const before = requests;
  jobState = "queued";
  try {
    for (const target of [occupied, filePath]) {
      const result = await runDownload(target, { SPYGLASS_WAIT_MINUTES: "0.05" });
      assert.equal(result.code, 2, result.stdout + result.stderr);
      assert.equal(JSON.parse(result.stdout).error.code, "output_not_empty");
    }
    assert.equal(requests, before, "download must not poll the job when the output path is unusable");
  } finally { jobState = "completed"; }
});
