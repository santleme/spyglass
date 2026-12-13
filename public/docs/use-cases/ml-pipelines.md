# ML pipelines

Run Spyglass in a script or in CI, then feed the dataset to your training step.

## Set the environment

```bash
export SPYGLASS_API="https://spyglass-api.reforma-ai-lucas-coimbra.workers.dev"
export SPYGLASS_TOKEN="<token>"
```

Store the token as a secret in your CI system, not in the script. See [Authentication](/docs/authentication).

## A step that labels and stops on failure

```bash
set -e
spyglass annotate ./footage --objects "hand,screwdriver" --max-credits 300 --format yolo-seg --output ./dataset --json > job.json
```

With `set -e`, the step stops when the exit code is not `0`. See [CLI reference](/docs/cli-reference) for the codes.

## Start now, collect later

Use `--no-wait` when the step must not block for long jobs:

```bash
spyglass annotate ./footage --objects "hand" --max-credits 300 --no-wait --json > job.json
JOB=$(node -p "require('./job.json').id")
```

Check the job in a later step. Exit code `5` means the job is still running:

```bash
spyglass status "$JOB"
spyglass download "$JOB" --output ./dataset
```

## Check the result in code

Read `report.json` and fail the pipeline on the conditions you care about:

```bash
node -e "const r=require('./dataset/report.json'); if (r.failures.length) process.exit(1)"
```

Results are kept for 24 hours after the job completes. Download in the same pipeline run.
