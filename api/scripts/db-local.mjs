// Creates or upgrades the local D1 database. schema.sql does not add columns to a table that already exists.
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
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
// Email is an optional label, not an identity (0009): a database created
// before that still has users.email NOT NULL UNIQUE and is rebuilt once.
if (columns[0]?.results?.some((column) => column.name === "email" && column.notnull)) d1("--file", "migrations/0009_email_is_a_label.sql");
const jobColumns = JSON.parse(d1("--command", "PRAGMA table_info(jobs)", "--json"));
if (!jobColumns[0]?.results?.some((column) => column.name === "purged_at")) d1("--file", "migrations/0004_idempotency_tombstone.sql");
const ledgerColumns = JSON.parse(d1("--command", "PRAGMA table_info(ledger)", "--json"));
if (!ledgerColumns[0]?.results?.some((column) => column.name === "unit")) d1("--file", "migrations/0005_ledger_unit.sql");
if (!jobColumns[0]?.results?.some((column) => column.name === "progress")) d1("--file", "migrations/0006_job_progress.sql");
if (!jobColumns[0]?.results?.some((column) => column.name === "queued_at_ms")) d1("--file", "migrations/0007_job_timings.sql");
if (!jobColumns[0]?.results?.some((column) => column.name === "dispatched_at_ms")) d1("--file", "migrations/0008_job_dispatch.sql");
