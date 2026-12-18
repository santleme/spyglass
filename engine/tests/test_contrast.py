"""Experimental Contrast (person): separable signals, never a filter.

The dataset a job delivers with Contrast must be the dataset it would have
delivered without it; the signals ride additively in manifest/report.
"""

import json

import numpy as np
import pytest
from PIL import Image

from spyglass_engine.contrast import (
    COMPETITORS, annotation_signal, clean_contrast_spec, summarize)
from spyglass_engine.frames import InputError
from spyglass_engine.payload import PayloadError, validate_job
from spyglass_engine.pipeline import annotate


def person(score=0.62, box=(20.0, 10.0, 60.0, 30.0)):
    return {"class_id": 0, "score": round(score, 4), "combined_score": score,
            "localization_score": 0.8, "concept_presence_score": score / 0.8,
            "box": list(box)}


def competitor(index, score, box=(20.0, 10.0, 60.0, 30.0)):
    return {"class_id": index, "score": score, "combined_score": score,
            "box": list(box)}


def test_negative_margin_is_strong_flag_with_separable_signals():
    signal = annotation_signal(person(0.52), [competitor(0, 0.87)])
    assert signal["margin"] == pytest.approx(-0.35)
    assert signal["flag"] == "strong_investigation"
    assert signal["best_competitor"] == "poster"
    assert signal["competitor_score"] == 0.87
    assert signal["original_score"] == 0.52
    assert signal["localization_score"] == 0.8
    assert signal["competitors"]["poster"]["state"] == "matched"
    assert signal["competitors"]["poster"]["iou"] == 1.0
    # Absent competitors are censored, not measured zeros.
    statue = signal["competitors"]["statue"]
    assert statue == {"state": "unmatched", "score": None,
                      "censored_below": 0.02, "box_xyxy": None, "iou": None}
    assert signal["margin_censored"] is False


def test_filtered_state_and_censored_margin():
    signal = annotation_signal(person(0.9), [competitor(2, 0.03)])
    assert signal["competitors"]["reflection"]["state"] == "filtered"
    assert signal["best_competitor"] == "reflection"
    assert signal["margin"] == pytest.approx(0.87)
    assert signal["flag"] is None

    censored = annotation_signal(person(0.9), [])
    assert censored["margin"] == pytest.approx(0.9)  # 0.0 floor, declared
    assert censored["margin_censored"] is True
    assert censored["best_competitor"] is None
    assert censored["competitor_score"] is None


def test_association_iou_or_centre_and_max_score():
    # Centre inside the box associates even at low IoU; a far detection does
    # not, however high it scores; the max associated score wins.
    signal = annotation_signal(person(0.6), [
        competitor(0, 0.99, box=(500.0, 500.0, 560.0, 560.0)),
        competitor(0, 0.40, box=(35.0, 15.0, 45.0, 25.0)),
        competitor(0, 0.55, box=(22.0, 11.0, 58.0, 29.0)),
    ])
    assert signal["competitors"]["poster"]["score"] == 0.55
    assert signal["margin"] == pytest.approx(0.05)


def test_not_evaluated_abstains():
    signal = annotation_signal(person(), None)
    assert signal["state"] == "not_evaluated"
    assert signal["margin"] is None and signal["flag"] is None
    assert all(c["state"] == "not_evaluated"
               for c in signal["competitors"].values())
    block = summarize([("images/000000.jpg", signal)],
                      frames_total=1, frames_evaluated=0, seconds=0.0)
    assert block["verdict"] == "abstained"
    assert block["abstain_reason"] == "competitor_pass_not_evaluated"


def test_spec_validation_person_only_frozen_competitors():
    assert clean_contrast_spec(None, ["person"]) is None
    assert clean_contrast_spec("person", ["person", "car"]) == {
        "class": "person", "against": list(COMPETITORS)}
    for bad, classes in [({"class": "car"}, ["car"]),
                         ({"class": "person"}, ["car"]),
                         ({"class": "person", "against": ["poster"]}, ["person"]),
                         ({"class": "person", "threshold": 0.1}, ["person"])]:
        with pytest.raises(InputError):
            clean_contrast_spec(bad, classes)


