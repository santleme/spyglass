"""Evidence phase 0: preserve what did not survive, change nothing else.

Gate corpus: fixtures/evidence_gate_corpus.json is the 2026-12-15
semantic-audit B3 material (544 preserved caption phrases: street20 +
coco20 real, three hand-written specialized synthetics; GLiNER spans
re-extracted on CPU with the production schema) with the concepts the
pre-evidence pipeline produced for it (b3-raw-A_current.json, itself
validated by exact reproduction of the preserved production concepts:
85/85 street, 161/161 COCO). The gate is identity: concepts computed
with evidence recording must equal the expected concepts field for
field, in order, on every corpus. Any divergence fails here instead of
being absorbed as a behaviour change.
"""

import json
from pathlib import Path

import pytest

from spyglass_engine.concepts import (
    DROP_REASONS,
    Span,
    aggregate_span_discoveries,
    aggregate_span_discoveries_with_evidence,
    evidence_relations,
    span_concept,
)
from spyglass_engine.discover import (
    EVIDENCE_MAX_BYTES,
    RAW_CAPTION_MAX_CHARS,
    _evidence,
    _evidence_safe,
)

CORPUS = json.loads(
    (Path(__file__).parent / "fixtures" / "evidence_gate_corpus.json").read_text())


def _concept_dicts(concepts):
    return [{
        "name": c.name,
        "aliases": c.aliases,
        "categories": c.categories,
        "example_phrases": c.example_phrases,
        "frame_indices": c.frame_indices,
        "frames_seen": c.frames_seen,
    } for c in concepts]


@pytest.mark.parametrize("corpus", sorted(CORPUS))
def test_gate_concepts_identical_on_b3_corpus(corpus):
    data = CORPUS[corpus]
    frames = [[Span(text, category, index) for text, category, index in frame]
              for frame in data["spans"]]
    concepts, records = aggregate_span_discoveries_with_evidence(frames)
    assert _concept_dicts(concepts) == data["expected_concepts"]
    # The plain aggregate (every existing caller) is the same list.
    assert _concept_dicts(aggregate_span_discoveries(frames)) == data["expected_concepts"]
    # Every input span is recorded exactly once, in order, with a fate:
    # a surviving concept or a structured drop reason, never both/neither.
    assert [len(r) for r in records] == [len(f) for f in frames]
    names = {c.name for c in concepts}
    for frame_records in records:
        for record in frame_records:
            assert (record["concept"] is None) != (record["dropped_reason"] is None)
            if record["concept"] is not None:
                assert record["concept"] in names
            else:
                assert record["dropped_reason"] in DROP_REASONS


def test_gate_evidence_counts_match_b3_measurements():
    # B3 measured: street 5 hard drops / 24 phrases without spans,
    # COCO 6 / 22 (9.2% of real phrases). Evidence must recount them.
    expected = {"street20": (260, 362, 5, 24), "coco20": (239, 288, 6, 22)}
    for corpus, (phrases, spans, dropped, without) in expected.items():
        data = CORPUS[corpus]
        frames = [[Span(text, category, index) for text, category, index in frame]
                  for frame in data["spans"]]
        concepts, records = aggregate_span_discoveries_with_evidence(frames)
        evidence = _evidence(data["frames"], [None] * 20, records, set(),
                              [c.name for c in concepts])
        assert evidence["version"] == 1
        assert evidence["counts"] == {
            "frames": 20, "raw_captions": 0, "raw_captions_truncated": 0,
            "parsed_phrases": phrases, "spans": spans,
            "dropped_spans": dropped,
            "parsed_phrases_without_spans": without,
        }
        assert evidence["verifier_rejections"] == []
        assert evidence["degradation"] is None
        # Parsed phrases preserved verbatim, frame by frame; no raw
        # caption was provided for this corpus, so none is invented.
        assert [f["parsed_phrases"] for f in evidence["frames"]] == data["frames"]
        assert all(f["raw_caption"] is None for f in evidence["frames"])


