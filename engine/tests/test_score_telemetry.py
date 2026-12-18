"""Separated SAM 3 score factors + mask geometry telemetry.

The legacy contract must not move: the keep rule and `score` stay the
rounded localization x presence product, COCO/YOLO bytes carry no new
keys, and the factors/geometry ride additively in manifest objects.
"""

import json
import math

import numpy as np
import pytest
from PIL import Image

from spyglass_engine.export import mask_telemetry
from spyglass_engine.pipeline import annotate
from spyglass_engine.validate import validate_dataset
from test_model_concept_batch import CONCEPTS, make_model


def sigmoid(value):
    return 1.0 / (1.0 + math.exp(-value))


@pytest.mark.parametrize("chunk", [1, None])
def test_factors_exported_unrounded_serial_and_batched(chunk):
    model, _calls = make_model(chunk=chunk)
    detections = model(Image.new("RGB", (8, 6)), CONCEPTS)
    assert detections, "fake head must fire"
    for detection in detections:
        # Fake head: presence logit 2.0 for every concept, localization
        # logit = concept value (class_id + 1) on the firing query.
        assert detection["concept_presence_score"] == pytest.approx(sigmoid(2.0))
        assert detection["localization_score"] == pytest.approx(
            sigmoid(detection["class_id"] + 1.0))
        assert detection["combined_score"] == pytest.approx(
            detection["localization_score"] * detection["concept_presence_score"])
        # Unrounded: more precision than the legacy 4-decimal score.
        assert detection["combined_score"] != round(detection["combined_score"], 4)
        assert detection["score"] == round(detection["combined_score"], 4)


def test_mask_telemetry_geometry():
    mask = np.zeros((10, 20), bool)
    mask[2:6, 3:9] = True    # 24 px block
    mask[8, 15] = True       # isolated pixel: second component
    detection = {"box": [0.0, 0.0, 10.0, 10.0], "mask": mask,
                 "localization_score": 0.123456789,
                 "concept_presence_score": 0.5, "combined_score": 0.0617283945}
    telemetry = mask_telemetry(detection, 20, 10)
    assert telemetry["localization_score"] == 0.123456789
    assert telemetry["mask_area_px"] == 25
    assert telemetry["mask_bbox_xyxy"] == [3, 2, 16, 9]
    assert telemetry["mask_bbox_ratio"] == pytest.approx(25 / (13 * 7), abs=1e-6)
    assert telemetry["connected_components"] == 2
    # Predicted box 10x10 at origin vs mask box [3,2,16,9]:
    # intersection 7x7=49, union 100+91-49=142.
    assert telemetry["box_mask_bbox_iou"] == pytest.approx(49 / 142, abs=1e-6)


def test_mask_telemetry_empty_and_factorless():
    empty = mask_telemetry(
        {"box": [0.0, 0.0, 5.0, 5.0], "mask": np.zeros((10, 10), bool)}, 10, 10)
    assert empty["mask_area_px"] == 0
    assert empty["mask_bbox_xyxy"] is None
    assert empty["connected_components"] == 0
    assert empty["box_mask_bbox_iou"] == 0.0
    # A predictor that supplies no factors omits the keys entirely.
    assert "combined_score" not in empty
    # Legacy combined-only call: unknown factors stay None, never invented.
    legacy = mask_telemetry(
        {"box": [0.0, 0.0, 5.0, 5.0], "mask": np.ones((10, 10), bool),
         "localization_score": None, "concept_presence_score": None,
         "combined_score": 0.75}, 10, 10)
    assert legacy["localization_score"] is None
    assert legacy["combined_score"] == 0.75


def _predict(image, concepts):
    width, height = image.size
    mask = np.zeros((height, width), bool)
    mask[10:30, 20:60] = True
    return [{"class_id": 0, "score": 0.4321, "box": [20.0, 10.0, 60.0, 30.0],
             "mask": mask, "localization_score": 0.543219876,
             "concept_presence_score": 0.795612345,
             "combined_score": 0.543219876 * 0.795612345}]