class FakePredict:
    """One person per frame; competitor pass returns a winning poster."""

    def __init__(self, contrast_mode="poster_wins"):
        self.contrast_mode = contrast_mode
        self.contrast_calls = []

    def __call__(self, image, concepts):
        width, height = image.size
        mask = np.zeros((height, width), bool)
        mask[10:30, 20:60] = True
        return [{**person(0.52), "mask": mask}]

    def contrast(self, image, competitors):
        self.contrast_calls.append(list(competitors))
        if self.contrast_mode == "fails":
            raise RuntimeError("gpu gone")
        return [competitor(0, 0.87)]


def run_job(tmp_path, predict, contrast):
    folder = tmp_path / "in"
    folder.mkdir(exist_ok=True)
    Image.new("RGB", (100, 80), "white").save(folder / "a.png")
    out = tmp_path / ("out" if contrast else "plain")
    report = annotate([folder], ["person"], out, predict, "coco",
                      contrast=contrast)
    return out, report


def test_pipeline_signals_additive_dataset_unchanged(tmp_path):
    predict = FakePredict()
    out, report = run_job(tmp_path, predict, {"class": "person"})
    plain_out, plain_report = run_job(tmp_path, FakePredict(), None)

    # The delivered dataset is byte-identical with and without Contrast.
    assert (out / "annotations.json").read_bytes() == \
        (plain_out / "annotations.json").read_bytes()
    assert "experimental_contrast" not in plain_report

    block = report["experimental_contrast"]
    assert block["verdict"] == "suspects_found"
    assert block["annotations_modified"] is False
    assert block["coverage"] == {"person_annotations": 1, "evaluated": 1,
                                  "not_evaluated": 0, "frames_total": 1,
                                  "frames_evaluated": 1}
    assert block["suspects"][0]["best_competitor"] == "poster"
    assert block["suspects"][0]["flag"] == "strong_investigation"
    assert predict.contrast_calls == [list(COMPETITORS)]

    manifest = json.loads((out / "manifest.json").read_text())
    signal = manifest["images"][0]["objects"][0]["contrast"]
    assert signal["margin"] == pytest.approx(-0.35)
    assert manifest["experimental_contrast"]["verdict"] == "suspects_found"


def test_pipeline_competitor_failure_abstains_never_fails_job(tmp_path):
    out, report = run_job(tmp_path, FakePredict("fails"), {"class": "person"})
    block = report["experimental_contrast"]
    assert block["verdict"] == "abstained"
    assert block["coverage"]["not_evaluated"] == 1
    assert report["objects"] == 1  # dataset still delivered


def test_pipeline_predictor_without_contrast_abstains(tmp_path):
    def predict(image, concepts):
        return FakePredict()(image, concepts)

    _, report = run_job(tmp_path, predict, {"class": "person"})
    assert report["experimental_contrast"]["verdict"] == "abstained"


def test_payload_guard():
    job = {"id": "job_x", "api": "https://api.example.com", "secret": "s",
           "files": ["a.png"],
           "config": {"kind": "annotate", "objects": ["person"],
                      "format": "coco", "frames": 10, "dedup": None,
                      "interval": None,
                      "experimental_contrast": {"class": "person"}}}
    assert validate_job(job, "annotate") is job
    job["config"]["experimental_contrast"] = {"class": "car"}
    with pytest.raises(PayloadError):
        validate_job(job, "annotate")


def test_sam3_contrast_pass_measures_below_delivery_threshold():
    """Fake head: every competitor scores ~0.105 combined — invisible at the
    0.5 delivery threshold, measured by the Contrast pass at 0.02, with
    unrounded scores and without restamping the annotate strategy."""
    from test_model_concept_batch import FakeTensor, make_model

    model, _calls = make_model(chunk=None)
    model.processor.model.backbone.forward_text = lambda concepts, device: {
        "language_features": FakeTensor(np.full((32, 1, 4), -2.0)),
        "language_mask": FakeTensor(np.zeros((1, 32))),
        "language_embeds": FakeTensor(np.full((32, 1, 8), -2.0))}
    image = Image.new("RGB", (8, 6))
    assert model(image, list(COMPETITORS)) == []  # delivery rule unchanged
    strategy = model.last_concept_strategy
    detections = model.contrast(image, list(COMPETITORS))
    # Every query of every competitor is measured now, not just the winner.
    assert {d["class_id"] for d in detections} == {0, 1, 2, 3}
    for d in detections:
        assert 0.02 < d["combined_score"] < 0.5
        assert d["score"] == d["combined_score"]  # unrounded measurement
    assert model.last_concept_strategy is strategy
