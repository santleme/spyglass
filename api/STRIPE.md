# Stripe top-ups — sandbox runbook

Paid balance top-ups through hosted Stripe Checkout: Pix in BRL, card in
USD, one package (US$20 of balance; prices are the `TOPUP_PACKAGE`
constants in `src/pricing.ts` — proposed R$99 Pix / US$20 card, to be
confirmed by the founders before live payments). The balance is credited
only by the signature-verified webhook when a payment confirms, never by
the checkout redirect.

Endpoints:

- `POST /v1/billing/checkout` (account token) with
  `{"payment_method": "pix" | "card"}` → `{checkout_url, payment_id, ...}`.
- `POST /v1/billing/stripe/webhook` (Stripe only, signing secret).

Without the Stripe secrets both answer `503 billing_not_configured` and
the rest of the API is unaffected, so this code can deploy before the
Stripe account exists. Migration `0011_stripe_payments.sql` creates the
`payments` audit table and `0012_stripe_events.sql` the webhook
event-dedupe table; the ledger remains the balance authority.

## 1. Create the Stripe account (founder, once)

Brazilian account, individual (CPF) to start — no CNPJ needed for Stripe.
The account holder completes KYC personally: CPF, photo document, selfie,
Brazilian address, income range, and a BRL bank account under the same
CPF. A personal (CPF) account cannot later become a company (CNPJ)
account; formalizing means opening a second account and swapping keys,
so keep this account dedicated to spyglass from day one.

In the dashboard, enable the payment methods under
**Settings → Payment methods**: card, and Pix. Confirm Pix eligibility
there — Brazilian accounts settle Pix in BRL, but activation can be
subject to Stripe review; if Pix is not offered, ask Stripe support
before promising it. Card payouts to a Brazilian account take ~30 days
for domestic cards; Pix settles in up to 2 business days.

## 2. Sandbox first (test mode)

Everything below in **test mode** (dashboard toggle) before any live key
exists near the Worker:

1. Developers → API keys: copy the test secret key (`sk_test_...`).
2. Developers → Webhooks → Add endpoint:
   - URL: a reachable dev/staging copy of the Worker,
     `https://<host>/v1/billing/stripe/webhook`
     (for local dev, forward with the Stripe CLI:
     `stripe listen --forward-to localhost:8787/v1/billing/stripe/webhook`).
   - Events: `checkout.session.completed`,
     `checkout.session.async_payment_succeeded`,
     `checkout.session.async_payment_failed`,
     `checkout.session.expired`, `charge.refunded`,
     `charge.dispute.created`, `charge.dispute.updated`,
     `charge.dispute.closed`. (`dispute.updated` matters: a warning
     inquiry that escalates arrives as an update, not a new dispute.)
   - Copy the endpoint signing secret (`whsec_...`).
3. Put both in `api/.dev.vars` (local) — never in git:

   ```bash
   STRIPE_SECRET_KEY=sk_test_...
   STRIPE_WEBHOOK_SECRET=whsec_...
   # optional return pages (defaults: https://spyglass.run/?billing=success|cancelled)
   # BILLING_SUCCESS_URL=
   # BILLING_CANCEL_URL=
   ```

4. Run the API locally (`npm run dev -- --local --port 8787`), create a
   test account, then:

   ```bash
   curl -s localhost:8787/v1/billing/checkout \
     -H "authorization: Bearer $SPYGLASS_TOKEN" \
     -H "content-type: application/json" \
     -d '{"payment_method":"card"}'
   ```

   Open the returned `checkout_url` and pay with a Stripe test card
   (`4242 4242 4242 4242`, any future date/CVC). The webhook credits
   US$20; `GET /v1/balance` shows a `payment` ledger row.
5. Repeat with `"payment_method":"pix"`: the test checkout shows a Pix
   QR/copy-paste code and confirms asynchronously — the balance moves
   only on `checkout.session.async_payment_succeeded`, which is the
   behaviour to eyeball once before trusting it live.
