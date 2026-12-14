"""Crop geometry and threshold semantics for the verification experiment.

Run: python3 -m pytest benchmarks/test_verify.py  (needs pycocotools,
imported through quality.py)
"""

import numpy as np

from verify import crop_box, passes, sweep


def test_crop_at_left_border_keeps_minimum_size():
    # The reported case: expansion clipped at the border gave 58x96.
    assert crop_box((640, 480), (0, 210, 20, 230)) == (0, 172, 96, 268)


def test_crop_at_each_border_keeps_minimum_size():
    for box in [(0, 210, 20, 230), (620, 210, 640, 230),
                (310, 0, 330, 20), (310, 460, 330, 480),
                (0, 0, 20, 20), (620, 460, 640, 480)]:
        left, top, right, bottom = crop_box((640, 480), box)
        assert right - left == 96 and bottom - top == 96, box
        assert 0 <= left < right <= 640 and 0 <= top < bottom <= 480, box
        # The detection itself stays inside the crop.
        assert left <= box[0] and box[2] <= right, box
        assert top <= box[1] and box[3] <= bottom, box


def test_crop_smaller_than_minimum_image():
    assert crop_box((50, 40), (10, 10, 20, 20)) == (0, 0, 50, 40)


def test_crop_large_box_keeps_margin():
    # 200x100 box + 25% margin each side, away from borders: unchanged.
    assert crop_box((640, 480), (200, 200, 400, 300)) == (150, 175, 450, 325)


def test_threshold_is_strict_like_the_processor():
    assert not passes(0.5, 0.5)
    assert passes(0.5001, 0.5)
    assert not passes(0.4999, 0.5)


def test_sweep_drops_exact_threshold_scores():
    mask = np.zeros((4, 4), bool)
    mask[:2, :2] = True
    records = [{"concept": "person", "score": score, "mask": mask}
               for score in (0.5, 0.5001, 0.4999)]
    prepared = [{"id": 1, "gt": [], "records": records}]
    row = next(r for r in sweep(prepared) if r["threshold"] == 0.5)
    assert row["fp"] == 1  # only the 0.5001 detection survives at 0.5