def test_drop_reasons_name_the_rule_that_fired():
    cases = {
        "robot arm": "part_head",
        "gripper fingers": "part_head",
        "blonde hair": "part_head",
        "red": "attribute_head",
        "curled up": "phrasal_tail",
        "sleeping": "ing_verb",
        "housing": "ing_verb",
        "": "empty_after_cleanup",
    }
    for span, reason in cases.items():
        assert span_concept(span) is None, span
        _concepts, records = aggregate_span_discoveries_with_evidence([[Span(span)]])
        assert records[0][0]["dropped_reason"] == reason, span
    # Truncated/short heads normalize first, then drop in aggregation:
    # both facts survive ("IC" -> "ic" -> dropped), as B1 measured.
    concepts, records = aggregate_span_discoveries_with_evidence(
        [[Span("IC"), Span("M3"), Span("PCB")]])
    assert [c.name for c in concepts] == ["pcb"]
    assert [(r["normalized"], r["dropped_reason"]) for r in records[0]] == [
        ("ic", "truncated_or_short_head"),
        ("m3", "truncated_or_short_head"),
        ("pcb", None),
    ]


def test_span_records_keep_transformation_and_consolidation():
    frames = [[
        Span("red traffic light", "physical object", 0),
        Span("man", "person", 1),
        Span("stove", "appliance", 2),
        Span("stove top", "appliance", 2),
    ]]
    concepts, records = aggregate_span_discoveries_with_evidence(frames)
    assert [c.name for c in concepts] == ["person", "stove top", "traffic light"]
    by_text = {r["text"]: r for r in records[0]}
    # Attribute removal is visible: original span -> normalized -> concept.
    assert by_text["red traffic light"]["normalized"] == "traffic light"
    assert by_text["red traffic light"]["concept"] == "traffic light"
    # Synonym consolidation: normalized keeps the pre-synonym name.
    assert by_text["man"]["normalized"] == "man"
    assert by_text["man"]["concept"] == "person"
    # Stove refinement: the bare span now points at the surviving concept.
    assert by_text["stove"]["normalized"] == "stove"
    assert by_text["stove"]["concept"] == "stove top"


def test_relations_are_suggestions_never_merges():
    relations = evidence_relations(["bus", "city bus", "traffic light", "light"])
    assert relations == [
        {"type": "possible_subtype", "source": "city bus", "target": "bus",
         "basis": "lexical_name_suffix"},
        {"type": "possible_subtype", "source": "traffic light", "target": "light",
         "basis": "lexical_name_suffix"},
    ]
    assert evidence_relations(["bus", "car"]) == []


def test_discover_report_preserves_evidence_without_exposing_it(tmp_path):
    from PIL import Image

    from spyglass_engine.discover import discover

    inputs = tmp_path / "in"
    inputs.mkdir()
    for name in ("a.jpg", "b.jpg"):
        Image.new("RGB", (32, 32), "red").save(inputs / name)
    captions = iter([
        ["a silver city bus", "the robot arm", "lush green trees"],
        ["a bus", "a red traffic light"],
    ])
    spans = {
        "a silver city bus": [Span("silver city bus", "vehicle")],
        "the robot arm": [Span("robot arm", "physical object")],
        "lush green trees": [],  # extractor found nothing: phrase preserved
        "a bus": [Span("bus", "vehicle")],
        "a red traffic light": [Span("red traffic light", "physical object")],
    }

    def extract(phrases):
        return [Span(s.text, s.category, index)
                for index, phrase in enumerate(phrases) for s in spans[phrase]]

    report = discover(inputs, tmp_path / "out",
                      caption=lambda image: next(captions),
                      extract=extract, max_frames=20)
    # Concepts exactly as before evidence existed; subtypes stay separate.
    assert [c["name"] for c in report["concepts"]] == [
        "bus", "city bus", "traffic light"]
    evidence = report["evidence"]
    assert evidence["version"] == 1
    assert evidence["counts"] == {
        "frames": 2, "raw_captions": 0, "raw_captions_truncated": 0,
        "parsed_phrases": 5, "spans": 4,
        "dropped_spans": 1, "parsed_phrases_without_spans": 1,
    }
    first, second = evidence["frames"]
    assert first["parsed_phrases"] == ["a silver city bus", "the robot arm",
                                       "lush green trees"]
    assert first["parsed_phrases_without_spans"] == [2]
    dropped = [s for s in first["spans"] if s["dropped_reason"]]
    assert [(s["text"], s["dropped_reason"], s["phrase_index"]) for s in dropped] == [
        ("robot arm", "part_head", 1)]
    assert second["spans"][1]["text"] == "red traffic light"
    assert second["spans"][1]["concept"] == "traffic light"
    assert evidence["relations"] == [
        {"type": "possible_subtype", "source": "city bus", "target": "bus",
         "basis": "lexical_name_suffix"}]
    assert evidence["verifier_rejections"] == []
    # concepts.json is a delivered artifact: no evidence in it.
    saved = json.loads((tmp_path / "out" / "concepts.json").read_text())
    assert set(saved) == {"concepts"}


