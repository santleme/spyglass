# spyglass API

Cloudflare Worker with D1 (ledger, jobs) and R2 (temporary files).
Proprietary: the API and infrastructure are not open source. See ../LICENSING.md
for the component map.
Deployed at https://api.spyglass.run — the one canonical host. Invites are made at
https://api.spyglass.run/admin (password: `ADMIN_SECRET`): one form (email, amount,
**Create invite**), a read-only list of accounts, and an outcome headline that says **NEW
account created**, **EXISTING account — balance and history carry over**, or that the same
issuance was replayed by a double click. An email is an account's identity — one email, one
account: inviting a new email creates it, inviting an email that already has an account
grants on that account and replaces its link. Topping up is that same form; there is no
separate top-up action, form or flag. The workers.dev hostname reaches this same Worker and
stays enabled so links and tokens already issued there keep working, but `GET /admin` there
redirects to the canonical host and new invite links are always minted on
`https://api.spyglass.run`, whatever host received the issuance. `api/admin.mjs` also
defaults to the canonical host (`SPYGLASS_API` overrides it for local dev).

## Local development and tests

```bash
npm ci
cp .dev.vars.example .dev.vars   # then fill in ADMIN_SECRET, RUNNER_SECRET, RUNNER_URL
npm run dev -- --local --port 8787   # first creates or upgrades the local database; --local keeps the AI binding offline
```

The runner calls back on `/internal/jobs/{id}/inputs|outputs|progress|done`, authorized by a per-job secret.
`progress` takes `{stage, frames_processed, frames_total, frames_failed}`; the job then carries a `progress` field.

The `.dev.vars` file is local-only and ignored by Git. To run the integration tests instead of starting the dev
server manually:

```bash
npm test
```

The test runner provisions local D1, starts Wrangler on port 8787, runs a fake runner on port 8788, and uses
secrets in a private temporary env file with low result-download/device-poll rate limits. It never reads or writes
`api/.dev.vars`, so local development credentials remain intact even if the tests are interrupted. Do not run two
copies concurrently. Ports 8787 and 8788 must be free. Tests use the local D1/R2 emulator and never call the
deployed API or GPU service. `npm run typecheck` checks the Worker types. The invite page's shore scene is
bundled into `src/generated/shore-scene.ts` by `scripts/build-scene.mjs` (git-ignored): Wrangler's build hook
(`wrangler.toml`) and the `typecheck`/`pretest` scripts generate it, so only a bare `tsc --noEmit` on a clean
clone needs `node scripts/build-scene.mjs` first.

Beta accounts: `POST /v1/admin/invites {email, balance_usd, ref}` returns an invite link
(balance_usd defaults to the US$20 beta grant); it needs `Authorization: Bearer $ADMIN_SECRET`.
The email is required, normalized (trim/lowercase), and is the account's identity: a new
email creates the account (`account_created: true`, exactly the granted balance, empty job
history); an email that already has an account grants on that account
(`account_created: false`, balance and history carry over, link replaced) — never a second
account beside the first, and the response carries the resulting `balance_micro`/`balance_usd`
so the outcome is never silent. Joining (`POST /v1/auth/invite`) answers with the account's
`user_id`, email and exact `balance_micro`/`balance_usd`. There is no top-up endpoint:
granting more is another invite for the same email (`api/admin.mjs invite <email> <amount>`;
the old `existing_account` flag, `user_id` payloads and `POST /v1/admin/top-ups` are gone).
The `ref` identifies one issuance: every deliberate new issuance needs a new `ref`
(`api/admin.mjs` generates one per run and prints it before sending, so a lost response can
be retried with `--ref <ref>` instead of granting twice; each form on the `/admin` page
carries its own nonce as its ref, so only resubmitting that same form replays an issuance —
no second grant — and the result page then says the issuance was replayed), and retrying the
same active `ref` with the same payload returns the same invite link (`replayed: true`)
without granting again. Once a newer issuance replaces an account's link, retrying the
replaced `ref` returns `409` and never revives the old link; if the replacement lands while
the granting call is still running, that call instead succeeds with `link_replaced: true` —
the grant stands, its link is already dead, and the newest link is the one to send. Reusing
a `ref` with different details also returns `409`. A present amount must be a JSON number.
Links are signed with `INVITE_SECRET`, or with `ADMIN_SECRET` when it is not set, and derived
from the ref; retries of issuances from earlier designs still reproduce their original link.
If the key changed, or the ref is from before links were reproducible, a retry returns
`409`; send a new link with a `balance_usd` 0 invite for that email. Money is integer
microdollars in the ledger (`src/pricing.ts` is the single source of truth: video US$6/hour at
1 FPS charged per produced frame, images US$2/1,000, discovery included with annotate up to 20
sampled frames and US$0.25 standalone, failed jobs free). An included discovery is charged like a
standalone one and refunded when the one annotate job linked to it settles (completes, fails, or is cancelled after starting; not if cancelled while uploading); the 24-hour limit
applies when the link is accepted. Historical ledger rows carry unit='credit' and never enter a
dollar balance (migration 0005). Device-code polling is limited to 60 requests per client IP per
minute by default (configurable with `DEVICE_POLL_RATE_LIMIT`). Result-file downloads have a
separate 5,000-request per-user/minute limit (configurable with `RESULT_FILE_RATE_LIMIT`) so large
datasets remain fetchable without leaving the endpoint unlimited.

