# API reference

The HTTP API runs the same jobs as the CLI. Use it when you call spyglass from code. The CLI is a client of this API. A machine-readable OpenAPI description of the endpoints below is at [`/openapi.json`](/openapi.json), catalogued at [`/.well-known/api-catalog`](/.well-known/api-catalog).

## Base URL and authentication

```text
https://api.spyglass.run
```

Send the token in the `Authorization` header:

```text
Authorization: Bearer <token>
```

Get a token with `spyglass join` or `spyglass login`, then read it from `~/.config/spyglass/config.json`. See [Authentication](/docs/authentication).

## Errors

Every error has this shape:

```json
{"error": {"code": "over_max_cost", "message": "This job can cost $0.50, above the authorized maximum."}}
```

Some errors add optional fields next to `code` and `message`; clients that only read those two keep working:

- `error.retry_after_seconds` on `429 rate_limited`: seconds to wait before retrying. The same value is in the `Retry-After` header, alongside `RateLimit-Limit`, `RateLimit-Remaining` and `RateLimit-Reset` (seconds until the one-minute window resets). Wait the full delay instead of retrying in a loop.
- `error.reason` (and `error.reasons`, when several apply) on `429 limit_reached`: which usage limit refused the job — `active_jobs`, `discovery_quota`, `daily_cap`, `monthly_cap` or `service_budget`. For `active_jobs`, wait for a job to finish or cancel one; the caps are rolling windows with no single reset time, so this response carries no `Retry-After`.

See [Limits and errors](/docs/limits-and-errors) for the codes and the full retry guidance.

## Try it

:::tabs
::tab[curl]
```bash
curl -s "$SPYGLASS_API/v1/balance" \
  -H "authorization: Bearer $SPYGLASS_TOKEN"
```
::tab[CLI]
```bash
spyglass balance
```
:::

## Endpoints

### Account

| Method and path | Does |
|---|---|
| `GET /` | Service name, API version and documentation links. No authentication. |
| `POST /v1/auth/invite` | Body `{"invite": "..."}`. Returns a token, the account `user_id`, its account email (`null` only on legacy accounts created without one) and its exact balance (`balance_micro`/`balance_usd`). Each email identifies one account; a new invite for the same email adds the grant to that account and replaces its link. |
| `POST /v1/auth/device` | Starts a browser login. Returns `device_code`, `user_code` and `verification_url`. |
| `POST /v1/auth/token` | Body `{"device_code": "..."}`. Returns a token once the login is confirmed. |
| `POST /v1/auth/logout` | Revokes the current token. |
| `GET /v1/me` | The account `user_id` and its email (`null` only on legacy accounts created without one). |
| `GET /v1/balance` | The balance, its unit and recent ledger entries. |

### Estimates

| Method and path | Does |
|---|---|
| `POST /v1/estimates` | Body: `files`, `objects`, `format`, `frames`, and optionally `interval` and `dedup`. Agent-guided annotate sends `discovery_id` instead of `files`, reusing that discovery's stored inputs. Returns `max_cost_micro`, `max_cost_usd`, `balance_micro`, `balance_usd`, `affordable` and a `budget` object (upfront amount, conditional refund and its condition, final cost, temporarily required balance); a `discovery_id` estimate also echoes `discovery_id` and `discovery_included`. Uploads nothing. |

Example body:

```json
{"files": [{"name": "video.mp4", "size": 52428800}], "objects": ["hand"], "format": "coco", "frames": 200}
```

Each entry in `objects` is a class name, or `{"class": "pcb", "prompt": "green board with electronic components and copper traces"}`: one optional detection prompt per class (at most 200 characters and 30 model tokens — the text encoder truncates beyond that, so longer prompts are rejected before inference), chosen by the caller. Effective prompts must be distinct across classes. The class is what the dataset carries; the prompt is only what the model is asked to find, and it is recorded in the manifest and report. Omitting `prompt` uses the class name, exactly as a plain string does, at the same price.

Experimental Contrast: an annotate estimate/job may carry `experimental_contrast: {"class": "person"}` (person must be among `objects`; competitors are frozen to poster/statue/reflection/mannequin). It is off unless the operator enabled it — otherwise `400 experimental_disabled`, nothing charged — and has no separate published price: when enabled the job settles at the ordinary annotate price within `max_cost_micro`, which the estimate declares (`experimental_contrast.extra_cost_micro: 0`). Signals land in the dataset's `report.json`/`manifest.json`; annotations are unchanged and never auto-excluded, and a negative margin is an investigation flag, not a confirmed error.

### Jobs

| Method and path | Does |
|---|---|
| `POST /v1/jobs` | Creates a job. Same body as an estimate (including `discovery_id` with no `files` for agent-guided annotate), plus `max_cost_micro` (integer microdollars; 1 USD = 1,000,000). Send an `idempotency-key` header; keys match exactly. Retry-sequence clients may add `x-spyglass-resume-sequence: 1` (see [Integration guides](/docs/integration-guides#idempotency-keys)). |
| `GET /v1/jobs` | The 20 most recent jobs. With `?active=1`, the jobs that are still active. With `?request_key=`, the job for that idempotency key, or `null`. |
| `GET /v1/jobs/:id` | The state of a job, its report and its error. A discover job also carries `discovery_id`, `candidates`, `suggested`, `experimental_suggestion`, compact `evidence` (transformed span forms, dropped spans with reasons, parsed phrases without spans, verifier rejections; caps declared in `evidence.truncation`), `reusable`, `reusable_unavailable_reason`, `linked_annotate_job_id`, `expires_at` and `max_classes`. The job list omits `evidence`. |
| `GET /v1/discoveries/:job_id` | Re-reads a discovery by its `discovery_id`: the same job view, for recovering candidates after a lost discover response. `404` when the id is not your discover job or its inputs were purged. |
| `GET /v1/jobs/:id/evidence` | The full discovery evidence block verbatim: raw caption answers, every parsed phrase and span per frame, relations and verifier rejections. Owner-only (another account's job is `404`), `cache-control: no-store`; `410` 24 hours after the discovery ends even if linked inputs are retained, `404` when no evidence is stored. A periodic sweep removes the stored block. Free. The CLI form is `spyglass evidence <job>`. |
| `PUT /v1/jobs/:id/files/:name` | Uploads a file. The body is the raw file. |
| `POST /v1/jobs/:id/start` | Starts a job after all its files are uploaded. |
| `POST /v1/jobs/:id/cancel` | Cancels a job. |
| `DELETE /v1/jobs/:id` | Deletes the files of a finished job now. |
| `GET /v1/jobs/:id/result` | Lists the files of the dataset. |
| `GET /v1/jobs/:id/result/:path` | Downloads one file of the dataset. |

### Large files

A file over 50 MB is uploaded in parts:

1. `POST /v1/jobs/:id/files/:name` with `{}`. Returns `upload_id`, `part_size` and `parts`.
2. `PUT /v1/jobs/:id/files/:name?upload_id=<id>&part=<n>` for each part. Each response returns a `part` number and an `etag`.
3. `POST /v1/jobs/:id/files/:name?upload_id=<id>` with `{"parts": [...]}`, using the responses from step 2.

Part size is 50 MB. See [Integration guides](/docs/integration-guides) for a full example.
