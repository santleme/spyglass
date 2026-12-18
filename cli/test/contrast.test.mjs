import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
let server, api, input, estimateBodies;

before(async () => {
  estimateBodies = [];
  server = createServer((req, res) => {
    const json = (body) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (req.url === "/v1/estimates") {
      let raw = "";
      req.on("data", (c) => { raw += c; });
      req.on("end", () => {
        estimateBodies.push(JSON.parse(raw));
        json({ max_cost_micro: 2_000, balance_micro: 42_000_000,
               breakdown: { video_frames: 0, images: 1, sampled_frames: 0, discovery_micro: 0 } });
      });
      return;
    }
    res.writeHead(404).end(JSON.stringify({ error: { code: "not_found", message: "missing" } }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  api = `http://127.0.0.1:${server.address().port}`;
  input = join(mkdtempSync(join(tmpdir(), "spyglass-contrast-")), "a.jpg");
  writeFileSync(input, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
});
after(() => server.close());

function run(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(root, "dist/index.js"), ...args], {
      cwd: root,
      env: { ...process.env, SPYGLASS_API: api, SPYGLASS_TOKEN: "test-token" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", (c) => { stdout += c; });
    child.stderr.setEncoding("utf8").on("data", (c) => { stderr += c; });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("estimate sends experimental_contrast only when requested", async () => {
  const plain = await run(["estimate", input, "--objects", "person"]);
  assert.equal(plain.code, 0, plain.stderr);
  assert.equal(estimateBodies.at(-1).experimental_contrast, undefined);

  const contrast = await run(["estimate", input, "--objects", "person,car",
                              "--experimental-contrast", "person"]);
  assert.equal(contrast.code, 0, contrast.stderr);
  assert.deepEqual(estimateBodies.at(-1).experimental_contrast, { class: "person" });
});

test("contrast validation refuses unvalidated combinations locally", async () => {
  for (const args of [
    ["estimate", input, "--objects", "car", "--experimental-contrast", "car"],
    ["estimate", input, "--objects", "car", "--experimental-contrast", "person"],
    ["annotate", input, "--objects", "auto", "--experimental-contrast", "person",
     "--max-cost", "1.00", "--output", join(tmpdir(), "spyglass-contrast-out")],
  ]) {
    const result = await run(args);
    assert.equal(result.code, 2, JSON.stringify(args));
    assert.equal(JSON.parse(result.stdout).error.code, "bad_input");
  }
});
