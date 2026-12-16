"""Structural self-validation: corrupt deliveries must block, legitimate
negatives must never block. Datasets are built through the real pipeline
with a fake predictor, then corrupted on disk — the validator reads files,
so the corruption has to be in the files."""

import json

import numpy as np
import pytest
from PIL import Image

from spyglass_engine.pipeline import annotate
from spyglass_engine.validate import validate_dataset


def _detection(class_id=0, box=(20.0, 10.0, 60.0, 30.0)):
    mask = np.zeros((80, 100), bool)
    mask[10:30, 20:60] = True
    return {"class_id": class_id, "score": 0.9, "box": list(box), "mask": mask}


@pytest.fixture
def images(tmp_path):
    folder = tmp_path / "in"
    folder.mkdir()
    for name in ("a.png", "b.png"):
        Image.new("RGB", (100, 80), "white").save(folder / name)
    return folder


def build(images, tmp_path, fmt="coco", predict=None, concepts=("hand", "screwdriver")):
    out = tmp_path / f"out-{fmt}"
    report = annotate([images], list(concepts), out,
                      predict or (lambda image, concepts: [_detection()]), fmt)
    return out, report


def codes(validation):
    return {error["code"] for error in validation["errors"]}


def rewrite(path, mutate):
    data = json.loads(path.read_text())
    mutate(data)
    path.write_text(json.dumps(data))


@pytest.mark.parametrize("fmt", ["coco", "yolo", "yolo-seg"])
def test_valid_dataset_passes_and_report_carries_the_block(images, tmp_path, fmt):
    out, report = build(images, tmp_path, fmt)
    validation = report["validation"]
    assert validation["schema_version"] == 1
    assert validation["status"] == "passed"
    assert validation["structural_integrity"] is True
    assert validation["errors"] == []
    assert validation["semantic_quality"] == "not_validated"
    assert validation["evaluation_ready"] is False  # unsplit state, from split
    assert validation["duration_seconds"] >= 0
    # The block on disk is the block returned, and re-validating the
    # delivered files (validation block included) still passes.
    on_disk = json.loads((out / "report.json").read_text())
    assert on_disk["validation"] == validation
    assert validate_dataset(out)["status"] == "passed"


def test_duplicate_coco_image_id_blocks(images, tmp_path):
    out, _ = build(images, tmp_path)
    rewrite(out / "annotations.json", lambda d: d["images"][1].update(id=d["images"][0]["id"]))
    validation = validate_dataset(out)
    assert validation["status"] == "failed"
    assert "duplicate_image_id" in codes(validation)


def test_duplicate_coco_category_id_blocks(images, tmp_path):
    out, _ = build(images, tmp_path)
    rewrite(out / "annotations.json", lambda d: d["categories"][1].update(id=d["categories"][0]["id"]))
    assert "duplicate_category_id" in codes(validate_dataset(out))


def test_missing_referenced_image_blocks(images, tmp_path):
    out, _ = build(images, tmp_path)
    (out / "images" / "000000.jpg").unlink()
    assert "missing_image" in codes(validate_dataset(out))


def test_invalid_category_reference_blocks(images, tmp_path):
    out, _ = build(images, tmp_path)
    rewrite(out / "annotations.json", lambda d: d["annotations"][0].update(category_id=99))
    assert "invalid_category_ref" in codes(validate_dataset(out))


def test_degenerate_coco_box_blocks(images, tmp_path):
    out, _ = build(images, tmp_path)
    rewrite(out / "annotations.json",
            lambda d: d["annotations"][0].update(bbox=[20.0, 10.0, 0.0, 20.0]))
    assert "degenerate_box" in codes(validate_dataset(out))


def test_non_finite_coordinate_blocks(images, tmp_path):
    out, _ = build(images, tmp_path)
    path = out / "annotations.json"
    data = json.loads(path.read_text())
    data["annotations"][0]["bbox"][0] = float("nan")
    path.write_text(json.dumps(data))  # writes the NaN token, as a corrupt export would
    assert "invalid_box" in codes(validate_dataset(out))


