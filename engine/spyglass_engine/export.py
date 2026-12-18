"""Turn detections into COCO, YOLO detection or YOLO segmentation datasets."""

import json

import cv2
import numpy as np
from pycocotools import mask as coco_mask

from .sanitize import clip_box

FORMATS = ("coco", "yolo", "yolo-seg")


def _nearest_pair(accumulated, segment):
    """Indices (i, j) of the closest vertex pair between two polygons.

    Exact int64 search, no floating point anywhere: a subsampled
    brute force gives a real pair, hence an upper bound S0 on the
    optimal squared distance. The optimal pair therefore satisfies
    |dx| <= sqrt(S0), so sorting one polygon by x and scanning, for
    each vertex of the other, only the x-window of radius
    floor(sqrt(S0)) cannot miss it; every candidate in the window is
    scored in int64. (cv2.BFMatcher was measured and rejected for
    this: its float32 distances round distinct squared distances
    together -- 100000000 and 100000001 both report 10000.0 -- so it
    cannot guarantee the optimal pair.) When the windows would cover
    most pairs anyway, a chunked int64 brute force is cheaper; it is
    exact for the same reason. Small inputs brute-force directly.
    """
    if len(accumulated) * len(segment) <= 4096:
        distances = ((accumulated[:, None, :] - segment[None, :, :]) ** 2).sum(-1)
        i, j = np.unravel_index(np.argmin(distances), distances.shape)
        return int(i), int(j)
    step_a = max(1, len(accumulated) // 256)
    step_b = max(1, len(segment) // 256)
    seed = ((accumulated[::step_a, None, :] - segment[None, ::step_b, :]) ** 2).sum(-1)
    si, sj = np.unravel_index(np.argmin(seed), seed.shape)
    best_i, best_j = int(si) * step_a, int(sj) * step_b
    best = int(seed[si, sj])
    radius = int(best ** 0.5)
    while (radius + 1) * (radius + 1) <= best:
        radius += 1
    while radius * radius > best:
        radius -= 1
    order = np.argsort(accumulated[:, 0])
    sorted_x = accumulated[order, 0]
    lo = np.searchsorted(sorted_x, segment[:, 0] - radius)
    hi = np.searchsorted(sorted_x, segment[:, 0] + radius, side="right")
    if int((hi - lo).sum()) > 8_000_000:
        chunk = max(1, 2_000_000 // len(segment))
        for start in range(0, len(accumulated), chunk):
            distances = ((accumulated[start:start + chunk, None, :]
                          - segment[None, :, :]) ** 2).sum(-1)
            i, j = np.unravel_index(np.argmin(distances), distances.shape)
            if int(distances[i, j]) < best:
                best = int(distances[i, j])
                best_i, best_j = start + int(i), int(j)
        return best_i, best_j
    for j in range(len(segment)):
        if hi[j] <= lo[j]:
            continue
        candidates = accumulated[order[lo[j]:hi[j]]]
        distances = ((candidates - segment[j]) ** 2).sum(-1)
        k = int(np.argmin(distances))
        if int(distances[k]) < best:
            best = int(distances[k])
            best_i, best_j = int(order[lo[j] + k]), j
    return best_i, best_j


def _merge_segments(segments):
    """Join polygon segments into one polygon with zero-width seams.

    Each next segment is spliced into the accumulated polygon at the
    closest vertex pair, traversing the seam there and back, so the
    filled polygon covers every segment plus a one-pixel seam line.
    This is the established adaptation for one-polygon-per-instance
    formats; it is lossy (seam pixels are not part of the object) and
    the caller accounts for exactly how lossy.
    """
    accumulated = segments[0].astype(np.int64)
    for segment in segments[1:]:
        segment = segment.astype(np.int64)
        i, j = _nearest_pair(accumulated, segment)
        rolled = np.roll(segment, -j, axis=0)
        accumulated = np.vstack(
            [accumulated[:i + 1], rolled, rolled[:1], accumulated[i:]])
    return accumulated


def _holes(crop):
    """(count, pixels) of enclosed background regions in a mask crop.

    A hole is a 4-connected background component that does not touch
    the crop border. The crop is the mask bounding box, so background
    touching its border is outside the object by construction.
    """
    background = (1 - crop).astype(np.uint8)
    count, labels, stats, _ = cv2.connectedComponentsWithStats(
        background, connectivity=4)
    if count <= 1:
        return 0, 0
    border = set(np.unique(np.concatenate(
        [labels[0], labels[-1], labels[:, 0], labels[:, -1]]))) - {0}
    holes = [int(stats[k, cv2.CC_STAT_AREA]) for k in range(1, count)
             if k not in border]
    return len(holes), int(sum(holes))


def polygon(mask, accounting=True):
    """One YOLO-seg polygon for a mask, plus its conversion accounting.

    Every geometrically representable part of the mask is preserved:
    disconnected parts (an occluded instance) are joined into a single
    polygon with zero-width seams, whatever their size or distance --
    no area threshold, no seam-cost discard, no semantic judgement.
    Parts that cannot be a polygon at all (a single pixel, a 1px line)
    are dropped and counted. Holes cannot be represented in one
    polygon and are filled; that is counted too. The conversion is
    lossy and the returned dict says by how much, in pixels, measured
    by rasterising the exact polygon that will be serialised:

    parts / merged: representable parts, and whether they were joined
    holes / hole_pixels: enclosed background filled by the polygon
    unrepresentable_components / unrepresentable_pixels: dropped parts
    added_pixels / removed_pixels: rasterised polygon vs mask
    lossy: any of the above actually lost or invented pixels

    Returns (points, conversion); points is None when no part of the
    mask is representable. Points are flat [x1, y1, x2, y2, ...] in
    mask coordinates. This function is the single source of truth:
    the exporter serialises these points, the sanitizer judges them,
    and the preview draws them. With accounting=False the same points
    are returned without measuring hole/raster magnitudes -- the
    sanitizer and preview need the polygon, not the accounting, and
    must not pay for it twice; the conversion dict's magnitude fields
    are only meaningful with accounting=True.
    """
    mask = mask.astype(np.uint8)
    conversion = {"parts": 0, "merged": False, "holes": 0, "hole_pixels": 0,
                  "mask_pixels": 0,
                  "unrepresentable_components": 0,
                  "unrepresentable_pixels": 0,
                  "added_pixels": 0, "removed_pixels": 0, "lossy": False}
    # boundingRect, not np.nonzero: nonzero materialises every
    # foreground coordinate of a full-frame mask (measured ~40x slower).
    x0, y0, width, height = cv2.boundingRect(mask)
    if not width:
        return None, conversion
    crop = mask[y0:y0 + height, x0:x0 + width]
    if accounting:
        conversion["mask_pixels"] = int(crop.sum())
    # RETR_TREE hierarchy: parentless contours are the parts. An
    # island inside a hole is NOT a segment -- the filled outer
    # polygon already covers it, and seam-joining it would punch its
    # interior back out of the fill (measured). Its hole is counted.
    contours, hierarchy = cv2.findContours(crop, cv2.RETR_TREE,
                                           cv2.CHAIN_APPROX_SIMPLE)
    parents = hierarchy[0][:, 3] if hierarchy is not None else []
    segment_ids = {i for i, parent in enumerate(parents) if parent == -1}
    hole_contours = int(sum(1 for parent in parents if parent in segment_ids))
    segments = []
    for contour, parent in zip(contours, parents, strict=True):
        if parent != -1:
            continue
        points = contour.reshape(-1, 2)
        if len(points) >= 3 and cv2.contourArea(contour) > 0:
            segments.append(points)
        else:
            # Not a polygon: a pixel, a line, a degenerate sliver. Count
            # its pixels exactly as drawn, so the loss is on the record.
            drawn = np.zeros(crop.shape, np.uint8)
            cv2.drawContours(drawn, [contour], -1, 1, -1)
            conversion["unrepresentable_components"] += 1
            conversion["unrepresentable_pixels"] += int((drawn & crop).sum()) \
                or len(points)
    if accounting and hole_contours:
        # Exact enclosed-background pixels; only paid when a hole
        # actually exists (the hierarchy already proved existence).
        conversion["holes"], conversion["hole_pixels"] = _holes(crop)
    if not segments:
        conversion["mask_pixels"] = int(crop.sum())
        conversion["removed_pixels"] = conversion["mask_pixels"]
        conversion["lossy"] = True
        return None, conversion
    segments.sort(key=lambda s: cv2.contourArea(s.reshape(-1, 1, 2)),
                  reverse=True)
    merged = _merge_segments(segments)
    conversion["parts"] = len(segments)
    conversion["merged"] = len(segments) > 1
    if accounting:
        raster = np.zeros(crop.shape, np.uint8)
        cv2.fillPoly(raster, [merged.astype(np.int32).reshape(-1, 1, 2)], 1)
        conversion["added_pixels"] = int((raster & ~crop).sum())
        conversion["removed_pixels"] = int((crop & ~raster).sum())
    conversion["lossy"] = bool(
        conversion["merged"] or conversion["added_pixels"]
        or conversion["removed_pixels"]
        or conversion["unrepresentable_components"] or conversion["holes"])
    points = (merged + np.array([x0, y0])).reshape(-1).tolist()
    return points, conversion


def empty_polygon_conversion():
    """The report/manifest block aggregating YOLO-seg polygon conversion.

    Identical in report.json and manifest.json (the validator crosses
    them). `lossless` is always False: a polygon per instance cannot
    represent holes or sub-polygon parts, and seams add pixels. COCO
    RLE remains the lossless representation.
    """
    return {"schema_version": 1, "format": "yolo-seg", "lossless": False,
            "instances": 0, "skipped_instances": 0,
            "merged_instances": 0, "parts_joined": 0,
            "hole_instances": 0, "holes": 0, "hole_pixels_filled": 0,
            "unrepresentable_components": 0, "unrepresentable_pixels": 0,
            "added_pixels": 0, "removed_pixels": 0, "lossy_instances": 0}


POLYGON_CONVERSION_COUNTERS = (
    "instances", "skipped_instances", "merged_instances", "parts_joined",
    "hole_instances", "holes", "hole_pixels_filled",
    "unrepresentable_components", "unrepresentable_pixels",
    "added_pixels", "removed_pixels", "lossy_instances")


def accumulate_polygon_conversion(block, conversion, written):
    """Fold one instance's conversion accounting into the block.

    A skipped instance exports nothing, so every mask pixel is
    removed and none added, whatever the unexported polygon would
    have rasterised to."""
    if not written and conversion.get("mask_pixels"):
        conversion = {**conversion, "added_pixels": 0,
                      "removed_pixels": conversion["mask_pixels"],
                      "lossy": True}
    if written:
        block["instances"] += 1
    else:
        block["skipped_instances"] += 1
    if conversion["merged"]:
        block["merged_instances"] += 1
        block["parts_joined"] += conversion["parts"] - 1
    if conversion["holes"]:
        block["hole_instances"] += 1
        block["holes"] += conversion["holes"]
        block["hole_pixels_filled"] += conversion["hole_pixels"]
    block["unrepresentable_components"] += conversion["unrepresentable_components"]
    block["unrepresentable_pixels"] += conversion["unrepresentable_pixels"]
    block["added_pixels"] += conversion["added_pixels"]
    block["removed_pixels"] += conversion["removed_pixels"]
    if conversion["lossy"]:
        block["lossy_instances"] += 1
    return block


def merge_polygon_conversion(block, other):
    """Aggregate one frame's block into the job block.

    Only the explicit counters sum: schema_version, format and
    lossless describe the block, they are not magnitudes."""
    for key in POLYGON_CONVERSION_COUNTERS:
        block[key] += other[key]
    return block


def rle(mask):
    encoded = coco_mask.encode(np.asfortranarray(mask.astype(np.uint8)))
    encoded["counts"] = encoded["counts"].decode("ascii")
    return encoded


def yolo_lines(detections, width, height, segmentation):
    """YOLO label lines with coordinates normalised to 0-1.

    Returns (lines, written, polygon_conversion). `written` holds the
    detections that produced a line: YOLO-seg skips a mask without a
    valid polygon, and everything that describes the dataset must skip
    it too. `polygon_conversion` is the magnitude accounting block for
    segmentation, None for detection (no polygon conversion happens).

    Order is a contract: lines and `written` preserve input order, so
    line i describes written[i]. The pipeline builds the manifest
    objects from `written` in that order, and the validator pairs
    label line i with manifest object i on that basis.
    """
    lines, written = [], []
    conversion = empty_polygon_conversion() if segmentation else None
    clamp = lambda v: min(1.0, max(0.0, v))
    for d in detections:
        if segmentation:
            # The sanitizer already judged (and accounted) the exact
            # polygon for survivors; reuse it instead of recomputing
            # a second, potentially divergent conversion.
            points = d.get("_polygon_points")
            stats = d.get("_polygon_conversion")
            if points is None or stats is None:
                points, stats = polygon(d["mask"])
            accumulate_polygon_conversion(conversion, stats, points is not None)
            if points is None:
                continue
            values = [clamp(v / (width if i % 2 == 0 else height)) for i, v in enumerate(points)]
        else:
            # The sanitizer already clipped (and counted) this box;
            # re-applying the same rule keeps a direct export call
            # from writing a box past the edge. Clipping the corners
            # first is what makes the normalised centre/size describe
            # the visible part — clamping centre and size separately
            # (the clamp below) cannot.
            x0, y0, x1, y1 = clip_box(d["box"], width, height)
            values = [clamp((x0 + x1) / 2 / width), clamp((y0 + y1) / 2 / height),
                      clamp((x1 - x0) / width), clamp((y1 - y0) / height)]
        lines.append(" ".join([str(d["class_id"]), *(f"{v:.6f}" for v in values)]))
        written.append(d)
    return lines, written, conversion


def coco(classes, records):
    """records: [(file_name, width, height, detections)]. Masks are stored losslessly as RLE.

    Order is a contract: annotations are written grouped by record,
    detections in input order, so an image's annotation i describes
    the same detection as its manifest object i — the pairing the
    validator checks.
    """
    out = {"images": [], "annotations": [],
           "categories": [{"id": i + 1, "name": name} for i, name in enumerate(classes)]}
    for image_id, (file_name, width, height, detections) in enumerate(records, 1):
        out["images"].append({"id": image_id, "file_name": file_name, "width": width, "height": height})
        for d in detections:
            # Same safeguard as yolo_lines: sanitizer-clipped already,
            # clipped again here so COCO never carries a box past the
            # edge. Mask RLE and area below stay exact and untouched.
            x0, y0, x1, y1 = clip_box(d["box"], width, height)
            out["annotations"].append({
                "id": len(out["annotations"]) + 1, "image_id": image_id, "category_id": d["class_id"] + 1,
                "bbox": [x0, y0, x1 - x0, y1 - y0], "segmentation": rle(d["mask"]),
                "area": int(d["mask"].sum()), "iscrowd": 0, "score": d["score"]})
    return out


SCORE_FIELDS = ("localization_score", "concept_presence_score", "combined_score")


GEOMETRY_SOURCE = {
    # COCO stores the mask losslessly as RLE: geometry describes the
    # delivered annotation exactly.
    "coco": "delivered_mask_rle",
    # YOLO detection delivers only the box; mask geometry describes
    # the source mask the box came from, not a delivered mask.
    "yolo": "source_mask",
    # YOLO-seg delivers one polygon per instance, a lossy conversion
    # (holes filled, parts seam-joined, sub-polygon parts dropped;
    # magnitudes in polygon_conversion). Geometry describes the
    # source mask BEFORE that conversion, never the polygon.
    "yolo-seg": "source_mask_pre_polygon_conversion",
}


def mask_telemetry(detection, width, height, fmt="coco"):
    """Per-annotation score factors + mask geometry for the manifest.

    Additive telemetry only: COCO/YOLO bytes do not change, and the
    manifest object i still describes annotation/label i. Score factors
    are copied unrounded when the predictor supplied them (None from a
    legacy combined-only call stays None -- unknown, not invented; a
    predictor that supplies no factors at all omits the keys, keeping
    its manifest byte-identical). Geometry is measured from the mask:
    real pixel area, fill ratio of the mask's own bounding box,
    8-connected component count, and IoU between the predicted box
    (clipped to the image, as exported) and the mask-derived box --
    the signals that separate a confident solid instance from a
    fragmented or box/mask-disagreeing one. `geometry_source` states
    what that geometry describes per format (see GEOMETRY_SOURCE):
    only COCO's RLE delivers the measured mask itself; YOLO-seg's
    polygon is a lossy conversion of it.
    """
    telemetry = {field: detection[field] for field in SCORE_FIELDS
                 if field in detection}
    telemetry["geometry_source"] = GEOMETRY_SOURCE[fmt]
    mask = detection["mask"]
    # Crop first, count second. Row/column any() finds the mask extent
    # without materialising a full-frame uint8 copy (measured ~5x
    # cheaper than astype+boundingRect at 1080p); every later pass
    # (area, components) runs on the crop only, not the full frame
    # per object -- at London scale that is the difference between
    # scanning 34.1B positions once and scanning them three times.
    cols = np.flatnonzero(mask.any(axis=0))
    if not len(cols):
        telemetry.update({"mask_area_px": 0, "mask_bbox_xyxy": None,
                          "mask_bbox_ratio": 0.0,
                          "connected_components": 0,
                          "box_mask_bbox_iou": 0.0})
        return telemetry
    rows = np.flatnonzero(mask.any(axis=1))
    x0, x1 = int(cols[0]), int(cols[-1]) + 1
    y0, y1 = int(rows[0]), int(rows[-1]) + 1
    box_w, box_h = x1 - x0, y1 - y0
    crop = mask[y0:y1, x0:x1].astype(np.uint8)
    area = int(np.count_nonzero(crop))
    telemetry["mask_area_px"] = area
    mask_box = [x0, y0, x0 + box_w, y0 + box_h]
    components, _ = cv2.connectedComponents(crop, connectivity=8)
    px0, py0, px1, py1 = clip_box(detection["box"], width, height)
    inter_w = max(0.0, min(px1, mask_box[2]) - max(px0, mask_box[0]))
    inter_h = max(0.0, min(py1, mask_box[3]) - max(py0, mask_box[1]))
    intersection = inter_w * inter_h
    union = ((px1 - px0) * (py1 - py0) + box_w * box_h - intersection)
    telemetry.update({
        "mask_bbox_xyxy": mask_box,
        "mask_bbox_ratio": round(area / (box_w * box_h), 6),
        "connected_components": int(components - 1),
        "box_mask_bbox_iou": round(intersection / union, 6) if union > 0 else 0.0,
    })
    return telemetry


def write_json(path, value):
    path.write_text(json.dumps(value, indent=2, ensure_ascii=False) + "\n")
