-- Stripe webhook event dedupe + reversal compare-and-swap claim.
-- stripe_events records every processed webhook event id in the same
-- batch as its effects, so a replayed delivery (even after the payment
-- state moved on) is a complete no-op. payments.reversal_claim ties a
-- reversal's ledger row to the delivery that won the reversed_micro
-- CAS, so concurrent refund/dispute webhooks cannot debit past the
-- credit. The ALTER is not idempotent in SQLite: deploy and db-local
-- gate this file on the column being absent.
CREATE TABLE IF NOT EXISTS stripe_events (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  claim TEXT NOT NULL,
  processed_at INTEGER NOT NULL
);
ALTER TABLE payments ADD COLUMN reversal_claim TEXT;
