"""Structural self-validation of a written dataset, before delivery.

The validator reads the files actually on disk (images, annotations or
labels, manifest.json, report.json) — never the in-memory structures that
produced them — so a regression anywhere between inference and export is
caught by an independent read. It is deterministic, CPU-only and uses no
model: semantic quality (is this really the requested object?) is
explicitly out of scope and declared as not validated.

Two levels, deliberately separated:

- Structural integrity (blocking): referenced files exist, IDs are unique
  and references resolve, class IDs are in range, coordinates are finite
  and valid, boxes are non-degenerate and inside the image, RLE masks
  and polygons are valid, and counts agree across the annotation files,
  manifest and report. A failure here means the artifact itself is
  corrupt; the job fails and nothing is delivered or charged. Boxes
  past the edge belong here, not in warnings: the sanitizer clips every
  delivered box to the visible part, so one past the edge in the
  written files is a regression or corruption, and delivering it with
  a warning is how invalid boxes once shipped.
- Statistical quality (warnings only): empty images, classes without
  annotations, class imbalance, exact-duplicate image files. Negative
  images, rare classes and a dataset with zero detections are
  legitimate and never block delivery.
"""

import hashlib
import json
import math
import re
import time
from collections import Counter
from pathlib import Path

from PIL import Image

FORMATS = ("coco", "yolo", "yolo-seg")
# Sanitization drop reasons that prove no instance was lost, so they
# must not invalidate class coverage. Restated from coverage.py for
# this independent read; a test pins the two copies equal.
_NON_INVALIDATING_DROP_REASONS = frozenset({
    "duplicate",
    "duplicate_detection",
    "box_outside_image",
})
_MAX_ISSUES = 100
_EPS = 1e-6


class DatasetValidationError(RuntimeError):
    """The written dataset failed structural validation; do not deliver it."""

    def __init__(self, validation):
        self.validation = validation
        codes = ", ".join(sorted({error["code"] for error in validation["errors"]}))
        super().__init__(f"dataset failed structural validation: {codes}")


class _Issues:
    """Errors and warnings, each capped at _MAX_ISSUES entries in total,
    truncation note included."""

    def __init__(self):
        self.errors = []
        self.warnings = []
        self._error_total = 0
        self._warning_total = 0

    def error(self, code, message):
        self._error_total += 1
        if len(self.errors) < _MAX_ISSUES - 1:
            self.errors.append({"code": code, "message": message})

    def warning(self, code, message):
        self._warning_total += 1
        if len(self.warnings) < _MAX_ISSUES - 1:
            self.warnings.append({"code": code, "message": message})

    def finish(self):
        if self._error_total > len(self.errors):
            self.errors.append({"code": "errors_truncated",
                                "message": f"{self._error_total} structural errors in total; "
                                           f"only the first {len(self.errors)} are listed"})
        if self._warning_total > len(self.warnings):
            self.warnings.append({"code": "warnings_truncated",
                                  "message": f"{self._warning_total} warnings in total; "
                                             f"only the first {len(self.warnings)} are listed"})


def _is_int(value):
    return isinstance(value, int) and not isinstance(value, bool)


def _is_number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def _load_json(path, issues):
    try:
        value = json.loads(path.read_text())
    except FileNotFoundError:
        issues.error("missing_file", f"{path.name} is missing")
        return None
    except (OSError, ValueError) as error:
        issues.error("unreadable_json", f"{path.name} cannot be parsed: {error}")
        return None
    if not isinstance(value, dict):
        issues.error("invalid_json", f"{path.name} must contain a JSON object")
        return None
    return value


def _safe_relative(output, relative):
    """Path inside output for a dataset-relative name, or None if it escapes."""
    if not isinstance(relative, str) or not relative:
        return None
    path = (output / relative).resolve()
    return path if path.is_relative_to(output.resolve()) else None


def _check_box(box, width, height, where, issues, count_beyond=True):
    """COCO/manifest pixel box [x, y, w, h] or [x0, y0, x1, y1] already normalised to xywh.

    count_beyond=False for the manifest copy of a box the annotation
    file also carries (COCO/YOLO): the delivered box is judged once,
    where it is delivered, not once per file that repeats it. For
    YOLO-seg the label carries a polygon, not a box, so the manifest
    box is the only one and is judged there."""
    if not (isinstance(box, list) and len(box) == 4 and all(_is_number(v) for v in box)):
        issues.error("invalid_box", f"{where}: box must be four finite numbers, got {box!r}")
        return
    x, y, w, h = box
    if w <= 0 or h <= 0:
        issues.error("degenerate_box", f"{where}: box has non-positive area (w={w}, h={h})")
    if count_beyond and (x < -_EPS or y < -_EPS
                         or x + w > width + _EPS or y + h > height + _EPS):
        issues.error("box_extends_beyond_image",
                     f"{where}: box [{x}, {y}, {w}, {h}] extends past the "
                     f"{width}x{height} image edge")


def _rle_runs(counts):
    """Run lengths of a COCO RLE mask, or None when the encoding is invalid.

    Decodes only the run lengths — never the bitmap — so validating a mask
    costs O(runs), not O(pixels). The compressed string form is the COCO
    differential variable-length encoding pycocotools writes.
    """
    if isinstance(counts, list):
        return counts if all(_is_int(c) and c >= 0 for c in counts) else None
    if not isinstance(counts, str) or not counts:
        return None
    runs, position = [], 0
    while position < len(counts):
        value, shift = 0, 0
        while True:
            if position >= len(counts):
                return None
            chunk = ord(counts[position]) - 48
            position += 1
            if chunk < 0 or chunk > 0x7F:
                return None
            value |= (chunk & 0x1F) << shift
            shift += 5
            if not chunk & 0x20:
                if chunk & 0x10:
                    value |= -1 << shift
                break
        if len(runs) > 2:
            value += runs[-2]
        if value < 0:
            return None
        runs.append(value)
    return runs


