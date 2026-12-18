# spyglass

Annotate images and videos by naming what to find. Your files are uploaded to spyglass for processing
(SAM 3 on a GPU) and deleted within 24 hours of finishing. Private beta: you need an invite link.

```bash
spyglass join "<your invite link>"
spyglass estimate ./video.mp4 --objects "hand,screwdriver" --frames 200
spyglass annotate ./video.mp4 --objects "hand,screwdriver" --frames 200 --format yolo-seg --max-cost 0.50 --output ./dataset
spyglass discover ./video.mp4 --max-cost 0.25   # name the objects first (flat $0.25, refunded when you annotate from its discovery_id)
spyglass annotate ./video.mp4 --objects auto --frames 200 --max-cost 1.00 --output ./dataset
```

`--max-cost` authorizes a dollar cap: required in JSON/non-interactive mode, confirmed interactively in a terminal. A job never costs more. Video is $0.10 per minute at 1 frame per second, images are $2 per 1,000, discovery is included with `--objects auto` and with `annotate --discovery-id` after `discover` (flat $0.25, refunded on the linked annotation; `--standalone` opts out), and you pay only for processed frames; an annotation that finds zero objects in the whole dataset settles at $0 with the dataset and report still delivered. Output is JSON automatically when piped (`--json` forces it, `--no-json` forces text); progress is on stderr (a Tetris bar at a terminal, plain lines or JSON Lines elsewhere; `--progress` chooses), and errors include a `hint` and the `next` command. `spyglass limits` and `spyglass doctor` orient an agent in one call. `spyglass topup --pix` or
`spyglass topup --card` prints a hosted Stripe Checkout link for one prepaid balance package
(Pix charged in BRL, card in USD); the payer completes it, and the balance lands when the payment
confirms (Pix asynchronously) — check with `spyglass balance`. Until payments are enabled on the
deployment, `topup` answers `billing_not_configured` and charges nothing.
Without a browser (CI), set `SPYGLASS_TOKEN` and `SPYGLASS_API`.

Exit codes: 0 ok, 1 failed, 2 bad usage, 3 not logged in, 4 over budget or insufficient balance, 5 still running.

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
The output path itself cannot be a symlink. An existing folder containing only `.DS_Store`,
`Thumbs.db` or `desktop.ini` is moved aside until publication succeeds; if it cannot be restored
or cleaned up, the CLI reports where the original remains. `annotate` checks that the nearest
existing output parent is writable before creating a job, but permissions can change while it runs.
