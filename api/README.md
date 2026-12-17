# spyglass API

Cloudflare Worker with D1 (ledger, jobs) and R2 (temporary files).
Proprietary: the API and infrastructure are not open source. See ../LICENSING.md
for the component map.
Deployed at https://api.spyglass.run — the one canonical host. Invites are made at
https://api.spyglass.run/admin (password: `ADMIN_SECRET`): one form (optional email label, amount,
**Create invite**), a read-only list of accounts, and an outcome headline that says **NEW account
created** (or that the same issuance was replayed by a double click). Every invite creates a new
isolated account — exactly the granted balance, empty history — even if the email already has an
account, and with no email at all. The email is only a label, never an identity, so there is never
a reason to invent a fresh email for a fresh account. Granting on an account that already exists
is a separate, named action that exists only as a script/API call (`node api/admin.mjs topup
<user_id> <amount>`, `POST /v1/admin/top-ups`), never as a form beside the invite form. The
workers.dev hostname reaches this same Worker and stays enabled so links and tokens already
issued there keep working, but `GET /admin` there redirects to the canonical host and new invite
links are always minted on `https://api.spyglass.run`, whatever host received the issuance.
`api/admin.mjs` also defaults to the canonical host (`SPYGLASS_API` overrides it for local dev).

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

Beta accounts: `POST /v1/admin/invites {email?, balance_usd, ref}` returns an invite link
(balance_usd defaults to the US$20 beta grant); it needs `Authorization: Bearer $ADMIN_SECRET`.
An invite **always creates a new isolated account** (`account_created: true`, its `user_id` in the
response): exactly the granted balance, empty job history, its own link. The email is an optional
label — used to address the message and to recognise the account in the admin list — never an
identity or a key: inviting an email that already has an account creates another fresh account
beside it (never refused, never landing on the old balance/history, never replacing its link), the
same label can be invited any number of times, and omitting the email works too. Joining
(`POST /v1/auth/invite`) answers with the account's `user_id`, label and exact
`balance_micro`/`balance_usd`. Granting on an account that already exists is the separate named
action `POST /v1/admin/top-ups {user_id, balance_usd, ref}` — addressed by `user_id`, since a
label may name several accounts — which also replaces that account's link; on the `/admin` page
there is deliberately no top-up form at all, and `api/admin.mjs` spells it `topup <user_id>
<amount>` (its `invite [email] <amount>` has no `--existing` flag; the old `existing_account: true`
invite payload is refused with a pointer to the top-up action). The `ref` identifies one issuance
in both actions: every deliberate new issuance needs a new `ref` (`api/admin.mjs` generates one per
run and prints it before sending, so a lost response can be retried with `--ref <ref>` instead of
granting twice; each form on the `/admin` page carries its own nonce as its ref, so only
resubmitting that same form replays an issuance — no second account, no second grant — and the
result page then says the issuance was replayed), and retrying the same active `ref` with the same
payload returns the same invite link (`replayed: true`) without granting again. Once a top-up
replaces an account's link, retrying the replaced `ref` returns `409` and never revives the old
link; if the replacement lands while the granting call is still running, that call instead
succeeds with `link_replaced: true` — the grant stands, its link is already dead, and the newest
link is the one to send. Reusing a `ref` with different details also returns `409`, and so does
replaying one action's `ref` through the other action. A top-up must spell out its
`balance_usd` (only an invite may omit it, for the US$20 beta grant), and a present amount must
be a JSON number. Links are
signed with `INVITE_SECRET`, or with `ADMIN_SECRET` when it is not set, and derived from the
action and the ref; retries of issuances from before the email became a label still reproduce their original
link. If the key changed, or the ref is from before links were reproducible, a retry returns
`409`; send a new link with a `balance_usd` 0 top-up on that `user_id`. Money is integer
microdollars in the ledger (`src/pricing.ts` is the single source of truth: video US$6/hour at
1 FPS charged per produced frame, images US$2/1,000, discovery included with annotate up to 20
sampled frames and US$0.25 standalone, failed jobs free). An included discovery is charged like a
standalone one and refunded when the one annotate job linked to it completes; the 24-hour limit
applies when the link is accepted. Historical ledger rows carry unit='credit' and never enter a
dollar balance (migration 0005). Device-code polling is limited to 60 requests per client IP per
minute by default (configurable with `DEVICE_POLL_RATE_LIMIT`). Result-file downloads have a
separate 5,000-request per-user/minute limit (configurable with `RESULT_FILE_RATE_LIMIT`) so large
datasets remain fetchable without leaving the endpoint unlimited.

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
   the Worker (0002 is idempotent; 0003/0004/0005/0006/0007/0008 run only when their column is
   missing; 0009 — email becomes an optional label, dropping `UNIQUE`/`NOT NULL` by rebuilding
   `users` with every row copied verbatim — runs only while `users.email` is still `NOT NULL`).
   Migration 0009's header records its rollback terms: lossless only before the first
   duplicate/null-label account exists, and a Worker rollback after it keeps auth/jobs/balance
   working while invite issuance stays on the new code.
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