def _check_rle(segmentation, width, height, area, where, issues):
    if not isinstance(segmentation, dict):
        issues.error("invalid_rle", f"{where}: segmentation must be an RLE object")
        return
    size = segmentation.get("size")
    if size != [height, width]:
        issues.error("invalid_rle", f"{where}: RLE size {size!r} does not match image {width}x{height}")
        return
    runs = _rle_runs(segmentation.get("counts"))
    if runs is None:
        issues.error("invalid_rle", f"{where}: RLE counts cannot be decoded")
        return
    if sum(runs) != width * height:
        issues.error("invalid_rle",
                     f"{where}: RLE runs sum to {sum(runs)}, image has {width * height} pixels")
        return
    foreground = sum(runs[1::2])
    if foreground == 0:
        issues.error("empty_mask", f"{where}: mask has no foreground pixels")
    elif _is_number(area) and area != foreground:
        issues.error("area_mismatch", f"{where}: area {area} does not match mask pixels {foreground}")


def _check_polygon(points, width, height, where, issues):
    """Flat [x1, y1, x2, y2, ...] pixel polygon (COCO list segmentation)."""
    if not (isinstance(points, list) and len(points) >= 6 and len(points) % 2 == 0
            and all(_is_number(v) for v in points)):
        issues.error("invalid_polygon", f"{where}: polygon needs at least 3 finite points")
        return
    pairs = list(zip(points[0::2], points[1::2], strict=True))
    if len(set(pairs)) < 3:
        issues.error("invalid_polygon", f"{where}: polygon has fewer than 3 distinct points")
    if any(not (-_EPS <= x <= width + _EPS and -_EPS <= y <= height + _EPS) for x, y in pairs):
        issues.error("invalid_polygon", f"{where}: polygon point outside the image")
    area2 = abs(sum(x1 * y2 - x2 * y1 for (x1, y1), (x2, y2) in zip(pairs, pairs[1:] + pairs[:1], strict=True)))
    if area2 == 0:
        issues.error("invalid_polygon", f"{where}: polygon has zero area")


def _boxes_match(delivered, repeated, tolerance):
    """Annotation i is manifest object i: same class, box within tolerance.

    Order is an exporter contract, not an accident to search around:
    the pipeline builds the manifest objects from the same detections
    list, in the same order, that export.yolo_lines turns into label
    lines (its `written` preserves input order, and the manifest is
    built from `written`) and that export.coco turns into annotations
    (records and detections in order, grouped by image). Pairing by
    position is therefore exact — and it is also what ties a manifest
    score, which lives nowhere else, to its label line.

    Any search over the boxes can pair one with the wrong twin and
    then fail its partner: two same-class boxes 0.01px apart in a 4K
    frame reconstruct from 6-decimal YOLO labels to within tolerance
    (2e-6 * 3840 = 0.00768px) of each other, and a greedy bucket match
    grabbed the twin first, leaving the second box unmatched — a
    valid job dying as box_mismatch after inference, in one detection
    order but not the other. A reordered manifest or label file is a
    divergence from the exporter contract and reports box_mismatch.
    """
    return len(delivered) == len(repeated) and all(
        delivered_class == repeated_class
        and all(abs(a - b) <= tolerance
                for a, b in zip(delivered_box, repeated_box, strict=True))
        for (delivered_class, delivered_box), (repeated_class, repeated_box)
        in zip(delivered, repeated, strict=True))


# What mask geometry in the manifest describes, per format. Mirrors
# export.GEOMETRY_SOURCE (validate stays cv2-free, so no import; a test
# pins the two dicts equal). Only COCO RLE delivers the measured mask;
# YOLO-seg geometry is the source mask before the lossy polygon
# conversion, and claiming otherwise is a contract error.
_GEOMETRY_SOURCE = {
    "coco": "delivered_mask_rle",
    "yolo": "source_mask",
    "yolo-seg": "source_mask_pre_polygon_conversion",
}

_TELEMETRY_FIELDS = ("localization_score", "concept_presence_score",
                     "combined_score", "mask_area_px", "mask_bbox_xyxy",
                     "mask_bbox_ratio", "connected_components",
                     "box_mask_bbox_iou", "geometry_source")


