-- An account is its id, never its email: email is an optional label, so
-- several accounts may share one (or have none) and every invite creates
-- a new isolated account. Existing databases reach this shape through
-- migrations/0009_email_is_a_label.sql.
CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, email TEXT, invite_hash TEXT, invite_ref TEXT, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS tokens (hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS devices (device_hash TEXT PRIMARY KEY, user_code TEXT UNIQUE NOT NULL, user_id TEXT, expires_at INTEGER NOT NULL);
-- Append only. Balance is SUM(amount) over unit='micro_usd' rows; amounts are
-- integer microdollars, units is the produced frame/image count for caps.
-- Historical rows carry unit='credit' and never enter a dollar balance.
CREATE TABLE IF NOT EXISTS ledger (id INTEGER PRIMARY KEY, user_id TEXT NOT NULL, kind TEXT NOT NULL,
  amount INTEGER NOT NULL, units INTEGER NOT NULL DEFAULT 0, ref TEXT NOT NULL, at INTEGER NOT NULL,
  unit TEXT NOT NULL DEFAULT 'micro_usd', UNIQUE (ref, kind));
CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, request_key TEXT NOT NULL,
  state TEXT NOT NULL, config TEXT NOT NULL, files TEXT NOT NULL, reserved INTEGER NOT NULL, used INTEGER,
  error TEXT, report TEXT, callback_hash TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  purged_at INTEGER, unit TEXT NOT NULL DEFAULT 'micro_usd', progress TEXT,
  queued_at_ms INTEGER, dispatched_at_ms INTEGER, processing_at_ms INTEGER, finished_at_ms INTEGER,
  UNIQUE (user_id, request_key));
CREATE TABLE IF NOT EXISTS hits (key TEXT PRIMARY KEY, n INTEGER NOT NULL);

-- R2 multipart upload ids are tracked so cancellation, expiration and completion can clean them up.
CREATE TABLE IF NOT EXISTS multipart_uploads (
  upload_id TEXT PRIMARY KEY, job_id TEXT NOT NULL, object_key TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS multipart_uploads_job ON multipart_uploads(job_id);