Paid top-ups: `POST /v1/billing/checkout {"payment_method": "pix" | "card"}` returns a hosted
Stripe Checkout URL for the one balance package (`TOPUP_PACKAGE` in `src/pricing.ts`: US$20 of
balance, Pix in BRL, card in USD). Opening the checkout credits nothing; the signature-verified
`POST /v1/billing/stripe/webhook` credits the ledger when the payment confirms (Pix confirms
asynchronously), and refunds/disputes debit through their own ledger rows. Repeated webhooks
never credit twice. Without the Stripe secrets both endpoints answer
`503 billing_not_configured`. Account setup, sandbox steps and the ListaMRR restricted key are
in `STRIPE.md`.

Job creation idempotency keys match exactly. Clients that number retries as `<64-hex>`, `<64-hex>-1`, … opt into
sequence resolution with the `x-spyglass-resume-sequence: 1` header on `POST /v1/jobs` and the
`GET /v1/jobs?request_key=` lookup; only then does a request whose earlier attempt was purged by retention resume
the latest later attempt instead of creating (and charging) a new job. The CLI sends this header.
Without it, a purged key answers with that exact attempt's terminal state — retention scrubs the job
into a minimal idempotency tombstone, deleted once no later attempt remains — so older CLIs advance
to their next key instead of re-creating paid work. Never-used keys create normally.

## Settings