@pytest.mark.parametrize("fmt", ["coco", "yolo", "yolo-seg"])
def test_manifest_carries_telemetry_formats_unchanged(tmp_path, fmt):
    folder = tmp_path / "in"
    folder.mkdir()
    Image.new("RGB", (100, 80), "white").save(folder / "a.png")
    out = tmp_path / "out"
    annotate([folder], ["hand"], out, _predict, fmt)
    manifest = json.loads((out / "manifest.json").read_text())
    obj = manifest["images"][0]["objects"][0]
    assert obj["score"] == 0.4321
    assert obj["localization_score"] == 0.543219876
    assert obj["concept_presence_score"] == 0.795612345
    assert obj["combined_score"] == 0.543219876 * 0.795612345
    assert obj["mask_area_px"] == 800
    assert obj["mask_bbox_xyxy"] == [20, 10, 60, 30]
    assert obj["mask_bbox_ratio"] == 1.0
    assert obj["connected_components"] == 1
    assert obj["box_mask_bbox_iou"] == 1.0
    # Geometry describes the delivered mask only for COCO RLE; YOLO-seg
    # geometry is the source mask before the lossy polygon conversion.
    assert obj["geometry_source"] == {
        "coco": "delivered_mask_rle",
        "yolo": "source_mask",
        "yolo-seg": "source_mask_pre_polygon_conversion",
    }[fmt]
    if fmt == "coco":
        annotation = json.loads((out / "annotations.json").read_text())["annotations"][0]
        assert set(annotation) == {"id", "image_id", "category_id", "bbox",
                                   "segmentation", "area", "iscrowd", "score"}
        assert annotation["score"] == 0.4321
    else:
        line = (out / "labels" / "000000.txt").read_text().strip()
        assert line.split()[0] == "0"
        assert "0.543219876" not in line
    assert validate_dataset(out)["status"] == "passed"


def test_validator_rejects_corrupt_telemetry(tmp_path):
    folder = tmp_path / "in"
    folder.mkdir()
    Image.new("RGB", (100, 80), "white").save(folder / "a.png")
    out = tmp_path / "out"
    annotate([folder], ["hand"], out, _predict, "coco")
    manifest_path = out / "manifest.json"
    manifest = json.loads(manifest_path.read_text())
    manifest["images"][0]["objects"][0]["mask_bbox_ratio"] = 1.5
    manifest_path.write_text(json.dumps(manifest))
    validation = validate_dataset(out)
    assert validation["status"] != "passed"
    assert "invalid_telemetry" in {e["code"] for e in validation["errors"]}


def test_geometry_source_dicts_pinned():
    from spyglass_engine import export, validate
    assert export.GEOMETRY_SOURCE == validate._GEOMETRY_SOURCE


@pytest.mark.parametrize("fmt,corrupt", [
    ("coco", {"mask_bbox_xyxy": [20, 10, 600, 30]}),      # bbox past edge
    ("coco", {"mask_bbox_xyxy": [20.5, 10, 60, 30]}),     # non-integer bbox
    ("coco", {"mask_bbox_xyxy": None}),                   # area>0, null bbox
    ("coco", {"mask_area_px": 801}),                      # area > bbox area
    ("coco", {"mask_bbox_ratio": 0.5}),                   # ratio != area/bbox
    ("coco", {"connected_components": 0}),                # area>0, no component
    ("coco", {"connected_components": 801}),              # components > area
    ("coco", {"box_mask_bbox_iou": 0.5}),                 # iou != recomputed
    ("coco", {"combined_score": 0.9}),                    # != loc x presence
    ("yolo-seg", {"geometry_source": "delivered_mask_rle"}),  # polygon != mask
    ("yolo-seg", {"geometry_source": None}),
])
def test_validator_rejects_inconsistent_telemetry(tmp_path, fmt, corrupt):
    folder = tmp_path / "in"
    folder.mkdir()
    Image.new("RGB", (100, 80), "white").save(folder / "a.png")
    out = tmp_path / "out"
    annotate([folder], ["hand"], out, _predict, fmt)
    assert validate_dataset(out)["status"] == "passed"
    manifest_path = out / "manifest.json"
    manifest = json.loads(manifest_path.read_text())
    manifest["images"][0]["objects"][0].update(corrupt)
    manifest_path.write_text(json.dumps(manifest))
    validation = validate_dataset(out)
    assert validation["status"] != "passed"
    assert "invalid_telemetry" in {e["code"] for e in validation["errors"]}
