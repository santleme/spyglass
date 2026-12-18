# CLI reference

The `spyglass` command runs jobs on spyglass servers. It reads your files, uploads them, and downloads the dataset.

```bash
spyglass <command> [options]
```

## Global options

| Option | Effect |
|---|---|
| `--api <url>` | The API address. Overrides `SPYGLASS_API` and the saved address. |
| `--json` | Print JSON. This is automatic when stdout is not a terminal. Results and errors are one JSON object on stdout; progress is JSON Lines on stderr. |
| `--no-json` | Print human text, even when the output is piped. |
| `--progress <mode>` | How progress is shown on stderr: `auto` (default), `full`, `compact`, `plain`, `json` or `none`. `SPYGLASS_PROGRESS` sets the same. See [Progress display](#progress-display). |
| `--version` | Print the version. |
| `--help` | Print the help for a command. |

`limits`, `doctor`, `--no-json` and automatic JSON need CLI 0.2.1 or newer. Check with `spyglass --version`.

## Account

| Command | Does |
|---|---|
| `join <link>` | Signs this machine in with an invite link and prints the account's exact balance. |
| `login` | Signs in through the browser. Prints a URL and a code. |
| `whoami` | Prints the account email, or its `user_id` on legacy accounts without one. |
| `balance` | Prints the dollar balance and the recent ledger entries. |
| `logout` | Revokes the token and deletes the saved config. |
| `limits` | Prints the balance and the active jobs. |
| `doctor` | Checks the version, the API and the login. |

## Jobs

| Command | Does |
|---|---|
| `estimate <input>` | Prints the most dollars a job can cost. Uploads nothing. |
| `annotate <input>` | Uploads, runs the job, and downloads the dataset. |
| `discover <input>` | Names the objects in sampled frames, without labeling. Flat $0.25, included by default (refunded by a linked annotate). |
| `jobs` | Lists the 20 most recent jobs. |
| `status <job>` | Prints the state of a job. A discover job also carries `candidates`, `suggested` and compact `evidence`. |
| `evidence <job>` | Prints the full evidence recorded for a discovery job (raw caption answers, every parsed phrase and span). Free, owner-only, inaccessible 24 hours after discovery ends. Pipe `--json` through `jq` instead of reading it whole. |
| `download <job>` | Waits for the job, up to 90 minutes (45 before CLI 0.2.1), then downloads the dataset. |
| `cancel <job>` | Cancels a job. Costs $0 in any state, except that cancelling an `--objects auto` run while uploading keeps the $0.25 discovery hold. |

## Options for `estimate` and `annotate`

| Option | Default | Meaning |
|---|---|---|
| `--objects <list>` | Required | Comma-separated object names, 1 to 10 distinct names, or `auto` to discover them. |
| `--prompt <class=prompt>` | None | Detection prompt for one named class, e.g. `--prompt "pcb=green board with electronic components"`; repeat per class. The class stays the dataset label; only what the model is asked to find changes. Same price. Not with `--objects auto`. |
| `--format <format>` | `coco` | `coco`, `yolo` or `yolo-seg`. |
| `--frames <n>` | `100` | The most images for a job that contains video, still images included. Maximum 2,000. |
| `--interval <seconds>` | None | Time between video frames. |
| `--dedup <difference>` | None | Drop near-identical video frames. Lower values drop fewer frames. |
| `--discover-frames <n>` | `20` | Only with `--objects auto`. Frames to sample for discovery, 1 to 20. Discovery is included. |
| `--discovery-id <job>` | None | Reuse a completed discovery's media instead of an input: no upload, `--objects` names the classes (not `auto`). |
| `--experimental-contrast <class>` | None | Experimental, off unless the server operator enabled it: Contrast investigation signals for `person` (poster/statue/reflection/mannequin margins in `report.json`/`manifest.json`; annotations unchanged, never auto-excluded). `person` must be in `--objects`; not with `--objects auto`. No separate published price; `estimate` declares the terms. |

## Options for `annotate` only

| Option | Default | Meaning |
|---|---|---|
| `--max-cost <dollars>` | Required | The job never costs more than this many dollars. |
| `--output <dir>` | `./dataset` | Where to write the dataset. The path itself cannot be a symlink. The folder must be empty, missing, or contain only `.DS_Store`, `Thumbs.db` or `desktop.ini`. |
| `--no-wait` | Off | Submit the job and return at once: the job ID in human mode, the full job object in JSON mode. With `--objects auto`, discovery still runs first, and the object also has `discovered_objects`. |

## Options for `download`

| Option | Default | Meaning |
|---|---|---|
| `--output <dir>` | `./dataset` | Where to write the dataset. The path itself cannot be a symlink. The folder must be empty, missing, or contain only `.DS_Store`, `Thumbs.db` or `desktop.ini`. |

## Discover

`discover` samples frames from the input and names the objects it finds. It labels nothing and makes no dataset. `annotate --objects auto` runs the same discovery before it labels.

```bash
spyglass discover ./video.mp4 --frames 10 --max-cost 0.25
```

| Option | Default | Meaning |
|---|---|---|
| `--frames <n>` | `20` | Frames to sample, 1 to 20. |
| `--max-cost <dollars>` | Required | The job never costs more than this many dollars. |
| `--standalone` | Off | Pay the flat $0.25 with no refund when annotating from this discovery. |
| `--no-wait` | Off | Submit the job and return at once: the job ID in human mode, the full job object in JSON mode, without the concepts. |

Discovery is a flat $0.25 per execution when it finds objects, whatever the number of sampled frames, $0 when it finds nothing, and included by default: `annotate --discovery-id <discovery_id> --objects "bus,car"` within 24 hours reuses the uploaded media and refunds the fee when the annotation completes. `--standalone` opts out of the refund; an abandoned discovery still pays the fee. One discovery backs one live or completed annotate job.

With waiting, the output is the job with more fields: `cost_used_micro`, `cost_used_usd`, `concepts` (the names found), `discovery_id`, structured `candidates` (each concept plus `aliases` and advisory `warnings`), `suggested` and `experimental_suggestion` (top-10 name lists; a warnings-first heuristic inspired by an offline sanity ranking, not an exact reproduction, and it does not replace `suggested`), compact `evidence` (transformed span forms per concept, dropped spans with structured reasons, capped parsed phrases without spans, verifier rejections and declared truncation — evidence for the caller's taxonomy decision, never applied to `suggested` or `--objects auto`; the full record is `spyglass evidence <job>`), `max_classes`, `reusable` with `reusable_unavailable_reason` and `linked_annotate_job_id`, and `expires_at` (authorisation to start an annotate ends 24 hours after creation; an annotate started in time keeps the inputs until it finishes plus retention). Estimates carry a `budget` object separating final cost, upfront amount, temporarily required balance and conditional refund. `concepts` is ranked by `frames_seen`, highest first. Each concept has:

- `name`: the object name.
- `categories`: how many times each category label was given to the name, such as `{"animal": 3}`. It can be empty.
- `frames_seen`: the number of sampled frames where the name was found.
- `example_phrases`: up to three words or phrases from the frame captions that gave the name.
- `frame_indices`: the 0-based positions of the sampled frames where the name was found.
- `verified`: `true` when the name was checked against the frame and found, or `null` when it was not checked or the check was inconclusive. Only ambiguous names are checked, such as a name with two categories. A name is removed only when every frame it was found in was checked, and none of them showed it.

Cost errors:

- `over_max_cost` (exit 4): the job can cost more than `--max-cost`. Nothing is reserved or charged.
- `insufficient_balance` (exit 4): the balance is below what the job can cost. Nothing is charged.
- `limit_reached` (exit 1): a daily or monthly service budget is used up, or 4 jobs are already active. Nothing is charged.
- `bad_frames` (exit 2): `--frames` is above 20. Zero or a value that is not a whole number gives `usage` (exit 2).

## JSON output

With `--json`, or when stdout is not a terminal, each command prints one JSON object. The values in these examples are examples, to show the field names and types. They are not real results.

### Estimate

`estimate` prints the answer from the API. Money fields come in microdollars (`*_micro`, 1,000,000 per dollar) and in dollars (`*_usd`). Without `--objects auto`:

```json
{
  "max_cost_micro": 166667,
  "max_cost_usd": 0.166667,
  "balance_micro": 20000000,
  "balance_usd": 20,
  "affordable": true,
  "breakdown": { "video_frames": 100, "images": 0, "sampled_frames": 0, "discovery_micro": 0 },
  "config": {
    "kind": "annotate",
    "objects": ["hand", "screwdriver"],
    "format": "yolo",
    "frames": 100,
    "dedup": null,
    "interval": null,
    "images": 0
  }
}
```

`max_cost_micro` is the most the job can cost, and `affordable` is true when the balance covers it. `config` is the job the API would create. The answer also has `pricing`, the price table, left out here.

With `--objects auto`, the estimate covers both steps:

```json
{
  "discover_max_cost_micro": 250000,
  "annotate_max_cost_micro": 166667,
  "max_cost_micro": 416667,
  "max_cost_usd": 0.416667,
  "net_max_cost_micro": 166667,
  "net_max_cost_usd": 0.166667,
  "balance_micro": 20000000,
  "balance_usd": 20,
  "affordable": true,
  "breakdown": { "video_frames": 100, "images": 0, "sampled_frames": 0, "discovery_micro": 0 }
}
```

`max_cost_micro` is the amount to authorize with `--max-cost`: the annotation plus the discovery hold. The hold is refunded when the annotation completes, fails, times out, or is cancelled after queueing, so `net_max_cost_micro` is then the most the run costs; cancelling while still uploading does not refund it, because discovery was already delivered.

### Annotate

`annotate` waits for the job, downloads the dataset, and prints the job with these fields added: `output` (the absolute path of the dataset folder), `cost_used_micro` and `cost_used_usd` (what the annotation job cost), `elapsed_seconds` (whole seconds for the command) and `timings` (measured stage seconds: the job's server timings merged with this command's `client_upload_seconds`, `client_download_seconds` and `wall_seconds`; stages may overlap and must not be summed, unmeasured stages are `null` with the reason in `timings.unavailable`). With `--objects auto` it also has `discovered_objects`, the names that were labeled, and `discovery_timings`, the discovery job's own timings kept separate from the annotate job's. The discovery hold is not in these fields; it appears in the `discovered` event below. `discover` prints the same merged `timings`, with `client_download_seconds` null (`not_applicable`).

The job fields are `id`, `state`, `unit`, `reserved_micro`, `used_micro`, `reserved_usd`, `used_usd`, `error`, `config`, `report`, `timings`, `created_at` and `updated_at`. `timings` is present in every state: stages that have not happened yet are `null` with the reason in `timings.unavailable`. The times are Unix seconds. `report` is the report.json object described in [Dataset generation](/docs/dataset-generation). With `--no-wait` in JSON mode, the job is printed when it is created, with `used_micro`, `used_usd` and `report` still null.

Example values for `spyglass annotate ./clip.mp4 --objects auto --discover-frames 5 --frames 3 --max-cost 1.00`:

```json
{
  "id": "job_4f1c9a2b7d3e4f5a8b9c0d1e2f3a4b5c",
  "state": "completed",
  "unit": "micro_usd",
  "reserved_micro": 5000,
  "used_micro": 5000,
  "reserved_usd": 0.005,
  "used_usd": 0.005,
  "error": null,
  "config": {
    "kind": "annotate",
    "objects": ["hand", "screwdriver"],
    "format": "yolo",
    "frames": 3,
    "dedup": null,
    "interval": null,
    "images": 0
  },
  "report": {
    "split": {
      "status": "unsplit",
      "evaluation_ready": false,
      "recommended_strategy": "group_by_source",
      "group_key": "source_index",
      "source_count": 1,
      "sources": [{ "source_index": 0, "source": "clip.mp4", "images": 3 }]
    },
    "produced": { "video_frames": 3, "images": 0 },
    "images": 3,
    "objects": 5,
    "objects_per_class": {
      "hand": 4,
      "screwdriver": 1
    },
    "images_without_detections": [],
    "failures": [],
    "near_duplicates_removed": 0,
    "seconds_total": 38.6,
    "seconds_inference": 21.9,
    "device": "cuda",
    "limitations": [
      "Annotations come from a model and were not reviewed by a person.",
      "No detection does not prove an object is absent.",
      "Each frame is annotated on its own; objects are not tracked across frames.",
      "data.yaml uses the same images for train and val; split by source before evaluating."
    ]
  },
  "created_at": 1765720000,
  "updated_at": 1765720041,
  "output": "/home/user/dataset",
  "cost_used_micro": 5000,
  "cost_used_usd": 0.005,
  "elapsed_seconds": 75,
  "discovered_objects": ["hand", "screwdriver"]
}
```

### Progress events

Progress goes to stderr. When stdout is not a terminal, or with `--json`, each event is one JSON object on its own line (JSON Lines), with `event` first and then the fields listed here. In a terminal it is drawn or written as text: see [Progress display](#progress-display).

- `job.progress`: the server reported new frame counts, or the job state changed. Fields: `job_id`, `status` (the job state), `stage` (`extracting`, `labeling`, `discovering` or `exporting`), `frames_processed` (including failed frames), `frames_total` (null until known), `frames_labeled`, `frames_failed`, `progress` (0 to 1, or null without a total) and `elapsed_seconds` (since the command started).
- `job.reconnecting`: a read failed with a network or server error and is tried again on the same job, up to five times. Fields: `job_id` and `attempt`.

- `login`: `spyglass login` is waiting for approval. Fields: `verification_url` (open it in a browser) and `user_code` (the code to check there).
- `job_reserved`: the job is created and its cost is reserved. Fields: `job`, `max_cost_micro` and `max_cost_usd` (the amount reserved).
- `upload_part`: one part of a file larger than 50 MiB is uploaded. Fields: `file`, `part` (counting from 1) and `parts` (the total).
- `uploaded`: a file is uploaded. Fields: `files` (done so far) and `total` (files in the job).
- `job_state`: the job state changed while waiting. Fields: `job` and `state`.
- `download`: the dataset download reached a multiple of 50 files, or the last file. Fields: `files` (done so far) and `total`.
- `output_backup_retained`: the dataset was published but the original output folder could not be cleaned up. `path` names the retained original. If publishing fails and a concurrent path prevents restoration, the error gives its recovery location instead.
- `output_staging_retained`: a failed download could not remove its temporary files. `path` names the directory to remove after reviewing it.
- `discovered`: `annotate --objects auto` finished discovery. Fields: `job` (the discovery job), `objects` (the names to label) and `cost_used_micro` (the discovery hold, refunded unless the annotation is cancelled while still uploading).
- `downloading`: a direct media link is fetched to this machine before the upload. Fields: `file` (the file name).
- `results_expired`: the results of an earlier job with the same settings were deleted, so a new job starts and is charged again. Fields: `job` (the expired job).
- `rate_limited`: the API answered 429 to a read request, and the CLI waits and retries, up to three times. Fields: `wait_seconds`, the wait the API asked for in its `Retry-After` header, clamped to 1–60 seconds (30 when the header is missing or unusable).

Example values, one event per line:

```json
{"event":"login","verification_url":"https://api.example.com/activate?code=KQNT7H3W","user_code":"KQNT7H3W"}
{"event":"job_reserved","job":"job_4f1c9a2b7d3e4f5a8b9c0d1e2f3a4b5c","max_cost_micro":166667,"max_cost_usd":0.166667}
{"event":"upload_part","file":"clip.mp4","part":1,"parts":2}
{"event":"uploaded","files":1,"total":1}
{"event":"job_state","job":"job_4f1c9a2b7d3e4f5a8b9c0d1e2f3a4b5c","state":"processing"}
{"event":"job.progress","job_id":"job_4f1c9a2b7d3e4f5a8b9c0d1e2f3a4b5c","status":"processing","stage":"labeling","frames_processed":30,"frames_total":50,"frames_labeled":29,"frames_failed":1,"progress":0.6,"elapsed_seconds":24}
{"event":"download","files":50,"total":412}
{"event":"discovered","job":"job_9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d","objects":["hand","screwdriver"],"cost_used_micro":250000}
{"event":"downloading","file":"clip.mp4"}
{"event":"results_expired","job":"job_4f1c9a2b7d3e4f5a8b9c0d1e2f3a4b5c"}
{"event":"rate_limited","wait_seconds":12}
```

### Progress display

| Mode | What it shows |
|---|---|
| `full` | Tetris pieces falling into a bar that fills with the frames the server reports as processed, and a checklist of the steps. |
| `compact` | One line: the stage, a bar, the count and the percentage. |
| `plain` | ASCII lines prefixed `[spyglass]`: one per new step, per 10% of progress, or per minute without news. |
| `json` | The events above, one JSON object per line. |
| `none` | Nothing, except the login code and the notice that a new job will be charged. |

`auto` picks `json` when stdout is not a terminal or with `--json`. Otherwise it picks `plain` when stderr is not a terminal, under CI, with `TERM=dumb`, without Unicode, under 24 columns, or in a coding agent's shell (some give a command a terminal that nobody watches). It picks `compact` with `NO_COLOR`, without color, under 40 columns or under 14 rows, and `full` in every other case. `full` and `compact` fall back to `plain` when stderr is not a terminal.

**Ctrl+C does not cancel a job.** It only stops the command that is waiting: the job keeps running on the server and is charged for the results it delivers. Run the same command again to resume it, or use `spyglass download <job>`. To stop the job, run `spyglass cancel <job>`, which charges nothing. The CLI says this on stderr when interrupted (the `interrupted` event, with `job` and `cancelled: false`).

A server that reports no frame counts still works: the bar stays empty, with no percentage, until the job completes.

## JSON errors

An error prints one JSON object on stdout, and the process exits with the code in the table below. `error` has `code` and `message`, plus `hint` and `next` when the CLI has them; a key with no value is left out. `job` is at the top level and appears only when a job is involved. A bad command line has the code `usage` and the hint `Run spyglass --help for usage.`, and exits with 2.

Example values, a request over `--max-cost`:

```json
{
  "error": {
    "code": "over_max_cost",
    "message": "This job can cost $0.34, above the authorized maximum.",
    "hint": "The job would exceed --max-cost. Re-estimate, then raise the cap only with the user's approval.",
    "next": "spyglass estimate <input> --objects <list>"
  }
}
```

Example values, a job still running after the 90-minute wait (exit 5):

```json
{
  "error": {
    "code": "still_running",
    "message": "Still running remotely; local wait timed out after 90 minute(s), the job was not cancelled and nothing was charged twice. Resume: re-run the same annotate command (same --max-cost and --output) to resume this annotation, or download it when done. Check it any time: spyglass status job_4f1c9a2b7d3e4f5a8b9c0d1e2f3a4b5c",
    "hint": "The job is still running; do not start a duplicate. Re-run the same command to resume it.",
    "next": "spyglass status <job>"
  },
  "job": "job_4f1c9a2b7d3e4f5a8b9c0d1e2f3a4b5c"
}
```

## Exit codes

| Code | Meaning |
|---|---|
| `0` | Success. |
| `1` | The job or the request failed. With `annotate`, some inputs failed; see `report.json`. |
| `2` | Bad usage: a missing option, an invalid value, a request the API rejects as invalid, or a folder that is not empty. |
| `3` | Not signed in, or the login expired. |
| `4` | Over budget, or balance too low. |
| `5` | The job is still running. Check it later with `status`. |

## Examples

```bash
spyglass estimate ./clips --objects "person" --frames 200 --json
spyglass annotate ./clips --objects "person" --frames 200 --max-cost 0.50 --format yolo
spyglass discover ./clips --frames 5 --max-cost 0.25
spyglass jobs
spyglass download job_4f1c9a --output ./dataset-copy
```

See [Authentication](/docs/authentication), [Dataset generation](/docs/dataset-generation) and [Limits and errors](/docs/limits-and-errors).
