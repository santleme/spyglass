-- Email is the account identity again: one email, one account.
--
-- Migration 0009 made email an optional, repeatable label so every invite
-- created a new isolated account. That read as a bug in the admin list —
-- the same person appeared several times with different balances — and it
-- is removed. This migration merges every set of accounts that share a
-- normalized email into the oldest one, without losing anything:
-- tokens, ledger rows, jobs and pending devices are repointed to the
-- survivor, so balances sum through the ledger and history is preserved;
-- the survivor keeps its own invite link (or adopts a duplicate's when it
-- has none); then the duplicates are deleted and a unique index makes a
-- second account for one email impossible. Accounts with no email (only
-- issuable under 0009) keep working untouched: SQLite unique indexes
-- admit several NULLs, and no new invite can create one, because email is
-- required again.
--
-- Idempotent and resumable: normalization and the merge are no-ops once
-- no duplicates remain, and the index is created IF NOT EXISTS, so a
-- partial run can simply be repeated. Deploy order is migration first,
-- then the Worker, in the same workflow run; in the brief window between
-- them the old Worker still serves auth/jobs/balance, and an invite it
-- issues for an existing email would fail on the unique index instead of
-- creating a duplicate.
UPDATE users SET email = lower(trim(email)) WHERE email IS NOT NULL AND email <> lower(trim(email));

-- Jobs keep their idempotency keys unless merging would collide with a
-- key the survivor (or another duplicate being merged) already holds;
-- only those keys gain a suffix naming the job, so no job is lost.
UPDATE jobs SET request_key = request_key || '#merged-' || id
WHERE user_id IN (
    SELECT u.id FROM users u
    WHERE u.email IS NOT NULL AND EXISTS (
      SELECT 1 FROM users s WHERE s.email = u.email
        AND (s.created_at < u.created_at OR (s.created_at = u.created_at AND s.id < u.id))))
  AND EXISTS (
    SELECT 1 FROM jobs other JOIN users ou ON ou.id = other.user_id
    JOIN users me ON me.id = jobs.user_id
    WHERE ou.email = me.email AND other.request_key = jobs.request_key AND other.id <> jobs.id);

-- Repoint everything the duplicates own to the oldest account per email.
UPDATE tokens SET user_id = (
    SELECT s.id FROM users s JOIN users d ON d.email = s.email
    WHERE d.id = tokens.user_id
    ORDER BY s.created_at, s.id LIMIT 1)
WHERE user_id IN (
    SELECT u.id FROM users u
    WHERE u.email IS NOT NULL AND EXISTS (
      SELECT 1 FROM users s WHERE s.email = u.email
        AND (s.created_at < u.created_at OR (s.created_at = u.created_at AND s.id < u.id))));
UPDATE ledger SET user_id = (
    SELECT s.id FROM users s JOIN users d ON d.email = s.email
    WHERE d.id = ledger.user_id
    ORDER BY s.created_at, s.id LIMIT 1)
WHERE user_id IN (
    SELECT u.id FROM users u
    WHERE u.email IS NOT NULL AND EXISTS (
      SELECT 1 FROM users s WHERE s.email = u.email
        AND (s.created_at < u.created_at OR (s.created_at = u.created_at AND s.id < u.id))));
UPDATE jobs SET user_id = (
    SELECT s.id FROM users s JOIN users d ON d.email = s.email
    WHERE d.id = jobs.user_id
    ORDER BY s.created_at, s.id LIMIT 1)
WHERE user_id IN (
    SELECT u.id FROM users u
    WHERE u.email IS NOT NULL AND EXISTS (
      SELECT 1 FROM users s WHERE s.email = u.email
        AND (s.created_at < u.created_at OR (s.created_at = u.created_at AND s.id < u.id))));
UPDATE devices SET user_id = (
    SELECT s.id FROM users s JOIN users d ON d.email = s.email
    WHERE d.id = devices.user_id
    ORDER BY s.created_at, s.id LIMIT 1)
WHERE user_id IN (
    SELECT u.id FROM users u
    WHERE u.email IS NOT NULL AND EXISTS (
      SELECT 1 FROM users s WHERE s.email = u.email
        AND (s.created_at < u.created_at OR (s.created_at = u.created_at AND s.id < u.id))));

-- A survivor with no link of its own adopts the newest duplicate's, so a
-- working invite is not killed by the merge.
UPDATE users SET
  invite_hash = (SELECT d.invite_hash FROM users d WHERE d.email = users.email AND d.id <> users.id AND d.invite_hash IS NOT NULL ORDER BY d.created_at DESC, d.id DESC LIMIT 1),
  invite_ref = (SELECT d.invite_ref FROM users d WHERE d.email = users.email AND d.id <> users.id AND d.invite_hash IS NOT NULL ORDER BY d.created_at DESC, d.id DESC LIMIT 1)
WHERE email IS NOT NULL AND invite_hash IS NULL
  AND EXISTS (SELECT 1 FROM users d WHERE d.email = users.email AND d.id <> users.id AND d.invite_hash IS NOT NULL);

DELETE FROM users
WHERE email IS NOT NULL AND EXISTS (
  SELECT 1 FROM users s WHERE s.email = users.email
    AND (s.created_at < users.created_at OR (s.created_at = users.created_at AND s.id < users.id)));

CREATE UNIQUE INDEX IF NOT EXISTS users_email_unique ON users (email);
