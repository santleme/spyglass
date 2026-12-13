# Dataset generation

A finished job downloads to one folder. The folder has the same files for every format, plus the label files for that format.

```bash
spyglass annotate ./video.mp4 --objects "hand" --format yolo --max-credits 200 --output ./dataset
```

## Folder layout

COCO:

```text
dataset/
├── annotations.json
├── images/
│   ├── 000001.jpg
│   └── …
├── manifest.json
└── report.json
```

YOLO and YOLO-seg:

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

Images are numbered in the order they were selected, starting at `000001`. A label file has the same name as its image.

## Files

| File | Contents |
|---|---|
| `images/` | The selected frames, as JPEG. |
| `annotations.json` | COCO only. Boxes and masks for every image. |
| `labels/` | YOLO and YOLO-seg only. One text file per image. |
| `data.yaml` | YOLO and YOLO-seg only. The class names, in order. |
| `manifest.json` | The settings of the job, the classes, the model and, for each image, its source file and its objects. |
| `report.json` | The counts, the failures, the removed duplicates and the limitations of the run. |

## `report.json`

```text
images                      number of images in the dataset
objects                     number of objects in the dataset
objects_per_class           count per class name
images_without_detections   images where no object was found
failures                    inputs or frames that could not be processed
near_duplicates_removed     frames dropped by --dedup
seconds_total               time for the whole job
seconds_inference           time spent in SAM 3
device                      the hardware that ran SAM 3
limitations                 what the run cannot tell you
```

Read `report.json` before you train. Check `failures` and `images_without_detections` first.

## Re-run a job

Running the same `annotate` command again resumes the same job. The job is not charged twice. `--output` must be empty or missing. If the results were already deleted, the CLI starts a new job, and that job uses credits again.

See [Known limitations](/docs/known-limitations) for the `data.yaml` split.
