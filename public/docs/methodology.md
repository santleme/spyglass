# Methodology

How to measure a Spyglass job, so that another person can repeat the measurement.

## Fix the inputs

Choose a folder of media and do not change it between runs. Record:

- The number of files and their total size.
- The video length, and the frame rate if the videos differ.
- The object names, in the same order.
- The format, the `--frames` value, and any `--interval` or `--dedup` value.

## Run the job

```bash
spyglass annotate ./bench-input --objects "hand,screwdriver" --frames 200 --format yolo-seg --max-credits 200 --output ./bench-run-1 --json > run-1.json
```

Use a new `--output` folder for every run. A non-empty folder is rejected, and a repeated `annotate` resumes the same job.

## Read the results

From `report.json`, record:

- `seconds_total` and `seconds_inference`.
- `images` and `objects`.
- `device`.
- `failures` and `images_without_detections`.

The credits used are in the `used` field of the job. One credit is one image.

## Repeat the run

Run the same command at least three times. Report all the values, not only the best one. Note any change in the service or the hardware between runs.

## Report the setup

Publish these with the numbers:

1. The input description and its size.
2. The object names and the format.
3. The frame settings.
4. The `device` value from `report.json`.
5. The date of the runs.

Spyglass does not claim accuracy from these runs. Accuracy needs a labeled reference set and a comparison, which this method does not provide. See [Known limitations](/docs/known-limitations).