| Name | Kind | Required | What it does |
|---|---|---|---|
| `ADMIN_SECRET` | secret | yes | Password for `/admin` and the admin API |
| `RUNNER_SECRET` | secret | yes | Shared with the engine runner, so only the API can start jobs |
| `RUNNER_URL` | secret | yes | Where the engine runner listens (Modal URL, or `http://127.0.0.1:8788/` locally) |
| `DISCOVER_URL` | secret | no | Modal discover submit URL. Without it, discover jobs fail cleanly and nothing is charged |
| `AI` | binding | no | Workers AI (`[ai]` in `wrangler.toml`); Clef-2 verifies ambiguous discovered concepts. Without it, concepts return unverified |
| `INVITE_SECRET` | secret | no | Signs invite links. Without it, `ADMIN_SECRET` is used and changing the password breaks retries |
| `RESEND_API_KEY`, `MAIL_FROM` | secret | no | Both set: invites are emailed. Otherwise the admin copies the link. `MAIL_FROM` needs a domain verified in Resend |
| `DAILY_UNIT_CAP`, `MONTHLY_UNIT_CAP` | var | yes | Most produced frames/images per account per day and per 30 days (`wrangler.toml`) |
| `GLOBAL_DAILY_UNIT_CAP`, `GLOBAL_MONTHLY_UNIT_CAP` | var | no | Same caps across all accounts (infrastructure protection); defaults 50000/day and 500000/30 days |
| `INCLUDED_DISCOVER_PER_DAY` | var | no | Included discoveries per account per rolling 24 hours; default 10 |
| `RESULT_FILE_RATE_LIMIT` | var | no | Result-file requests per user per minute, default 5000 |
| `DEVICE_POLL_RATE_LIMIT` | var | no | Device-login polls per IP per minute, default 60 |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` | secret | no | Paid top-ups via Stripe Checkout (Pix BRL / card USD). Both unset: billing answers `503 billing_not_configured`, everything else works. See `STRIPE.md` |
| `BILLING_SUCCESS_URL`, `BILLING_CANCEL_URL` | secret | no | Where Checkout returns the payer; defaults on spyglass.run |
| `STRIPE_API_BASE_URL` | var | no | Test seam only: a bare loopback origin for a fake Stripe. Unset means api.stripe.com; any non-loopback value makes billing refuse as misconfigured |

Locally, secrets go in `.dev.vars`; in production, `wrangler secret put <name>`.

## Deploy from scratch

1. `wrangler d1 create spyglass`, put the id in `wrangler.toml`, then apply `schema.sql` with `--remote`.
   The deploy workflow applies pending migrations to the remote D1 database before publishing
   the Worker (0002 is idempotent; 0003/0004/0005/0006/0007/0008 run only when their column is
   missing; 0009 — email becomes an optional label, dropping `UNIQUE`/`NOT NULL` by rebuilding
   `users` with every row copied verbatim — runs only while `users.email` is still `NOT NULL`;
   0010 — email is the identity again: duplicate-email accounts merge into the oldest one
   (tokens/ledger/jobs/devices repointed, balances sum through the ledger) and a unique index
   restores one account per email — runs only while that index is absent, and is idempotent;
   0011 — the Stripe `payments` table — is `CREATE TABLE IF NOT EXISTS` and runs every deploy).
2. `wrangler r2 bucket create spyglass-files`. Configure an object-expiration lifecycle rule (two days is the
   backstop for finished job files) and separately verify that abandoned/incomplete multipart uploads are
   cleaned up by the bucket's lifecycle policy. Object expiration does not necessarily abort incomplete
   multipart uploads; the Worker tracks and aborts uploads on normal cancellation/expiry, but a bucket-level
   cleanup policy is still needed for crashes between R2 session creation and D1 recording.
3. `modal secret create spyglass-runner RUNNER_SECRET=...` and `modal deploy modal_service.py` (in `../engine`).
4. `wrangler secret put ADMIN_SECRET`, `RUNNER_SECRET`, `RUNNER_URL`, `DISCOVER_URL` (the Modal
   discover app's submit URL, printed by `modal deploy discover_app.py`); set the ordinary
   `RESULT_FILE_RATE_LIMIT` variable (default 5000), then `wrangler deploy`.

## Not done yet

- Payments (Stripe): top-up checkout + webhook are implemented (see `STRIPE.md`) and the CLI
  sells through them (`spyglass topup --pix|--card`, which only mints the hosted checkout URL),
  but both stay `billing_not_configured` until the founders open the Stripe account and set
  the secrets; until then free balance is still only granted by the admin and no landing page
  sells. Checkout creation is capped at 10 sessions per account per rolling hour
  (`429 rate_limited` past that).
- Accounts are invite-link based; there is no self sign-up or email verification. A link stays valid until a new one is made.
- A job that fails is free for the user, although the GPU may already have run.
- Finished job metadata and result files are purged after about 24 hours; a minimal idempotency
  tombstone (key + terminal state) can outlive that while a later retry attempt remains, and the
  append-only ledger remains for billing history.
- Uploads and results pass through the Worker (50 MB parts, 2 GB per job). Presigned R2 URLs would take the load off the Worker.
- Rate limiting is a D1 counter; add Cloudflare's rate limiting rules before opening it up.
