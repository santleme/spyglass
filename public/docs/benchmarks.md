# Benchmarks

Spyglass has no published benchmark results yet. The repository has no measured runs of the full pipeline, so this page does not report speed, throughput or accuracy for Spyglass.

## What Spyglass records for each job

Each completed job writes these values to `report.json`:

```text
seconds_total       time for the whole job
seconds_inference   time spent in SAM 3
device              the hardware that ran SAM 3
images              number of images in the dataset
objects             number of objects in the dataset
```

Use them to measure your own inputs. See [Methodology](/docs/methodology).

## Published SAM 3 results

SAM 3 is the model Spyglass runs. Meta publishes its results on the SA-Co/Gold benchmark in the [SAM 3 README](https://github.com/facebookresearch/sam3#sa-co-dataset). The metric is mask cgF1. These numbers are Meta's, not Spyglass's.

| Model | mask cgF1 |
|---|---|
| Human | 72.8 |
| SAM 3 | 54.1 |
| OWLv2* | 24.6 |
| DINO-X | 21.3 |
| Gemini 2.5 | 13.0 |
| Spyglass | Not scored |

The source marks OWLv2 with an asterisk. Read the SAM 3 README for the meaning and the conditions of each row.

## Before you cite a result

- A Spyglass number needs a run with a stated input, object list, format, frame count and hardware.
- A result from one run is one observation. Repeat the run before you report it.