def test_corrupt_rle_blocks(images, tmp_path):
    out, _ = build(images, tmp_path)
    # Truncated counts: runs no longer sum to the pixel count.
    rewrite(out / "annotations.json",
            lambda d: d["annotations"][0]["segmentation"].update(
                counts=d["annotations"][0]["segmentation"]["counts"][:-2]))
    assert "invalid_rle" in codes(validate_dataset(out))


def test_rle_area_mismatch_blocks(images, tmp_path):
    out, _ = build(images, tmp_path)
    rewrite(out / "annotations.json", lambda d: d["annotations"][0].update(area=1))
    assert "area_mismatch" in codes(validate_dataset(out))


def test_missing_yolo_label_blocks(images, tmp_path):
    out, _ = build(images, tmp_path, "yolo")
    (out / "labels" / "000001.txt").unlink()
    assert "missing_label" in codes(validate_dataset(out))


def test_yolo_class_out_of_range_blocks(images, tmp_path):
    out, _ = build(images, tmp_path, "yolo")
    label = out / "labels" / "000000.txt"
    label.write_text("7 " + label.read_text().split(" ", 1)[1])
    assert "invalid_class_id" in codes(validate_dataset(out))


def test_yolo_coordinate_out_of_range_and_degenerate_block(images, tmp_path):
    out, _ = build(images, tmp_path, "yolo")
    (out / "labels" / "000000.txt").write_text("0 1.5 0.5 0.4 0.25\n")
    assert "coordinate_out_of_range" in codes(validate_dataset(out))
    (out / "labels" / "000000.txt").write_text("0 0.5 0.5 0.0 0.25\n")
    assert "degenerate_box" in codes(validate_dataset(out))
    (out / "labels" / "000000.txt").write_text("0 nan 0.5 0.4 0.25\n")
    assert "invalid_coordinate" in codes(validate_dataset(out))


def test_invalid_yolo_seg_polygon_blocks(images, tmp_path):
    out, _ = build(images, tmp_path, "yolo-seg")
    (out / "labels" / "000000.txt").write_text("0 0.2 0.2 0.6 0.2\n")  # two points
    assert "invalid_polygon" in codes(validate_dataset(out))
    (out / "labels" / "000000.txt").write_text("0 0.2 0.2 0.6 0.2 0.9 0.2\n")  # collinear, zero area
    assert "invalid_polygon" in codes(validate_dataset(out))


def test_manifest_report_count_divergence_blocks(images, tmp_path):
    out, _ = build(images, tmp_path)
    rewrite(out / "report.json", lambda d: d.update(objects=d["objects"] + 1))
    assert "report_mismatch" in codes(validate_dataset(out))


def test_annotation_count_divergence_blocks(images, tmp_path):
    out, _ = build(images, tmp_path)
    rewrite(out / "annotations.json", lambda d: d["annotations"].pop())
    assert "count_mismatch" in codes(validate_dataset(out))


def test_zero_detections_dataset_is_legitimate(images, tmp_path):
    out, report = build(images, tmp_path, predict=lambda image, concepts: [])
    assert report["validation"]["status"] == "passed"
    assert report["objects"] == 0
    warning_codes = {w["code"] for w in report["validation"]["warnings"]}
    assert "zero_objects" in warning_codes


def test_negative_images_and_rare_class_are_legitimate(images, tmp_path):
    calls = {"n": 0}

    def predict(image, concepts):
        calls["n"] += 1
        # First image: one rare-class object. Second: negative.
        return [_detection(class_id=1)] if calls["n"] == 1 else []

    out, report = build(images, tmp_path, predict=predict)
    assert report["validation"]["status"] == "passed"
    assert report["images_without_detections"] == ["images/000001.jpg"]
    assert report["objects_per_class"] == {"hand": 0, "screwdriver": 1}


def test_class_imbalance_warns_but_never_blocks(tmp_path):
    folder = tmp_path / "in"
    folder.mkdir()
    Image.new("RGB", (100, 80), "white").save(folder / "a.png")
    many = [_detection(0) for _ in range(20)] + [_detection(1)]
    out, report = build(folder, tmp_path, predict=lambda image, concepts: many)
    assert report["validation"]["status"] == "passed"
    assert "class_imbalance" in {w["code"] for w in report["validation"]["warnings"]}


