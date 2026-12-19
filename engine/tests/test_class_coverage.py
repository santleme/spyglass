"""Declared class coverage: searched vs not searched, per batch.

The contract under test (coverage.py): searched_classes derives from
execution, not from the request; an unlisted class is unknown, never
absent; an exception unknowns only the negative supervision of one
(image, class) pair while its positives stay valid; proven
non-instance drops do not invalidate coverage and potentially valid
drops do. Datasets are built through the real pipeline with fake
predictors; tamper tests corrupt the written files, because the
validator reads files.
"""

import json

import numpy as np
import pytest
from PIL import Image

from spyglass_engine import coverage as coverage_module
from spyglass_engine import validate as validate_module
from spyglass_engine.coverage import build_class_coverage
from spyglass_engine.pipeline import annotate, clean_object_specs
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


def _manifest(out):
    return json.loads((out / "manifest.json").read_text())


def _rewrite_both(out, mutate):
    for name in ("manifest.json", "report.json"):
        path = out / name
        data = json.loads(path.read_text())
        mutate(data)
        path.write_text(json.dumps(data))


def codes(validation):
    return {error["code"] for error in validation["errors"]}


@pytest.mark.parametrize("fmt", ["coco", "yolo", "yolo-seg"])
def test_manifest_and_report_carry_the_identical_block(images, tmp_path, fmt):
    out = tmp_path / "out"
    report = annotate([images], ["person", "car"], out,
                      lambda image, concepts: [_detection()], fmt)
    block = report["class_coverage"]
    assert _manifest(out)["class_coverage"] == block
    assert block["schema_version"] == 1
    assert block["scope"] == "batch"
    assert block["searched_classes"] == ["person", "car"]
    assert block["searched_prompts"] == {"person": "person", "car": "car"}
    assert block["unlisted_classes"] == "unknown_not_absent"
    assert block["searched_absence"] == "not_detected_not_proven_absent"
    assert block["exceptions"] == []
    assert report["validation"]["status"] == "passed"


def test_searched_class_with_zero_detections_stays_searched(images, tmp_path):
    # car is searched on every image and never detected: not_detected,
    # which is coverage with an empty outcome, not missing coverage.
    report = annotate([images], ["person", "car"], tmp_path / "out",
                      lambda image, concepts: [_detection()], "coco")
    assert report["objects_per_class"] == {"person": 2, "car": 0}
    assert report["class_coverage"]["searched_classes"] == ["person", "car"]
    assert report["class_coverage"]["exceptions"] == []


def test_discovered_but_not_investigated_class_is_not_searched(images, tmp_path):
    # Only the final annotated classes are searched; a class discovery
    # considered but the job did not annotate (forklift here) is
    # not_searched: unknown, never absent.
    report = annotate([images], ["person"], tmp_path / "out",
                      lambda image, concepts: [_detection()], "coco")
    block = report["class_coverage"]
    assert block["searched_classes"] == ["person"]
    assert "forklift" not in block["searched_classes"]
    assert block["unlisted_classes"] == "unknown_not_absent"


class _PartialPredictor:
    """Executes every prompt on the first frame, only person after."""

    def __init__(self):
        self.calls = 0
        self.last_executed_prompts = None

    def __call__(self, image, concepts):
        self.calls += 1
        self.last_executed_prompts = list(concepts) if self.calls == 1 \
            else ["person"]
        return [_detection()]


def test_partially_executed_inference_excepts_the_rest(images, tmp_path):
    report = annotate([images], ["person", "car"], tmp_path / "out",
                      _PartialPredictor(), "coco")
    block = report["class_coverage"]
    # car executed on one delivered image: searched, with an exception
    # where it did not run. Its absence there is unknown, not negative.
    assert block["searched_classes"] == ["person", "car"]
    assert block["exceptions"] == [{
        "image": "images/000001.jpg",
        "classes": ["car"],
        "reasons": ["not_executed"],
        "negative_supervision": "unknown",
        "positives_preserved": True,
    }]
    assert report["validation"]["status"] == "passed"
    assert any("class_coverage" in line for line in report["limitations"])


