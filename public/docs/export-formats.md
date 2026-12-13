# Export formats

Choose the format with `--format`. The default is `coco`.

```bash
spyglass annotate ./video.mp4 --objects "hand" --format yolo-seg --max-credits 200
```

| Format | Use it for | Label files |
|---|---|---|
| `coco` | Detection and segmentation tools that read COCO JSON. | `annotations.json` |
| `yolo` | YOLO detection models. | `labels/*.txt`, `data.yaml` |
| `yolo-seg` | YOLO segmentation models. | `labels/*.txt`, `data.yaml` |

## COCO

One `annotations.json` describes every image and every object. Each object has its `bbox` as `[x, y, width, height]` in pixels, its mask as RLE, and its score. `category_id` starts at `1`, in the order of `--objects`.

## YOLO

One text file per image. One line per object:

```text
<class_id> <x_center> <y_center> <width> <height>
```

The four numbers after the class are normalized to 0 to 1, relative to the image size.

Example line for a `hand` (class 0):

```text
0 0.512400 0.430100 0.184000 0.277500
```

## YOLO-seg

One text file per image. One line per object, with the outline of its mask:

```text
<class_id> <x1> <y1> <x2> <y2> <x3> <y3> ...
```

The points are normalized to 0 to 1. Each object keeps only its largest outline. See [Image segmentation](/docs/image-segmentation).

## `data.yaml`

YOLO and YOLO-seg datasets include a `data.yaml`:

```yaml
train: images
val: images
names:
  0: "hand"
  1: "screwdriver"
```

`train` and `val` point at the same folder. Split the dataset by source before you evaluate a model. See [Known limitations](/docs/known-limitations).
