# Concepts

Spyglass works with a small set of terms. The rest of the documentation uses them with these meanings.

## Terms

| Term | Meaning |
|---|---|
| Input | An image, a video, a folder of media, or a direct link to a media file. |
| Object | A thing to find, named in plain words, such as `hand` or `screwdriver`. |
| Frame | One image taken from a video. Each frame is labeled on its own. |
| Job | One run: the inputs, the objects, the format and a credit limit. |
| Credit | The unit of billing. 1 credit = 1 image produced. |
| Dataset | The output folder: images, labels and two report files. |
| Format | The label format of the dataset: `coco`, `yolo` or `yolo-seg`. |

## Job states

A job moves through these states, in order:

| State | Meaning |
|---|---|
| `uploading` | Inputs are being uploaded. Cancelling now is free. |
| `queued` | The job waits for the GPU. Cancelling from here on is charged. A job that fails costs nothing. |
| `processing` | Spyglass is selecting frames and labeling them. |
| `completed` | The dataset is ready to download. |
| `failed` | The job stopped. The `error` field says why. |
| `cancelled` | The job was cancelled. |

## Your data

- Inputs are deleted after processing.
- Results are deleted 24 hours after the job completes.
- Your files are not used to train models.
- Do not upload patient information or other data you are not allowed to share.

See [Known limitations](/docs/known-limitations) for what the labels can and cannot tell you.
