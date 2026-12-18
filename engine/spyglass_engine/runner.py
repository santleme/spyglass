"""Runs one job sent by the API: fetch inputs, annotate, send the dataset back.

Local development: RUNNER_SECRET=... python -m spyglass_engine.runner   (real SAM 3, CPU or GPU)
"""

import json
import os
import shutil
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

# Epoch ms when this process started importing the runner: the earliest
# instant the container can honestly claim. The Modal apps stamp their
# own module import and pass it in; this covers the local runner.
PROCESS_STARTED_AT_MS = int(time.time() * 1000)


def _call(job, method, path, data=None, headers=None, timeout=300):
    request = urllib.request.Request(f"{job['api']}/internal/jobs/{job['id']}/{path}", data=data, method=method,
                                     headers={"Authorization": f"Bearer {job['secret']}", "User-Agent": "spyglass-runner", **(headers or {})})
    return urllib.request.urlopen(request, timeout=timeout)


_DONE_ATTEMPTS = 5


def _call_with_retry(job, method, path, data=None, headers=None, timeout=300, attempts=3):
    for attempt in range(attempts):
        try:
            return _call(job, method, path, data, headers, timeout).close()
        except urllib.error.HTTPError as error:
            if error.code < 500 or attempt == attempts - 1:
                raise
        except OSError:
            if attempt == attempts - 1:
                raise
        time.sleep(2 ** attempt)


def _upload(job, output, path):
    relative = urllib.parse.quote(path.relative_to(output).as_posix())
    return _call_with_retry(job, "PUT", f"outputs/{relative}", path.read_bytes())


class _Progress:
    """Tells the API how far the job is, from its own thread.

    Only the newest value is sent, at most once per `interval`. Inference never waits for
    it and no failure here reaches the job: an API without the route simply answers 404.
    """

    def __init__(self, job, interval=2.0):
        self.job, self.interval, self.latest = job, interval, None
        self.changed, self.stopped = threading.Event(), threading.Event()
        threading.Thread(target=self._send, name="spyglass-progress", daemon=True).start()

    def __call__(self, stage, processed, total, failed):
        self.latest = {"stage": stage, "frames_processed": processed, "frames_total": total, "frames_failed": failed}
        self.changed.set()

    def _send(self):
        while True:
            self.changed.wait()
            self.changed.clear()
            if self.stopped.is_set():
                return
            try:
                _call(self.job, "POST", "progress", json.dumps(self.latest).encode(),
                      {"Content-Type": "application/json"}, timeout=5).close()
            except Exception:
                pass
            if self.stopped.wait(self.interval):
                return

    def close(self):
        """Stops sending and returns the last value, which travels with `done`."""
        self.stopped.set()
        self.changed.set()
        return self.latest


