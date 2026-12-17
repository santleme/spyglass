// Migration 0009 (email becomes an optional label) against a database in
// the old shape: every existing account, invite link hash, token, ledger
// row and job must survive verbatim, and afterwards duplicate labels and
// a missing label must both insert. Runs on python3's sqlite3 (the same
// SQLite D1 is built on); the Worker integration tests cover the live
// behaviour on the migrated schema.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const migration = readFileSync(fileURLToPath(new URL("../migrations/0009_email_is_a_label.sql", import.meta.url)), "utf8");
const identity = readFileSync(fileURLToPath(new URL("../migrations/0010_email_is_identity.sql", import.meta.url)), "utf8");
const schema = readFileSync(fileURLToPath(new URL("../schema.sql", import.meta.url)), "utf8");

const runPython = (script) => {
  const result = spawnSync("python3", ["-c", script], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
};

test("0009 preserves existing accounts, links, tokens, ledger and jobs", () => {
  const report = runPython(`
import json, sqlite3
db = sqlite3.connect(":memory:")
db.executescript("""
CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, invite_hash TEXT, invite_ref TEXT, created_at INTEGER NOT NULL);
CREATE TABLE tokens (hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE ledger (id INTEGER PRIMARY KEY, user_id TEXT NOT NULL, kind TEXT NOT NULL,
  amount INTEGER NOT NULL, units INTEGER NOT NULL DEFAULT 0, ref TEXT NOT NULL, at INTEGER NOT NULL,
  unit TEXT NOT NULL DEFAULT 'micro_usd', UNIQUE (ref, kind));
CREATE TABLE jobs (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, request_key TEXT NOT NULL,
  state TEXT NOT NULL, config TEXT NOT NULL, files TEXT NOT NULL, reserved INTEGER NOT NULL,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE (user_id, request_key));
INSERT INTO users VALUES ('usr_old', 'a@example.com', 'hashold', 'refold', 111);
INSERT INTO users VALUES ('usr_two', 'b@example.com', NULL, NULL, 222);
INSERT INTO tokens VALUES ('tokhash', 'usr_old', 333);
INSERT INTO ledger (user_id, kind, amount, ref, at) VALUES ('usr_old', 'adjustment', 20000000, 'refold', 111);
INSERT INTO ledger (user_id, kind, amount, ref, at, unit) VALUES ('usr_old', 'adjustment', 50, 'ancient', 100, 'credit');
INSERT INTO jobs VALUES ('job_1', 'usr_old', 'key1', 'done', '{}', '[]', 100, 111, 222);
""")
before = {t: db.execute(f"SELECT * FROM {t} ORDER BY 1, 2").fetchall() for t in ("users", "tokens", "ledger", "jobs")}
db.executescript(${JSON.stringify(migration)})
after = {t: db.execute(f"SELECT * FROM {t} ORDER BY 1, 2").fetchall() for t in ("users", "tokens", "ledger", "jobs")}
assert before == after, (before, after)
# The old constraint really is gone: same label again, and no label.
db.execute("INSERT INTO users VALUES ('usr_new', 'a@example.com', 'hashnew', 'refnew', 444)")
db.execute("INSERT INTO users VALUES ('usr_none', NULL, 'hashnone', 'refnone', 555)")
# Running it again rebuilds the same shape and loses nothing.
db.executescript(${JSON.stringify(migration)})
rows = db.execute("SELECT id, email, invite_hash FROM users ORDER BY created_at").fetchall()
info = db.execute("PRAGMA table_info(users)").fetchall()
print(json.dumps({"rows": rows, "email_notnull": [c[3] for c in info if c[1] == "email"][0]}))
`);
  assert.deepEqual(report.rows, [
    ["usr_old", "a@example.com", "hashold"],
    ["usr_two", "b@example.com", null],
    ["usr_new", "a@example.com", "hashnew"],
    ["usr_none", null, "hashnone"],
  ]);
  assert.equal(report.email_notnull, 0);
});

test("0009 resumes after a partial run that left the copy table behind", () => {
  const report = runPython(`
import json, sqlite3
db = sqlite3.connect(":memory:")
db.executescript("""
CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, invite_hash TEXT, invite_ref TEXT, created_at INTEGER NOT NULL);
INSERT INTO users VALUES ('usr_old', 'a@example.com', 'hashcurrent', 'refcurrent', 111);
""")
# A previous run died after creating and filling the copy table, and the
# copy is stale: the account's link was replaced in users since.
db.executescript("""
CREATE TABLE users_email_label (id TEXT PRIMARY KEY, email TEXT, invite_hash TEXT, invite_ref TEXT, created_at INTEGER NOT NULL);
INSERT INTO users_email_label VALUES ('usr_old', 'a@example.com', 'hashstale', 'refstale', 111);
""")
db.executescript(${JSON.stringify(migration)})
rows = db.execute("SELECT id, email, invite_hash, invite_ref FROM users").fetchall()
tables = [r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")]
print(json.dumps({"rows": rows, "tables": tables}))
`);
  assert.deepEqual(report.rows, [["usr_old", "a@example.com", "hashcurrent", "refcurrent"]],
    "the resumed copy is refreshed from users, never the stale partial copy");
  assert.deepEqual(report.tables, ["users"]);
});

test("a fresh database from schema.sql already has the identity shape", () => {
  const report = runPython(`
import json, sqlite3
db = sqlite3.connect(":memory:")
db.executescript(${JSON.stringify(schema)})
db.execute("INSERT INTO users VALUES ('usr_1', 'a@example.com', 'h1', 'r1', 1)")
try:
    db.execute("INSERT INTO users VALUES ('usr_2', 'a@example.com', 'h2', 'r2', 2)")
    duplicate = "inserted"
except sqlite3.IntegrityError:
    duplicate = "refused"
print(json.dumps({"n": db.execute("SELECT COUNT(*) FROM users").fetchone()[0], "duplicate": duplicate}))
`);
  assert.equal(report.n, 1);
  assert.equal(report.duplicate, "refused", "one email, one account from the first row");
});

// Migration 0010 against a 0009-era database holding duplicate-email
// accounts — including the real case that killed the label design: the
// founder's account at US$26.44 beside a US$0 duplicate from a smoke
// invite. The merge must keep one account, sum balances through the
// ledger, preserve tokens/jobs/devices, and restore uniqueness.
test("0010 merges duplicate-email accounts into the oldest, losing nothing", () => {
  const report = runPython(`
import json, sqlite3
db = sqlite3.connect(":memory:")
db.executescript("""
CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT, invite_hash TEXT, invite_ref TEXT, created_at INTEGER NOT NULL);
CREATE TABLE tokens (hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE devices (device_hash TEXT PRIMARY KEY, user_code TEXT UNIQUE NOT NULL, user_id TEXT, expires_at INTEGER NOT NULL);
CREATE TABLE ledger (id INTEGER PRIMARY KEY, user_id TEXT NOT NULL, kind TEXT NOT NULL,
  amount INTEGER NOT NULL, units INTEGER NOT NULL DEFAULT 0, ref TEXT NOT NULL, at INTEGER NOT NULL,
  unit TEXT NOT NULL DEFAULT 'micro_usd', UNIQUE (ref, kind));
CREATE TABLE jobs (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, request_key TEXT NOT NULL,
  state TEXT NOT NULL, config TEXT NOT NULL, files TEXT NOT NULL, reserved INTEGER NOT NULL,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE (user_id, request_key));
INSERT INTO users VALUES ('usr_old', 'lucas@example.com', 'hashold', 'refold', 100);
INSERT INTO users VALUES ('usr_smoke', ' Lucas@Example.com ', 'hashsmoke', 'refsmoke', 200);
INSERT INTO users VALUES ('usr_guss', 'guss@example.com', 'hashguss', 'refguss', 150);
INSERT INTO users VALUES ('usr_none', NULL, 'hashnone', 'refnone', 300);
INSERT INTO tokens VALUES ('tok_old', 'usr_old', 100);
INSERT INTO tokens VALUES ('tok_smoke', 'usr_smoke', 200);
INSERT INTO devices VALUES ('devhash', 'CODE42', 'usr_smoke', 999999);
INSERT INTO ledger (user_id, kind, amount, ref, at) VALUES ('usr_old', 'adjustment', 26440000, 'refold', 100);
INSERT INTO ledger (user_id, kind, amount, ref, at) VALUES ('usr_smoke', 'adjustment', 0, 'refsmoke', 200);
INSERT INTO ledger (user_id, kind, amount, ref, at) VALUES ('usr_guss', 'adjustment', 17730000, 'refguss', 150);
INSERT INTO jobs VALUES ('job_old', 'usr_old', 'same-key', 'done', '{}', '[]', 1, 100, 100);
INSERT INTO jobs VALUES ('job_smoke', 'usr_smoke', 'same-key', 'done', '{}', '[]', 1, 200, 200);
INSERT INTO jobs VALUES ('job_smoke2', 'usr_smoke', 'own-key', 'done', '{}', '[]', 1, 200, 200);
""")
db.executescript(${JSON.stringify(identity)})
users = db.execute("SELECT id, email, invite_hash FROM users ORDER BY created_at").fetchall()
balance = db.execute("SELECT SUM(amount) FROM ledger WHERE user_id = 'usr_old' AND unit = 'micro_usd'").fetchone()[0]
owners = {t: db.execute(f"SELECT user_id FROM {t} ORDER BY 1").fetchall() for t in ("tokens", "devices")}
jobs = db.execute("SELECT id, user_id, request_key FROM jobs ORDER BY id").fetchall()
try:
    db.execute("INSERT INTO users VALUES ('usr_dup', 'lucas@example.com', 'h', 'r', 400)")
    duplicate = "inserted"
except sqlite3.IntegrityError:
    duplicate = "refused"
# Re-running is a no-op.
db.executescript(${JSON.stringify(identity)})
print(json.dumps({"users": users, "balance": balance, "owners": owners, "jobs": jobs,
  "duplicate": duplicate,
  "after_rerun": db.execute("SELECT COUNT(*) FROM users").fetchone()[0]}))
`);
  assert.deepEqual(report.users, [
    ["usr_old", "lucas@example.com", "hashold"],
    ["usr_guss", "guss@example.com", "hashguss"],
    ["usr_none", null, "hashnone"],
  ], "one row per email; the no-email account is untouched");
  assert.equal(report.balance, 26_440_000, "US$26.44 + US$0 duplicate = US$26.44, nothing lost or doubled");
  assert.deepEqual(report.owners.tokens, [["usr_old"], ["usr_old"]], "both sessions survive on the survivor");
  assert.deepEqual(report.owners.devices, [["usr_old"]]);
  assert.deepEqual(report.jobs, [
    ["job_old", "usr_old", "same-key"],
    ["job_smoke", "usr_old", "same-key#merged-job_smoke"],
    ["job_smoke2", "usr_old", "own-key"],
  ], "jobs merge; only the colliding idempotency key is suffixed");
  assert.equal(report.duplicate, "refused", "uniqueness is restored");
  assert.equal(report.after_rerun, 3, "re-run changes nothing");
});

test("0010 keeps a working link when the survivor has none", () => {
  const report = runPython(`
import json, sqlite3
db = sqlite3.connect(":memory:")
db.executescript("""
CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT, invite_hash TEXT, invite_ref TEXT, created_at INTEGER NOT NULL);
CREATE TABLE tokens (hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE devices (device_hash TEXT PRIMARY KEY, user_code TEXT UNIQUE NOT NULL, user_id TEXT, expires_at INTEGER NOT NULL);
CREATE TABLE ledger (id INTEGER PRIMARY KEY, user_id TEXT NOT NULL, kind TEXT NOT NULL,
  amount INTEGER NOT NULL, units INTEGER NOT NULL DEFAULT 0, ref TEXT NOT NULL, at INTEGER NOT NULL,
  unit TEXT NOT NULL DEFAULT 'micro_usd', UNIQUE (ref, kind));
CREATE TABLE jobs (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, request_key TEXT NOT NULL,
  state TEXT NOT NULL, config TEXT NOT NULL, files TEXT NOT NULL, reserved INTEGER NOT NULL,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE (user_id, request_key));
INSERT INTO users VALUES ('usr_old', 'a@example.com', NULL, NULL, 100);
INSERT INTO users VALUES ('usr_dup', 'a@example.com', 'hashdup', 'refdup', 200);
""")
db.executescript(${JSON.stringify(identity)})
print(json.dumps({"users": db.execute("SELECT id, invite_hash, invite_ref FROM users").fetchall()}))
`);
  assert.deepEqual(report.users, [["usr_old", "hashdup", "refdup"]]);
});
