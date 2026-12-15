"""Concept normalization, tested on real SAMTok-v2-2B output.

The phrases below are verbatim from a measured run on 2026-12-13
(T4 on Modal, three COCO val2017 images, dense grounded caption prompt).
"""

import pytest

from spyglass_engine.concepts import aggregate_discoveries, phrase_concepts

CATS = [
    "Two tabby cats",
    "side-by-side on a bright pink couch",
    "The cat on the left",
    "head resting near a white remote",
    "its striped tail",
    "The second cat on the right",
    "sleeping, with its striped tail",
    "curled up and its front paws",
    "A second white remote",
    "vibrant pink fabric of the couch",
    "part of a larger red couch",
]

KITCHEN = [
    "clean, well-lit kitchen and dining area",
    "a dark brown wooden table",
    "holds a black bowl",
    "filled with bright oranges",
    "a bunch of bananas",
    "is equipped with a white stove",
    "a matching white refrigerator",
    "Numerous wooden cabinets",
]

CHEF = [
    "a chef with curly hair",
    "a black apron",
    "a brown leather strap",
    "near a large black stove top",
    "where a black pot",
    "a black, cylindrical pot",
    "a wooden table",
    "ingredients, including a large, uncooked pie",
    "a bowl of food",
    "a piece of dough",
    "A dark brown, cylindrical can",
    "a person's hand",
    "numerous hanging pots and pans",
    "a vintage-style pendant lamp",
    "a black, freestanding oven",
    "a dark brown, rectangular wooden table",
]


def names(frames):
    return [c.name for c in aggregate_discoveries(frames)]


def test_cats_frame():
    assert set(names([CATS])) == {"cat", "couch", "remote"}


def test_kitchen_frame():
    assert set(names([KITCHEN])) == {
        "kitchen", "table", "bowl", "orange", "banana", "stove",
        "refrigerator", "cabinet",
    }


def test_chef_frame():
    assert set(names([CHEF])) == {
        "chef", "apron", "strap", "stove", "pot", "table", "pie", "bowl",
        "dough", "can", "hand", "pan", "pendant lamp", "oven",
    }


def test_parts_and_attributes_are_dropped():
    assert phrase_concepts("its striped tail") == []
    assert phrase_concepts("curled up and its front paws") == []
    assert phrase_concepts("sleeping, with its striped tail") == []


def test_frequency_ranks_and_counts_frames_not_phrases():
    concepts = aggregate_discoveries([CATS, KITCHEN, CHEF])
    by_name = {c.name: c for c in concepts}
    # table and bowl appear in two frames each; cat is mentioned four
    # times but in one frame, so it must not outrank them.
    assert by_name["table"].frames_seen == 2
    assert by_name["bowl"].frames_seen == 2
    assert by_name["cat"].frames_seen == 1
    assert concepts[0].frames_seen == 2
    assert by_name["cat"].example_phrases  # evidence is kept for the caller


def test_two_objects_in_one_phrase():
    assert phrase_concepts("numerous hanging pots and pans") == ["pot", "pan"]


@pytest.mark.parametrize("phrase, expected", [
    # Compound names stay whole; descriptors still go.
    ("a fire truck and a pickup truck", ["fire truck", "pickup truck"]),
    ("a bright pink couch", ["couch"]),
    ("a large blue fire truck", ["fire truck"]),
    # Locations do not replace the object they locate.
    ("a car in front of a house", ["car"]),
    ("a traffic sign on the left side of the road", ["traffic sign"]),
    ("a dog next to a bench", ["dog"]),
    ("head resting in front of a white remote", ["remote"]),
    ("in front of a house", ["house"]),
    ("a bowl of food", ["bowl"]),
    ("a piece of dough", ["dough"]),
    # Nouns ending in "ing" are objects; verbs are not.
    ("a ring", ["ring"]),
    ("a building", ["building"]),
    ("a building near a tree", ["building"]),
    ("two buildings", ["building"]),
    ("a cat sleeping on a couch", ["cat"]),
    ("a man riding a horse", ["horse"]),
    ("a person's hand", ["hand"]),
    # What an object is doing is not part of its name.
    ("a dog jumping over a fence", ["dog"]),
    ("a dog jumping high", ["dog"]),
    ("a dog jumping very high", ["dog"]),
    ("a man sitting down", ["man"]),
    # "high" and "down" are otherwise part of the name, as are "ing" modifiers.
    ("a high chair", ["high chair"]),
    ("a down jacket", ["down jacket"]),
    ("a public drinking fountain", ["public drinking fountain"]),
    ("a wicker rocking chair", ["wicker rocking chair"]),
    # Present-tense verbs, at the end or without an article.
    ("a dog sleeps", ["dog"]),
    ("dog sleeps on a couch", ["dog"]),
    ("a dog stands", ["dog"]),
    ("a row of bike stands", ["bike stand"]),
    ("the microphone stands", ["microphone stand"]),
    ("a set of ski jumps", ["ski jump"]),
    # "high"/"down" before a location is not part of the name.
    ("a bird high on a branch", ["bird"]),
    ("a dog down on the ground", ["dog"]),
    ("the man stands beside a car", ["man"]),
    ("the cat rests on a couch", ["cat"]),
    ("the microphone stands on a stage", ["microphone stand"]),
    ("one of the dogs sleeps", ["dog"]),
    ("some goose down on a table", ["goose down"]),
    ("a man stands near a car", ["man"]),
    ("an office building", ["office building"]),
    ("a swimming pool", ["swimming pool"]),
    # "stands" is a noun unless a singular subject asks for a verb.
    ("two microphone stands", ["microphone stand"]),
    ("two microphone stands on a stage", ["microphone stand"]),
    # Commas in a list separate objects; between adjectives they do not.
    ("a fork, knife and spoon", ["fork", "knife", "spoon"]),
    ("a black, cylindrical pot", ["pot"]),
    ("a tall, slender vase", ["slender vase"]),
    ("a large, black and white cat", ["cat"]),
])
def test_names_locations_and_ing_nouns(phrase, expected):
    assert phrase_concepts(phrase) == expected


