-- An email is an account's identity: one email, one account. Existing
-- databases reach this shape through migrations/0010_email_is_identity.sql
-- (which merges any duplicate-email accounts 0009 allowed). Email stays
-- nullable in the table only so pre-0010 no-email accounts keep working;
-- every new invite requires one.
CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, email TEXT UNIQUE, invite_hash TEXT, invite_ref TEXT, created_at INTEGER NOT NULL);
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

-- Stripe top-up payments (migration 0011): one row per checkout attempt,
-- settled by the signature-verified webhook. The ledger remains the
-- balance authority; this is the payment audit trail, with unique Stripe
-- ids so a repeated webhook can never credit twice.
CREATE TABLE IF NOT EXISTS payments (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  package_id TEXT NOT NULL,
  payment_method TEXT NOT NULL,
  amount_minor INTEGER NOT NULL,
  currency TEXT NOT NULL,
  credit_micro INTEGER NOT NULL,
  stripe_session_id TEXT UNIQUE,
  stripe_payment_intent_id TEXT UNIQUE,
  stripe_charge_id TEXT,
  status TEXT NOT NULL,
  refunded_minor INTEGER NOT NULL DEFAULT 0,
  reversed_micro INTEGER NOT NULL DEFAULT 0,
  reversal_claim TEXT,
  credited_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS payments_user ON payments(user_id, created_at);
CREATE INDEX IF NOT EXISTS payments_charge ON payments(stripe_charge_id);
-- Processed Stripe webhook event ids (migration 0012), recorded in the
-- same batch as their effects so a replayed delivery is a no-op.
CREATE TABLE IF NOT EXISTS stripe_events (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  claim TEXT NOT NULL,
  processed_at INTEGER NOT NULL
);

-- R2 multipart upload ids are tracked so cancellation, expiration and completion can clean them up.
CREATE TABLE IF NOT EXISTS multipart_uploads (
  upload_id TEXT PRIMARY KEY, job_id TEXT NOT NULL, object_key TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS multipart_uploads_job ON multipart_uploads(job_id);
