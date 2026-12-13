# Computer vision datasets

Build a labeled dataset from footage you already have, then train a detector or segmentation model on it.

## Example: hands and tools on a workbench

1. Pick the objects. Keep the names short and distinct.
2. Estimate the cost.
3. Annotate the video as YOLO segmentation.
4. Split the dataset before you train.

```bash
spyglass estimate ./bench.mp4 --objects "hand,screwdriver" --frames 300
spyglass annotate ./bench.mp4 --objects "hand,screwdriver" --frames 300 --format yolo-seg --max-credits 300 --output ./bench-dataset
```

Read `report.json` in `bench-dataset/` before you start training:

- `images_without_detections` shows frames with no hand or screwdriver. Decide whether to keep them.
- `failures` shows inputs that could not be processed.
- `objects_per_class` shows whether each class has enough examples.

## Split by source

Frames from one video look alike. Put frames from one video in one split only. `data.yaml` uses the same images for `train` and `val`, so write your own split before you evaluate. See [Known limitations](/docs/known-limitations).

## Choose a format

| Model | Format |
|---|---|
| Detection (boxes only) | `yolo` |
| Segmentation (masks) | `yolo-seg` |
| Tools that read COCO JSON | `coco` |

See [Export formats](/docs/export-formats).
