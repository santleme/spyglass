"""Every copy of a pin must state the version production runs.

requirements-ci.txt, the inline pins in .github/workflows/labelint.yml and the
inline pins in discover_app.py's Modal image are copies of subsets of
requirements.txt / requirements-dev.txt. Without this guard a version bump in
production would leave CI testing the old version — or, worse, deploy a
discovery image resolving a newer pillow/numpy than the runner was tested
against — green and silent. Every copied pin must match its source exactly,
dependencies that have a source pin must be pinned in the image, the lean set
must stay lean (no GPU-runtime stack sneaking back in), and an unpinned
image-only dependency has to be named in IMAGE_ONLY_UNPINNED, so adding one is
a decision rather than an accident.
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


# Image-only dependencies of the discover image: nothing in requirements.txt
# pins them, so there is no source version to compare against yet. Pinning them
# is a measurement, not a guess (the captioning stack was chosen by the
# 2026-12-15 production smoke), so they stay unpinned until someone measures a
# version worth freezing. Any other name appearing here must be added
# deliberately, which is the point of the allowlist.
IMAGE_ONLY_UNPINNED = {"accelerate", "gliner2", "transformers"}

REQUIREMENT = re.compile(r"""["']([A-Za-z0-9_.-]+)(?:\[[^\]]+\])?((?:==|>=|<=|~=|!=)[^"']*)?["']""")


def image_requirements(path: Path) -> dict[str, str]:
    """name -> version specifier ("" when unpinned), across every
    `pip_install` call in the file: a second call appended later is exactly
    where an unpinned copy would sneak back in."""
    source = path.read_text()
    found: dict[str, str] = {}
    for match in re.finditer(r"\.pip_install\(", source):
        depth, end = 1, match.end()
        while depth and end < len(source):
            depth += {"(": 1, ")": -1}.get(source[end], 0)
            end += 1
        for name, spec in REQUIREMENT.findall(source[match.end():end]):
            if name.lower() not in {"pip", "install"}:
                found[name.lower()] = spec or ""
    return found


def test_discover_image_pins_match_the_source_requirements():
    source = source_pins()
    image = image_requirements(ENGINE / "discover_app.py")
    assert image, "no requirements found in discover_app.py; update this guard with the new shape"
    for name, spec in image.items():
        if name in source:
            assert spec == f"=={source[name]}", (
                f"discover_app.py has {name}{spec or ' (unpinned)'}, requirements pin {source[name]}"
            )
        else:
            # No source pin to compare: a pinned image-only dependency is fine
            # (the two images must still agree), an unpinned one is a decision
            # someone has to name.
            assert spec or name in IMAGE_ONLY_UNPINNED, (
                f"{name} is installed unpinned in the discover image and has no pin in the source "
                f"requirements; pin it or list it in IMAGE_ONLY_UNPINNED"
            )


def test_requirements_with_a_source_pin_are_pinned_in_the_image():
    source = source_pins()
    image = image_requirements(ENGINE / "discover_app.py")
    unpinned = sorted(name for name in source if name in image and not image[name])
    assert not unpinned, f"discover_app.py leaves sourced dependencies unpinned: {unpinned}"


def test_the_two_modal_images_agree_on_image_only_pins():
    """fastapi is pinned in both entrypoints and in neither requirements file:
    the two apps must not drift onto different ASGI stacks."""
    discover = image_requirements(ENGINE / "discover_app.py")
    app = image_requirements(ENGINE / "modal_app.py")
    source = source_pins()
    for name, spec in discover.items():
        if name in source or name not in app or not spec or not app[name]:
            continue
        assert spec == app[name], f"{name}: discover_app.py has {spec}, modal_app.py has {app[name]}"
