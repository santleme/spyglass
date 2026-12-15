# Batch processing

One job can take many inputs: a folder of images, a folder of videos, or direct links. Each account can have 4 active jobs.

## Inputs

A job takes one of these:

- One image or one video.
- A folder. spyglass reads the media files in that folder. It does not read subfolders or hidden files.
- A direct link to a media file, such as `https://example.com/clip.mp4`. Your machine downloads the file, then uploads it. The link must point at the file itself, not at a web page. Links and redirects must resolve to public hosts; local/private network addresses and HTTPS-to-HTTP redirects are rejected.

```bash
spyglass annotate ./footage --objects "hand" --max-cost 1.00
spyglass annotate "https://example.com/clip.mp4" --objects "hand" --max-cost 0.50
```

## Limits per job

- 200 files.
- 2 GB in total.
- Files over 50 MB are uploaded in parts. The CLI does this for you.

See [Limits and errors](/docs/limits-and-errors) for the full list.

## Jobs from the CLI

```bash
spyglass jobs
```

```text
job_4f1c9a  completed  $0.31
job_9b03e2  processing  up to $0.34
```

Use `status`, `download` and `cancel` with a job ID:

```bash
spyglass status job_9b03e2
spyglass download job_4f1c9a --output ./dataset-again
spyglass cancel job_9b03e2
```

`cancel` costs $0 in any state — uploading, queued or processing — and the job's own reservation is released in full. A job that fails also costs nothing. One exception: cancelling an `annotate --objects auto` run while it is still uploading does not refund the $0.25 discovery hold (discovery was already delivered), so that run costs $0.25. See [Pricing](/docs/pricing).

## Run without waiting

`--no-wait` submits the job and returns at once: the job ID in human mode, the full job object in JSON mode. Check it later:

```bash
spyglass annotate ./footage --objects "hand" --max-cost 1.00 --no-wait
spyglass status job_9b03e2
spyglass download job_9b03e2 --output ./dataset
```

## Results are kept for 24 hours

Finished job metadata and result files are removed after about 24 hours; the billing ledger is retained for billing history. After that, `download` fails with `expired`. Download the dataset within that time.

## Stopped jobs

The server marks a job `failed` when it stays queued for more than 30 minutes (discover) or 75 minutes (annotate), makes no upload progress for 45 minutes, or is processing with no progress for 75 minutes. The job gets with the message `Timed out. Nothing was charged.`