def test_discover_evidence_marks_failed_frames_honestly(tmp_path):
    from PIL import Image

    from spyglass_engine.discover import discover

    inputs = tmp_path / "in"
    inputs.mkdir()
    for name in ("a.jpg", "b.jpg", "c.jpg"):
        Image.new("RGB", (32, 32), "blue").save(inputs / name)
    calls = iter(["caption-fail", "extract-fail", "ok"])

    def caption(image):
        mode = next(calls)
        if mode == "caption-fail":
            raise RuntimeError("caption exploded")
        return [mode]

    def extract(phrases):
        if phrases == ["extract-fail"]:
            raise RuntimeError("extract exploded")
        return [Span("dog", "animal", 0)]

    report = discover(inputs, tmp_path / "out", caption=caption,
                      extract=extract, max_frames=20)
    frames = report["evidence"]["frames"]
    # No caption: phrases unknown, not an empty list.
    assert frames[0]["parsed_phrases"] is None
    assert frames[0]["raw_caption"] is None
    assert frames[0]["parsed_phrases_without_spans"] is None
    # Caption kept, extraction failed: phrases preserved, span coverage
    # honestly unknown instead of "every phrase had no span".
    assert frames[1]["parsed_phrases"] == ["extract-fail"]
    assert frames[1]["spans"] == []
    assert frames[1]["parsed_phrases_without_spans"] is None
    assert frames[2]["parsed_phrases_without_spans"] == []


def test_raw_caption_preserved_separate_from_parsed_phrases(tmp_path):
    # The raw SAMTok answer carries prose and mask tokens that
    # parse_phrases discards; evidence keeps both, named for what
    # they are, so the discard itself stays auditable.
    from PIL import Image

    from spyglass_engine.discover import discover, parse_phrases

    inputs = tmp_path / "in"
    inputs.mkdir()
    Image.new("RGB", (32, 32), "red").save(inputs / "a.jpg")
    raw = ("A street scene. A <p>silver city bus</p>"
           "<|mt_start|><|mt_0482|><|mt_end|> waits near "
           "<p>the robot arm</p><|mt_start|><|mt_0007|><|mt_end|>. "
           "Nothing else is grounded here.")

    def caption_batch(images, on_result=None):
        results = [{"phrases": parse_phrases(raw), "raw_caption": raw,
                    "seconds": 0.1} for _ in images]
        if on_result:
            for index, result in enumerate(results):
                on_result(index, result)
        return results

    report = discover(inputs, tmp_path / "out",
                      caption=lambda image: parse_phrases(raw),
                      extract=lambda phrases: [Span("city bus", "vehicle", 0)],
                      max_frames=20, caption_batch=caption_batch)
    frame = report["evidence"]["frames"][0]
    assert frame["raw_caption"] == raw
    assert frame["raw_caption_chars"] == len(raw)
    assert frame["raw_caption_truncated"] is False
    assert frame["parsed_phrases"] == ["silver city bus", "the robot arm"]
    # What parsing eliminated is exactly the difference between the two.
    assert "Nothing else is grounded" in frame["raw_caption"]
    assert all("mt_" not in phrase for phrase in frame["parsed_phrases"])
    assert report["evidence"]["counts"]["raw_captions"] == 1