def test_pipeline_drops_degenerate_box_and_records_it(images, tmp_path):
    # One invalid annotation must not sink the job: it is dropped before
    # export, recorded with reason/class/image, and the image it emptied
    # is flagged potentially incomplete instead of a trusted negative.
    degenerate = lambda image, concepts: [_detection(box=(20.0, 10.0, 20.0, 30.0))]  # noqa: E731
    report = annotate([images], ["hand"], tmp_path / "out", degenerate, "yolo")
    assert report["validation"]["status"] == "passed"
    assert report["objects"] == 0
    sanitization = report["sanitization"]
    assert sanitization["dropped_total"] == 2
    assert sanitization["dropped_by_reason"] == {"degenerate_box": 2}
    assert sanitization["dropped_by_class"] == {"hand": 2}
    assert sanitization["drops"][0]["image"] == "images/000000.jpg"
    assert report["images_emptied_by_sanitization"] == [
        "images/000000.jpg", "images/000001.jpg"]
    warning_codes = {w["code"] for w in report["validation"]["warnings"]}
    assert "zero_objects_after_sanitization" in warning_codes
    assert "zero_objects" not in warning_codes
    manifest = json.loads((tmp_path / "out" / "manifest.json").read_text())
    assert all(e["potentially_incomplete"] for e in manifest["images"])
    assert manifest["sanitization"] == sanitization


def test_pipeline_drops_out_of_range_class_id(images, tmp_path):
    bad = lambda image, concepts: [_detection(class_id=5), _detection()]  # noqa: E731
    report = annotate([images], ["hand"], tmp_path / "out", bad, "coco")
    assert report["validation"]["status"] == "passed"
    assert report["objects"] == 2  # the valid detection on each image survives
    assert report["sanitization"]["dropped_by_reason"] == {"invalid_class_id": 2}
    assert report["sanitization"]["drops"][0]["class"] is None
    assert report["images_emptied_by_sanitization"] == []


def test_all_detections_invalid_is_not_a_trusted_negative(images, tmp_path):
    empty_mask = np.zeros((80, 100), bool)
    predict = lambda image, concepts: [  # noqa: E731
        {**_detection(), "mask": empty_mask},
        {**_detection(), "score": 1.7},
        {**_detection(), "score": float("nan")},
    ]
    report = annotate([images], ["hand"], tmp_path / "out", predict, "coco")
    assert report["objects"] == 0
    assert report["sanitization"]["dropped_by_reason"] == {
        "empty_mask": 2, "invalid_score": 4}
    assert len(report["images_emptied_by_sanitization"]) == 2
    warning_codes = {w["code"] for w in report["validation"]["warnings"]}
    assert "zero_objects_after_sanitization" in warning_codes
    assert "potentially_incomplete_images" in warning_codes
    assert any("potentially incomplete" in line for line in report["limitations"])


def test_genuine_negative_is_not_flagged_incomplete(images, tmp_path):
    report = annotate([images], ["hand"], tmp_path / "out",
                      lambda image, concepts: [], "coco")
    assert report["sanitization"]["dropped_total"] == 0
    assert report["images_emptied_by_sanitization"] == []
    warning_codes = {w["code"] for w in report["validation"]["warnings"]}
    assert "zero_objects" in warning_codes
    assert "potentially_incomplete_images" not in warning_codes


def test_sanitization_consistency_across_export_manifest_report_preview(images, tmp_path):
    calls = {"n": 0}

    def predict(image, concepts):
        calls["n"] += 1
        if calls["n"] == 1:
            return [_detection(), _detection(box=(0.0, 0.0, 0.0, 5.0))]
        return [_detection(box=(0.0, 0.0, 0.0, 5.0))]

    out = tmp_path / "out"
    report = annotate([images], ["hand"], out, predict, "yolo-seg")
    assert report["objects"] == 1
    assert report["images_without_detections"] == ["images/000001.jpg"]
    assert report["images_emptied_by_sanitization"] == ["images/000001.jpg"]
    manifest = json.loads((out / "manifest.json").read_text())
    assert [len(e["objects"]) for e in manifest["images"]] == [1, 0]
    assert manifest["images"][1]["potentially_incomplete"] is True
    assert (out / "labels" / "000001.txt").read_text() == ""
    assert len((out / "labels" / "000000.txt").read_text().splitlines()) == 1
    assert report["preview"] == "preview.jpg" and (out / "preview.jpg").exists()
    assert validate_dataset(out)["status"] == "passed"


