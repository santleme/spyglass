import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../scripts/deploy-changes.sh", import.meta.url));

test("an API push replacing a queued engine deploy still deploys the engine", () => {
  const dir = mkdtempSync(join(tmpdir(), "deploy-changes-"));
  const git = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  git("init", "-q"); git("config", "user.email", "t@t"); git("config", "user.name", "t");
  mkdirSync(join(dir, "api")); mkdirSync(join(dir, "engine"));
  writeFileSync(join(dir, "api/x"), "a"); writeFileSync(join(dir, "engine/x"), "e");
  git("add", "-A"); git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(dir, "engine/x"), "e2"); git("commit", "-qam", "engine");
  const enginePush = git("rev-parse", "HEAD");
  writeFileSync(join(dir, "api/x"), "a2"); git("commit", "-qam", "api");
  // API last deployed at the engine push; engine last deployed at base,
  // because its queued run was replaced by the API push.
  const out = execFileSync("sh", [script, enginePush, base], { cwd: dir, encoding: "utf8" });
  assert.match(out, /^api=true/m);
  assert.match(out, /^engine=true/m, "engine change must not be stranded");
  const current = execFileSync("sh", [script, git("rev-parse", "HEAD"), git("rev-parse", "HEAD")],
    { cwd: dir, encoding: "utf8" });
  assert.match(current, /^api=false/m);
  assert.match(current, /^engine=false/m);
  const unknown = execFileSync("sh", [script, "unknown", "unknown"], { cwd: dir, encoding: "utf8" });
  assert.match(unknown, /^api=true/m);
  assert.match(unknown, /^engine=true/m);
});

test("deployment records carry the published SHA; partials make it unknown", async () => {
  const { execFileSync } = await import("node:child_process");
  const code = `
import importlib.util
spec = importlib.util.spec_from_file_location("prev", "scripts/deploy-prev.py")
prev = importlib.util.module_from_spec(spec); spec.loader.exec_module(prev)
# Run A (event sha A) published tree B because main had moved; the record
# says B, so a later revert C diffs against B and sees the engine change.
assert prev.decide([{"sha": "B", "state": "success"}]) == "B"
# Partial publish newer than the last success: unknown, revert redeploys.
assert prev.decide([{"sha": "partial", "state": "failure"},
                    {"sha": "good", "state": "success"}]) == "unknown"
assert prev.decide([{"sha": "x", "state": "in_progress"},
                    {"sha": "good", "state": "success"}]) == "unknown"
assert prev.decide([]) == "unknown"
print("ok")`;
  const out = execFileSync("python3", ["-c", code], { encoding: "utf8" });
  assert.match(out, /ok/);
});

test("every D1 migration is applied by the deploy workflow", () => {
  // Production broke when 0007_job_timings.sql shipped in code but not in
  // deploy.yml: the API referenced columns D1 did not have and every job
  // start returned internal. A migration file that deploy never runs is
  // a production outage waiting for its first query.
  const workflow = readFileSync(new URL("../.github/workflows/deploy.yml", import.meta.url), "utf8");
  const migrations = readdirSync(new URL("../api/migrations/", import.meta.url))
    .filter((name) => name.endsWith(".sql"));
  assert.ok(migrations.length > 0);
  for (const name of migrations) {
    assert.ok(workflow.includes(`migrations/${name}`), `${name} is never applied by deploy.yml`);
  }
});

test("the Triton cache kill switch is wired into the deploy workflow", () => {
  // SPYGLASS_TRITON_CACHE only rolls back production if the deploy
  // actually injects it into the discover app image; a flag that
  // exists in code but not in deploy.yml is not an operational switch.
  const workflow = readFileSync(new URL("../.github/workflows/deploy.yml", import.meta.url), "utf8");
  assert.match(workflow, /SPYGLASS_TRITON_CACHE: "1"/);
  const discover = readFileSync(new URL("../engine/discover_app.py", import.meta.url), "utf8");
  assert.ok(discover.includes("SPYGLASS_TRITON_CACHE"));
  const runner = readFileSync(new URL("../engine/modal_service.py", import.meta.url), "utf8");
  assert.ok(!runner.includes("triton_cache"),
    "cache is discover-only until the runner is separately measured");
});

test("the scaledown window is wired into both Modal deploys", () => {
  // The env flag is read by the decorators at deploy time. The name
  // in modal_config.py and the name deploy.yml sets must be the same
  // string: renaming either side alone would silently decouple the
  // dispatch input (and the rollback) from production.
  const workflow = readFileSync(new URL("../.github/workflows/deploy.yml", import.meta.url), "utf8");
  const modalConfig = readFileSync(new URL("../engine/spyglass_engine/modal_config.py", import.meta.url), "utf8");
  const envFlag = modalConfig.match(/ENV_FLAG = "([A-Z_]+)"/)?.[1];
  assert.ok(envFlag, "modal_config.py must declare ENV_FLAG");
  // Emergency rollback is a manual dispatch; pushes carry no input
  // and must fall back to the 2 s default in both deploy steps.
  assert.match(workflow, /workflow_dispatch:\s+inputs:\s+scaledown_window:/);
  assert.match(workflow, /scaledown_window:[\s\S]*?default: "2"/);
  const wired = new RegExp(`${envFlag}: \\$\\{\\{ inputs\\.scaledown_window \\|\\| '2' \\}\\}`, "g");
  assert.equal(workflow.match(wired)?.length, 2,
    "both Modal deploys must set the env flag from the dispatch input with a 2 s fallback");
  for (const app of ["modal_service.py", "discover_app.py"]) {
    const source = readFileSync(new URL(`../engine/${app}`, import.meta.url), "utf8");
    assert.ok(source.includes("scaledown_window=scaledown_window()"), app);
    assert.ok(!source.includes("scaledown_window=30"), app);
  }
});
