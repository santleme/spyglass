# Integration guides

Run a complete job from code. The steps are the same as the CLI: create the job, upload the files, start it, wait for it, then download the dataset.

## The full flow

:::tabs
::tab[curl]
```bash
# 1. Create the job. Use a unique key per run.
JOB=$(curl -s -X POST "$SPYGLASS_API/v1/jobs" \
  -H "authorization: Bearer $SPYGLASS_TOKEN" \
  -H "content-type: application/json" \
  -H "idempotency-key: run-2026-12-13-001" \
  -d '{"files":[{"name":"video.mp4","size":'"$(stat -c%s video.mp4)"'}],"objects":["hand"],"format":"yolo","frames":200,"max_credits":200}' \
  | node -p "JSON.parse(require('fs').readFileSync(0)).id")

# 2. Upload the file (single request, 50 MB or less).
curl -s -X PUT "$SPYGLASS_API/v1/jobs/$JOB/files/video.mp4" \
  -H "authorization: Bearer $SPYGLASS_TOKEN" \
  --data-binary @video.mp4

# 3. Start the job.
curl -s -X POST "$SPYGLASS_API/v1/jobs/$JOB/start" \
  -H "authorization: Bearer $SPYGLASS_TOKEN"

# 4. Check the state until it is "completed".
curl -s "$SPYGLASS_API/v1/jobs/$JOB" -H "authorization: Bearer $SPYGLASS_TOKEN"

# 5. List the dataset and download each file.
curl -s "$SPYGLASS_API/v1/jobs/$JOB/result" -H "authorization: Bearer $SPYGLASS_TOKEN"
curl -s "$SPYGLASS_API/v1/jobs/$JOB/result/report.json" -H "authorization: Bearer $SPYGLASS_TOKEN" -o report.json
```
::tab[CLI]
```bash
spyglass annotate ./video.mp4 --objects "hand" --frames 200 --format yolo --max-credits 200 --output ./dataset
```
:::

The CLI also waits for the job, retries rate-limited reads, and checks every downloaded path. Use the CLI unless you need to run the steps yourself.

## Large files

For a file over 50 MB, use the multipart steps in [API reference](/docs/api-reference#large-files). Upload each 50 MB part with `PUT`, then send the list of parts to the completion request.

## Wait for a job

A job moves through `uploading`, `queued`, `processing` and `completed`. Poll `GET /v1/jobs/:id` every few seconds. Stop when the state is `completed`, `failed` or `cancelled`.

A job can wait in the queue for a while.

## Download the result

Results are kept for 24 hours after the job completes. Download every file in `GET /v1/jobs/:id/result` before that time.

## Handle errors

Read the `error.code` field of every failed response. See [Limits and errors](/docs/limits-and-errors).