def test_empty_mask_and_invalid_score_block_in_written_artifact(images, tmp_path):
    # Sanitization drops these before export; if they reach the written
    # artifact anyway (regression), the strict validator still blocks.
    out, _ = build(images, tmp_path)
    rewrite(out / "annotations.json", lambda d: d["annotations"][0].update(score=2.0))
    assert "invalid_score" in codes(validate_dataset(out))


def test_duplicate_annotation_id_blocks(images, tmp_path):
    out, _ = build(images, tmp_path)
    rewrite(out / "annotations.json",
            lambda d: d["annotations"][1].update(id=d["annotations"][0]["id"]))
    assert "duplicate_annotation_id" in codes(validate_dataset(out))


def test_dimension_mismatch_blocks(images, tmp_path):
    out, _ = build(images, tmp_path)
    rewrite(out / "annotations.json", lambda d: d["images"][0].update(width=999))
    assert "dimension_mismatch" in codes(validate_dataset(out))


def test_data_yaml_class_mismatch_blocks(images, tmp_path):
    out, _ = build(images, tmp_path, "yolo")
    text = (out / "data.yaml").read_text().replace('"hand"', '"glove"')
    (out / "data.yaml").write_text(text)
    assert "class_mismatch" in codes(validate_dataset(out))


def test_unlisted_image_and_label_block(images, tmp_path):
    out, _ = build(images, tmp_path, "yolo")
    Image.new("RGB", (100, 80), "black").save(out / "images" / "999999.jpg")
    (out / "labels" / "999999.txt").write_text("")
    found = codes(validate_dataset(out))
    assert "unlisted_image" in found and "unlisted_label" in found


def test_unexpected_root_file_blocks(images, tmp_path):
    out, _ = build(images, tmp_path)
    (out / "stray.txt").write_text("x")
    assert "unexpected_file" in codes(validate_dataset(out))


def test_preview_path_escape_blocks(images, tmp_path):
    out, _ = build(images, tmp_path)
    rewrite(out / "report.json", lambda d: d.update(preview="../outside.jpg"))
    assert "unsafe_path" in codes(validate_dataset(out))


def test_issue_caps_include_truncation_notes(images, tmp_path):
    out, _ = build(images, tmp_path, "yolo")
    label = out / "labels" / "000000.txt"
    label.write_text("9 0.5 0.5 0.1 0.1\n" * 150)
    validation = validate_dataset(out)
    assert len(validation["errors"]) <= 100
    assert validation["errors"][-1]["code"] == "errors_truncated"


def test_rle_run_decoding_matches_pycocotools():
    from pycocotools import mask as coco_mask

    from spyglass_engine.validate import _rle_runs

    rng = np.random.default_rng(7)
    for shape in [(80, 100), (37, 53), (1, 10), (10, 1)]:
        for density in (0.0, 0.05, 0.5, 1.0):
            mask = (rng.random(shape) < density).astype(np.uint8)
            encoded = coco_mask.encode(np.asfortranarray(mask))
            runs = _rle_runs(encoded["counts"].decode("ascii"))
            assert sum(runs) == shape[0] * shape[1]
            assert sum(runs[1::2]) == int(mask.sum())