def _execute(job, produce, model_load_seconds=None, model_load_unavailable_reason=None,
             container_stamps=None, warm_container=None, finalize=None):
    """Download inputs, let produce(inputs, output, on_progress) build outputs + report, upload, report back.

    Input download and output upload are measured here (runner monotonic
    clock) and merged into report.timings, with the container's model load
    when the caller attributes one to this job. The dataset's report.json
    is rewritten with the merged timings before upload, except
    output_upload_seconds itself: it is only known after the upload, so
    the file declares it unavailable (measured_after_dataset_upload) and
    the copy sent to the API carries the measured value.
    """
    from .timings import measured, new_timings, unavailable

    with tempfile.TemporaryDirectory(prefix="spyglass-job-") as tmp:
        inputs, output = Path(tmp) / "in", Path(tmp) / "out"
        inputs.mkdir()
        progress = _Progress(job)
        try:
            download_started = time.monotonic()
            for name in job["files"]:
                if Path(name).name != name:
                    raise ValueError("unsafe file name")
                with _call(job, "GET", f"inputs/{urllib.parse.quote(name)}") as response, open(inputs / name, "wb") as file:
                    shutil.copyfileobj(response, file)
            input_download_seconds = time.monotonic() - download_started
            report = produce(inputs, output, progress)
            timings = report.setdefault("timings", new_timings())
            measured(timings, "input_download_seconds", input_download_seconds)
            if model_load_seconds is not None:
                measured(timings, "model_load_seconds", model_load_seconds)
            elif model_load_unavailable_reason:
                unavailable(timings, "model_load_seconds", model_load_unavailable_reason)
            if container_stamps:
                # Raw container instants ride beside the durations; the API
                # derives the cross-clock queue fields from them. The one
                # decomposition field on this clock alone is measured here.
                for key, value in container_stamps.items():
                    if isinstance(value, (int, float)) and value > 0:
                        timings[key] = int(value)
                    elif key == "container_id" and isinstance(value, str) and value:
                        timings[key] = value
                process_at = timings.get("container_process_started_at_ms")
                enter_at = timings.get("container_enter_started_at_ms")
                if process_at is not None and enter_at is not None:
                    if enter_at >= process_at:
                        measured(timings, "process_to_enter_seconds",
                                 (enter_at - process_at) / 1000)
                    else:
                        unavailable(timings, "process_to_enter_seconds", "clock_skew")
            if warm_container is not None:
                # Explicit boolean beside the null reasons: True only
                # when a model call already ran in this container.
                timings["warm_container"] = bool(warm_container)
            unavailable(timings, "output_upload_seconds", "measured_after_dataset_upload")
            report_file = output / "report.json"
            if report_file.is_file():
                report_file.write_text(json.dumps(report, indent=2, ensure_ascii=False))
            upload_started = time.monotonic()
            with ThreadPoolExecutor(8) as pool:  # thousands of small files; one at a time takes minutes
                list(pool.map(lambda path: _upload(job, output, path), sorted(p for p in output.rglob("*") if p.is_file())))
            measured(timings, "output_upload_seconds", time.monotonic() - upload_started)
            result = {"report": report}
        except Exception as error:
            print(f"job {job['id']} failed: {type(error).__name__}: {error}")
            # InputError messages are written for the account holder ("no usable
            # input: ...", "output directory is not empty") and are the only
            # explanation of a failed job they can act on; everything else stays
            # opaque so internals never reach a customer, exactly as before.
            # This text is what the API stores and the CLI prints, so a user
            # with a bad input saw "InputError: processing failed" and no way
            # to fix it while the real sentence sat in Modal's logs.
            from .frames import InputError

            # Bounded: some InputError messages embed a failures list, and the
            # stored error is a sentence for the account holder, not a dump.
            detail = str(error)[:500] if isinstance(error, InputError) else "processing failed"
            result = {"error": f"{type(error).__name__}: {detail}"}
        finalize_seconds = None
        if finalize is not None:
            # Work that still holds the container after the dataset is
            # uploaded (discover's Triton cache commit) runs before the
            # finish stamp and the done callback, so the stamp marks
            # the real end of the input. It is once-per-container and
            # best-effort: a finalize failure never fails the job. Its
            # duration is measured and reported (finalize_seconds):
            # whether finalize belongs before the done callback at all
            # is a future decision that needs this number, not a guess.
            finalize_started = time.monotonic()
            try:
                finalize()
            except Exception as error:
                print(f"job {job['id']} finalize failed: {type(error).__name__}: {error}")
            finalize_seconds = round(time.monotonic() - finalize_started, 3)
        # Runner-clock instant the input really ended, stamped after
        # finalize and before the done callback: with dispatched_at_ms
        # (API clock) it makes inter-call gaps per function a direct
        # query instead of a proxy reconstruction. The two clocks are
        # NTP-synced; residual skew is milliseconds of declared noise
        # when measuring gaps between calls.
        # Failed jobs carry the same container telemetry beside the error — they
        # occupied a container and left an idle tail too. Like
        # output_upload_seconds the stamp only reaches the API copy;
        # the dataset report.json was already uploaded.
        telemetry = {"function_finished_at_ms": int(time.time() * 1000)}
        if finalize_seconds is not None:
            telemetry["finalize_seconds"] = finalize_seconds
        if container_stamps:
            for key in ("container_id", "container_process_started_at_ms",
                        "container_enter_started_at_ms",
                        "container_enter_finished_at_ms"):
                value = container_stamps.get(key)
                if isinstance(value, (int, float)) and value > 0:
                    telemetry[key] = int(value)
                elif key == "container_id" and isinstance(value, str) and value:
                    telemetry[key] = value
        if warm_container is not None:
            telemetry["warm_container"] = bool(warm_container)
        if isinstance(result.get("report"), dict):
            result["report"].setdefault("timings", {}).update(telemetry)
        else:
            result["timings"] = telemetry
        last = progress.close()
        if last:
            result["progress"] = last
        try:
            _call_with_retry(
                job, "POST", "done", json.dumps(result).encode(),
                {"Content-Type": "application/json"}, attempts=_DONE_ATTEMPTS)
        except urllib.error.HTTPError as error:
            if error.code != 409:  # 409: the job was cancelled or timed out meanwhile; nothing to report
                raise


