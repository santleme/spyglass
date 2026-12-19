# spyglass

Let your agent see more. Turn any video into a labeled dataset: spyglass discovers the objects, then labels them with boxes and masks
in COCO, YOLO detection or YOLO segmentation format.

## How it works

1. Bring images or video. Frames are sampled across each video; near duplicates can be removed.
2. spyglass discovers what is there (or finds the objects you name) and SAM 3 proposes boxes and masks.
3. Download the dataset with a manifest and a report. Review it before you train.

## Access

Private beta, by invitation, no public sign-up. Access requests, when open, start from https://spyglass.run/; if the page says requests are closed, there is no other route and no waitlist. An invite link comes with $20 of free processing balance. Video is $0.10/min at 1 FPS, images $2 per 1,000. Beta accounts can buy $20 more balance with `spyglass topup --pix` (R$99 by Pix) or `spyglass topup --card` (US$20 by card); the checkout link is opened by the person paying, and the balance lands when the payment confirms.

Estimate first: it uploads nothing and prints the most dollars the job can cost. Approve that total, then label with it as the cap.

```
npm install -g @spyglass-ai/cli
spyglass join "<your invite link>"
spyglass estimate ./video.mp4 --objects auto --frames 200 --format yolo-seg
spyglass annotate ./video.mp4 --objects auto --frames 200 --format yolo-seg --max-cost <approved-max>
```

More: https://spyglass.run/auth.md, https://spyglass.run/docs/pricing.md, https://spyglass.run/docs.md and https://spyglass.run/skill.md