def test_actions_do_not_split_the_count():
    concepts = aggregate_discoveries([["a dog"], ["a dog jumping over a fence"]])
    assert [(c.name, c.frames_seen) for c in concepts] == [("dog", 2)]


# --- Span cleanup (GLiNER 2.5 Small output, measured 2026-12-13) ---

from spyglass_engine.concepts import Span, aggregate_span_discoveries, span_concept
from spyglass_engine.discover import SpanExtractor


def test_span_cleanup_strips_attributes_keeps_compounds():
    assert span_concept("black bowl") == "bowl"
    assert span_concept("tabby cat") == "cat"
    assert span_concept("red fire truck") == "fire truck"
    assert span_concept("high chair") == "high chair"
    assert span_concept("down jacket") == "down jacket"
    assert span_concept("drinking fountain") == "drinking fountain"
    assert span_concept("black stove top") == "stove top"


def test_span_cleanup_drops_parts_and_bare_attributes():
    assert span_concept("striped tail") is None
    assert span_concept("front paw") is None
    assert span_concept("curly hair") is None
    assert span_concept("sleek") is None


def test_span_aggregate_compound_wins_over_bare():
    names = [c.name for c in aggregate_span_discoveries(
        [["stove", "black stove top", "cat", "tabby cat", "fire truck", "truck"]])]
    assert names == ["cat", "fire truck", "stove top", "truck"]


def test_span_cleanup_ing_nouns_and_quantities():
    assert span_concept("building") == "building"
    assert span_concept("ring") == "ring"
    assert span_concept("sleeping") is None
    assert span_concept("a bunch of bananas") == "banana"
    assert span_concept("a piece of dough") == "dough"
    assert span_concept("a bowl of food") == "bowl"
    assert span_concept("a pair of glasses") == "glasses"
    assert span_concept("a pair of shoes") == "shoe"
    assert span_concept("scissors") == "scissors"


def test_span_aggregation_keeps_distinct_compound_heads():
    concepts = aggregate_span_discoveries([["coffee", "coffee table"]])
    assert {c.name for c in concepts} == {"coffee", "coffee table"}
    concepts = aggregate_span_discoveries([["stove", "stove top", "truck", "fire truck"]])
    assert {c.name for c in concepts} == {"stove top", "truck", "fire truck"}


def test_span_aggregation_merges_wine_glass_forms():
    concepts = aggregate_span_discoveries([["a wine glass", "two wine glasses"]])
    assert [c.name for c in concepts] == ["wine glass"]
    assert span_concept("a pair of glasses") == "glasses"


def test_span_cleanup_food_parts_and_counts():
    assert span_concept("fried chicken wings") == "fried chicken wing"
    assert span_concept("striped tail") is None
    assert span_concept("four cats") == "cat"
    assert span_concept("five dogs") == "dog"


def test_span_cleanup_numeral_compounds_and_live_parts():
    assert span_concept("four wheeler") == "four wheeler"
    assert span_concept("two four wheelers") == "four wheeler"
    assert span_concept("four cats") == "cat"
    assert span_concept("chicken wing") is None
    assert span_concept("fried chicken wings") == "fried chicken wing"


def test_span_cleanup_raw_food_parts():
    assert span_concept("raw chicken wings") == "raw chicken wing"
    assert span_concept("uncooked chicken wings") == "chicken wing"
    assert span_concept("uncooked pie") == "pie"
    assert span_concept("chicken wing") is None


def test_span_categories_are_preserved():
    concepts = aggregate_span_discoveries([
        [Span("fried chicken wings", "food"), Span("a cat", "animal")],
        [Span("chicken wings", "food")],
    ])
    by_name = {c.name: c for c in concepts}
    assert by_name["fried chicken wing"].categories == {"food": 1}
    assert by_name["cat"].categories == {"animal": 1}
    # Plain strings still work, with no category evidence.
    assert aggregate_span_discoveries([["cat"]])[0].categories == {}