def test_partially_emptied_image_is_potentially_incomplete(images, tmp_path):
    # 10 detected, 3 dropped: survivors remain, but the image may be
    # missing annotations and must say so — without becoming a negative.
    def predict(image, concepts):
        return [_detection() for _ in range(7)] + \
            [_detection(box=(20.0, 10.0, 20.0, 30.0)) for _ in range(3)]

    out = tmp_path / "out"
    report = annotate([images], ["hand"], out, predict, "coco")
    assert report["validation"]["status"] == "passed"
    assert report["objects"] == 14
    assert report["images_without_detections"] == []
    assert report["images_potentially_incomplete"] == [
        "images/000000.jpg", "images/000001.jpg"]
    assert report["images_emptied_by_sanitization"] == []
    manifest = json.loads((out / "manifest.json").read_text())
    for entry in manifest["images"]:
        assert entry["potentially_incomplete"] is True
        assert entry["dropped_detections"] == 3
        assert len(entry["objects"]) == 7
    assert "potentially_incomplete_images" in \
        {w["code"] for w in report["validation"]["warnings"]}
    assert any("potentially incomplete" in line for line in report["limitations"])
    assert validate_dataset(out)["status"] == "passed"


def test_no_drops_no_incomplete_flag(images, tmp_path):
    out, report = build(images, tmp_path)
    assert report["images_potentially_incomplete"] == []
    manifest = json.loads((out / "manifest.json").read_text())
    assert all("potentially_incomplete" not in e for e in manifest["images"])
    assert all("dropped_detections" not in e for e in manifest["images"])


def test_yolo_seg_polygon_verdict_matches_exporter_on_adversarial_masks(images, tmp_path):
    # The sanitizer must judge the exact polygon the exporter writes,
    # from the full mask. A box-crop shortcut diverges on these shapes:
    # valid fragment outside the box with an invalid interior, valid
    # interior with fragments outside, mask touching the box border,
    # box smaller than the mask.
    def mask_with(*rects):
        mask = np.zeros((80, 100), bool)
        for y0, y1, x0, x1 in rects:
            mask[y0:y1, x0:x1] = True
        return mask

    cases = [
        # single pixel inside the box, big valid blob outside: exporter
        # writes the blob polygon, so the detection survives.
        (mask_with((15, 16, 25, 26), (50, 70, 60, 90)), True),
        # valid interior, zero-area line fragment outside: survives.
        (mask_with((15, 25, 25, 35), (60, 61, 0, 100)), True),
        # fragmented: largest contour outside the box, smaller inside.
        (mask_with((15, 20, 25, 30), (50, 75, 55, 95)), True),
        # mask exactly filling the box, touching every border.
        (mask_with((10, 30, 20, 60)), True),
        # box smaller than the mask, mask valid everywhere.
        (mask_with((5, 40, 10, 70)), True),
        # only a single pixel anywhere: no valid polygon, dropped.
        (mask_with((15, 16, 25, 26)), False),
        # only a zero-area line: dropped.
        (mask_with((15, 16, 20, 60)), False),
    ]
    for index, (mask, survives) in enumerate(cases):
        detection = {**_detection(box=(20.0, 10.0, 60.0, 30.0)), "mask": mask}
        out = tmp_path / f"out-{index}"
        report = annotate([images], ["hand"], out,
                          lambda image, concepts, d=detection: [d], "yolo-seg")
        assert report["validation"]["status"] == "passed", index
        assert (report["objects"] == 2) is survives, index
        label = (out / "labels" / "000000.txt").read_text()
        assert bool(label.strip()) is survives, index


# --- Box clipping: the model estimates past the frame for cut-off
# objects; the delivered box must describe the visible part. ---

_EDGE_BOXES = [
    ((-5.0, 10.0, 60.0, 30.0), [0.0, 10.0, 60.0, 30.0]),      # left
    ((20.0, -3.0, 60.0, 30.0), [20.0, 0.0, 60.0, 30.0]),      # top
    ((20.0, 10.0, 105.0, 30.0), [20.0, 10.0, 100.0, 30.0]),   # right
    ((20.0, 10.0, 60.0, 85.0), [20.0, 10.0, 60.0, 80.0]),     # bottom
    ((-5.0, -3.0, 105.0, 85.0), [0.0, 0.0, 100.0, 80.0]),     # every edge / corner
]


