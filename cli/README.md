# spyglass

Annotate images and videos by naming what to find. Your files are uploaded to Spyglass for processing
(SAM 3 on a GPU) and deleted within 24 hours of finishing. Private beta: you need an invite link.

```bash
spyglass join "<your invite link>"
spyglass estimate ./video.mp4 --objects "hand,screwdriver" --frames 200
spyglass annotate ./video.mp4 --objects "hand,screwdriver" --frames 200 --format yolo-seg --max-credits 200 --output ./dataset
spyglass discover ./video.mp4 --max-credits 200   # name the objects first (10 credits per sampled frame)
spyglass annotate ./video.mp4 --objects auto --frames 200 --max-credits 400 --output ./dataset
```

`--max-credits` is required: a job never uses more. 1 credit = 1 image. Output is JSON automatically when piped (`--json` forces it, `--no-json` forces text); progress is JSON Lines on stderr, and errors include a `hint` and the `next` command. `spyglass limits` and `spyglass doctor` orient an agent in one call.
Without a browser (CI), set `SPYGLASS_TOKEN` and `SPYGLASS_API`.

Exit codes: 0 ok, 1 failed, 2 bad usage, 3 not logged in, 4 over budget or no credits, 5 still running.

A direct link to a video or image works as input; your machine downloads it and then uploads it. Web pages such as
YouTube are not supported. Links and redirects must resolve to public hosts; local/private network addresses and
HTTPS-to-HTTP redirects are rejected. Files up to 2 GB per job.

Running the same `annotate` again resumes the same job instead of paying twice.

## Development

```bash
npm ci
npm run typecheck
npm test                 # builds and runs CLI tests against a local mock API
```

The download uses a fresh private sibling directory and only renames it into place when all files arrive; on
POSIX, the published dataset root gets normal directory permissions (`0777` filtered through the process umask).
It does not reuse or remove an existing `<output>.partial` path.