class _NeverCarPredictor:
    last_executed_prompts = ["person"]

    def __call__(self, image, concepts):
        return [_detection()]


def test_requested_class_never_executed_leaves_searched_classes(images, tmp_path):
    # Coverage is executed, not requested: car was asked for and
    # exported, but inference for it never ran, so it is not searched
    # and carries no prompt declaration.
    out = tmp_path / "out"
    report = annotate([images], ["person", "car"], out,
                      _NeverCarPredictor(), "coco")
    block = report["class_coverage"]
    assert _manifest(out)["classes"] == ["person", "car"]
    assert block["searched_classes"] == ["person"]
    assert block["searched_prompts"] == {"person": "person"}
    assert block["exceptions"] == []
    assert report["validation"]["status"] == "passed"


class _BadDeclarationPredictor:
    last_executed_prompts = ["hovercraft"]

    def __call__(self, image, concepts):
        return [_detection()]


def test_malformed_execution_declaration_fails_the_frame(images, tmp_path):
    # Guessing coverage is how false negatives ship: a declaration
    # naming an unrequested prompt fails every frame, loudly.
    with pytest.raises(RuntimeError, match="every frame failed"):
        annotate([images], ["person"], tmp_path / "out",
                 _BadDeclarationPredictor(), "coco")


def test_incomplete_image_keeps_its_valid_positives(images, tmp_path):
    # One valid person and one degenerate person per image: the
    # exception unknowns person's negative, the valid positive stays
    # delivered, and car (searched, clean) keeps its negative.
    def predict(image, concepts):
        return [_detection(0), _detection(0, box=(20.0, 10.0, 20.0, 30.0))]

    out = tmp_path / "out"
    report = annotate([images], ["person", "car"], out, predict, "coco")
    block = report["class_coverage"]
    assert [e["classes"] for e in block["exceptions"]] == [["person"]] * 2
    assert all(e["reasons"] == ["degenerate_box"]
               and e["negative_supervision"] == "unknown"
               and e["positives_preserved"] is True
               for e in block["exceptions"])
    manifest = _manifest(out)
    assert [len(entry["objects"]) for entry in manifest["images"]] == [1, 1]
    assert report["objects_per_class"] == {"person": 2, "car": 0}
    assert report["validation"]["status"] == "passed"


def test_proven_non_instance_drops_do_not_invalidate_coverage():
    # An exact-duplicate detection (its positive remains) and a box
    # entirely outside the image prove no instance was lost.
    specs = clean_object_specs(["person", "car"])
    sanitization = {"drops": [
        {"image": "images/000000.jpg", "class": "person",
         "reason": "duplicate_detection", "count": 1},
        {"image": "images/000000.jpg", "class": "car",
         "reason": "box_outside_image", "count": 1},
    ]}
    block = build_class_coverage(
        specs, {"images/000000.jpg": ["person", "car"]},
        ["images/000000.jpg"], sanitization)
    assert block["exceptions"] == []


def test_potentially_valid_drop_invalidates_only_the_negative():
    specs = clean_object_specs(["person", "car"])
    sanitization = {"drops": [
        {"image": "images/000000.jpg", "class": "person",
         "reason": "invalid_polygon", "count": 1},
    ]}
    block = build_class_coverage(
        specs, {"images/000000.jpg": ["person", "car"]},
        ["images/000000.jpg"], sanitization)
    assert block["exceptions"] == [{
        "image": "images/000000.jpg",
        "classes": ["person"],
        "reasons": ["invalid_polygon"],
        "negative_supervision": "unknown",
        "positives_preserved": True,
    }]