def _check_telemetry(obj, fmt, width, height, name, issues):
    """Score/mask telemetry, when present, must be internally consistent.

    Optional for older datasets (no telemetry at all stays valid), but
    a partial or self-contradicting block is corruption: mask_bbox
    inside the image, area within its bbox, ratio == area/bbox area,
    components between 1 and area, box/mask IoU recomputed from the
    two boxes, combined == localization x presence, and geometry
    labelled with what it actually describes for this format.
    """
    if not any(field in obj for field in _TELEMETRY_FIELDS):
        return
    where = f"{name} manifest object telemetry"
    for field in ("localization_score", "concept_presence_score",
                  "combined_score", "mask_bbox_ratio", "box_mask_bbox_iou"):
        if field in obj and obj[field] is not None and not (
                _is_number(obj[field]) and 0 <= obj[field] <= 1):
            issues.error("invalid_telemetry",
                         f"{where}: {field} {obj[field]!r} is not a finite number in 0..1")
    for field in ("mask_area_px", "connected_components"):
        if field in obj and not (_is_int(obj[field]) and obj[field] >= 0):
            issues.error("invalid_telemetry",
                         f"{where}: {field} {obj[field]!r} is not a non-negative integer")
    factors = [obj.get(field) for field in
               ("localization_score", "concept_presence_score", "combined_score")]
    # 0.01, not exact: inference runs bf16 autocast, so factors and
    # product are separately rounded bf16 values (ulp 0.0078 at 1.0);
    # measured on real SAM 3 output, product-of-factors vs combined
    # differs by ~6e-4. Corruption (a swapped/invented factor) is
    # orders of magnitude larger.
    if all(_is_number(v) for v in factors) and abs(factors[0] * factors[1] - factors[2]) > 0.01:
        issues.error("invalid_telemetry",
                     f"{where}: combined_score {factors[2]!r} != localization x presence")
    expected_source = _GEOMETRY_SOURCE.get(fmt)
    if "mask_area_px" in obj and obj.get("geometry_source") != expected_source:
        issues.error("invalid_telemetry",
                     f"{where}: geometry_source {obj.get('geometry_source')!r} "
                     f"!= {expected_source!r} for format {fmt!r}")
    area, components = obj.get("mask_area_px"), obj.get("connected_components")
    mask_box = obj.get("mask_bbox_xyxy")
    if _is_int(area) and _is_int(components):
        if (area == 0) != (components == 0) or components > max(area, 0):
            issues.error("invalid_telemetry",
                         f"{where}: connected_components {components} inconsistent "
                         f"with mask_area_px {area}")
    if "mask_bbox_xyxy" not in obj:
        if "mask_area_px" in obj:
            issues.error("invalid_telemetry", f"{where}: mask_bbox_xyxy missing")
        return
    if area == 0:
        if mask_box is not None or obj.get("mask_bbox_ratio") not in (0, 0.0) \
                or obj.get("box_mask_bbox_iou") not in (0, 0.0):
            issues.error("invalid_telemetry",
                         f"{where}: empty mask must carry null bbox and zero ratio/iou")
        return
    if not (isinstance(mask_box, list) and len(mask_box) == 4
            and all(_is_int(v) for v in mask_box)):
        issues.error("invalid_telemetry",
                     f"{where}: mask_bbox_xyxy {mask_box!r} is not four integers")
        return
    x0, y0, x1, y1 = mask_box
    if not (0 <= x0 < x1 <= width and 0 <= y0 < y1 <= height):
        issues.error("invalid_telemetry",
                     f"{where}: mask_bbox_xyxy {mask_box} outside {width}x{height} image")
        return
    bbox_area = (x1 - x0) * (y1 - y0)
    if _is_int(area) and not 0 < area <= bbox_area:
        issues.error("invalid_telemetry",
                     f"{where}: mask_area_px {area} outside 1..{bbox_area} (its bbox)")
    ratio = obj.get("mask_bbox_ratio")
    if _is_int(area) and _is_number(ratio) and abs(ratio - area / bbox_area) > 1e-6:
        issues.error("invalid_telemetry",
                     f"{where}: mask_bbox_ratio {ratio!r} != area/bbox_area {area / bbox_area}")
    box, iou = obj.get("box_xyxy"), obj.get("box_mask_bbox_iou")
    if _is_number(iou) and isinstance(box, list) and len(box) == 4 \
            and all(_is_number(v) for v in box):
        px0, py0 = max(0.0, box[0]), max(0.0, box[1])
        px1, py1 = min(float(width), box[2]), min(float(height), box[3])
        inter = (max(0.0, min(px1, x1) - max(px0, x0))
                 * max(0.0, min(py1, y1) - max(py0, y0)))
        union = (px1 - px0) * (py1 - py0) + bbox_area - inter
        expected_iou = inter / union if union > 0 else 0.0
        if abs(iou - expected_iou) > 1e-6:
            issues.error("invalid_telemetry",
                         f"{where}: box_mask_bbox_iou {iou!r} != recomputed {expected_iou}")


def _manifest_images(output, manifest, classes, issues, count_beyond, fmt=None):
    """Per-image facts from manifest.json, cross-checked against the files on disk."""
    entries = manifest.get("images")
    if not isinstance(entries, list) or not entries:
        issues.error("invalid_manifest", "manifest.json images must be a non-empty list")
        return []
    images, seen = [], set()
    for entry in entries:
        if not isinstance(entry, dict):
            issues.error("invalid_manifest", f"manifest image entry is not an object: {entry!r}")
            continue
        name = entry.get("image")
        if name in seen:
            issues.error("duplicate_image", f"manifest lists {name} more than once")
            continue
        seen.add(name)
        width, height = entry.get("width"), entry.get("height")
        if not (_is_int(width) and width > 0 and _is_int(height) and height > 0):
            issues.error("invalid_dimensions", f"{name}: manifest dimensions {width}x{height} are invalid")
            continue
        path = _safe_relative(output, name)
        if path is None:
            issues.error("unsafe_path", f"manifest image path escapes the dataset: {name!r}")
            continue
        if not path.is_file():
            issues.error("missing_image", f"referenced image {name} does not exist")
        else:
            try:
                with Image.open(path) as opened:
                    actual = opened.size
                    opened.verify()
                if actual != (width, height):
                    issues.error("dimension_mismatch",
                                 f"{name}: file is {actual[0]}x{actual[1]}, manifest says {width}x{height}")
            except Exception as error:
                issues.error("unreadable_image", f"{name}: cannot be read as an image ({error})")
        objects = entry.get("objects")
        if not isinstance(objects, list):
            issues.error("invalid_manifest", f"{name}: manifest objects must be a list")
            objects = []
        boxes = []
        for obj in objects:
            if not isinstance(obj, dict) or not _is_int(obj.get("class_id")) \
                    or not 0 <= obj["class_id"] < len(classes):
                issues.error("invalid_class_id",
                             f"{name}: manifest object class_id {obj.get('class_id') if isinstance(obj, dict) else obj!r} "
                             f"is outside 0..{len(classes) - 1}")
                continue
            if "score" in obj and not (_is_number(obj["score"]) and 0 <= obj["score"] <= 1):
                issues.error("invalid_score", f"{name}: score {obj['score']!r} is not a finite number in 0..1")
            _check_telemetry(obj, fmt, width, height, name, issues)
            box = obj.get("box_xyxy")
            if isinstance(box, list) and len(box) == 4 and all(_is_number(v) for v in box):
                _check_box([box[0], box[1], box[2] - box[0], box[3] - box[1]], width, height,
                           f"{name} manifest object", issues,
                           count_beyond=count_beyond)
                boxes.append((obj["class_id"], [float(v) for v in box]))
            else:
                issues.error("invalid_box", f"{name}: manifest box_xyxy must be four finite numbers")
        dropped = entry.get("dropped_detections", 0)
        if not (_is_int(dropped) and dropped >= 0):
            issues.error("invalid_manifest", f"{name}: dropped_detections {dropped!r} is invalid")
            dropped = 0
        potentially_incomplete = entry.get("potentially_incomplete", False)
        if potentially_incomplete is not True and potentially_incomplete is not False:
            issues.error("invalid_manifest", f"{name}: potentially_incomplete must be a boolean")
            potentially_incomplete = False
        if potentially_incomplete and not dropped:
            issues.error("invalid_manifest",
                         f"{name}: potentially_incomplete requires dropped detections")
        if dropped and not potentially_incomplete:
            issues.error("invalid_manifest",
                         f"{name}: lost detections to sanitization but not flagged "
                         "potentially_incomplete")
        images.append({"name": name, "path": path, "width": width, "height": height,
                       "objects": len(objects), "boxes": boxes, "dropped": dropped,
                       "potentially_incomplete": potentially_incomplete,
                       "per_class": Counter(o["class_id"] for o in objects
                                            if isinstance(o, dict) and _is_int(o.get("class_id"))
                                            and 0 <= o["class_id"] < len(classes))})
    on_disk = {f"images/{p.name}" for p in (output / "images").glob("*") if p.is_file()} \
        if (output / "images").is_dir() else set()
    for extra in sorted(on_disk - seen):
        issues.error("unlisted_image", f"{extra} is on disk but not in manifest.json")
    return images