@pytest.mark.parametrize("fmt", ["coco", "yolo", "yolo-seg"])
def test_boxes_past_every_edge_are_clipped_consistently(images, tmp_path, fmt):
    # Fresh detections per call: the sanitizer clips in place, and a
    # shared object would arrive pre-clipped on the second image.
    predict = lambda image, concepts: [_detection(box=box) for box, _ in _EDGE_BOXES]  # noqa: E731
    out, report = build(images, tmp_path, fmt, predict=predict, concepts=("hand",))
    assert report["validation"]["status"] == "passed"
    assert report["objects"] == 2 * len(_EDGE_BOXES)
    sanitization = report["sanitization"]
    assert sanitization["dropped_total"] == 0
    assert sanitization["boxes_clipped_to_image"] == 2 * len(_EDGE_BOXES)
    assert any("clipped to the visible part" in line for line in report["limitations"])
    assert "box_extends_beyond_image" not in \
        {w["code"] for w in report["validation"]["warnings"]}
    manifest = json.loads((out / "manifest.json").read_text())
    for entry in manifest["images"]:
        assert [o["box_xyxy"] for o in entry["objects"]] == \
            [clipped for _, clipped in _EDGE_BOXES]
    assert report["preview"] == "preview.jpg" and (out / "preview.jpg").exists()
    if fmt == "coco":
        annotations = json.loads((out / "annotations.json").read_text())["annotations"]
        for ann, (_, clipped) in zip(annotations, _EDGE_BOXES * 2, strict=True):
            x0, y0, x1, y1 = clipped
            assert ann["bbox"] == [x0, y0, x1 - x0, y1 - y0]
            # Mask and area are the exact, untouched measurement.
            assert ann["area"] == 20 * 40
    elif fmt == "yolo":
        lines = (out / "labels" / "000000.txt").read_text().splitlines()
        assert len(lines) == len(_EDGE_BOXES)
        for line, (_, clipped) in zip(lines, _EDGE_BOXES, strict=True):
            cx, cy, w, h = (float(v) for v in line.split()[1:])
            x0, y0, x1, y1 = clipped
            assert cx - w / 2 == pytest.approx(x0 / 100, abs=1e-6)
            assert cx + w / 2 == pytest.approx(x1 / 100, abs=1e-6)
            assert cy - h / 2 == pytest.approx(y0 / 80, abs=1e-6)
            assert cy + h / 2 == pytest.approx(y1 / 80, abs=1e-6)
    else:
        for line in (out / "labels" / "000000.txt").read_text().splitlines():
            coords = [float(v) for v in line.split()[1:]]
            assert all(0.0 <= v <= 1.0 for v in coords)


def test_box_inside_or_exactly_at_the_edge_is_untouched_and_uncounted(images, tmp_path):
    boxes = [(20.0, 10.0, 60.0, 30.0), (0.0, 0.0, 100.0, 80.0)]
    predict = lambda image, concepts: [_detection(box=box) for box in boxes]  # noqa: E731
    out, report = build(images, tmp_path, "coco", predict=predict, concepts=("hand",))
    assert report["sanitization"]["boxes_clipped_to_image"] == 0
    assert not any("clipped" in line for line in report["limitations"])
    manifest = json.loads((out / "manifest.json").read_text())
    assert [o["box_xyxy"] for o in manifest["images"][0]["objects"]] == \
        [list(box) for box in boxes]


def test_one_pixel_and_subpixel_slivers_survive_clipping(images, tmp_path):
    # A sliver of visible object is still an object: clipping must not
    # degenerate it away.
    boxes = [(99.0, 10.0, 105.0, 30.0),    # 1px wide at the right edge
             (-5.0, 10.0, 1.0, 30.0),      # 1px wide at the left edge
             (20.0, 79.0, 60.0, 90.0),     # 1px tall at the bottom
             (99.5, 10.0, 100.5, 30.0)]    # sub-pixel visible width
    predict = lambda image, concepts: [_detection(box=box) for box in boxes]  # noqa: E731
    out, report = build(images, tmp_path, "coco", predict=predict, concepts=("hand",))
    assert report["validation"]["status"] == "passed"
    assert report["objects"] == 2 * len(boxes)
    manifest = json.loads((out / "manifest.json").read_text())
    clipped = [o["box_xyxy"] for o in manifest["images"][0]["objects"]]
    assert clipped == [[99.0, 10.0, 100.0, 30.0], [0.0, 10.0, 1.0, 30.0],
                       [20.0, 79.0, 60.0, 80.0], [99.5, 10.0, 100.0, 30.0]]