def test_unattributable_drop_unknowns_every_searched_class():
    specs = clean_object_specs(["person", "car"])
    sanitization = {"drops": [
        {"image": "images/000000.jpg", "class": None,
         "reason": "invalid_class_id", "count": 1},
    ]}
    block = build_class_coverage(
        specs, {"images/000000.jpg": ["person", "car"]},
        ["images/000000.jpg"], sanitization)
    assert block["exceptions"][0]["classes"] == "all_searched"


def test_legacy_delivery_without_the_block_is_unknown_not_invalid(
        images, tmp_path):
    out = tmp_path / "out"
    annotate([images], ["person"], out,
             lambda image, concepts: [_detection()], "coco")
    _rewrite_both(out, lambda data: data.pop("class_coverage"))
    validation = validate_dataset(out)
    assert validation["status"] == "passed", validation["errors"]


def test_block_in_only_one_file_is_a_mismatch(images, tmp_path):
    out = tmp_path / "out"
    annotate([images], ["person"], out,
             lambda image, concepts: [_detection()], "coco")
    path = out / "report.json"
    data = json.loads(path.read_text())
    data.pop("class_coverage")
    path.write_text(json.dumps(data))
    validation = validate_dataset(out)
    assert validation["status"] == "failed"
    assert "report_mismatch" in codes(validation)


def test_same_exported_class_with_different_prompts_is_signalled(
        images, tmp_path):
    # person searched as person vs as worker wearing a helmet: same
    # exported class, different coverage identity. The block must
    # carry the effective prompt in both cases, default included.
    plain = annotate([images], ["person"], tmp_path / "plain",
                     lambda image, concepts: [_detection()], "coco")
    helmet = annotate(
        [images], [{"class": "person", "prompt": "worker wearing a helmet"}],
        tmp_path / "helmet", lambda image, concepts: [_detection()], "coco")
    assert plain["class_coverage"]["searched_classes"] == ["person"]
    assert helmet["class_coverage"]["searched_classes"] == ["person"]
    assert plain["class_coverage"]["searched_prompts"] == {"person": "person"}
    assert helmet["class_coverage"]["searched_prompts"] == {
        "person": "worker wearing a helmet"}


def test_exception_referencing_unsearched_class_is_rejected(images, tmp_path):
    out = tmp_path / "out"
    annotate([images], ["person"], out,
             lambda image, concepts: [_detection()], "coco")

    def tamper(data):
        data["class_coverage"]["exceptions"] = [{
            "image": "images/000000.jpg", "classes": ["forklift"],
            "reasons": ["not_executed"],
            "negative_supervision": "unknown", "positives_preserved": True}]

    _rewrite_both(out, tamper)
    validation = validate_dataset(out)
    assert validation["status"] == "failed"
    assert "invalid_class_coverage" in codes(validation)


def test_exception_must_preserve_positives(images, tmp_path):
    out = tmp_path / "out"
    annotate([images], ["person", "car"], out, _PartialPredictor(), "coco")

    def tamper(data):
        data["class_coverage"]["exceptions"][0]["positives_preserved"] = False

    _rewrite_both(out, tamper)
    validation = validate_dataset(out)
    assert validation["status"] == "failed"
    assert "invalid_class_coverage" in codes(validation)


def test_missing_exception_for_potentially_valid_drop_is_rejected(
        images, tmp_path):
    def predict(image, concepts):
        return [_detection(0), _detection(0, box=(20.0, 10.0, 20.0, 30.0))]

    out = tmp_path / "out"
    annotate([images], ["person"], out, predict, "coco")
    _rewrite_both(
        out, lambda data: data["class_coverage"].update(exceptions=[]))
    validation = validate_dataset(out)
    assert validation["status"] == "failed"
    assert "invalid_class_coverage" in codes(validation)


def test_non_invalidating_reasons_match_between_builder_and_validator():
    assert coverage_module.NON_INVALIDATING_DROP_REASONS == \
        validate_module._NON_INVALIDATING_DROP_REASONS
