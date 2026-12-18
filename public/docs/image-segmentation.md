# Image segmentation

spyglass runs SAM 3 on each frame. For every object it finds, SAM 3 returns a box and a mask. spyglass writes both to the dataset.

## What SAM 3 returns

For each object in a frame, SAM 3 returns:

- A bounding box, as `box_xyxy` in pixels.
- A mask: the exact pixels of the object.
- A score from 0 to 1.

spyglass keeps detections with a score of 0.5 or higher. Lower scores are dropped. The threshold is recorded in `manifest.json` under `model.score_threshold`.

Each object in `manifest.json` also carries the score's two factors, unrounded: `localization_score` (how well this instance matches the concept), `concept_presence_score` (how likely the concept is present in the frame at all), and their product as `combined_score`; the delivered `score` is that product rounded to 4 decimals. Mask geometry rides along too: `mask_area_px`, `mask_bbox_xyxy`, `mask_bbox_ratio` (mask pixels over its bounding box), `connected_components`, and `box_mask_bbox_iou` (predicted box vs the mask-derived box). `geometry_source` says what that geometry describes: `delivered_mask_rle` for COCO (the exact delivered mask), `source_mask` for YOLO, and `source_mask_pre_polygon_conversion` for YOLO-seg — there the delivered polygon is a lossy conversion of the measured mask, and `polygon_conversion` records by how much. These are additive manifest fields; the COCO and YOLO files are unchanged.

## Which format keeps which data

| Format | Boxes | Masks |
|---|---|---|
| `coco` | Yes | Yes, in one `annotations.json` |
| `yolo` | Yes, one line per object | No |
| `yolo-seg` | Yes, as the outline of the mask | Yes, as a polygon per object |

Use `yolo-seg` when you train a segmentation model. Use `yolo` for a detection model. See [Export formats](/docs/export-formats).

## Polygon limits in `yolo-seg`

A YOLO-seg label is one polygon per object, so converting a mask to a polygon is lossy. Disconnected parts of one instance (for example an object split by something in front of it) are joined into the single polygon with narrow seams, whatever their size; the seams add pixels that are not part of the object. Holes in a mask cannot be represented and are filled. Parts too small to be a polygon at all (a single pixel, a 1px line) are dropped. The exact magnitude is recorded in the `polygon_conversion` block, identical in `report.json` and `manifest.json`: instances joined from parts, pixels added, pixels removed, hole pixels filled and unrepresentable components dropped. It declares `"lossless": false` — COCO RLE is the format that keeps the exact mask.

## Check the masks

Masks come from a model and were not reviewed by a person. Open a few images with their labels before you train on the dataset. See [Known limitations](/docs/known-limitations).
