"""Deploy-time scaledown window: default 2 s, explicit rollback, no junk."""

import pytest

from spyglass_engine.modal_config import scaledown_window


def test_default_is_two_seconds():
    assert scaledown_window({}) == 2
    assert scaledown_window({"SPYGLASS_SCALEDOWN_WINDOW": ""}) == 2
    assert scaledown_window({"SPYGLASS_SCALEDOWN_WINDOW": "  "}) == 2


def test_override_and_bounds():
    assert scaledown_window({"SPYGLASS_SCALEDOWN_WINDOW": "30"}) == 30  # rollback
    assert scaledown_window({"SPYGLASS_SCALEDOWN_WINDOW": "2"}) == 2
    assert scaledown_window({"SPYGLASS_SCALEDOWN_WINDOW": "3600"}) == 3600


@pytest.mark.parametrize("raw", ["1", "0", "-5", "3601", "junk", "2.5"])
def test_invalid_values_refuse_the_deploy(raw):
    with pytest.raises(ValueError, match="SPYGLASS_SCALEDOWN_WINDOW"):
        scaledown_window({"SPYGLASS_SCALEDOWN_WINDOW": raw})
