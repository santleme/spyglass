# API reference

The HTTP API runs the same jobs as the CLI. Use it when you call Spyglass from code. The CLI is a client of this API.

## Base URL and authentication

```text
https://spyglass-api.reforma-ai-lucas-coimbra.workers.dev
```

Send the token in the `Authorization` header:

```text
Authorization: Bearer <token>
```

Get a token with `spyglass join` or `spyglass login`, then read it from `~/.config/spyglass/config.json`. See [Authentication](/docs/authentication).

## Errors

Every error has this shape:

```json
{"error": {"code": "over_max_cost", "message": "This job can use 300 credits, above the authorized maximum."}}
```

See [Limits and errors](/docs/limits-and-errors) for the codes.

## Try it

:::tabs
::tab[curl]
```bash
curl -s "$SPYGLASS_API/v1/credits" \
  -H "authorization: Bearer $SPYGLASS_TOKEN"
```
::tab[CLI]
```bash
spyglass credits
```
:::

## Endpoints

### Account

| Method and path | Does |
|---|---|
| `POST /v1/auth/invite` | Body `{"invite": "..."}`. Returns a token and the account email. |
| `POST /v1/auth/device` | Starts a browser login. Returns `device_code`, `user_code` and `verification_url`. |
| `POST /v1/auth/token` | Body `{"device_code": "..."}`. Returns a token once the login is confirmed. |
| `POST /v1/auth/logout` | Revokes the current token. |
| `GET /v1/me` | The account email. |
| `GET /v1/credits` | The balance, its unit and recent ledger entries. |

### Estimates

| Method and path | Does |
|---|---|
| `POST /v1/estimates` | Body: `files`, `objects`, `format`, `frames`, and optionally `interval` and `dedup`. Returns `max_credits`, `balance` and `affordable`. Uploads nothing. |

Example body:

```json
{"files": [{"name": "video.mp4", "size": 52428800}], "objects": ["hand"], "format": "coco", "frames": 200}
```

### Jobs

| Method and path | Does |
|---|---|
| `POST /v1/jobs` | Creates a job. Same body as an estimate, plus `max_credits`. Send an `idempotency-key` header. |
| `GET /v1/jobs` | The 20 most recent jobs. With `?active=1`, the jobs that are still active. |
| `GET /v1/jobs/:id` | The state of a job, its report and its error. |
| `PUT /v1/jobs/:id/files/:name` | Uploads a file. The body is the raw file. |
| `POST /v1/jobs/:id/start` | Starts a job after all its files are uploaded. |
| `POST /v1/jobs/:id/cancel` | Cancels a job. |
| `DELETE /v1/jobs/:id` | Deletes the files of a finished job now. |
| `GET /v1/jobs/:id/result` | Lists the files of the dataset. |
| `GET /v1/jobs/:id/result/:path` | Downloads one file of the dataset. |

### Large files

A file over 50 MB is uploaded in parts:

1. `POST /v1/jobs/:id/files/:name` with `{}`. Returns `upload_id` and `parts`.
2. `PUT /v1/jobs/:id/files/:name?upload_id=<id>&part=<n>` for each part. Each response returns a `part` number and an `etag`.
3. `POST /v1/jobs/:id/files/:name?upload_id=<id>` with `{"parts": [...]}`, using the responses from step 2.

Part size is 50 MB. See [Integration guides](/docs/integration-guides) for a full example.
