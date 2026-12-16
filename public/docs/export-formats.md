# Export formats

Choose the format with `--format`. The default is `coco`.

```bash
spyglass annotate ./video.mp4 --objects "hand" --format yolo-seg --max-cost 0.50
```

| Format | Use it for | Label files |
|---|---|---|
| `coco` | Detection and segmentation tools that read COCO JSON. | `annotations.json` |
| `yolo` | YOLO detection models. | `labels/*.txt`, `data.yaml` |
| `yolo-seg` | YOLO segmentation models. | `labels/*.txt`, `data.yaml` |

## COCO

One `annotations.json` describes every image and every object. Each object has its `bbox` as `[x, y, width, height]` in pixels, its mask as RLE, and its score. Boxes are clipped to the image bounds: an object cut off by the frame gets the box of its visible part, in COCO, YOLO, the manifest and the preview alike (counted in `sanitization.boxes_clipped_to_image`); the mask and area stay exact. `category_id` starts at `1`, in the order of `--objects`.

## YOLO

One text file per image. One line per object:

```text
<class_id> <x_center> <y_center> <width> <height>
```

The four numbers after the class are normalized to 0 to 1, relative to the image size, at six decimals. A box whose visible part is so thin that its width or height would round to `0.000000` at that precision is dropped before export and recorded as `degenerate_box` in `sanitization` — in every format, so a dataset's contents do not depend on the format requested — instead of being widened or failing the job.

Example line for a `hand` (class 0):

```text
0 0.512400 0.430100 0.184000 0.277500
```

## YOLO-seg

One text file per image. One line per object, with the outline of its mask:

```text
<class_id> <x1> <y1> <x2> <y2> <x3> <y3> ...
```

The points are normalized to 0 to 1. Disconnected parts of one object are joined into its single polygon with narrow seams; holes are filled. The conversion is lossy and its magnitude is recorded in `polygon_conversion` in `report.json` and `manifest.json`. See [Image segmentation](/docs/image-segmentation).

## `data.yaml`

YOLO and YOLO-seg datasets include a `data.yaml`:

```yaml
# Spyglass delivery: UNSPLIT. train and val point at the same images.
# Validation metrics from this file are not meaningful until you split
# by source (see manifest.json: split.recommended_strategy).
train: images
val: images
spyglass:
  split_status: unsplit
  evaluation_ready: false
names:
  0: "hand"
  1: "screwdriver"
```

`train` and `val` point at the same folder: the delivery is one unsplit set, and the `spyglass:` block says so in the file itself. Group images by the manifest `source_index` before you evaluate a model; `split.sources` counts delivered images per source. Indices are local to each delivery. Group separate files from the same recording or session together when known; multiple files do not guarantee independent splits. See [Known limitations](/docs/known-limitations).
