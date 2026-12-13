# Spyglass documentation

## Install and sign in

Node.js 20 or newer. You need an invite link.

```
npm install -g @spyglass-ai/cli
spyglass join "<your invite link>"
spyglass credits
```

Coming from the old tarball install? Run `npm uninstall -g @spyglass/cli` first, or npm refuses to replace the `spyglass` executable (EEXIST). Your sign-in is kept.

In CI, set `SPYGLASS_TOKEN` and `SPYGLASS_API=https://spyglass-api.reforma-ai-lucas-coimbra.workers.dev`.

## Commands

| Command | Does |
|---|---|
| `join <link>` | Signs this machine in with an invite link |
| `whoami`, `logout` | Show or revoke the sign in |
| `credits` | Balance and recent ledger entries |
| `limits` | Balance and active jobs in one call |
| `doctor` | Version, API reachability and login check |
| `estimate <input> --objects a,b` | Most credits a job could use. Uploads nothing |
| `annotate <input> --objects a,b --max-credits N` | Uploads, processes, downloads |
| `discover <input> --max-credits N` | Names the objects in the input, without labeling (10 credits per sampled frame, at most 20 frames) |
| `annotate <input> --objects auto --max-credits N` | Discovers the objects first, then labels the top ones; N covers both |
| `jobs`, `status <job>` | List or check jobs |
| `download <job> --output DIR` | Fetches a finished dataset |
| `cancel <job>` | Free while uploading; charged once queued |

`<input>` is an image, a video, a directory (not its subdirectories) or a direct link to a media file.
Web pages such as YouTube are not supported.

Options for `estimate` and `annotate`: `--format coco|yolo|yolo-seg` (default coco), `--frames N` (most images
from videos, default 100), `--interval SECONDS`, `--dedup DIFFERENCE`. With `--objects auto`, `--discover-frames N`
(default 20) sets how many frames discovery captions, at 10 credits each; `estimate --objects auto` shows the
discovery maximum, the annotation maximum and the total. `discover` takes `--frames N` (1-20, default 20) and
`--no-wait`, and returns concepts with categories, how many sampled frames saw each, and `verified`
(true: checked against a frame and present; null: not checked). Ambiguous concepts are verified visually
before they are returned; verified-absent ones are dropped. An interval too short for
`--frames` is widened so the whole video is covered. A video never yields more
images than it has frames. `annotate` also takes `--output DIR`
(default `./dataset`, must be empty) and `--no-wait`.

Output is JSON automatically when stdout is not a terminal (agents and scripts never get human text); `--json` forces it, `--no-json` forces text. Results are one JSON object on stdout; progress is JSON Lines on stderr. Errors carry `code`, `message`, `hint` and the `next` command to run.
Exit codes: 0 ok, 1 failed, 2 bad usage, 3 not signed in, 4 over budget or no credits, 5 still running.
Running the same `annotate` or `discover` again resumes the same job instead of paying twice.

## Limits

- Images: .jpg .jpeg .png .webp .bmp, up to 50 MB and 8192 px per side.
- Videos: .mp4 .mov .mkv .webm .avi, up to 2 hours.
- Per job: 200 files, 2 GB, 2,000 images, 10 objects to find. Four active jobs per account.

## Output

`images/`, then `annotations.json` (COCO) or `labels/` and `data.yaml` (YOLO), plus `manifest.json`
(source file, timestamp, model, checkpoint, settings) and `report.json` (counts, images without detections,
failures, limitations). YOLO segmentation keeps only the largest outline of each instance. No detection does
not prove an object is absent. `data.yaml` uses the same images for train and val: split by source first.

## Privacy

Files are uploaded to private storage (Cloudflare R2) and processed on Modal GPUs. Inputs are deleted after
processing. Finished job metadata and result files are removed after about 24 hours; the credit ledger is retained
for billing history. Customer data is not used to train models.
Do not upload patient information or other data you are not allowed to share. Spyglass claims no compliance
certification.

## HTTP API

Base: `https://spyglass-api.reforma-ai-lucas-coimbra.workers.dev`. Send `Authorization: Bearer <token>`. Errors are `{"error":{"code","message"}}`.

| Method and path | Does |
|---|---|
| `POST /v1/auth/invite` `{invite}` | Exchanges an invite code for a token |
| `GET /v1/me`, `GET /v1/credits` | Account and balance |
| `POST /v1/estimates` | `{files:[{name,size}], objects:[], format, frames}`; discovery: `{kind:"discover", files, frames}` (frames 1-20, 10 credits each) |
| `POST /v1/jobs` | Same plus `max_credits`; needs an `Idempotency-Key` header |
| `PUT /v1/jobs/:id/files/:name` | Upload. Over 50 MB: `POST` it for an `upload_id`, `PUT` each part with `?upload_id=&part=`, then `POST ?upload_id=` with `{parts}` |
| `POST /v1/jobs/:id/start`, `.../cancel` | Start or cancel |
| `GET /v1/jobs`, `GET /v1/jobs/:id` | State: uploading, queued, processing, completed, failed, cancelled |
| `GET /v1/jobs/:id/result`, `.../result/:path` | List and fetch the dataset |
| `DELETE /v1/jobs/:id` | Delete its files now |
