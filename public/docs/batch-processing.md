# Batch processing

One job can take many inputs: a folder of images, a folder of videos, or direct links. Each account can have 4 active jobs.

## Inputs

A job takes one of these:

- One image or one video.
- A folder. Spyglass reads the media files in that folder. It does not read subfolders or hidden files.
- A direct link to a media file, such as `https://example.com/clip.mp4`. Your machine downloads the file, then uploads it. The link must point at the file itself, not at a web page.

```bash
spyglass annotate ./footage --objects "hand" --max-credits 500
spyglass annotate "https://example.com/clip.mp4" --objects "hand" --max-credits 200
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
job_4f1c9a  completed  187 credits
job_9b03e2  processing  200 credits
```

Use `status`, `download` and `cancel` with a job ID:

```bash
spyglass status job_9b03e2
spyglass download job_4f1c9a --output ./dataset-again
spyglass cancel job_9b03e2
```

`cancel` is free while the job is uploading. Cancelling after the job is queued is charged. A job that fails costs nothing.

## Run without waiting

`--no-wait` returns the job ID at once. Check it later:

```bash
spyglass annotate ./footage --objects "hand" --max-credits 500 --no-wait
spyglass status job_9b03e2
spyglass download job_9b03e2 --output ./dataset
```

## Results are kept for 24 hours

Results are deleted 24 hours after the job completes. After that, `download` fails with `expired`. Download the dataset within that time.

## Stopped jobs

The server marks a job `failed` when it stays queued for more than 4 hours, makes no upload progress for 45 minutes, or is processing with no progress for 75 minutes. The job gets with the message `Timed out. Nothing was charged.`
