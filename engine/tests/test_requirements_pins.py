"""The lean CI installs must pin the same versions production runs.

requirements-ci.txt and the inline pins in .github/workflows/labelint.yml are
copies of subsets of requirements.txt / requirements-dev.txt. Without this
guard a version bump in production would leave CI testing the old version,
green and silent. Every copied pin must match its source exactly, and the
lean set must stay lean (no GPU-runtime stack sneaking back in).
"""

import re
from pathlib import Path

ENGINE = Path(__file__).resolve().parent.parent
ROOT = ENGINE.parent

PIN = re.compile(r"^([A-Za-z0-9_.-]+)==([^\s;#]+)$")


def pins_in(path: Path) -> dict[str, str]:
    pins = {}
    for line in path.read_text().splitlines():
        match = PIN.match(line.strip())
        if match:
            pins[match.group(1).lower()] = match.group(2)
    return pins


def source_pins() -> dict[str, str]:
    return {**pins_in(ENGINE / "requirements.txt"), **pins_in(ENGINE / "requirements-dev.txt")}


def test_requirements_ci_pins_match_the_source_requirements():
    source = source_pins()
    lean = pins_in(ENGINE / "requirements-ci.txt")
    assert lean, "requirements-ci.txt has no pins"
    for name, version in lean.items():
        assert name in source, f"{name} is in requirements-ci.txt but not in the source requirements"
        assert source[name] == version, (
            f"{name}: requirements-ci.txt pins {version}, source pins {source[name]}"
        )


def test_requirements_ci_stays_lean():
    lean = pins_in(ENGINE / "requirements-ci.txt")
    heavy = {"torch", "torchvision", "modal", "static-ffmpeg", "huggingface-hub", "timm", "sam3"}
    assert not heavy & lean.keys(), f"GPU-runtime deps back in requirements-ci.txt: {heavy & lean.keys()}"


def test_labelint_workflow_pins_match_the_source_requirements():
    source = source_pins()
    workflow = (ROOT / ".github" / "workflows" / "labelint.yml").read_text()
    copied = {
        name.lower(): version
        for name, version in re.findall(r"^\s+([A-Za-z0-9_.-]+)==([^\s]+)$", workflow, re.MULTILINE)
    }
    assert copied, "no inline pins found in labelint.yml"
    for name, version in copied.items():
        if name == "labelint":
            continue  # the validator itself; it has no source pin
        assert name in source, f"{name} is pinned in labelint.yml but not in the source requirements"
        assert source[name] == version, (
            f"{name}: labelint.yml pins {version}, source pins {source[name]}"
        )