def _check_coco(output, classes, images, issues):
    coco = _load_json(output / "annotations.json", issues)
    if coco is None:
        return None
    categories = coco.get("categories")
    if not isinstance(categories, list):
        issues.error("invalid_coco", "annotations.json categories must be a list")
        return None
    category_ids = [c.get("id") if isinstance(c, dict) else None for c in categories]
    if len(set(category_ids)) != len(category_ids) or not all(_is_int(i) for i in category_ids):
        issues.error("duplicate_category_id", f"COCO category IDs are not unique integers: {category_ids}")
    names = [c.get("name") if isinstance(c, dict) else None for c in categories]
    if names != classes:
        issues.error("class_mismatch", f"COCO categories {names} do not match manifest classes {classes}")
    # class index of each category, by position: category_id -> manifest class order
    class_of = {cid: index for index, cid in enumerate(category_ids) if _is_int(cid)}

    coco_images = coco.get("images")
    if not isinstance(coco_images, list):
        issues.error("invalid_coco", "annotations.json images must be a list")
        return None
    by_id, file_names = {}, []
    for image in coco_images:
        if not isinstance(image, dict) or not _is_int(image.get("id")):
            issues.error("invalid_coco", f"COCO image entry has no integer id: {image!r}")
            continue
        if image["id"] in by_id:
            issues.error("duplicate_image_id", f"COCO image ID {image['id']} appears more than once")
            continue
        by_id[image["id"]] = image
        file_names.append(image.get("file_name"))
    if len(set(file_names)) != len(file_names):
        issues.error("duplicate_image", "COCO file_name values are not unique")
    manifest_by_name = {image["name"]: image for image in images}
    if set(file_names) != set(manifest_by_name):
        issues.error("image_mismatch", "COCO images do not match the manifest image set")
    for image in by_id.values():
        entry = manifest_by_name.get(image.get("file_name"))
        if entry and (image.get("width"), image.get("height")) != (entry["width"], entry["height"]):
            issues.error("dimension_mismatch",
                         f"{image.get('file_name')}: COCO dimensions "
                         f"{image.get('width')}x{image.get('height')} != manifest {entry['width']}x{entry['height']}")

    annotations = coco.get("annotations")
    if not isinstance(annotations, list):
        issues.error("invalid_coco", "annotations.json annotations must be a list")
        return None
    seen_ids, per_image, per_class = set(), Counter(), Counter()
    boxes = {}
    for ann in annotations:
        if not isinstance(ann, dict):
            issues.error("invalid_coco", f"COCO annotation is not an object: {ann!r}")
            continue
        where = f"COCO annotation {ann.get('id')}"
        if not _is_int(ann.get("id")) or ann["id"] in seen_ids:
            issues.error("duplicate_annotation_id", f"{where}: annotation IDs must be unique integers")
        seen_ids.add(ann.get("id"))
        image = by_id.get(ann.get("image_id"))
        if image is None:
            issues.error("invalid_image_ref", f"{where}: image_id {ann.get('image_id')!r} does not exist")
            continue
        if ann.get("category_id") not in class_of:
            issues.error("invalid_category_ref",
                         f"{where}: category_id {ann.get('category_id')!r} does not exist")
            continue
        entry = manifest_by_name.get(image.get("file_name"))
        width, height = (entry["width"], entry["height"]) if entry else (image.get("width"), image.get("height"))
        if not (_is_int(width) and _is_int(height)):
            continue
        per_image[image["file_name"]] += 1
        per_class[class_of[ann["category_id"]]] += 1
        _check_box(ann.get("bbox"), width, height, where, issues)
        bbox = ann.get("bbox")
        if isinstance(bbox, list) and len(bbox) == 4 and all(_is_number(v) for v in bbox):
            boxes.setdefault(image["file_name"], []).append(
                (class_of[ann["category_id"]],
                 [bbox[0], bbox[1], bbox[0] + bbox[2], bbox[1] + bbox[3]]))
        if not (_is_number(ann.get("area")) and ann["area"] >= 0):
            issues.error("invalid_area", f"{where}: area {ann.get('area')!r} is not a finite non-negative number")
        if ann.get("iscrowd") not in (0, 1):
            issues.error("invalid_iscrowd", f"{where}: iscrowd must be 0 or 1")
        if "score" in ann and not (_is_number(ann["score"]) and 0 <= ann["score"] <= 1):
            issues.error("invalid_score", f"{where}: score {ann['score']!r} is not a finite number in 0..1")
        segmentation = ann.get("segmentation")
        if isinstance(segmentation, dict):
            _check_rle(segmentation, width, height, ann.get("area"), where, issues)
        elif isinstance(segmentation, list) and segmentation:
            for polygon in segmentation:
                _check_polygon(polygon, width, height, where, issues)
        else:
            issues.error("invalid_segmentation", f"{where}: segmentation is missing or malformed")
    return {"total": len(annotations), "per_image": per_image,
            "per_class": per_class, "boxes": boxes, "box_tolerance": 1e-6}


