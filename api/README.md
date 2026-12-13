# Spyglass API

Cloudflare Worker with D1 (ledger, jobs) and R2 (temporary files).
Deployed at https://spyglass-api.reforma-ai-lucas-coimbra.workers.dev. Invites are made at `/admin` (password: `ADMIN_SECRET`).

## Local development and tests

```bash
npm ci
printf 'ADMIN_SECRET=%s\nRUNNER_SECRET=%s\nRUNNER_URL=http://127.0.0.1:8788/\n' "$(openssl rand -hex 24)" "$(openssl rand -hex 24)" > .dev.vars
npm run dev -- --local --port 8787   # first creates or upgrades the local database; --local keeps the AI binding offline
```

The `.dev.vars` file is local-only and ignored by Git. To run the integration tests instead of starting the dev
server manually:

```bash
npm test
```

The test runner provisions local D1, starts Wrangler on port 8787, runs a fake runner on port 8788, and uses
secrets in a private temporary env file with low result-download/device-poll rate limits. It never reads or writes
`api/.dev.vars`, so local development credentials remain intact even if the tests are interrupted. Do not run two
copies concurrently. Ports 8787 and 8788 must be free. Tests use the local D1/R2 emulator and never call the
deployed API or GPU service. `npm run typecheck` checks the Worker types.

Beta accounts: `POST /v1/admin/invites {email, credits, ref}` returns an invite link; it needs
`Authorization: Bearer $ADMIN_SECRET`. Retrying the same active `ref`, email and credit amount returns the same invite link and does not grant credits
twice. Once a newer invite replaces it, retrying the old `ref` returns `409` and never revives the revoked link;
reusing a `ref` with different details also returns `409`. Links are signed with `INVITE_SECRET`, or with
`ADMIN_SECRET` when it is not set. If the key changed, or the ref is from before links were reproducible, a retry
returns `409`; use a new ref with 0 credits to send a new link. 1 credit =
1 image. Device-code polling is limited to 60 requests per client IP per minute by default (configurable with
`DEVICE_POLL_RATE_LIMIT`). Result-file downloads have a separate 5,000-request per-user/minute limit
(configurable with `RESULT_FILE_RATE_LIMIT`) so large datasets
remain fetchable without leaving the endpoint unlimited.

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
| `DAILY_UNIT_CAP`, `MONTHLY_UNIT_CAP` | var | yes | Most images per account per day and per 30 days (`wrangler.toml`) |
| `RESULT_FILE_RATE_LIMIT` | var | no | Result-file requests per user per minute, default 5000 |
| `DEVICE_POLL_RATE_LIMIT` | var | no | Device-login polls per IP per minute, default 60 |

Locally, secrets go in `.dev.vars`; in production, `wrangler secret put <name>`.

## Deploy from scratch

1. `wrangler d1 create spyglass`, put the id in `wrangler.toml`, then apply `schema.sql` with `--remote`.
   The deploy workflow applies pending migrations to the remote D1 database before publishing
   the Worker (0002 is idempotent; 0003 runs only when `users.invite_ref` is missing).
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

- Payments (Stripe): credits are only granted by the admin.
- Accounts are invite-link based; there is no self sign-up or email verification. A link stays valid until a new one is made.
- A job that fails is free for the user, although the GPU may already have run.
- Finished job metadata and result files are purged after about 24 hours; the append-only credit ledger remains for billing history.
- Uploads and results pass through the Worker (50 MB parts, 2 GB per job). Presigned R2 URLs would take the load off the Worker.
- Rate limiting is a D1 counter; add Cloudflare's rate limiting rules before opening it up.
