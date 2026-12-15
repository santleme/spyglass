# Limits and errors

This page lists the limits of a job and the errors you can get back.

## Limits

| Limit | Value |
|---|---|
| Files per job | 200 |
| Total size per job | 2 GB |
| Size of one video | 2 GB, and 2 hours long |
| Size of one image | 50 MB, with no side longer than 8192 px |
| Images per job | 2,000 |
| Default images per job | 100 (`--frames`) |
| Object names per job | 1 to 10, distinct, at most 100 characters each |
| Active jobs per account | 4 |
| Upload with no progress | 45 minutes |
| Processing with no progress | 75 minutes |
| Result file downloads per minute | 5,000 |
| Requests per minute per account | 600 |
| Included discoveries per account | 10 per rolling 24 hours |
| Time a discover job may wait in the queue | 30 minutes |
| Time an annotate job may wait in the queue | 75 minutes |
| Results kept after completion | 24 hours |
| Size of one upload part | 50 MB |

Image formats: `.jpg`, `.jpeg`, `.png`, `.webp`, `.bmp`. Video formats: `.mp4`, `.mov`, `.mkv`, `.webm`, `.avi`.

## Error codes

The API returns the code in `error.code`. The CLI maps the HTTP status to an exit code.

| Code | HTTP | CLI exit | Meaning and fix |
|---|---|---|---|
| `not_authenticated` | 401 | 3 | No valid token. Run `spyglass join` or `spyglass login`. |
| `over_max_cost` | 402 | 4 | The job can use more than `--max-cost`. Raise the limit or use fewer frames. |
| `insufficient_balance` | 402 | 4 | The balance is lower than the job maximum. |
| `bad_files` | 400 | 2 | A file name or type is not allowed, or two files share a name. |
| `bad_format` | 400 | 2 | The format is not `coco`, `yolo` or `yolo-seg`. |
| `bad_invite` | 401 | 3 | The invite link is no longer valid. Ask for a new one. |
| `file_too_large` | 400 | 2 | One file is over the size limit. |
| `job_too_large` | 400 | 2 | The job is over 2 GB in total. |
| `bad_objects` | 400 | 2 | The object names are empty, duplicated or too long. |
| `bad_frames` | 400 | 2 | `--frames` is outside 1 to 2,000. |
| `limit_reached` | 429 | 1 | A usage limit refused the job. `error.reason` says which one (below). Nothing was charged. |
| `rate_limited` | 429 | 1 | Too many requests in one minute. Wait `Retry-After` seconds, then retry. The CLI retries reads up to 3 times. |
| `expired` | 400 | 2 | A browser login expired. Run `spyglass login` again. |
| `expired` | 410 | 1 | The results were deleted after 24 hours. |
| `not_ready` | 409 | 1 | The job has not completed. |
| `not_cancellable` | 409 | 1 | The job has already finished. |
| `not_found` | 404 | 1 | No job with that ID for this account. |

Calls made directly to the API can also return `bad_json`, `bad_path`, `missing_key`, `use_parts`, `size_mismatch`, `bad_parts`, `missing_upload`, `missing_upload_id` (400 or 409), `not_expected`, `still_running` (409), `upload_not_found` (404) and `internal` (500).

## Rate limits and retrying

Requests are counted in fixed one-minute windows. The limits are 600 requests per minute per account, 5,000 result file downloads per minute per account, and lower per-address limits on the login endpoints (10 per minute, 60 per minute for login polling).

When a limit is hit, the API answers `429` with code `rate_limited` and these headers:

| Header | Meaning |
|---|---|
| `Retry-After` | Seconds until the current one-minute window ends. Wait at least this long before retrying. |
| `RateLimit-Limit` | Requests allowed per minute for this scope. |
| `RateLimit-Remaining` | Requests left in this window (`0` on a `429`). |
| `RateLimit-Reset` | Seconds until the window resets, the same value as `Retry-After`. |

The error body repeats the wait as `error.retry_after_seconds`, for clients that do not read headers. These headers are sent on the `429` response; successful responses do not carry them. Do not retry in a tight loop: wait the full `Retry-After`, and if you are polling a job, keep polling `GET /v1/jobs/:id` at a modest interval instead of creating new jobs. A `429` never charges anything.

`limit_reached` is different: the job itself was refused by a usage limit, and `error.reason` names it. When several limits apply at once, `error.reasons` lists all of them and `error.reason` is the one that takes longest to clear.

| `error.reason` | Meaning and fix |
|---|---|
| `active_jobs` | 4 jobs are already active. Wait for one to finish, or cancel one with `POST /v1/jobs/:id/cancel`. |
| `discovery_quota` | The included-discovery quota for this account is used up: 10 included discoveries per rolling 24 hours, so capacity returns gradually. |
| `daily_cap` | The account's daily usage limit is used up. It is a rolling 24-hour window, so capacity returns gradually. |
| `monthly_cap` | The account's monthly usage limit is used up. It is a rolling 30-day window. |
| `service_budget` | The service-wide budget is used up for now. Try again later. |

There is no `Retry-After` on `limit_reached`: these are rolling windows and running jobs, so there is no single reset time to promise. Check `spyglass limits` or `GET /v1/jobs?active=1` before retrying, and do not resubmit in a loop.

## Job failures

A job that fails has `state: failed` and an `error` message. Two messages come from the server:

- `Timed out. Nothing was charged.` The job stopped making progress, or waited in the queue for more than 30 minutes (discover) or 75 minutes (annotate).
- A message from the processing step, for example when every frame failed.

## CLI-only errors

| Message | Exit | Fix |
|---|---|---|
| `No API address...` | 2 | Set `SPYGLASS_API` or pass `--api`. |
| `The API must use https.` | 2 | Use an `https` address. |
| `That is not an invite link.` | 2 | Paste the whole link, including the part after `#`. |
| `Cannot reach <address>.` | 1 | Check the connection and the API address. |
| A missing or invalid option (`usage` in JSON) | 2 | Run the command with `--help`. |
| `Output directory is not empty` | 2 | Choose a new `--output` folder. |
| `The link must point straight at an image or video file` | 2 | Use a direct link to the media file. |
| `Still running remotely; local wait timed out after … Resume: <exact command>` | 5 | Re-run the exact command after `Resume:`; for the discovery leg of `--objects auto` that is the same annotate command, never `download` on the discovery job. |

See [Troubleshooting](/docs/troubleshooting) for more.
