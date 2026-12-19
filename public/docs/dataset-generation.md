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
timings                     measured stage times for the job (see below)
device                      the hardware that ran SAM 3
limitations                 what the run cannot tell you
produced                    video frames and still images produced, which set the charge
                            unless the dataset has zero objects, which settles at $0
split                       the split state: unsplit, not evaluation-ready, images per source
validation                  structural self-validation of the written dataset (see below)
sanitization                invalid annotations dropped before export, with reasons (see below)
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
- `class_coverage` is the same object in `manifest.json` and `report.json`. `searched_classes` lists the classes actually investigated on the delivered images (derived from execution, not from the request), `searched_prompts` the effective prompt asked for each (the class name by default), and `exceptions` the images where negative supervision for a searched class is unknown — the class was not executed there, or sanitization dropped a potentially valid instance of it; each exception declares `negative_supervision: "unknown"` and `positives_preserved: true`, so positive annotations on that image remain valid. `unlisted_classes` is `"unknown_not_absent"`: a class outside `searched_classes` was not investigated in this batch and its absence is not a negative. `searched_absence` is `"not_detected_not_proven_absent"`: a searched class with no annotations was not detected, which does not prove absence. When merging batches with different `searched_classes`, annotate only the missing classes, mask unknown negatives per image in partial-supervision training, or keep the batches separate; never merge treating an unsearched class as absent. The same exported class searched with a different prompt is not the same coverage. Conventional COCO/YOLO training tools do not read `manifest.json`, so applying this is the consuming agent's job. Deliveries from before this field existed have no `class_coverage` object; their coverage is unknown, never inferred from the class list.
- `objects_per_class` maps each class name to an integer. Every name in `--objects` is a key, so a class with no objects shows `0`.
- `images_without_detections` is an array of paths relative to the dataset folder, such as `images/000002.jpg`. It is a list, not a count.
- `failures` is an array of objects with `source` (the input file name) and `error` (a message). `timestamp` is on failures of a frame: seconds into a video, or `null` for a still image. An input that was skipped or could not be read has only `source` and `error`.
- `seconds_total` and `seconds_inference` are numbers of seconds, rounded to 0.01.
- `timings` is an object of measured stage seconds for the job, rounded to 0.001. Every field is present; a stage that was not measured is `null` and `timings.unavailable` gives its reason (`not_applicable`, `warm_container`, `measured_by_client`, ...), never a fake `0`. Fields come from three clocks — the client (`client_upload_seconds`, `client_download_seconds`), the API (`queue_seconds`, `verification_seconds`, `wall_seconds`) and the runner container (`model_load_seconds`, `warmup_seconds`, `first_inference_seconds`, `first_caption_batch_seconds`, `input_download_seconds`, `frame_extraction_seconds`, `caption_seconds`, `annotation_seconds`, `export_seconds`, `output_upload_seconds`) — and they may overlap: `queue_seconds` (queued until the runner's first contact) includes dispatch, container start and model load, so `model_load_seconds` is a subset of it; the queue decomposes into `queued_to_dispatch_seconds` (API clock), `dispatch_to_process_seconds` (dispatch to container process start — Modal capacity wait and container start combined, a split Modal does not expose per job), `process_to_enter_seconds` (process start to model-load entry, runner clock), `model_load_seconds`, and `enter_to_first_contact_seconds`. The two cross-clock fields subtract NTP-synced Cloudflare and Modal instants (the raw `dispatched_at_ms` and `container_*_at_ms` ride beside them): a warm container declares them `null` (`warm_container`) and a negative subtraction is `null` (`clock_skew`), never clamped, and `first_inference_seconds` (annotate) / `first_caption_batch_seconds` (discover) — the whole first model call on a cold container, ordinary work included — are subsets of `annotation_seconds`/`caption_seconds`. That first-call duration does not isolate warmup overhead, so `warmup_seconds` is `null` with reason `not_isolated_from_first_call`; on a warm container the first-call field is `null` with reason `warm_container`. Model load and the first-call duration are attributed to the first job that reaches a model call in the container: a job that fails before inferring does not consume them. `export_seconds` is the final export phase including split state and manifest construction and write (discover: aggregation, evidence and `concepts.json`); per-frame writes, preview and the `report.json` write are excluded. Never sum the fields into a total; `wall_seconds` is the measured span and the only total. In the dataset's own `report.json`, fields only known after delivery (`output_upload_seconds`, and the API/client fields) are `null` with their reason; the job object from the API and the CLI's final JSON carry the completed values. Beside the durations, `timings` carries the raw container instants (`container_*_at_ms`, `dispatched_at_ms`), an anonymous `container_id` (same value on every job one container serves, no customer data), `warm_container` (whether a model call already ran in that container) and `function_finished_at_ms` (runner clock, only in the API/CLI copy like `output_upload_seconds`; stamped after any container-finalize work such as the discover cache commit — whose measured duration rides beside it as `finalize_seconds` on discover jobs — so it marks the real end of the input; beside `dispatched_at_ms` on the API clock it is cross-clock, both NTP-synced with millisecond residual skew, and together they make gaps between calls directly measurable). A failed job's `report` stays `null`, but its `timings` still carry this container telemetry: it occupied a container and left an idle tail too. Discover reports also carry `verification_calls` (actual Clef-2 calls) beside `verification_seconds`, plus the legacy `select_seconds`/`aggregate_seconds`/`total_seconds` and per-frame arrays; annotate reports carry `preview_seconds` beside the top-level field of the same name. `seconds_total`/`seconds_inference` keep their previous meanings.
- `validation` is the structural self-validation of the dataset as written to disk, run before delivery: referenced files exist, IDs are unique and references resolve, class IDs are in range, coordinates are finite and valid, boxes are non-degenerate and inside the image, RLE masks and polygons are valid, and counts agree across the annotation files, `manifest.json` and `report.json`. A structural failure fails the job and nothing is delivered or charged, so a delivered dataset always carries `"status": "passed"` and `"structural_integrity": true` with `errors: []`. `warnings` are statistical only (empty images, classes without annotations, imbalance, exact-duplicate files) and never block delivery; negative images, rare classes and a zero-object dataset are legitimate. `semantic_quality` is `"not_validated"`: structural validity does not prove the labelled object is the requested one. `evaluation_ready` mirrors `split.evaluation_ready`. `duration_seconds` is the measured validation time. Reports from before this field existed have no `validation` object.
- `sanitization` records structurally invalid model annotations dropped before export (degenerate box, empty mask, invalid score/class, invalid polygon): `dropped_total`, `dropped_by_reason`, `dropped_by_class`, per-image `drops` records, and measured `duration_seconds`. Nothing is repaired silently; survivors are exported as produced, with one recorded exception: a box that extends past the image edge (the model estimating the part of an object cut off by the frame) is clipped to the visible part in every format, the manifest and the preview, and counted in `boxes_clipped_to_image`; the mask and its area are unchanged, and a box with no overlap with the image is dropped instead of clipped. A visible sliver so thin that its clipped width or height would round to zero at YOLO's six decimals is likewise dropped and recorded as `degenerate_box` in every format, never widened to a representable size. Any image that lost detections — some or all — is flagged `potentially_incomplete` in `manifest.json` and listed in `images_potentially_incomplete`; the subset that lost every detection is also in `images_emptied_by_sanitization` and must not be treated as a trusted negative, unlike a genuinely empty image. Conventional COCO/YOLO training tools do not read `manifest.json`: the flag informs the consuming agent and does not by itself stop training on incomplete annotations. A dataset whose detections were all dropped carries the `zero_objects_after_sanitization` validation warning instead of `zero_objects`.
- `device` is a string such as `cuda` or `cpu`, or `null` when the model reports no device.
- `polygon_conversion` appears only in `yolo-seg` deliveries, identical in `manifest.json` and `report.json`. Converting a mask to one polygon is lossy (`"lossless": false`): disconnected parts are joined with narrow seams, holes are filled, and parts too small to be a polygon are dropped. The block records the magnitude: `merged_instances`, `parts_joined`, `hole_instances`, `holes`, `hole_pixels_filled`, `unrepresentable_components`, `unrepresentable_pixels`, `added_pixels`, `removed_pixels` and `lossy_instances`, beside `instances` and `skipped_instances`. COCO RLE keeps the exact mask.
- `limitations` is an array of strings. Every report has four lines; the fourth names the unsplit state (for COCO, which has no `data.yaml`, it reads "Dataset is unsplit; split by source before evaluating."). A fifth line, with the polygon-conversion magnitude, appears only for `yolo-seg` jobs where conversion actually lost or invented pixels.

Read `report.json` before you train. Check `split.evaluation_ready`, `failures` and `images_without_detections` first.

## Re-run a job

Running the same `annotate` command again resumes the same job. The job is not charged twice. `--output` must be empty or missing. If the results were already deleted, the CLI starts a new job, and that job is charged again.

See [Known limitations](/docs/known-limitations) for the `data.yaml` split.
