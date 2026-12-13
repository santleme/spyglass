# Quickstart

Spyglass finds the objects you name in images and video. It returns a labeled dataset: boxes and masks, in COCO, YOLO or YOLO-seg format.

## Install

Requires Node.js 20 or newer.

```bash
npm install -g @spyglass-ai/cli
spyglass --version
```

```text
0.2.x
```

## Sign in

Spyglass is in private beta. Use the invite link you received.

```bash
spyglass join "<your invite link>"
```

```text
Logged in as you@example.com. Try: spyglass credits
```

## Check your balance

```bash
spyglass credits
```

```text
500 credits (1 credit = 1 image)
```

## Estimate before you upload

`estimate` uploads nothing. It prints the most credits the job can use.

```bash
spyglass estimate ./video.mp4 --objects "hand,screwdriver" --frames 200
```

```text
Up to 200 credits. Balance: 500.
```

## Annotate

`annotate` uploads the file, runs the job, and downloads the dataset to `./dataset`. `--max-credits` is required. The job never uses more than that number.

```bash
spyglass annotate ./video.mp4 \
  --objects "hand,screwdriver" \
  --frames 200 \
  --format yolo-seg \
  --max-credits 200 \
  --output ./dataset
```

Progress goes to stderr:

```text
job job_4f1c9a: up to 200 credits reserved
uploaded 1/1
job_4f1c9a: queued
job_4f1c9a: processing
job_4f1c9a: completed
downloaded 377/377
```

The final line goes to stdout:

```text
187 images, 412 objects in ./dataset. Used 187 credits in 94s.
```

## Read the output

```text
dataset/
├── data.yaml
├── images/
│   ├── 000001.jpg
│   └── …
├── labels/
│   ├── 000001.txt
│   └── …
├── manifest.json
└── report.json
```

`report.json` lists the counts, the images without detections, the failed inputs and the limitations of the run. Read it before you train on the dataset. See [Dataset generation](/docs/dataset-generation).

## Use JSON in scripts

`--json` prints JSON. From CLI 0.2.1, JSON is also automatic when stdout is not a terminal. The result is one JSON object on stdout; progress is JSON Lines on stderr.

```bash
spyglass annotate ./video.mp4 --objects "hand" --max-credits 200 --json > result.json
```

## Next steps

:::cards
::card[CLI reference](/docs/cli-reference)
Every command, option and exit code.
::card[Object extraction](/docs/object-extraction)
How the object names are read and what they can contain.
::card[Dataset generation](/docs/dataset-generation)
The files in each output folder and what they mean.
::card[Limits and errors](/docs/limits-and-errors)
File sizes, frame counts, job limits and error codes.
:::