def test_raw_caption_cap_is_declared_never_silent():
    raw = "x" * (RAW_CAPTION_MAX_CHARS + 500)
    evidence = _evidence([["a bus"]], [raw], [[]], set(), ["bus"])
    frame = evidence["frames"][0]
    assert len(frame["raw_caption"]) == RAW_CAPTION_MAX_CHARS
    assert frame["raw_caption_chars"] == RAW_CAPTION_MAX_CHARS + 500
    assert frame["raw_caption_truncated"] is True
    assert evidence["counts"]["raw_captions_truncated"] == 1


def test_evidence_size_worst_case_twenty_long_frames():
    # Worst declared case: 20 frames, every raw caption at/over the
    # cap, dense parsed phrases and spans. The whole block — and a
    # report carrying it — stays inside the declared budget with no
    # degradation. (Real raw answers measured 2026-12-15: max 5,539
    # bytes over 36 benchmark images, mean 1,718.)
    phrases = [["a silver city bus near the traffic light"] * 30
               for _ in range(20)]
    raw = ["<p>a silver city bus</p><|mt_start|><|mt_0001|><|mt_end|> "
           * 400 for _ in range(20)]
    records = [[{"text": "city bus", "category": "vehicle",
                 "phrase_index": i % 30, "normalized": "city bus",
                 "concept": "city bus", "dropped_reason": None}
                for i in range(40)] for _ in range(20)]
    evidence = _evidence_safe(phrases, raw, records, set(), ["city bus"])
    size = len(json.dumps(evidence, ensure_ascii=False).encode())
    assert evidence["degradation"] is None
    assert size <= EVIDENCE_MAX_BYTES
    assert evidence["counts"]["raw_captions_truncated"] == 20


def test_evidence_overflow_degrades_declared_and_never_raises():
    # Parsed phrases far beyond anything a capped raw caption could
    # produce: overflow drops raw bodies first, declares it, and the
    # block still fits the budget.
    phrases = [["y" * 2000] * 10 for _ in range(20)]
    raw = ["z" * RAW_CAPTION_MAX_CHARS for _ in range(20)]
    evidence = _evidence_safe(phrases, raw, [[]] * 20, set(), ["bus"])
    assert evidence["degradation"]["reason"] == "evidence_size_budget"
    assert evidence["degradation"]["dropped"] == ["raw_caption"]
    assert all(f["raw_caption"] is None for f in evidence["frames"])
    assert all(f["raw_caption_chars"] == RAW_CAPTION_MAX_CHARS
               for f in evidence["frames"])
    assert len(json.dumps(evidence).encode()) <= EVIDENCE_MAX_BYTES
    # Beyond even that: minimal block, still declared, still no raise.
    phrases = [["y" * 100_000] * 10 for _ in range(20)]
    evidence = _evidence_safe(phrases, raw, [[]] * 20, set(), ["bus"])
    assert evidence["frames"] == []
    assert evidence["degradation"]["dropped"] == ["frames", "relations"]


def test_evidence_build_failure_never_sinks_discovery(tmp_path, monkeypatch):
    # Same principle as the preview (#94): preservation failure is
    # declared in the block; concepts and delivery are untouched.
    from PIL import Image

    import spyglass_engine.discover as discover_module

    def boom(*_args):
        raise RuntimeError("evidence exploded")

    monkeypatch.setattr(discover_module, "_evidence", boom)
    inputs = tmp_path / "in"
    inputs.mkdir()
    Image.new("RGB", (32, 32), "red").save(inputs / "a.jpg")
    report = discover_module.discover(
        inputs, tmp_path / "out",
        caption=lambda image: ["a bus"],
        extract=lambda phrases: [Span("bus", "vehicle", 0)],
        max_frames=20)
    assert [c["name"] for c in report["concepts"]] == ["bus"]
    assert report["evidence"]["degradation"]["reason"] == \
        "evidence_build_failed:RuntimeError"
    saved = json.loads((tmp_path / "out" / "concepts.json").read_text())
    assert [c["name"] for c in saved["concepts"]] == ["bus"]