def _yaml_names(output, issues):
    path = output / "data.yaml"
    if not path.is_file():
        issues.error("missing_file", "data.yaml is missing")
        return None
    names, in_names = {}, False
    for line in path.read_text().splitlines():
        if re.match(r"^names:\s*$", line):
            in_names = True
            continue
        if in_names:
            match = re.match(r"^\s+(\d+):\s+(.+)$", line)
            if not match:
                break
            raw = match.group(2).strip()
            try:
                names[int(match.group(1))] = json.loads(raw)
            except ValueError:
                names[int(match.group(1))] = raw.strip("'\"")
    if not names or sorted(names) != list(range(len(names))):
        issues.error("invalid_data_yaml", f"data.yaml names must be indexed 0..n-1, got {sorted(names)}")
        return None
    return [names[i] for i in range(len(names))]


def _check_yolo(output, fmt, classes, images, issues):
    names = _yaml_names(output, issues)
    if names is not None and names != classes:
        issues.error("class_mismatch", f"data.yaml names {names} do not match manifest classes {classes}")
    labels_dir = output / "labels"
    expected = {}
    for image in images:
        stem = Path(image["name"]).stem
        expected[f"labels/{stem}.txt"] = image
    on_disk = {f"labels/{p.name}" for p in labels_dir.glob("*") if p.is_file()} if labels_dir.is_dir() else set()
    for extra in sorted(on_disk - set(expected)):
        issues.error("unlisted_label", f"{extra} is on disk but has no matching image")
    total, per_image, per_class = 0, Counter(), Counter()
    boxes = {}
    for relative, image in expected.items():
        path = output / relative
        if not path.is_file():
            issues.error("missing_label", f"label file {relative} for {image['name']} does not exist")
            per_image[image["name"]] = 0
            continue
        count = 0
        for number, line in enumerate(path.read_text().splitlines(), 1):
            if not line.strip():
                continue
            where = f"{relative}:{number}"
            tokens = line.split()
            try:
                class_id = int(tokens[0])
                coords = [float(t) for t in tokens[1:]]
            except (IndexError, ValueError):
                issues.error("invalid_label", f"{where}: cannot parse label line {line!r}")
                continue
            if str(class_id) != tokens[0] or not 0 <= class_id < len(classes):
                issues.error("invalid_class_id",
                             f"{where}: class ID {tokens[0]!r} is outside 0..{len(classes) - 1}")
                continue
            if not all(math.isfinite(c) for c in coords):
                issues.error("invalid_coordinate", f"{where}: coordinates must be finite")
                continue
            if any(not -_EPS <= c <= 1 + _EPS for c in coords):
                issues.error("coordinate_out_of_range", f"{where}: coordinates must lie in 0..1")
                continue
            if fmt == "yolo":
                if len(coords) != 4:
                    issues.error("invalid_label", f"{where}: detection label needs 4 coordinates, got {len(coords)}")
                    continue
                cx, cy, w, h = coords
                if w <= 0 or h <= 0:
                    issues.error("degenerate_box", f"{where}: box has non-positive area (w={w}, h={h})")
                    continue
                if cx - w / 2 < -_EPS or cy - h / 2 < -_EPS or cx + w / 2 > 1 + _EPS or cy + h / 2 > 1 + _EPS:
                    issues.error("box_extends_beyond_image",
                                 f"{where}: box extends past the image edge "
                                 f"(cx={cx}, cy={cy}, w={w}, h={h})")
                # Back to pixels for the manifest cross-check. The
                # 6-decimal label rounding moves a corner by at most
                # ~1e-6 of the image size; box_tolerance covers it.
                boxes.setdefault(image["name"], []).append(
                    (class_id, [(cx - w / 2) * image["width"],
                                (cy - h / 2) * image["height"],
                                (cx + w / 2) * image["width"],
                                (cy + h / 2) * image["height"]]))
            else:
                if len(coords) < 6 or len(coords) % 2:
                    issues.error("invalid_polygon",
                                 f"{where}: polygon needs at least 3 points, got {len(coords) // 2}")
                    continue
                pairs = list(zip(coords[0::2], coords[1::2], strict=True))
                if len(set(pairs)) < 3:
                    issues.error("invalid_polygon", f"{where}: polygon has fewer than 3 distinct points")
                    continue
                area2 = abs(sum(x1 * y2 - x2 * y1
                                for (x1, y1), (x2, y2) in zip(pairs, pairs[1:] + pairs[:1], strict=True)))
                if area2 == 0:
                    issues.error("invalid_polygon", f"{where}: polygon has zero area")
                    continue
            count += 1
            per_class[class_id] += 1
        per_image[image["name"]] = count
        total += count
    tolerance = 2e-6 * max((max(i["width"], i["height"]) for i in images), default=1)
    return {"total": total, "per_image": per_image, "per_class": per_class,
            "boxes": boxes, "box_tolerance": tolerance}


