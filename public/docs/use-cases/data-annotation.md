# Data annotation

Spyglass labels the data. A person still checks it. This page describes the review that makes the labels usable.

## Review the report first

Open `report.json` in the dataset folder:

```text
images                      how many images you have
objects_per_class           how many examples each class has
images_without_detections   frames where nothing was found
failures                    inputs and frames that failed
near_duplicates_removed     frames dropped by --dedup
limitations                 known limits of this run
```

## Spot-check the labels

Open a random sample of images with their labels. Check three things:

- Every box or mask covers the named object.
- No object is labeled with the wrong class.
- Objects that are clearly present have a label.

Fix or remove bad images before you train. Spyglass does not change labels after the job completes.

## Decide what an empty image means

An image in `images_without_detections` may be a true negative or a miss. Spyglass cannot tell which. Keep the image only when you know the object is absent.

## Keep the source of each image

`manifest.json` lists the source file and its position for each image. Keep that link when you split, filter or merge datasets.

See [Dataset generation](/docs/dataset-generation) and [Known limitations](/docs/known-limitations).