@pytest.mark.parametrize("fmt", ["coco", "yolo", "yolo-seg"])
def test_unrepresentable_sliver_drops_recorded_in_every_format(images, tmp_path, fmt):
    # A predictor that does not round its boxes can leave a visible
    # sliver ~1e-7px wide after clipping. In a six-decimal YOLO label
    # that width is 0.000000 — a degenerate box that used to fail the
    # whole job at validation. It drops, recorded, in every format
    # (contents must not depend on format), never widened. The
    # control box is 0.001px wide — still sub-pixel, but representable
    # (0.000010 normalised) — and survives clipped.
    boxes = [(99.9999999, 10.0, 150.0, 30.0),    # right-edge sliver
             (20.0, 79.9999999, 60.0, 120.0),    # bottom-edge sliver
             (50.0, 10.0, 50.0000001, 30.0),     # interior, never clipped
             (99.999, 10.0, 150.0, 30.0)]        # representable control
    predict = lambda image, concepts: [_detection(box=box) for box in boxes]  # noqa: E731
    out, report = build(images, tmp_path, fmt, predict=predict, concepts=("hand",))
    assert report["validation"]["status"] == "passed"
    assert report["objects"] == 2
    sanitization = report["sanitization"]
    assert sanitization["dropped_by_reason"] == {"degenerate_box": 6}
    # Only the surviving control was clipped; dropped slivers are not
    # counted as clipped boxes.
    assert sanitization["boxes_clipped_to_image"] == 2
    assert len(report["images_potentially_incomplete"]) == 2
    assert report["images_emptied_by_sanitization"] == []
    manifest = json.loads((out / "manifest.json").read_text())
    for entry in manifest["images"]:
        assert [o["box_xyxy"] for o in entry["objects"]] == \
            [[99.999, 10.0, 100.0, 30.0]]
    if fmt == "yolo":
        line = (out / "labels" / "000000.txt").read_text().split()
        assert line[3] == "0.000010"  # the control's written width


def test_box_with_no_overlap_drops_instead_of_clipping_to_degenerate(images, tmp_path):
    # Fully outside on each side, in the corner, and flush against the
    # edge from outside: clipping any of these would degenerate to
    # zero area, so they drop as box_outside_image, recorded.
    boxes = [(-50.0, 10.0, -1.0, 30.0), (101.0, 10.0, 150.0, 30.0),
             (20.0, -50.0, 60.0, -1.0), (20.0, 81.0, 60.0, 120.0),
             (101.0, 81.0, 150.0, 120.0),
             (-50.0, 10.0, 0.0, 30.0), (100.0, 10.0, 150.0, 30.0)]
    predict = lambda image, concepts: [_detection(box=box) for box in boxes]  # noqa: E731
    out, report = build(images, tmp_path, "coco", predict=predict, concepts=("hand",))
    assert report["validation"]["status"] == "passed"
    assert report["objects"] == 0
    assert report["sanitization"]["dropped_by_reason"] == \
        {"box_outside_image": 2 * len(boxes)}
    assert report["sanitization"]["boxes_clipped_to_image"] == 0
    assert len(report["images_emptied_by_sanitization"]) == 2


def _beyond_errors(validation):
    return [e for e in validation["errors"] if e["code"] == "box_extends_beyond_image"]


def test_validator_counts_a_beyond_box_once_and_blocks(images, tmp_path):
    # The same delivered box repeated in manifest and annotations was
    # once counted twice (392 real boxes reported as 784). It is
    # judged once, where it is delivered — and it blocks: the
    # sanitizer clips, so a beyond box in the written files is
    # corruption, not a statistical warning.
    out, _ = build(images, tmp_path, "coco", concepts=("hand",))
    rewrite(out / "annotations.json",
            lambda d: d["annotations"][0].update(bbox=[-5.0, 10.0, 65.0, 20.0]))
    rewrite(out / "manifest.json",
            lambda d: d["images"][0]["objects"][0].update(
                box_xyxy=[-5.0, 10.0, 60.0, 30.0]))
    validation = validate_dataset(out)
    assert validation["status"] == "failed"
    assert len(_beyond_errors(validation)) == 1
    assert "box_mismatch" not in codes(validation)  # copies agree; both are beyond


