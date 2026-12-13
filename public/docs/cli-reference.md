# CLI reference

The `spyglass` command runs jobs on Spyglass servers. It reads your files, uploads them, and downloads the dataset.

```bash
spyglass <command> [options]
```

## Global options

| Option | Effect |
|---|---|
| `--api <url>` | The API address. Overrides `SPYGLASS_API` and the saved address. |
| `--json` | Print JSON. This is automatic when stdout is not a terminal. Results and errors are one JSON object on stdout; progress is JSON Lines on stderr. |
| `--no-json` | Print human text, even when the output is piped. |
| `--version` | Print the version. |
| `--help` | Print the help for a command. |

`limits`, `doctor`, `--no-json` and automatic JSON need CLI 0.2.1 or newer. Check with `spyglass --version`.

## Account

| Command | Does |
|---|---|
| `join <link>` | Signs this machine in with an invite link. |
| `login` | Signs in through the browser. Prints a URL and a code. |
| `whoami` | Prints the account email. |
| `credits` | Prints the balance and the recent ledger entries. |
| `logout` | Revokes the token and deletes the saved config. |
| `limits` | Prints the balance and the active jobs. |
| `doctor` | Checks the version, the API and the login. |

## Jobs

| Command | Does |
|---|---|
| `estimate <input>` | Prints the most credits a job can use. Uploads nothing. |
| `annotate <input>` | Uploads, runs the job, and downloads the dataset. |
| `jobs` | Lists the 20 most recent jobs. |
| `status <job>` | Prints the state of a job. |
| `download <job>` | Waits for the job, up to 90 minutes (45 before CLI 0.2.1), then downloads the dataset. |
| `cancel <job>` | Cancels a job. Free while uploading. Charged once queued. |

## Options for `estimate` and `annotate`

| Option | Default | Meaning |
|---|---|---|
| `--objects <list>` | Required | Comma-separated object names. 1 to 10 distinct names. |
| `--format <format>` | `coco` | `coco`, `yolo` or `yolo-seg`. |
| `--frames <n>` | `100` | The most images for a job that contains video, still images included. Maximum 2,000. |
| `--interval <seconds>` | None | Time between video frames. |
| `--dedup <difference>` | None | Drop near-identical video frames. Lower values drop fewer frames. |

## Options for `annotate` only

| Option | Default | Meaning |
|---|---|---|
| `--max-credits <n>` | Required | The job never uses more than this. |
| `--output <dir>` | `./dataset` | Where to write the dataset. The folder must be empty or missing. |
| `--no-wait` | Off | Print the job ID and return at once. |

## Options for `download`

| Option | Default | Meaning |
|---|---|---|
| `--output <dir>` | `./dataset` | Where to write the dataset. The folder must be empty or missing. |

## JSON errors

An error carries `code`, `message`, and often a `hint` and the `next` command to run.

## Exit codes

| Code | Meaning |
|---|---|
| `0` | Success. |
| `1` | The job or the request failed. With `annotate`, some inputs failed; see `report.json`. |
| `2` | Bad usage: a missing option, an invalid value, a request the API rejects as invalid, or a folder that is not empty. |
| `3` | Not signed in, or the login expired. |
| `4` | Over budget, or not enough credits. |
| `5` | The job is still running. Check it later with `status`. |

## Examples

```bash
spyglass estimate ./clips --objects "person" --frames 200 --json
spyglass annotate ./clips --objects "person" --frames 200 --max-credits 200 --format yolo
spyglass jobs
spyglass download job_4f1c9a --output ./dataset-copy
```

See [Authentication](/docs/authentication), [Dataset generation](/docs/dataset-generation) and [Limits and errors](/docs/limits-and-errors).
