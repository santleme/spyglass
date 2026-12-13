# FAQ

Short answers to the questions people ask before they start.

## What can I send?

Images in `.jpg`, `.jpeg`, `.png`, `.webp` or `.bmp`, up to 50 MB each. Videos in `.mp4`, `.mov`, `.mkv`, `.webm` or `.avi`, up to 2 hours and 2 GB each. A folder, or a direct link to a media file. Web pages such as YouTube are not supported.

## How big can a job be?

Up to 200 files, 2 GB in total, 2,000 images produced, and 10 object names. Each account can run 4 jobs at a time.

## Can I trust the labels?

Check them before you train. SAM 3 can miss objects, and an empty image does not prove that an object is absent. Spyglass has no benchmark score of its own yet. See [Benchmarks](/docs/benchmarks).

## Does Spyglass follow objects through a video?

Not yet. Each frame is labeled on its own. See [Known limitations](/docs/known-limitations).

## What happens to my files?

Files go to private storage and are processed on GPUs. Inputs are deleted after processing. Results are deleted 24 hours after the job completes. Your files are not used to train models.

## Can I send medical video?

Do not upload patient information, or anything you are not allowed to share. Spyglass does not claim a compliance certification.

## How do I pay?

Spyglass is in private beta. There are no payments yet. See [Pricing](/docs/pricing).

## Which formats can I export?

COCO, YOLO and YOLO-seg. See [Export formats](/docs/export-formats).
