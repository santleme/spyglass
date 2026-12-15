# Dataset generation

A finished job downloads to one folder. The folder has the same files for every format, plus the label files for that format.

```bash
spyglass annotate ./video.mp4 --objects "hand" --format yolo --max-cost 0.50 --output ./dataset
```

## Folder layout

COCO:

```text
dataset/
├── annotations.json
├── images/
│   ├── 000000.jpg
│   └── …
├── manifest.json
└── report.json
```

YOLO and YOLO-seg:

```text
dataset/
├── data.yaml
├── images/
│   ├── 000000.jpg
│   └── …
├── labels/
│   ├── 000000.txt
│   └── …
├── manifest.json
└── report.json
```

Images are numbered by their position in the selection, starting at `000000`. If a selected frame fails, its number is skipped, so the folder has gaps, and the failure is listed in `failures` in `report.json`. A label file has the same name as its image.

## Files

| File | Contents |
|---|---|
| `images/` | The selected frames, as JPEG. |
| `annotations.json` | COCO only. Boxes and masks for every image. |
| `labels/` | YOLO and YOLO-seg only. One text file per image. |
| `data.yaml` | YOLO and YOLO-seg only. The class names, in order, and the unsplit state. |
| `manifest.json` | The settings of the job, the classes, the model, the split state and, for each image, its source file and its objects. |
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
produced                    video frames and still images produced, which set the charge
                            unless the dataset has zero objects, which settles at $0
split                       the split state: unsplit, not evaluation-ready, images per source
concept_batching            optional: how the object names were grouped for SAM 3
```

Example values for a YOLO job with `--objects "hand,screwdriver,glove"` on two videos and one photo. The numbers are examples:

```json
{
  "split": {
    "status": "unsplit",
    "evaluation_ready": false,
    "recommended_strategy": "group_by_source",
    "group_key": "source_index",
    "source_count": 2,
    "sources": [
      { "source_index": 0, "source": "clip.mp4", "images": 2 },
      { "source_index": 1, "source": "photo.jpg", "images": 1 }
    ]
  },
  "produced": { "video_frames": 2, "images": 1 },
  "images": 3,
  "objects": 7,
  "objects_per_class": {
    "hand": 5,
    "screwdriver": 2,
    "glove": 0
  },
  "images_without_detections": [
    "images/000002.jpg"
  ],
  "failures": [
    {
      "source": "clip.mp4",
      "timestamp": 14.2,
      "error": "frame extraction failed"
    },
    {
      "source": "extra.mp4",
      "error": "skipped: max_frames reached"
    }
  ],
  "near_duplicates_removed": 4,
  "seconds_total": 96.41,
  "seconds_inference": 58.07,
  "device": "cuda",
  "limitations": [
    "Annotations come from a model and were not reviewed by a person.",
    "No detection does not prove an object is absent.",
    "Each frame is annotated on its own; objects are not tracked across frames.",
    "data.yaml uses the same images for train and val; split by source before evaluating."
  ]
}
```

Field types:

- `images`, `objects` and `near_duplicates_removed` are integers.
- `produced` has the integers `video_frames` and `images`.
- `split` is the same object in `manifest.json` and `report.json`. It records the delivered state: `status` is `"unsplit"` and `evaluation_ready` is `false`; splitting files yourself does not automatically update these records. For each image, group by `source_index` within this delivery; `split.sources` maps each index to its source file name and delivered image count. Names can repeat and indices are local to a delivery. `source_count: 1` means this delivery cannot form an internal validation set grouped by source. Multiple files can come from one recording or session, so group those together when known; a higher source count does not establish independence. Reports from before this field existed have no `split` object; treat them as unsplit too.
- `concept_batching` is an object that only some runs have. Treat it as optional.
- `objects_per_class` maps each class name to an integer. Every name in `--objects` is a key, so a class with no objects shows `0`.
- `images_without_detections` is an array of paths relative to the dataset folder, such as `images/000002.jpg`. It is a list, not a count.
- `failures` is an array of objects with `source` (the input file name) and `error` (a message). `timestamp` is on failures of a frame: seconds into a video, or `null` for a still image. An input that was skipped or could not be read has only `source` and `error`.
- `seconds_total` and `seconds_inference` are numbers of seconds, rounded to 0.01.
- `device` is a string such as `cuda` or `cpu`, or `null` when the model reports no device.
- `limitations` is an array of strings. Every report has four lines; the fourth names the unsplit state (for COCO, which has no `data.yaml`, it reads "Dataset is unsplit; split by source before evaluating."). A fifth line, with the number of instances that lost parts in polygon export, appears only for `yolo-seg` jobs.

Read `report.json` before you train. Check `split.evaluation_ready`, `failures` and `images_without_detections` first.

## Re-run a job

Running the same `annotate` command again resumes the same job. The job is not charged twice. `--output` must be empty or missing. If the results were already deleted, the CLI starts a new job, and that job is charged again.

See [Known limitations](/docs/known-limitations) for the `data.yaml` split.