def _warnings(images, classes, per_class, issues):
    total = sum(per_class.values())
    empty = [image["name"] for image in images if image["objects"] == 0]
    incomplete = [image["name"] for image in images if image.get("potentially_incomplete")]
    emptied = [name for name in incomplete if name in set(empty)]
    genuine_empty = [name for name in empty if name not in set(emptied)]
    if incomplete:
        issues.warning("potentially_incomplete_images",
                       f"{len(incomplete)} images lost detections to sanitization and are "
                       f"potentially incomplete ({len(emptied)} lost every detection and are "
                       "not trusted negatives)")
    if total == 0 and emptied:
        issues.warning("zero_objects_after_sanitization",
                       "dataset contains no detections because every detection was dropped as "
                       "structurally invalid; it must not be treated as a trusted negative dataset")
    elif total == 0:
        issues.warning("zero_objects", "dataset contains no detections; it is delivered as a negative dataset")
    elif genuine_empty:
        issues.warning("images_without_detections",
                       f"{len(genuine_empty)} of {len(images)} images have no detections")
    missing = [classes[i] for i in range(len(classes)) if per_class.get(i, 0) == 0]
    if missing and total:
        issues.warning("classes_without_annotations", f"no annotations for: {', '.join(missing)}")
    present = [per_class[i] for i in range(len(classes)) if per_class.get(i, 0) > 0]
    if len(present) > 1 and max(present) >= 10 * min(present):
        issues.warning("class_imbalance",
                       f"largest class has {max(present)} annotations, smallest present class {min(present)}")
    # Exact-duplicate image files: hash only same-size candidates.
    by_size = {}
    for image in images:
        if image["path"] and image["path"].is_file():
            by_size.setdefault(image["path"].stat().st_size, []).append(image)
    duplicates = 0
    for group in by_size.values():
        if len(group) < 2:
            continue
        def digest(path):
            hasher = hashlib.sha256()
            with path.open("rb") as file:
                for chunk in iter(lambda: file.read(1024 * 1024), b""):
                    hasher.update(chunk)
            return hasher.hexdigest()

        digests = Counter(digest(image["path"]) for image in group)
        duplicates += sum(count - 1 for count in digests.values() if count > 1)
    if duplicates:
        issues.warning("duplicate_image_files", f"{duplicates} image files are exact duplicates of another")


def _check_class_coverage(manifest, report, classes, images, sanitization,
                          issues):
    """Declared coverage correspondence (see coverage.py).

    Absent from both files is a legacy delivery: coverage unknown,
    never inferred from the class list, and not an error. Present in
    one file only, or differing between them, is a mismatch. The block
    must declare its semantics verbatim, searched classes must be a
    distinct subset of the manifest classes with an effective prompt
    each, and every exception must reference a delivered image and
    searched classes only, invalidating the negative while preserving
    positives. Sanitization cross-check: every drop that may have lost
    a potentially valid instance must be covered by an exception for
    that (image, class); proven non-instance drops must not be the
    sole reason an exception exists.
    """
    coverage = report.get("class_coverage")
    if manifest.get("class_coverage") != coverage:
        issues.error("report_mismatch",
                     "manifest and report class_coverage blocks differ")
        return
    if coverage is None:
        return  # legacy delivery: coverage unknown, not absent
    if not isinstance(coverage, dict):
        issues.error("invalid_class_coverage",
                     "class_coverage must be an object")
        return
    if coverage.get("schema_version") != 1:
        issues.error("unsupported_schema_version",
                     f"class_coverage schema_version "
                     f"{coverage.get('schema_version')!r} != 1")
    if coverage.get("scope") != "batch":
        issues.error("invalid_class_coverage",
                     f"class_coverage scope {coverage.get('scope')!r} "
                     "!= 'batch'")
    if coverage.get("unlisted_classes") != "unknown_not_absent":
        issues.error("invalid_class_coverage",
                     "class_coverage unlisted_classes must declare "
                     "'unknown_not_absent'")
    if coverage.get("searched_absence") != "not_detected_not_proven_absent":
        issues.error("invalid_class_coverage",
                     "class_coverage searched_absence must declare "
                     "'not_detected_not_proven_absent'")
    searched = coverage.get("searched_classes")
    if not (isinstance(searched, list)
            and all(isinstance(name, str) and name for name in searched)
            and len(set(searched)) == len(searched)
            and set(searched) <= set(classes)):
        issues.error("invalid_class_coverage",
                     f"class_coverage searched_classes {searched!r} must "
                     f"be distinct manifest classes {classes}")
        searched = []
    prompts = coverage.get("searched_prompts")
    if not (isinstance(prompts, dict)
            and set(prompts) == set(searched)
            and all(isinstance(prompt, str) and prompt
                    for prompt in prompts.values())):
        issues.error("invalid_class_coverage",
                     "class_coverage searched_prompts must carry the "
                     "effective prompt of every searched class, and no "
                     "other class")
    exceptions = coverage.get("exceptions")
    if not isinstance(exceptions, list):
        issues.error("invalid_class_coverage",
                     "class_coverage exceptions must be a list")
        return
    delivered = {image["name"] for image in images}
    covered = set()  # (image, class) pairs with unknown negative
    seen_images = set()
    for exception in exceptions:
        if not isinstance(exception, dict):
            issues.error("invalid_class_coverage",
                         f"class_coverage exception {exception!r} must "
                         "be an object")
            continue
        image = exception.get("image")
        if image not in delivered:
            issues.error("invalid_class_coverage",
                         f"class_coverage exception image {image!r} is "
                         "not a delivered image")
            continue
        if image in seen_images:
            issues.error("invalid_class_coverage",
                         f"class_coverage has more than one exception "
                         f"for {image}")
        seen_images.add(image)
        names = exception.get("classes")
        if names == "all_searched":
            names = list(searched)
        elif not (isinstance(names, list) and names
                  and all(isinstance(name, str) for name in names)
                  and len(set(names)) == len(names)
                  and set(names) <= set(searched)):
            issues.error("invalid_class_coverage",
                         f"class_coverage exception for {image} "
                         f"references classes {names!r} outside "
                         f"searched_classes {searched}")
            names = []
        reasons = exception.get("reasons")
        if not (isinstance(reasons, list) and reasons
                and all(isinstance(reason, str) and reason
                        for reason in reasons)):
            issues.error("invalid_class_coverage",
                         f"class_coverage exception for {image} must "
                         "list its reasons")
            reasons = []
        if set(reasons) <= _NON_INVALIDATING_DROP_REASONS:
            issues.error("invalid_class_coverage",
                         f"class_coverage exception for {image} rests "
                         f"only on proven non-instance drops {reasons}; "
                         "they do not invalidate coverage")
        if exception.get("negative_supervision") != "unknown":
            issues.error("invalid_class_coverage",
                         f"class_coverage exception for {image} must "
                         "declare negative_supervision 'unknown'")
        if exception.get("positives_preserved") is not True:
            issues.error("invalid_class_coverage",
                         f"class_coverage exception for {image} must "
                         "declare positives_preserved true: an exception "
                         "invalidates the negative, never the positives")
        covered.update((image, name) for name in names)
    # Every potentially-valid instance sanitization dropped must land
    # in an exception; a drop that cannot be attributed to a searched
    # class must unknown every searched class on that image.
    if isinstance(sanitization, dict):
        for drop in sanitization.get("drops", []):
            if not isinstance(drop, dict) \
                    or drop.get("reason") in _NON_INVALIDATING_DROP_REASONS:
                continue
            image, name = drop.get("image"), drop.get("class")
            if image not in delivered:
                continue
            required = [name] if name in searched else list(searched)
            missing = [n for n in required if (image, n) not in covered]
            if missing:
                issues.error(
                    "invalid_class_coverage",
                    f"sanitization dropped a potentially valid {name!r} "
                    f"instance on {image} ({drop.get('reason')}) but "
                    f"class_coverage has no exception covering {missing}")


