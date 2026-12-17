"""A failed job tells the customer what they can act on — and nothing more.

`_execute` turns any exception into the `error` string the API stores and the
CLI prints. `frames.InputError` messages are written for the account holder
("no usable input: ...", "output directory is not empty") and are the only
explanation of the failure they can fix; every other exception must stay
opaque, because that string leaves the building.
"""

import io
import json
import urllib.error

import pytest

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


def _http_error(code):
    return urllib.error.HTTPError("http://api.test/internal/jobs/job_1/done", code, "err", {}, io.BytesIO(b""))


def test_done_callback_retries_transient_5xx_and_oserror(monkeypatch):
    outcomes = [_http_error(502), urllib.error.URLError("connection reset"), Reply()]
    payloads, sleeps = [], []

    def fake_call(job, method, path, data=None, headers=None, timeout=300):
        if path == "done":
            payloads.append(data)
            outcome = outcomes.pop(0)
            if isinstance(outcome, Exception):
                raise outcome
            return outcome
        return Reply()

    monkeypatch.setattr(runner, "_call", fake_call)
    monkeypatch.setattr(runner.time, "sleep", sleeps.append)
    job = {"id": "job_1", "api": "http://api.test", "secret": "s", "files": ["a.jpg"], "config": {}}
    runner._execute(job, lambda inputs, output, on_progress: {"images": 1, "objects": 0})
    assert len(payloads) == 3
    assert payloads[0] == payloads[1] == payloads[2]
    assert sleeps == [1, 2]


def test_done_callback_treats_409_after_retry_as_settled(monkeypatch):
    outcomes = [_http_error(503), _http_error(409)]
    attempts, sleeps = [], []

    def fake_call(job, method, path, data=None, headers=None, timeout=300):
        if path == "done":
            attempts.append(path)
            raise outcomes.pop(0)
        return Reply()

    monkeypatch.setattr(runner, "_call", fake_call)
    monkeypatch.setattr(runner.time, "sleep", sleeps.append)
    job = {"id": "job_1", "api": "http://api.test", "secret": "s", "files": ["a.jpg"], "config": {}}
    runner._execute(job, lambda inputs, output, on_progress: {"images": 1, "objects": 0})
    assert len(attempts) == 2
    assert sleeps == [1]


def test_done_callback_does_not_retry_other_4xx(monkeypatch):
    attempts, sleeps = [], []

    def fake_call(job, method, path, data=None, headers=None, timeout=300):
        if path == "done":
            attempts.append(path)
            raise _http_error(401)
        return Reply()

    monkeypatch.setattr(runner, "_call", fake_call)
    monkeypatch.setattr(runner.time, "sleep", sleeps.append)
    job = {"id": "job_1", "api": "http://api.test", "secret": "s", "files": ["a.jpg"], "config": {}}
    with pytest.raises(urllib.error.HTTPError) as exc:
        runner._execute(job, lambda inputs, output, on_progress: {"images": 1, "objects": 0})
    assert exc.value.code == 401
    assert len(attempts) == 1
    assert sleeps == []


def test_done_callback_raises_after_exhausting_retries(monkeypatch):
    attempts, sleeps = [], []

    def fake_call(job, method, path, data=None, headers=None, timeout=300):
        if path == "done":
            attempts.append(path)
            raise _http_error(500)
        return Reply()

    monkeypatch.setattr(runner, "_call", fake_call)
    monkeypatch.setattr(runner.time, "sleep", sleeps.append)
    job = {"id": "job_1", "api": "http://api.test", "secret": "s", "files": ["a.jpg"], "config": {}}
    with pytest.raises(urllib.error.HTTPError) as exc:
        runner._execute(job, lambda inputs, output, on_progress: {"images": 1, "objects": 0})
    assert exc.value.code == 500
    assert len(attempts) == runner._DONE_ATTEMPTS
    assert sleeps == [2 ** i for i in range(runner._DONE_ATTEMPTS - 1)]