def run_job(job, predict, first_use=None):
    # Lazy: the discover app imports this module for run_discover_job, and its
    # image must not need the annotate/export stack (cv2, pycocotools).
    from .pipeline import annotate

    config = job["config"]
    attempted_before = first_use.attempted if first_use is not None else False
    claim = first_use.begin() if first_use is not None else None
    try:
        _execute(job, lambda inputs, output, on_progress: annotate(
            [inputs], config["objects"], output, predict, config["format"],
            config["frames"], config["interval"], config["dedup"], on_progress=on_progress,
            contrast=config.get("experimental_contrast"),
            first_inference_expected=None if first_use is None else claim is not None,
            on_first_inference=_first_call_marker(first_use, claim)),
            model_load_seconds=claim.load_seconds if claim else None,
            model_load_unavailable_reason=None if claim or first_use is None else "warm_container",
            container_stamps=first_use.container_stamps if first_use is not None else None,
            warm_container=attempted_before if first_use is not None else None)
    finally:
        if claim is not None:
            claim.finish()


def _first_call_marker(first_use, claim):
    """Callback for the first model call: consumes the claim if this job
    holds it, and records container-wide that a call happened either way,
    so a released claim can never be re-attributed after real inference."""
    if first_use is None:
        return None
    return claim.mark_attempted if claim is not None else first_use.mark_attempted


def run_discover_job(job, caption, extract, caption_batch=None, batch_size=8, caption_config=None,
                     first_use=None, finalize=None):
    from .discover import discover

    config = job["config"]
    attempted_before = first_use.attempted if first_use is not None else False
    claim = first_use.begin() if first_use is not None else None
    try:
        _execute(job, lambda inputs, output, on_progress: discover(
            inputs, output, caption, extract, config.get("frames", 20),
            on_progress=on_progress, caption_batch=caption_batch, batch_size=batch_size,
            caption_config=caption_config,
            first_caption_expected=None if first_use is None else claim is not None,
            on_first_caption=_first_call_marker(first_use, claim)),
            model_load_seconds=claim.load_seconds if claim else None,
            model_load_unavailable_reason=None if claim or first_use is None else "warm_container",
            container_stamps=first_use.container_stamps if first_use is not None else None,
            warm_container=attempted_before if first_use is not None else None,
            finalize=finalize)
    finally:
        if claim is not None:
            claim.finish()


def main():
    from .model import Sam3

    secret, lock = os.environ["RUNNER_SECRET"], threading.Lock()
    enter_started_at_ms = int(time.time() * 1000)
    load_started = time.monotonic()
    model = Sam3()
    load_seconds = time.monotonic() - load_started
    from .timings import ContainerFirstUse

    first_use = ContainerFirstUse(
        load_seconds, process_started_at_ms=PROCESS_STARTED_AT_MS,
        enter_started_at_ms=enter_started_at_ms,
        enter_finished_at_ms=int(time.time() * 1000))

    def work(job):
        with lock:  # one inference at a time
            # The first job to reach inference carries the load and its
            # first-call duration; a job failing before inference does not
            # consume that attribution, and later jobs declare both
            # unavailable (warm_container), never 0.
            run_job(job, model, first_use=first_use)

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            if self.headers.get("Authorization") != f"Bearer {secret}":
                self.send_response(401)
                return self.end_headers()
            from .payload import validate_job

            try:
                job = validate_job(json.loads(self.rfile.read(int(self.headers["Content-Length"]))), "annotate")
            except (ValueError, KeyError) as error:  # payload.PayloadError is a ValueError
                self.send_response(400)
                self.end_headers()
                self.wfile.write(str(error).encode())
                return
            threading.Thread(target=work, args=(job,), daemon=True).start()
            self.send_response(202)
            self.end_headers()

    port = int(os.environ.get("RUNNER_PORT", "8788"))
    print(f"runner ready on 127.0.0.1:{port}", flush=True)
    ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()


if __name__ == "__main__":
    main()
