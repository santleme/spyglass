-- Email stops being an account's identity and becomes an optional label:
-- drop UNIQUE and NOT NULL from users.email so every invite can create a
-- new isolated account even when the email already has one (or when no
-- email is given at all). SQLite cannot drop a column constraint, so the
-- table is rebuilt and every row copied verbatim: ids, labels, invite
-- hashes/refs and creation times are preserved, and tokens, ledger and
-- jobs keep pointing at the same user ids — existing accounts, links,
-- tokens and balances are untouched. No table references users with a
-- foreign key, so the rebuild cannot orphan anything.
--
-- Apply once, gated on users.email still being NOT NULL (the deploy
-- workflow and scripts/db-local.mjs check pragma_table_info). Running it
-- again is harmless: it rebuilds the same shape and copies the same rows.
-- It is also resumable after a partial run that left users_email_label
-- behind beside the old users: the copy refreshes every row from users
-- (the source of truth until the rename), so a stale partial copy can
-- neither block the re-run nor revive a replaced invite hash.
-- Rollback: before any duplicate/null-label account exists, the reverse
-- rebuild (email TEXT UNIQUE NOT NULL) restores the old shape exactly.
-- Once such accounts exist there is no lossless rollback to the old
-- constraint — by design, since those accounts are the feature — and the
-- old Worker also cannot mint invites against this schema (its
-- ON CONFLICT(email) needs the unique index), so a Worker rollback after
-- this migration keeps auth/jobs/balance working but invite issuance
-- stays on the new code. Deploy order is therefore migration first, then
-- the Worker, in the same workflow run; in the brief window between
-- them the old Worker serves everything except new invite issuance.
CREATE TABLE IF NOT EXISTS users_email_label (id TEXT PRIMARY KEY, email TEXT, invite_hash TEXT, invite_ref TEXT, created_at INTEGER NOT NULL);
INSERT OR REPLACE INTO users_email_label (id, email, invite_hash, invite_ref, created_at)
  SELECT id, email, invite_hash, invite_ref, created_at FROM users;
DROP TABLE users;
ALTER TABLE users_email_label RENAME TO users;
