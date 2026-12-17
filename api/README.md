# spyglass API

Cloudflare Worker with D1 (ledger, jobs) and R2 (temporary files).
Proprietary: the API and infrastructure are not open source. See ../LICENSING.md
for the component map.
Deployed at https://api.spyglass.run — the one canonical host. Invites are made at
https://api.spyglass.run/admin (password: `ADMIN_SECRET`): one form (email, amount, **Create invite**), a
read-only list of people with access, and an outcome headline that says **NEW account created** or
**EXISTING account topped up — not a fresh invite**. The workers.dev hostname reaches this same Worker and
stays enabled so links and tokens already issued there keep working, but `GET /admin` there redirects to the
canonical host and new invite links are always minted on `https://api.spyglass.run`, whatever host received
the issuance. `api/admin.mjs` also defaults to the canonical host (`SPYGLASS_API` overrides it for local dev).

## Local development and tests

```bash
npm ci
printf 'ADMIN_SECRET=%s\nRUNNER_SECRET=%s\nRUNNER_URL=http://127.0.0.1:8788/\n' "$(openssl rand -hex 24)" "$(openssl rand -hex 24)" > .dev.vars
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

Beta accounts: `POST /v1/admin/invites {email, balance_usd, ref}` returns an invite link (balance_usd defaults to the US$20 beta grant); it needs
`Authorization: Bearer $ADMIN_SECRET`. An email is an account: without `existing_account: true` an invite only creates a fresh,
isolated account (`account_created: true` in the response), and a new `ref` for an email that already has an account returns
`409 account_exists` — it never silently lands on that account's balance and job history or replaces its link. Pass
`existing_account: true` only for an intentional top-up or link replacement on that account — on the
`/admin` page that means the refusal's own **Top up this existing account and replace its link** form, the
only path there that grants on an existing account; `api/admin.mjs` needs its explicit `--existing` flag. The `ref` identifies one
issuance: every new issuance needs a new `ref` (`api/admin.mjs` generates one per run and prints it before sending,
so a lost response can be retried with `--ref <ref>` instead of granting twice; each form on the `/admin` page
carries its own nonce as its ref, so only resubmitting that same form replays an issuance, and the result
page then says the issuance was replayed instead of claiming a second grant), and retrying the same active `ref`, email and amount returns the same invite link (`replayed: true`) and does not grant balance
twice. Once a newer invite replaces it, retrying the old `ref` returns `409` and never revives the revoked link;
if the replacement lands while the granting call is still running, that call instead succeeds with
`link_replaced: true` — the grant stands, its link is already dead, and the newest link is the one to send.
reusing a `ref` with different details also returns `409`. Links are signed with `INVITE_SECRET`, or with
`ADMIN_SECRET` when it is not set. If the key changed, or the ref is from before links were reproducible, a retry
returns `409`; use a new ref with balance_usd 0 and `existing_account: true` to send a new link. Money is
integer microdollars in the ledger (`src/pricing.ts` is the single source of
truth: video US$6/hour at 1 FPS charged per produced frame, images US$2/1,000,
discovery included with annotate up to 20 sampled frames and US$0.25 standalone,
failed jobs free). An included discovery
is charged like a standalone one and refunded when the one annotate job linked to it completes; the 24-hour
limit applies when the link is accepted. Historical ledger rows carry unit='credit' and never enter
a dollar balance (migration 0005). Device-code polling is limited to 60 requests per client IP per minute by default (configurable with
`DEVICE_POLL_RATE_LIMIT`). Result-file downloads have a separate 5,000-request per-user/minute limit
(configurable with `RESULT_FILE_RATE_LIMIT`) so large datasets
remain fetchable without leaving the endpoint unlimited.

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

Locally, secrets go in `.dev.vars`; in production, `wrangler secret put <name>`.

## Deploy from scratch

1. `wrangler d1 create spyglass`, put the id in `wrangler.toml`, then apply `schema.sql` with `--remote`.
   The deploy workflow applies pending migrations to the remote D1 database before publishing
   the Worker (0002 is idempotent; 0003/0004/0005/0006 run only when `users.invite_ref`/`jobs.purged_at`/`ledger.unit`/`jobs.progress` are missing).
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

- Payments (Stripe): free balance is only granted by the admin.
- Accounts are invite-link based; there is no self sign-up or email verification. A link stays valid until a new one is made.
- A job that fails is free for the user, although the GPU may already have run.
- Finished job metadata and result files are purged after about 24 hours; a minimal idempotency
  tombstone (key + terminal state) can outlive that while a later retry attempt remains, and the
  append-only ledger remains for billing history.
- Uploads and results pass through the Worker (50 MB parts, 2 GB per job). Presigned R2 URLs would take the load off the Worker.
- Rate limiting is a D1 counter; add Cloudflare's rate limiting rules before opening it up.
