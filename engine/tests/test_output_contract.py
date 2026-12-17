"""Output-tree depth contract with the API's safePath.

The runner uploads whatever tree annotate() wrote, and the API accepts an
output path with at most one "/" (safePath in api/src/index.ts: root files
plus one directory level, no dot-prefixed segment). Nothing pinned that
constraint: an export change nesting deeper (per-split train/val folders
are the obvious next step) would fail with 400 bad_path after the GPU work
and after partial delivery. These tests walk the real export layout for
every format and assert each delivered path passes the API's own regex,
extracted from the API source so the two sides cannot drift silently.
"""

import re
from pathlib import Path

import numpy as np
import pytest
from PIL import Image

from spyglass_engine.pipeline import annotate

API_SOURCE = Path(__file__).resolve().parents[2] / "api" / "src" / "index.ts"


def _safe_path():
    """The API's safePath predicate, rebuilt from its source.

    The regex is extracted verbatim (JS escapes are Python-compatible for
    this pattern) and the dot-segment rule is restated; if the API shape
    changes, extraction fails loudly instead of testing a stale copy.
    """
    source = API_SOURCE.read_text()
    match = re.search(r"const safePath = \(path: string\) => /(.+)/\.test\(path\)"
                      r" && !path\.split\(\"/\"\)\.some\(\(p\) => p\.startsWith\(\"\.\"\)\);", source)
    assert match, "api safePath shape changed; update this contract test with it"
    pattern = re.compile(match.group(1).replace("\\/", "/"))
    return lambda path: bool(pattern.fullmatch(path)) and not any(
        segment.startswith(".") for segment in path.split("/"))


def _fake(image, concepts):
    width, height = image.size
    mask = np.zeros((height, width), bool)
    mask[10:30, 20:60] = True
    return [{"class_id": 0, "score": 0.9, "box": [20.0, 10.0, 60.0, 30.0], "mask": mask}]


def _delivered_paths(output):
    return sorted(path.relative_to(output).as_posix()
                  for path in output.rglob("*") if path.is_file())


@pytest.fixture
def images(tmp_path):
    folder = tmp_path / "in"
    folder.mkdir()
    for name in ("a.png", "b.png"):
        Image.new("RGB", (100, 80), "white").save(folder / name)
    return folder


@pytest.mark.parametrize("fmt", ["coco", "yolo", "yolo-seg"])
def test_every_delivered_path_passes_api_safe_path(images, tmp_path, fmt):
    output = tmp_path / "out"
    annotate([images], ["hand"], output, _fake, fmt)
    paths = _delivered_paths(output)
    assert paths, "annotate delivered nothing"
    safe = _safe_path()
    rejected = [path for path in paths if not safe(path)]
    assert rejected == [], (
        f"{fmt} output nests past the API safePath contract (root + one "
        f"directory level): {rejected}")


def test_safe_path_checker_rejects_nested_and_hidden_paths():
    # The checker itself must bite: a future train/val layout or a hidden
    # file is exactly the failure this contract exists to catch early.
    safe = _safe_path()
    assert safe("report.json")
    assert safe("images/000000.jpg")
    assert safe("labels/000000.txt")
    assert not safe("images/train/000000.jpg")
    assert not safe("labels/val/000000.txt")
    assert not safe(".hidden")
    assert not safe("images/.hidden.jpg")