def validate_dataset(output):
    """Validate the dataset written under output; return the report block.

    Never raises for a corrupt dataset: the block carries status failed and
    the caller decides delivery. duration_seconds is measured here.
    """
    started = time.monotonic()
    output = Path(output)
    issues = _Issues()
    manifest = _load_json(output / "manifest.json", issues) or {}
    report = _load_json(output / "report.json", issues) or {}
    fmt = manifest.get("format")
    if fmt not in FORMATS:
        issues.error("invalid_format", f"manifest format {fmt!r} is not one of {FORMATS}")
    classes = manifest.get("classes")
    if not (isinstance(classes, list) and classes and all(isinstance(c, str) and c for c in classes)):
        issues.error("invalid_classes", "manifest classes must be a non-empty list of names")
        classes = []
    elif len(set(classes)) != len(classes):
        issues.error("duplicate_class", f"manifest classes are not distinct: {classes}")

    # The manifest repeats every delivered box; judge it there only
    # for YOLO-seg, whose labels carry polygons instead of boxes.
    # COCO/YOLO boxes are judged in the annotation file, once each.
    images = _manifest_images(output, manifest, classes, issues,
                              count_beyond=fmt == "yolo-seg", fmt=fmt) if classes else []
    counted = None
    if fmt == "coco" and classes:
        counted = _check_coco(output, classes, images, issues)
    elif fmt in ("yolo", "yolo-seg") and classes:
        counted = _check_yolo(output, fmt, classes, images, issues)

    manifest_total = sum(image["objects"] for image in images)
    manifest_per_class = Counter()
    for image in images:
        manifest_per_class.update(image["per_class"])
    if counted is not None:
        if counted["total"] != manifest_total:
            issues.error("count_mismatch",
                         f"annotation files hold {counted['total']} objects, manifest holds {manifest_total}")
        for image in images:
            if counted["per_image"].get(image["name"], 0) != image["objects"]:
                issues.error("count_mismatch",
                             f"{image['name']}: annotation files hold "
                             f"{counted['per_image'].get(image['name'], 0)} objects, manifest holds {image['objects']}")
        for index, name in enumerate(classes):
            if counted["per_class"].get(index, 0) != manifest_per_class.get(index, 0):
                issues.error("count_mismatch",
                             f"class {name}: annotation files hold {counted['per_class'].get(index, 0)}, "
                             f"manifest holds {manifest_per_class.get(index, 0)}")
        # The manifest repeats every delivered box. Judging the
        # annotation copy once (above) is only sound if the manifest
        # copy is the same box, so prove that here, position by
        # position: annotation i is manifest object i, by exporter
        # contract (see _boxes_match). YOLO-seg has no label box to
        # compare; its manifest box was judged directly.
        if fmt in ("coco", "yolo"):
            for image in images:
                delivered = counted["boxes"].get(image["name"], [])
                if len(delivered) != len(image["boxes"]):
                    continue  # count_mismatch above already names it
                if not _boxes_match(delivered, image["boxes"],
                                    counted["box_tolerance"]):
                    issues.error("box_mismatch",
                                 f"{image['name']}: manifest boxes do not match "
                                 "the annotation boxes")

    # Report correspondence: the report must describe the files delivered.
    if report.get("images") != len(images):
        issues.error("report_mismatch",
                     f"report images {report.get('images')!r} != delivered images {len(images)}")
    if report.get("objects") != manifest_total:
        issues.error("report_mismatch",
                     f"report objects {report.get('objects')!r} != manifest objects {manifest_total}")
    expected_per_class = {name: manifest_per_class.get(i, 0) for i, name in enumerate(classes)}
    if report.get("objects_per_class") != expected_per_class:
        issues.error("report_mismatch",
                     f"report objects_per_class {report.get('objects_per_class')!r} != {expected_per_class}")
    expected_empty = [image["name"] for image in images if image["objects"] == 0]
    if report.get("images_without_detections") != expected_empty:
        issues.error("report_mismatch", "report images_without_detections does not match the delivered images")
    produced = report.get("produced")
    if isinstance(produced, dict) and _is_int(produced.get("video_frames")) and _is_int(produced.get("images")):
        if produced["video_frames"] + produced["images"] != len(images):
            issues.error("report_mismatch", "report produced counts do not sum to the delivered images")
    preview = report.get("preview")
    if preview is not None:
        preview_path = _safe_relative(output, preview) if isinstance(preview, str) else None
        if preview_path is None:
            issues.error("unsafe_path", f"report preview path escapes the dataset: {preview!r}")
        elif not preview_path.is_file():
            issues.error("missing_preview", f"report preview {preview!r} does not exist in the dataset")
    # Nothing unexpected rides along in the delivery.
    expected_root = {"images", "manifest.json", "report.json", "preview.jpg"}
    expected_root |= {"annotations.json"} if fmt == "coco" else {"data.yaml", "labels"}
    for entry_path in sorted(output.iterdir()) if output.is_dir() else []:
        if entry_path.name not in expected_root:
            issues.error("unexpected_file",
                         f"{entry_path.name} is not part of a {fmt} delivery")
    # Sanitization correspondence: manifest and report must tell the same
    # drop story, and it must match the per-image flags.
    sanitization = report.get("sanitization")
    if manifest.get("sanitization") != sanitization:
        issues.error("report_mismatch", "manifest and report sanitization blocks differ")
    if isinstance(sanitization, dict):
        dropped_total = sum(image.get("dropped", 0) for image in images)
        if sanitization.get("dropped_total") != dropped_total:
            issues.error("report_mismatch",
                         f"sanitization dropped_total {sanitization.get('dropped_total')!r} "
                         f"!= per-image drops {dropped_total}")
        incomplete = [image["name"] for image in images if image.get("potentially_incomplete")]
        if sanitization.get("images_potentially_incomplete") != incomplete:
            issues.error("report_mismatch",
                         "sanitization images_potentially_incomplete does not match the manifest flags")
        if report.get("images_potentially_incomplete") != incomplete:
            issues.error("report_mismatch",
                         "report images_potentially_incomplete does not match the manifest flags")
        emptied = [image["name"] for image in images
                   if image.get("potentially_incomplete") and image["objects"] == 0]
        if sanitization.get("images_emptied_by_sanitization") != emptied:
            issues.error("report_mismatch",
                         "sanitization images_emptied_by_sanitization does not match the manifest flags")
        if report.get("images_emptied_by_sanitization") != emptied:
            issues.error("report_mismatch",
                         "report images_emptied_by_sanitization does not match the manifest flags")
        by_reason = sanitization.get("dropped_by_reason")
        if isinstance(by_reason, dict) and sum(by_reason.values()) != dropped_total:
            issues.error("report_mismatch", "sanitization dropped_by_reason does not sum to dropped_total")
    if manifest.get("split") != report.get("split"):
        issues.error("report_mismatch", "manifest and report split states differ")
    _check_class_coverage(manifest, report, classes, images, sanitization,
                          issues)
    # Polygon-conversion correspondence (yolo-seg only): manifest and
    # report must carry the identical magnitude block, it must declare
    # itself lossy, and its instance count must match the delivery.
    conversion = report.get("polygon_conversion")
    if manifest.get("polygon_conversion") != conversion:
        issues.error("report_mismatch",
                     "manifest and report polygon_conversion blocks differ")
    if fmt == "yolo-seg":
        if not isinstance(conversion, dict):
            issues.error("report_mismatch",
                         "yolo-seg delivery without a polygon_conversion block")
        else:
            if conversion.get("schema_version") != 1:
                issues.error("unsupported_schema_version",
                             f"polygon_conversion schema_version "
                             f"{conversion.get('schema_version')!r} != 1")
            if conversion.get("format") != "yolo-seg":
                issues.error("report_mismatch",
                             f"polygon_conversion format "
                             f"{conversion.get('format')!r} != 'yolo-seg'")
            if conversion.get("lossless") is not False:
                issues.error("report_mismatch",
                             "polygon_conversion must declare lossless: false")
            if conversion.get("instances") != manifest_total:
                issues.error("report_mismatch",
                             f"polygon_conversion instances {conversion.get('instances')!r} "
                             f"!= delivered objects {manifest_total}")
            for key in ("skipped_instances", "merged_instances", "parts_joined",
                        "hole_instances", "holes", "hole_pixels_filled",
                        "unrepresentable_components", "unrepresentable_pixels",
                        "added_pixels", "removed_pixels", "lossy_instances"):
                value = conversion.get(key)
                if not (_is_int(value) and value >= 0):
                    issues.error("report_mismatch",
                                 f"polygon_conversion {key} {value!r} is not a "
                                 "non-negative integer")
    elif conversion is not None:
        issues.error("report_mismatch",
                     f"polygon_conversion block on a {fmt} delivery")

    split = manifest.get("split") if isinstance(manifest.get("split"), dict) else {}
    evaluation_ready = split.get("evaluation_ready")
    if not isinstance(evaluation_ready, bool):
        evaluation_ready = False

    _warnings(images, classes, manifest_per_class, issues)
    issues.finish()
    passed = not issues.errors
    return {
        "schema_version": 1,
        "status": "passed" if passed else "failed",
        "structural_integrity": passed,
        "errors": issues.errors,
        "warnings": issues.warnings,
        "semantic_quality": "not_validated",
        "evaluation_ready": evaluation_ready,
        "duration_seconds": round(time.monotonic() - started, 3),
    }
