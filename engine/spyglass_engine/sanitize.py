"""Deterministic sanitization of model detections, before export.

One structurally invalid annotation must not sink a whole job, and must
never be silently repaired either: it is dropped as-is and recorded
(reason, class, image). What survives is exported untouched — no mask
or score is ever corrected here. Corruption of the written artifact
itself is a different family and stays the strict read-only
validator's job (validate.py), which still blocks delivery.

One deliberate, recorded exception: the box. For an object cut off by
the frame the model estimates an extent past the visible image, so its
box can cross the edge while the mask (which cannot) stays inside.
A delivered box must describe the visible part, so a surviving box is
clipped to the image bounds here — the single gate every format,
the manifest and the preview read from — and the number clipped is
recorded in the report block, never silent. The box is clipped, not
re-derived from the mask: the model's box and the mask extent are
different measurements, and swapping one for the other would move
every box in the dataset, not just the ones past the edge. A box with
no overlap at all is not clipped into existence; it drops as
box_outside_image, as before. And a visible sliver so thin that its
clipped width or height would round to zero in a six-decimal YOLO
label is not widened into existence either: it drops as
degenerate_box, recorded, in every format — the dataset's contents
must not depend on the format, and one unrepresentable box must not
fail the whole job at validation.

Any image that lost detections here is potentially incomplete — all of
them (never a genuine negative) or only some (the survivors may not be
the whole picture) — and the caller flags it as such.
"""

import math
from collections import Counter

_MAX_DROP_RECORDS = 500

# YOLO labels carry six decimals (export.yolo_lines), so a normalised
# box dimension at or below half that quantum — 0.5e-6 of the image
# size — is written as 0.000000: a degenerate box the validator must
# block. The production predictor rounds its boxes, which keeps this
# out of reach today, but the gate cannot depend on that.
_MIN_BOX_FRACTION = 0.5e-6


def _is_int(value):
    return isinstance(value, int) and not isinstance(value, bool)


def _is_number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def clip_box(box, width, height):
    """[x0, y0, x1, y1] clipped to the image bounds, as floats.

    The single clipping rule: the sanitizer applies and counts it, the
    exporter re-applies it as a safeguard so a direct export call
    cannot write a box past the edge either. Idempotent."""
    x0, y0, x1, y1 = box
    return [min(max(float(x0), 0.0), float(width)),
            min(max(float(y0), 0.0), float(height)),
            min(max(float(x1), 0.0), float(width)),
            min(max(float(y1), 0.0), float(height))]


def _mask_nonempty(mask, width, height):
    """True/False for foreground presence, None when not a usable bitmap.

    any() short-circuits on the first foreground pixel, so a healthy mask
    does not cost a full bitmap scan per detection."""
    shape = getattr(mask, "shape", None)
    if shape is None or tuple(shape) != (height, width):
        return None
    try:
        return bool(mask.any())
    except Exception:
        return None


def _drop_reason(detection, classes, width, height, fmt, polygon_fn):
    """(reason, points, conversion): why this detection cannot be
    exported as-is (None when it can), plus the judged polygon and
    its conversion accounting when polygon_fn computed them. The
    accounting travels with the verdict so a mask dropped as
    invalid_polygon still lands in the conversion magnitudes, and a
    survivor's exact polygon is reused by the exporter instead of
    being recomputed."""
    if not isinstance(detection, dict):
        return "invalid_detection", None, None
    class_id = detection.get("class_id")
    if not _is_int(class_id) or not 0 <= class_id < len(classes):
        return "invalid_class_id", None, None
    score = detection.get("score")
    if not _is_number(score) or not 0 <= score <= 1:
        return "invalid_score", None, None
    box = detection.get("box")
    if not (isinstance(box, list) and len(box) == 4 and all(_is_number(v) for v in box)):
        return "invalid_box", None, None
    x0, y0, x1, y1 = box
    if x1 <= x0 or y1 <= y0:
        return "degenerate_box", None, None
    if x1 <= 0 or y1 <= 0 or x0 >= width or y0 >= height:
        return "box_outside_image", None, None
    nonempty = _mask_nonempty(detection.get("mask"), width, height)
    if nonempty is None:
        return "invalid_mask", None, None
    if not nonempty:
        return "empty_mask", None, None
    # Judged on the clipped box — the one that would be delivered —
    # and in every format, not just YOLO: COCO could carry the sliver
    # as a float, but then the same job would keep or drop a detection
    # depending on the requested format. Widening it to the smallest
    # representable size would invent visible extent the model never
    # claimed, so it drops, recorded, like any degenerate box.
    clipped = clip_box(box, width, height)
    if (clipped[2] - clipped[0]) / width <= _MIN_BOX_FRACTION \
            or (clipped[3] - clipped[1]) / height <= _MIN_BOX_FRACTION:
        return "degenerate_box", None, None
    if fmt == "yolo-seg" and polygon_fn is not None:
        # The exact polygon the exporter will write, from the full mask.
        # A box-crop shortcut diverges when the mask extends past the box
        # (a valid fragment outside, an invalid one inside, or the
        # reverse), so correctness wins over the saved pixels.
        points, conversion = polygon_fn(detection["mask"])
        if points is None or len(points) < 6:
            return "invalid_polygon", points, conversion
        pairs = list(zip(points[0::2], points[1::2], strict=True))
        if len(set(pairs)) < 3:
            return "invalid_polygon", points, conversion
        area2 = abs(sum(a * d - c * b for (a, b), (c, d)
                        in zip(pairs, pairs[1:] + pairs[:1], strict=True)))
        if area2 == 0:
            return "invalid_polygon", points, conversion
        return None, points, conversion
    return None, None, None


