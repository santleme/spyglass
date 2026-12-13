# Object discovery

You do not have to name the objects. Point Spyglass at a video or images and it discovers what is there, then labels it.

## Discover concepts

```bash
spyglass discover ./video.mp4 --max-credits 200
```

Discovery samples up to 20 frames (about one per minute of video), names the objects in each, and returns the concepts ranked by how many sampled frames they appear in, with their category and example phrases. Ambiguous concepts are verified visually; ones that are not actually present are dropped, and each concept is marked `verified` true or null.

Discovery costs 10 credits per sampled frame, at most 200. You are charged for the frames actually sampled.

## Label without naming

```bash
spyglass annotate ./video.mp4 --objects auto --frames 500 --max-credits 700
```

`--objects auto` runs discovery first, takes the top concepts, and labels the dataset with them. One `--max-credits` covers both steps: if it cannot cover discovery plus labeling, nothing runs and nothing is charged.

## Estimate first

```bash
spyglass estimate ./video.mp4 --objects auto --frames 500
```

The estimate shows the discovery maximum, the labeling maximum, and the total. It uploads nothing.
