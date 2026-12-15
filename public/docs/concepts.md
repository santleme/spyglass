# Concepts

spyglass works with a small set of terms. The rest of the documentation uses them with these meanings.

## Terms

| Term | Meaning |
|---|---|
| Input | An image, a video, a folder of media, or a direct link to a media file. |
| Object | A thing to find, named in plain words, such as `hand` or `screwdriver`. |
| Frame | One image taken from a video. Each frame is labeled on its own. |
| Job | One run: the inputs, the objects, the format and a cost ceiling. |
| Balance | Dollars of processing. Video is $0.10/min at 1 FPS; images are $2 per 1,000. You pay only for processed frames, and an annotation that finds zero objects in the whole dataset costs $0. |
| Dataset | The output folder: images, labels and two report files. |
| Format | The label format of the dataset: `coco`, `yolo` or `yolo-seg`. |

## Job states

A job moves through these states, in order:

| State | Meaning |
|---|---|
| `uploading` | Inputs are being uploaded. |
| `queued` | The job waits for the GPU. Cancelling costs $0 in any state, and a job that fails costs nothing. |
| `processing` | spyglass is selecting frames and labeling them. |
| `completed` | The dataset is ready to download. |
| `failed` | The job stopped. The `error` field says why. |
| `cancelled` | The job was cancelled. It cost $0, except that an `--objects auto` run cancelled while uploading keeps the $0.25 discovery hold. |

## Your data

- Inputs are deleted after processing, except a discovery's inputs, which are kept up to 24 hours so an annotate job can reuse them (longer if that annotate started in time).
- Results are deleted 24 hours after the job completes.
- Your files are not used to train models.
- Do not upload patient information or other data you are not allowed to share.

See [Known limitations](/docs/known-limitations) for what the labels can and cannot tell you.
