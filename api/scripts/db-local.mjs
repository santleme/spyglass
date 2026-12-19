// Creates or upgrades the local D1 database. schema.sql does not add columns to a table that already exists.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));

// predev runs before `wrangler dev`: a missing required secret otherwise
// fails silently — /admin renders a login form that can never succeed.
// Warn loudly here, where the fix (cp .dev.vars.example .dev.vars) is
// one command away. Keys only are read; values are never printed.
{
  const required = ["ADMIN_SECRET", "RUNNER_SECRET", "RUNNER_URL"];
  const varsPath = join(root, ".dev.vars");
  const present = new Set(existsSync(varsPath)
    ? readFileSync(varsPath, "utf8").split("\n")
        .map((line) => line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(\S.*)?$/)?.slice(1))
        .filter((m) => m && m[1] && m[1].replace(/^[\"']|[\"']$/g, "")).map((m) => m[0])
    : []);
  const missing = required.filter((name) => !present.has(name));
  if (missing.length)
    console.error(`\nWARNING: api/.dev.vars is missing required ${missing.join(", ")}.\n` +
      "Without them /admin can never sign in and jobs cannot start.\n" +
      "Fix: cp api/.dev.vars.example api/.dev.vars  (then fill in the values)\n");
}
const d1 = (...args) => {
  // Node runs Wrangler directly, with no shell that could split arguments (cmd.exe does on Windows).
  const run = spawnSync(process.execPath, [join(root, "node_modules/wrangler/bin/wrangler.js"), "d1", "execute", "spyglass", "--local", ...args], {
    cwd: root, encoding: "utf8",
  });
  if (run.status !== 0) throw new Error(`Local D1 command failed: ${run.stderr || run.stdout}`);
  return run.stdout;
};

d1("--file", "schema.sql");
const columns = JSON.parse(d1("--command", "PRAGMA table_info(users)", "--json"));
if (!columns[0]?.results?.some((column) => column.name === "invite_ref")) d1("--file", "migrations/0003_invite_revocation.sql");
// Email is the account identity (0010): a database from the 0009 era may
// hold duplicate-email accounts; merge them and restore uniqueness. A
// pre-0009 database first passes through 0009's rebuild so 0010 sees one
// shape. Fresh databases already carry UNIQUE in schema.sql; the index
// check keeps this a no-op for them.
if (columns[0]?.results?.some((column) => column.name === "email" && column.notnull)) d1("--file", "migrations/0009_email_is_a_label.sql");
const indexes = JSON.parse(d1("--command", "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'users_email_unique'", "--json"));
if (!indexes[0]?.results?.length) d1("--file", "migrations/0010_email_is_identity.sql");
const jobColumns = JSON.parse(d1("--command", "PRAGMA table_info(jobs)", "--json"));
if (!jobColumns[0]?.results?.some((column) => column.name === "purged_at")) d1("--file", "migrations/0004_idempotency_tombstone.sql");
// 0005 and 0007 each add several columns and SQLite has no ADD COLUMN
// IF NOT EXISTS: gating the whole file on one column strands a partially
// applied migration or re-runs it into a duplicate-column failure. Gate
// every added column on its own (fresh PRAGMA each time) and apply only
// the missing ALTER, mirroring deploy.yml, so any partial state
// converges idempotently.
const addColumnIfMissing = (table, column, alter) => {
  const columns = JSON.parse(d1("--command", `PRAGMA table_info(${table})`, "--json"));
  if (!columns[0]?.results?.some((entry) => entry.name === column)) d1("--command", alter);
};
// migrations/0005_ledger_unit.sql, one gated ALTER per column:
addColumnIfMissing("ledger", "unit", "ALTER TABLE ledger ADD COLUMN unit TEXT NOT NULL DEFAULT 'credit';");
addColumnIfMissing("jobs", "unit", "ALTER TABLE jobs ADD COLUMN unit TEXT NOT NULL DEFAULT 'credit';");
if (!jobColumns[0]?.results?.some((column) => column.name === "progress")) d1("--file", "migrations/0006_job_progress.sql");
// migrations/0007_job_timings.sql, one gated ALTER per column:
addColumnIfMissing("jobs", "queued_at_ms", "ALTER TABLE jobs ADD COLUMN queued_at_ms INTEGER;");
addColumnIfMissing("jobs", "processing_at_ms", "ALTER TABLE jobs ADD COLUMN processing_at_ms INTEGER;");
addColumnIfMissing("jobs", "finished_at_ms", "ALTER TABLE jobs ADD COLUMN finished_at_ms INTEGER;");
if (!jobColumns[0]?.results?.some((column) => column.name === "dispatched_at_ms")) d1("--file", "migrations/0008_job_dispatch.sql");
// 0011: Stripe payments table. schema.sql already creates it on a fresh
// database; this upgrades a local database from before billing existed.
const paymentsTable = JSON.parse(d1("--command", "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'payments'", "--json"));
if (!paymentsTable[0]?.results?.length) d1("--file", "migrations/0011_stripe_payments.sql");
// 0012: webhook event dedupe + reversal claim. The ALTER is not
// idempotent, so gate on the column; fresh databases already carry
// both from schema.sql.
const paymentColumns = JSON.parse(d1("--command", "PRAGMA table_info(payments)", "--json"));
if (!paymentColumns[0]?.results?.some((column) => column.name === "reversal_claim"))
  d1("--file", "migrations/0012_stripe_events.sql");
