"""A failed job tells the customer what they can act on — and nothing more.

`_execute` turns any exception into the `error` string the API stores and the
CLI prints. `frames.InputError` messages are written for the account holder
("no usable input: ...", "output directory is not empty") and are the only
explanation of the failure they can fix; every other exception must stay
opaque, because that string leaves the building.
"""

import io
import json

from spyglass_engine import frames, runner


class Reply:
    """Stands in for the HTTP response `_call` returns: a context manager with
    a readable body, which is how input downloads consume it."""

    def __init__(self, body=b""):
        self.body = body

    def __enter__(self):
        return io.BytesIO(self.body)

    def __exit__(self, *exc):
        return False

    def close(self):
        return None


def run_failing(monkeypatch, error):
    """Run one job whose produce() raises `error`; return the `done` payload."""
    posted = {}

    def fake_call(job, method, path, data=None, headers=None, timeout=300):
        if path == "done":
            posted.update(json.loads(data))
        return Reply()

    monkeypatch.setattr(runner, "_call", fake_call)
    job = {"id": "job_1", "api": "http://api.test", "secret": "s", "files": ["a.jpg"], "config": {}}

    def produce(inputs, output, on_progress):
        raise error

    runner._execute(job, produce)
    return posted


def test_input_errors_reach_the_customer_verbatim(monkeypatch):
    posted = run_failing(monkeypatch, frames.InputError("no usable input: ['a.jpg: unreadable']"))
    assert posted["error"] == "InputError: no usable input: ['a.jpg: unreadable']"
    assert "report" not in posted, "a failed job must not claim a dataset"


def test_other_failures_stay_opaque(monkeypatch):
    posted = run_failing(monkeypatch, RuntimeError("CUDA error at /build/secret/path.cu:41"))
    assert posted["error"] == "RuntimeError: processing failed"
    assert "secret" not in posted["error"], "internal details must never reach the API"
