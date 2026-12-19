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
  // 0005/0007 are applied one gated ALTER per added column (see the
  // per-column test below), not as whole files.
  const migrations = readdirSync(new URL("../api/migrations/", import.meta.url))
    .filter((name) => name.endsWith(".sql")
      && name !== "0005_ledger_unit.sql" && name !== "0007_job_timings.sql");
  assert.ok(migrations.length > 0);
  for (const name of migrations) {
    assert.ok(workflow.includes(`migrations/${name}`), `${name} is never applied by deploy.yml`);
  }
});

test("every D1 migration is known to the local applier", () => {
  // db-local.mjs re-implements deploy.yml's gating for local databases.
  // A migration it never references silently never reaches a local D1,
  // so local dev runs against a schema production does not have.
  // Sole exemption: 0002 is already in schema.sql verbatim (the
  // multipart_uploads table), which db-local applies first, so a local
  // database can never be missing it.
  const local = readFileSync(new URL("../api/scripts/db-local.mjs", import.meta.url), "utf8");
  const schema = readFileSync(new URL("../api/schema.sql", import.meta.url), "utf8");
  assert.ok(schema.includes("CREATE TABLE IF NOT EXISTS multipart_uploads"),
    "0002 exemption depends on schema.sql carrying multipart_uploads");
  // 0005/0007 are applied one gated ALTER per added column (see the
  // per-column test below), not as whole files.
  const migrations = readdirSync(new URL("../api/migrations/", import.meta.url))
    .filter((name) => name.endsWith(".sql") && name !== "0002_multipart_uploads.sql"
      && name !== "0005_ledger_unit.sql" && name !== "0007_job_timings.sql");
  assert.ok(migrations.length > 0);
  for (const name of migrations) {
    assert.ok(local.includes(`d1("--file", "migrations/${name}")`), `${name} is never applied by db-local.mjs`);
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

test("multi-column migrations gate every added column, in deploy and locally", () => {
  // 0005 adds unit to two tables and 0007 adds three timing columns;
  // SQLite has no ADD COLUMN IF NOT EXISTS, so gating the whole file on
  // one column strands a partially applied migration (gate column in,
  // the rest never runs) or re-runs it into a duplicate-column failure.
  // Both appliers must gate each ALTER on its own column being absent,
  // with the ALTER text matching the migration file.
  const workflow = readFileSync(new URL("../.github/workflows/deploy.yml", import.meta.url), "utf8");
  const local = readFileSync(new URL("../api/scripts/db-local.mjs", import.meta.url), "utf8");
  for (const name of ["0005_ledger_unit.sql", "0007_job_timings.sql"]) {
    const migration = readFileSync(new URL(`../api/migrations/${name}`, import.meta.url), "utf8");
    const alters = [...migration.matchAll(/ALTER TABLE (\w+) ADD COLUMN (\w+) ([^;]+);/g)];
    assert.ok(alters.length >= 2, `${name} no longer adds several columns; update this guard`);
    for (const [, table, column, definition] of alters) {
      const alter = `ALTER TABLE ${table} ADD COLUMN ${column} ${definition.trim()};`;
      assert.ok(workflow.includes(`add_column_if_missing ${table} ${column} "${alter}"`),
        `deploy.yml does not gate ${table}.${column} from ${name} on its own`);
      assert.ok(local.includes(`addColumnIfMissing("${table}", "${column}", "${alter}")`),
        `db-local.mjs does not gate ${table}.${column} from ${name} on its own`);
    }
    assert.ok(!workflow.includes(`cat migrations/${name}`),
      `deploy.yml still applies ${name} as a whole file behind one gate`);
    assert.ok(!local.includes(`d1("--file", "migrations/${name}")`),
      `db-local.mjs still applies ${name} as a whole file behind one gate`);
  }
});
