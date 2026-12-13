# Known limitations

These limits are part of every job. `report.json` repeats the ones that apply to the run.

## The labels come from a model

- Annotations are model output. A person did not review them.
- SAM 3 can miss objects and can label things that are not there.
- Check a sample of each dataset before you train.

## No detection does not prove absence

An image with no detections only means that SAM 3 found no object with the names you gave. It does not prove that the object is absent.

## Objects are not tracked across frames

Each frame is labeled on its own. The same object in two frames gets two independent labels. A track ID is not provided.

## Frames are sampled

Spyglass does not label every frame of a video. It samples frames evenly, or at the `--interval` you set. Objects that appear between two sampled frames can be missed.

## The `data.yaml` split

YOLO and YOLO-seg datasets use the same images for `train` and `val`. Frames from one video look alike, so a random split leaks information between the two sets. Split by source before you evaluate.

## Polygons lose parts in `yolo-seg`

Each object keeps only its largest outline. Smaller parts and holes are lost. The number of affected objects is in `report.json`.

## Inputs

- Web pages are not supported. Use a direct link to a media file.
- Large videos are limited to 2 GB and 2 hours. See [Limits and errors](/docs/limits-and-errors).
- Only the listed image and video formats are accepted.

## Data that must not be uploaded

Do not upload patient information, or any data you are not allowed to share. Spyglass does not claim a compliance certification, such as HIPAA or GDPR.

## Service

- Spyglass is in private beta, by invitation. There is no uptime commitment.
- A job can wait in the queue before it runs.
- Results are deleted 24 hours after a job completes.