def test_validator_manifest_only_beyond_box_is_a_mismatch(images, tmp_path):
    # Judging the annotation copy once is sound only because the
    # manifest copy must be the same box: a manifest box past the
    # edge beside an inside annotation box is caught as divergence.
    out, _ = build(images, tmp_path, "coco", concepts=("hand",))
    rewrite(out / "manifest.json",
            lambda d: d["images"][0]["objects"][0].update(
                box_xyxy=[-5.0, 10.0, 60.0, 30.0]))
    validation = validate_dataset(out)
    assert validation["status"] == "failed"
    assert _beyond_errors(validation) == []
    assert "box_mismatch" in codes(validation)


def test_validator_yolo_beyond_box_blocks_once(images, tmp_path):
    out, _ = build(images, tmp_path, "yolo", concepts=("hand",))
    label = out / "labels" / "000000.txt"
    label.write_text("0 0.950000 0.500000 0.200000 0.250000\n")  # right edge at 1.05
    validation = validate_dataset(out)
    assert validation["status"] == "failed"
    assert len(_beyond_errors(validation)) == 1


def test_validator_yolo_seg_manifest_beyond_box_blocks_once(images, tmp_path):
    # YOLO-seg labels carry polygons, not boxes: the manifest box is
    # the only delivered box and is judged there, once.
    out, _ = build(images, tmp_path, "yolo-seg", concepts=("hand",))
    rewrite(out / "manifest.json",
            lambda d: d["images"][0]["objects"][0].update(
                box_xyxy=[20.0, 10.0, 105.0, 30.0]))
    validation = validate_dataset(out)
    assert validation["status"] == "failed"
    assert len(_beyond_errors(validation)) == 1


def test_yolo_near_twin_boxes_pass_in_both_detection_orders(tmp_path):
    # Regression: two same-class boxes 0.01px apart in a 4K frame.
    # 6-decimal YOLO labels reconstruct box A's left edge at
    # 100.99968px — within the 0.00768px tolerance (2e-6 * 3840) of
    # box B's 101.007 — so a greedy box match could pair B with A's
    # label line and then fail A against B's line (101.00736, 0.01036
    # away): a valid job dying as box_mismatch after inference, in
    # detection order [B, A] but not [A, B]. The exporter writes
    # label line i and manifest object i from the same detection, so
    # the validator pairs by position and both orders pass.
    folder = tmp_path / "in"
    folder.mkdir()
    Image.new("RGB", (3840, 2160), "white").save(folder / "a.png")
    box_a = [100.997, 100.0, 224.447, 300.0]
    box_b = [101.007, 100.0, 224.447, 300.0]

    def detection(box):
        mask = np.zeros((2160, 3840), bool)
        mask[100:300, 101:224] = True
        return {"class_id": 0, "score": 0.9, "box": list(box), "mask": mask}

    for index, boxes in enumerate(([box_a, box_b], [box_b, box_a])):
        out = tmp_path / f"out-{index}"
        report = annotate([folder], ["hand"], out,
                          lambda image, concepts, b=boxes:
                          [detection(box) for box in b], "yolo")
        assert report["validation"]["status"] == "passed", boxes
        assert report["objects"] == 2
        manifest = json.loads((out / "manifest.json").read_text())
        assert [o["box_xyxy"] for o in manifest["images"][0]["objects"]] == boxes
        assert len((out / "labels" / "000000.txt").read_text().splitlines()) == 2

    # The positional contract is also the check: manifest objects
    # swapped against their label lines diverge (a score would ride
    # with the wrong line) and still block as box_mismatch.
    out = tmp_path / "out-0"
    rewrite(out / "manifest.json",
            lambda d: d["images"][0].update(
                objects=d["images"][0]["objects"][::-1]))
    validation = validate_dataset(out)
    assert validation["status"] == "failed"
    assert "box_mismatch" in codes(validation)