def test_refined_name_keeps_the_bare_names_evidence():
    [stove] = aggregate_span_discoveries([
        [Span("stove", "appliance"), Span("black stove top", "physical object")],
        [Span("stove", "appliance")],
        [Span("stove top", "appliance")],
    ])
    assert stove.name == "stove top"
    assert stove.frames_seen == 3  # the shared frame counts once
    assert stove.categories == {"appliance": 3, "physical object": 1}
    assert stove.example_phrases == ["black stove top", "stove top", "stove"]


def test_extractor_keeps_the_label_of_each_span():
    class Model:
        def extract_entities(self, phrase, labels):
            return {"entities": {"food": ["pie"], "person": [{"text": "chef"}], "animal": []}}

    extractor = SpanExtractor.__new__(SpanExtractor)  # skip loading GLiNER
    extractor.model = Model()
    # Label and source phrase are both kept (evidence phase 0); the
    # phrase_index is what lets a span be traced back to its caption.
    assert extractor.spans(["a chef with a pie"]) == [
        Span("pie", "food", 0), Span("chef", "person", 0)]


def test_aggregate_consolidates_synonyms_and_rejects_truncated():
    concepts = aggregate_span_discoveries(
        [["person", "man", "another person", "woman"],
         ["bicycle", "bike", "car", "truck", "jacket", "double-decker bu"]])
    by_name = {c.name: c for c in concepts}
    assert set(by_name) == {"person", "bicycle", "car", "truck", "jacket"}, by_name.keys()
    assert set(by_name["person"].aliases) == {"man", "woman"}
    assert by_name["bicycle"].aliases == ["bike"]
    assert by_name["person"].frames_seen == 1


def test_aggregate_frame_indices_include_synonym_frames_and_bus_survives():
    concepts = aggregate_span_discoveries(
        [["cat"], ["man"], ["women"], ["bus", "double-decker bus", "double-decker bu"]])
    by_name = {c.name: c for c in concepts}
    assert by_name["person"].frame_indices == [1, 2]
    assert by_name["person"].frames_seen == 2
    assert "bus" in by_name and "double-decker bus" in by_name
    plural = aggregate_span_discoveries([["double-decker bus"], ["two double-decker buses"]])
    assert [c.name for c in plural] == ["double-decker bus"]
    assert plural[0].frames_seen == 2
    assert not any(name.endswith(" bu") for name in by_name)


def test_both_aggregation_paths_share_the_same_synonyms():
    """Every synonym consolidates identically via caption phrases and via
    extracted spans: one shared map, no drift between the two paths."""
    from spyglass_engine.concepts import _SYNONYMS

    assert len(_SYNONYMS) == 13
    for alias, canonical in _SYNONYMS.items():
        via_phrases = aggregate_discoveries([[f"a {alias}"]])
        via_spans = aggregate_span_discoveries([[alias]])
        assert [c.name for c in via_phrases] == [canonical], alias
        assert [c.name for c in via_spans] == [canonical], alias
        assert via_phrases[0].aliases == [alias]
        assert via_spans[0].aliases == [alias]


def test_caption_bus_subtypes_keep_separate_frame_evidence():
    concepts = aggregate_discoveries(
        [["a bus on the street"], ["a city bus on the street", "a bus"],
         ["a city bus", "a school bus"]])
    by_name = {c.name: c for c in concepts}
    assert {name: c.frame_indices for name, c in by_name.items()} == {
        "bus": [0, 1], "city bus": [1, 2], "school bus": [2]}
    assert {name: c.frames_seen for name, c in by_name.items()} == {
        "bus": 2, "city bus": 2, "school bus": 1}


def test_span_bus_subtypes_keep_separate_frame_evidence():
    concepts = aggregate_span_discoveries(
        [[Span("bus", "vehicle")],
         [Span("bus", "vehicle"), Span("city bus", "vehicle")],
         [Span("city bus", "vehicle"), Span("school bus", "vehicle")]])
    by_name = {c.name: c for c in concepts}
    assert {name: c.frame_indices for name, c in by_name.items()} == {
        "bus": [0, 1], "city bus": [1, 2], "school bus": [2]}
    assert {name: c.categories for name, c in by_name.items()} == {
        "bus": {"vehicle": 2}, "city bus": {"vehicle": 2}, "school bus": {"vehicle": 1}}
    assert all(not c.aliases for c in concepts)


def test_city_hall_and_hall_stay_separate():
    concepts = aggregate_span_discoveries(
        [[Span("city hall", "building")], [Span("hall", "room")],
         [Span("urban bus", "vehicle")], [Span("municipal bus", "vehicle")],
         [Span("bus", "vehicle")]])
    assert {c.name for c in concepts} == {
        "city hall", "hall", "urban bus", "municipal bus", "bus"}