class Sanitizer:
    """Accumulates drops across a job and renders the report block."""

    def __init__(self, classes):
        self.classes = list(classes)
        self.dropped_total = 0
        self.boxes_clipped = 0
        self.by_reason = Counter()
        self.by_class = Counter()
        self._records = Counter()  # (image, class_id, reason) -> count
        self.emptied_images = []
        self.incomplete_images = []
        # Conversion accounting of masks dropped as invalid_polygon,
        # in drop order; the caller folds these into the
        # polygon_conversion block so their magnitude is not lost.
        self.polygon_drops = []

    def sanitize(self, detections, image_name, width, height, fmt, polygon_fn=None):
        """Surviving detections (box clipped to the image, counted);
        invalid ones recorded as drops."""
        kept = []
        dropped_here = 0
        for detection in detections or []:
            reason, points, conversion = _drop_reason(
                detection, self.classes, width, height, fmt, polygon_fn)
            if reason is None:
                # _drop_reason already proved overlap (box_outside_image
                # otherwise) and a representable clipped size
                # (degenerate_box otherwise). Clip before anything
                # downstream — export, manifest, preview — reads the box.
                clipped = clip_box(detection["box"], width, height)
                if clipped != [float(v) for v in detection["box"]]:
                    self.boxes_clipped += 1
                    detection["box"] = clipped
                if points is not None:
                    detection["_polygon_points"] = points
                    detection["_polygon_conversion"] = conversion
                kept.append(detection)
                continue
            if reason == "invalid_polygon" and conversion is not None:
                self.polygon_drops.append(conversion)
            dropped_here += 1
            self.dropped_total += 1
            self.by_reason[reason] += 1
            class_id = detection.get("class_id") if isinstance(detection, dict) else None
            class_name = self.classes[class_id] if _is_int(class_id) \
                and 0 <= class_id < len(self.classes) else None
            self.by_class[class_name] += 1
            self._records[(image_name, class_id if _is_int(class_id) else None,
                           class_name, reason)] += 1
        if dropped_here:
            # Lost some or all detections: potentially incomplete either
            # way. Emptied is the subset that must never pass as a
            # trusted negative.
            self.incomplete_images.append(image_name)
            if not kept and detections:
                self.emptied_images.append(image_name)
        return kept, dropped_here

    def report_block(self, duration_seconds):
        records = [
            {"image": image, "class_id": class_id, "class": class_name,
             "reason": reason, "count": count}
            for (image, class_id, class_name, reason), count
            in sorted(self._records.items(), key=lambda item: (item[0][0], str(item[0][1]), item[0][3]))
        ]
        return {
            "dropped_total": self.dropped_total,
            "boxes_clipped_to_image": self.boxes_clipped,
            "dropped_by_reason": dict(sorted(self.by_reason.items())),
            "dropped_by_class": {name: count for name, count
                                 in sorted(self.by_class.items(), key=lambda kv: str(kv[0]))},
            "drops": records[:_MAX_DROP_RECORDS],
            "drops_truncated": len(records) > _MAX_DROP_RECORDS,
            "images_potentially_incomplete": list(self.incomplete_images),
            "images_emptied_by_sanitization": list(self.emptied_images),
            "duration_seconds": round(duration_seconds, 3),
        }