6. In the dashboard, refund the test payment and confirm the balance
   debits (`payment_refund` row). Use the dashboard's dispute test card
   (`4000 0000 0000 0259` creates a dispute) to see `payment_dispute`.

The automated suite (`npm test` in `api/`) covers all of this against a
fake Stripe; the sandbox pass above proves the real Stripe shapes.

## 3. Go live (founder decision)

1. Confirm the package prices in `src/pricing.ts` (`TOPUP_PACKAGE`) —
   especially the BRL Pix price against the current exchange rate.
2. Create the **live** webhook endpoint with the same event list at
   `https://api.spyglass.run/v1/billing/stripe/webhook`.
3. Set production secrets (values never in git or chat):

   ```bash
   wrangler secret put STRIPE_SECRET_KEY      # sk_live_...
   wrangler secret put STRIPE_WEBHOOK_SECRET  # whsec_... of the live endpoint
   ```

4. First live sale must be a real customer: buying your own product (or
   asking friends/family to) is both a Stripe and a Ship or Die problem.
   Verify the first real webhook in the dashboard and the `payments`
   row + ledger credit in D1.

## 4. ListaMRR (revenue verification)

After the account exists, create a **restricted key** for ListaMRR
(Developers → API keys → Create restricted key) with **Read** permission
only on the resources ListaMRR asks for and **None** everywhere else.
Never paste the secret key (`sk_...`) into a third-party service. The
restricted key is revocable independently; rotate it if it ever leaks.
Usage-based top-ups show up there as total/30-day revenue with zero
subscribers — that is expected, not an error.

## Operations notes

- A repeated webhook never credits twice: the ledger row is unique per
  Stripe session, every processed event id is recorded in
  `stripe_events` in the same batch as its effects, and
  refunds/disputes reverse through their own unique rows capped at the
  credited amount. Replaying any event after the payment state moved on
  (dashboard resend included) is a complete no-op, and concurrent
  refund/dispute deliveries serialize through a compare-and-swap so
  they cannot debit past the credit.
- Events whose `livemode` does not match the secret key's mode
  (`sk_test_` vs `sk_live_`) are refused with `livemode_mismatch`
  before anything moves. If that error appears in logs, the wrong
  key/endpoint pair is configured — fix the secrets, do not resend.
- Warning disputes (`warning_*`) withdraw no funds and debit nothing;
  a debit happens only if the dispute escalates (`dispute.updated`
  with a real status) and is proportional to the dispute amount.
- A dispute/refund that arrives before the checkout webhook is
  resolved through the PaymentIntent's metadata via the Stripe API.
  Anything unresolvable answers 500 so Stripe redelivers it; it is
  never acknowledged and dropped.
- Reconciliation: the 15-minute scheduled sweep asks Stripe about
  payments stuck in `pending`/`awaiting_payment` for over 15 minutes
  and settles paid sessions through the same idempotent credit path,
  marks expired sessions failed, and logs a summary line
  (`billing reconcile: {...}`) whenever it credits, fails or errors.
  Watch for `errors` climbing (Stripe unreachable or key revoked) and
  for the orphan warning (a `pending` row that never got a session id
  means checkout creation died mid-flight; the customer was not
  charged and can simply retry). A payment still `awaiting_payment`
  after the session's 24 h expiry with no reconcile movement means
  the sweep or the secret key is broken — check the dashboard session
  by `stripe_session_id` before crediting anything by hand.
- A refund or dispute can take the balance negative if the credit was
  already spent; new jobs then require a positive balance again.
- `payments.status` lifecycle: `pending` → `awaiting_payment` (Pix) →
  `credited`, or `failed` / `checkout_failed`; then `partially_refunded`,
  `refunded`, `disputed`, `dispute_lost`.
- Checkout failures answer `502 stripe_unavailable` and charge nothing;
  the provider's error class is logged, its message is never relayed.
