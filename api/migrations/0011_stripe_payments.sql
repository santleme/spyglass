-- Stripe top-up payments. One row per checkout attempt, created before
-- the Checkout Session exists and settled by the signature-verified
-- webhook. The ledger stays the balance authority (integer microdollars,
-- append-only); this table is the payment audit trail: what was charged,
-- in which currency, how much balance it credited, and how much of that
-- credit a refund or dispute has reversed. Stripe ids are unique so a
-- repeated webhook settles the same row instead of crediting twice.
-- Idempotent: safe to run on every deploy.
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
  credited_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS payments_user ON payments(user_id, created_at);
CREATE INDEX IF NOT EXISTS payments_charge ON payments(stripe_charge_id);
