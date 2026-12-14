"""Concept assignment and wrong-mask indicator for the DINO experiment.

Run: python3 -m pytest benchmarks/test_dino.py  (needs pycocotools,
imported through quality.py)
"""

import sys
import types

import numpy as np

from dino import wrong_mask_potential


def _load_assign_concept():
    # dino_modal imports Modal and the engine apps at module level; stub
    # them so the pure assignment helper can be tested without either.
    modal = types.ModuleType("modal")

    class _Image:
        def add_local_python_source(self, *names):
            return self

    class _App:
        def __init__(self, name):
            pass

        def cls(self, **kwargs):
            return lambda cls: cls

        def local_entrypoint(self):
            return lambda fn: fn

    modal.App = _App
    modal.Secret = types.SimpleNamespace(from_name=lambda name: None)
    modal.enter = lambda: (lambda fn: fn)
    modal.method = lambda: (lambda fn: fn)
    discover_app = types.ModuleType("discover_app")
    discover_app.image = _Image()
    modal_app = types.ModuleType("modal_app")
    modal_app.GPU = "L4"
    modal_app.weights = object()
    modal_app.image = _Image()
    saved = {name: sys.modules.get(name)
             for name in ("modal", "discover_app", "modal_app", "dino_modal")}
    sys.modules.update(modal=modal, discover_app=discover_app,
                       modal_app=modal_app)
    sys.modules.pop("dino_modal", None)
    try:
        import dino_modal
        return dino_modal.assign_concept
    finally:
        for name, module in saved.items():
            if module is None:
                sys.modules.pop(name, None)
            else:
                sys.modules[name] = module


def test_mixed_label_goes_to_highest_scoring_concept():
    assign = _load_assign_concept()
    # Prompt "person. pizza." tokenized as [CLS] person . pizza . [SEP]:
    # person token scores 0.12, pizza token 0.80. The old substring match
    # recorded this box as person with score 0.80.
    offsets = [(0, 0), (0, 6), (6, 7), (8, 13), (13, 14), (0, 0)]
    scores = [0.0, 0.12, 0.0, 0.80, 0.0, 0.0]
    assert assign(scores, offsets, "person. pizza.",
                  ["person", "pizza"]) == ("pizza", 0.80)
    # List order must not matter.
    offsets = [(0, 0), (0, 5), (5, 6), (7, 13), (13, 14), (0, 0)]
    scores = [0.0, 0.80, 0.0, 0.12, 0.0, 0.0]
    assert assign(scores, offsets, "pizza. person.",
                  ["pizza", "person"]) == ("pizza", 0.80)


def test_multiword_concept_uses_its_whole_span():
    assign = _load_assign_concept()
    # "traffic light. person.": the second word of the concept wins.
    offsets = [(0, 0), (0, 7), (8, 13), (13, 14), (15, 21), (21, 22), (0, 0)]
    scores = [0.0, 0.20, 0.90, 0.0, 0.30, 0.0, 0.0]
    assert assign(scores, offsets, "traffic light. person.",
                  ["traffic light", "person"]) == ("traffic light", 0.90)


def _rect(rows, cols):
    mask = np.zeros((10, 10), bool)
    mask[rows[0]:rows[1], cols[0]:cols[1]] = True
    return mask


def test_wrong_mask_potential_ignores_annotation_order():
    # FP mask overlaps each GT mask with IoU 8/32 = 0.25; DINO localizes
    # only the second GT. The old first-match scan missed it when the
    # unlocalized GT came first.
    record = {"concept": "person", "mask": _rect((0, 5), (0, 4))}
    gt_a = {"concept": "person", "mask": _rect((0, 5), (2, 6)),
            "box": [2, 0, 6, 5]}
    gt_b = {"concept": "person", "mask": _rect((3, 8), (0, 4)),
            "box": [0, 3, 4, 8]}
    dino = [{"concept": "person", "score": 0.9, "box": [0, 3, 4, 8]}]
    assert wrong_mask_potential(record, [gt_a, gt_b], dino) == (True, True)
    assert wrong_mask_potential(record, [gt_b, gt_a], dino) == (True, True)
    assert wrong_mask_potential(record, [gt_a, gt_b], []) == (True, False)


def test_wrong_mask_potential_no_near_miss():
    record = {"concept": "person", "mask": _rect((0, 5), (0, 4))}
    far = {"concept": "person", "mask": _rect((5, 10), (5, 9)),
           "box": [5, 5, 9, 10]}
    other = {"concept": "pizza", "mask": _rect((0, 5), (2, 6)),
             "box": [2, 0, 6, 5]}
    dino = [{"concept": "person", "score": 0.9, "box": [5, 5, 9, 10]}]
    assert wrong_mask_potential(record, [far, other], dino) == (False, False)
