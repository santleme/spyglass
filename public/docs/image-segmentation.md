# Image segmentation

Spyglass runs SAM 3 on each frame. For every object it finds, SAM 3 returns a box and a mask. Spyglass writes both to the dataset.

## What SAM 3 returns

For each object in a frame, SAM 3 returns:

- A bounding box, as `box_xyxy` in pixels.
- A mask: the exact pixels of the object.
- A score from 0 to 1.

Spyglass keeps detections with a score of 0.5 or higher. Lower scores are dropped. The threshold is recorded in `manifest.json` under `model.score_threshold`.

## Which format keeps which data

| Format | Boxes | Masks |
|---|---|---|
| `coco` | Yes | Yes, in one `annotations.json` |
| `yolo` | Yes, one line per object | No |
| `yolo-seg` | Yes, as the outline of the mask | Yes, as a polygon per object |

Use `yolo-seg` when you train a segmentation model. Use `yolo` for a detection model. See [Export formats](/docs/export-formats).

## Polygon limits in `yolo-seg`

A YOLO-seg label is one polygon per object. Spyglass keeps only the largest outline of each mask. A mask with holes or several separate parts loses the smaller parts. The number of affected instances is written to `report.json`:

```text
"limitations": [
  ...
  "12 instances lost parts or were skipped in polygon export."
]
```

## Check the masks

Masks come from a model and were not reviewed by a person. Open a few images with their labels before you train on the dataset. See [Known limitations](/docs/known-limitations).
