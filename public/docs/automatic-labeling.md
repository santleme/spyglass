# Automatic labeling

Spyglass labels a dataset in four steps. You give it the inputs and the object names. It returns the labels.

```bash
spyglass annotate ./clips --objects "hand" --frames 300 --max-credits 300
```

## The four steps

1. **Check the inputs.** Images must be 50 MB or less, with no side longer than 8192 px. Videos must be 2 GB or less and 2 hours or shorter. Unreadable files are listed in `report.json` under `failures`.
2. **Select frames.** Each video gives frames spread evenly across its length. Images count as one frame each.
3. **Label each frame.** SAM 3 finds the named objects in the frame. Each frame is labeled on its own.
4. **Export.** The labels are written in the chosen format. See [Dataset generation](/docs/dataset-generation).

## Control the frames

| Option | Effect |
|---|---|
| `--frames N` | The most images for a job that contains video, counting any still images in it. Default: 100. Maximum: 2,000. A job of images only ignores it. |
| `--interval SECONDS` | The time between frames. If the interval would produce more frames than `--frames`, Spyglass widens it, so the whole video is still covered. |
| `--dedup DIFFERENCE` | Drop frames that look almost the same as the frame before. Lower values drop fewer frames. |

Spyglass never asks for more frames than a video has. Extra frames would be copies, and you would pay for them.

## Failed inputs

A failed input does not stop the job. It is written to `report.json`:

```text
"failures": [
  {"source": "clip-03.mp4", "error": "..."}
]
```

The job fails only if every frame fails. Then nothing is charged for the labeling and the job reports `failed`.

## Limits

- Objects are labeled per frame. Nothing links the same object across frames.
- Every image with no detections is listed in `report.json` under `images_without_detections`. No detection does not prove that the object is absent.
