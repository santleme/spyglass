# Pricing

Spyglass uses credits. One credit is one image produced. Spyglass does not publish a price per credit yet: the service is in private beta and has no payments.

## How credits are used

- 1 credit = 1 image in the output dataset.
- A job reserves credits when it starts. The reservation is the most the job can use.
- `--max-credits` sets the limit. A job never uses more than that number.
- A job is never billed twice. Running the same `annotate` command again resumes the same job.

## Check before you spend

`estimate` uploads nothing and prints the most credits the job can use:

```bash
spyglass estimate ./video.mp4 --objects "hand" --frames 200
```

```text
Up to 200 credits. Balance: 500.
```

Then run `annotate` with a limit at or above that number:

```bash
spyglass annotate ./video.mp4 --objects "hand" --frames 200 --max-credits 200
```

## Check your balance

```bash
spyglass credits
```

```text
500 credits (1 credit = 1 image)
```

The output also lists recent ledger entries when you use `--json`.

## Cancel

A cancelled job costs nothing while it is uploading. Cancelling after the job is queued is charged. A job that fails costs nothing. See [Batch processing](/docs/batch-processing).
