"""Per-job stage timings: measured fields, explicit nulls, no fake zeros."""

import io
import json
from types import SimpleNamespace

import numpy as np
from PIL import Image

from spyglass_engine import discover as discover_module
from spyglass_engine import pipeline, runner
from spyglass_engine.concepts import Span
from spyglass_engine import export as export_module
from spyglass_engine.timings import FIELDS, ContainerFirstUse


def _images(tmp_path, names=("a.png", "b.png")):
    folder = tmp_path / "in"
    folder.mkdir()
    for name in names:
        Image.new("RGB", (100, 80), "white").save(folder / name)
    return folder


def _fake(image, concepts):
    width, height = image.size
    mask = np.zeros((height, width), bool)
    mask[10:30, 20:60] = True
    return [{"class_id": 0, "score": 0.9, "box": [20.0, 10.0, 60.0, 30.0], "mask": mask}]


def test_annotate_timings_measure_first_inference_inside_annotation(tmp_path, monkeypatch):
    clock = {"now": 100.0}
    monkeypatch.setattr(pipeline, "time", SimpleNamespace(monotonic=lambda: clock["now"]))
    calls = {"n": 0}

    def predict(image, concepts):
        calls["n"] += 1
        clock["now"] += 5.0 if calls["n"] == 1 else 2.0  # first call is slower
        return _fake(image, concepts)

    report = pipeline.annotate([_images(tmp_path)], ["hand"], tmp_path / "out", predict, "coco")
    timings = report["timings"]
    assert set(FIELDS) <= set(timings)
    # The whole first call is reported under its own name; it includes
    # ordinary work, so warmup overhead stays unisolated and null.
    assert timings["first_inference_seconds"] == 5.0
    assert timings["warmup_seconds"] is None
    assert timings["unavailable"]["warmup_seconds"] == "not_isolated_from_first_call"
    assert timings["first_caption_batch_seconds"] is None
    assert timings["unavailable"]["first_caption_batch_seconds"] == "not_applicable"
    assert timings["annotation_seconds"] == 7.0
    assert report["seconds_inference"] == 7.0
    # Stages that do not apply are null with a reason, never 0.
    assert timings["caption_seconds"] is None
    assert timings["unavailable"]["caption_seconds"] == "not_applicable"
    assert timings["verification_seconds"] is None
    assert timings["unavailable"]["verification_seconds"] == "not_applicable"
    # Stages other layers measure stay null here, with who measures them.
    assert timings["client_upload_seconds"] is None
    assert timings["unavailable"]["client_upload_seconds"] == "measured_by_client"
    assert timings["queue_seconds"] is None
    assert timings["unavailable"]["queue_seconds"] == "measured_by_api"
    assert timings["input_download_seconds"] is None
    assert timings["frame_extraction_seconds"] is not None
    assert timings["export_seconds"] is not None
    assert timings["preview_seconds"] == report["preview_seconds"]
    saved = json.loads((tmp_path / "out" / "report.json").read_text())
    assert saved["timings"]["first_inference_seconds"] == 5.0
    assert saved["timings"]["warmup_seconds"] is None


def test_annotate_warm_container_declares_first_inference_unavailable(tmp_path):
    report = pipeline.annotate([_images(tmp_path)], ["hand"], tmp_path / "out", _fake, "coco",
                               first_inference_expected=False)
    timings = report["timings"]
    assert timings["first_inference_seconds"] is None
    assert timings["unavailable"]["first_inference_seconds"] == "warm_container"
    assert timings["warmup_seconds"] is None
    assert timings["unavailable"]["warmup_seconds"] == "not_isolated_from_first_call"
    assert timings["annotation_seconds"] is not None


def test_discover_timings_separate_first_caption_batch(tmp_path):
    inputs = _images(tmp_path, ("a.jpg", "b.jpg", "c.jpg", "d.jpg"))
    chunks = []

    def caption_batch(images, on_result=None):
        # First chunk is slower; its whole duration is the first batch.
        seconds = 30.0 if not chunks else 2.0
        chunks.append(len(images))
        results = [{"phrases": ["a dog"], "seconds": seconds / len(images)} for _ in images]
        if on_result:
            for index, result in enumerate(results):
                on_result(index, result)
        return results

    report = discover_module.discover(
        inputs, tmp_path / "out", caption=lambda image: ["a dog"],
        extract=lambda phrases: [Span("a dog", "animal")], max_frames=20,
        caption_batch=caption_batch, batch_size=2)
    timings = report["timings"]
    assert chunks == [2, 2]
    assert timings["first_caption_batch_seconds"] == 30.0
    assert timings["warmup_seconds"] is None
    assert timings["unavailable"]["warmup_seconds"] == "not_isolated_from_first_call"
    assert timings["first_inference_seconds"] is None
    assert timings["unavailable"]["first_inference_seconds"] == "not_applicable"
    assert timings["caption_seconds"] == 32.0
    assert timings["annotation_seconds"] is None
    assert timings["unavailable"]["annotation_seconds"] == "not_applicable"
    assert timings["verification_seconds"] is None
    assert timings["unavailable"]["verification_seconds"] == "measured_by_api"
    assert timings["frame_extraction_seconds"] is not None
    assert timings["export_seconds"] is not None
    # Legacy keys keep their meanings beside the shared fields.
    assert timings["select_seconds"] == round(timings["frame_extraction_seconds"], 2)
    assert timings["caption_per_frame"] == [15.0, 15.0, 1.0, 1.0]


def test_runner_merges_transfer_and_load_timings(tmp_path, monkeypatch):
    sent = {}

    class Reply(io.BytesIO):
        def close(self):
            pass

    def fake_call(job, method, path, data=None, headers=None, timeout=300):
        if method == "GET":
            return Reply(b"abc")
        sent[path] = data
        return Reply(b"{}")

    monkeypatch.setattr(runner, "_call", fake_call)

    def produce(inputs, output, on_progress):
        output.mkdir(parents=True, exist_ok=True)
        report = {"images": 1, "timings": {"unavailable": {}}}
        (output / "report.json").write_text(json.dumps(report))
        (output / "images").mkdir()
        (output / "images" / "000000.jpg").write_bytes(b"img")
        return report

    job = {"id": "job_x", "api": "http://api", "secret": "s", "files": ["a.jpg"]}
    runner._execute(job, produce, model_load_seconds=12.5)
    done = json.loads(sent["done"])
    timings = done["report"]["timings"]
    assert timings["model_load_seconds"] == 12.5
    assert timings["input_download_seconds"] is not None
    assert timings["output_upload_seconds"] is not None
    # The dataset copy was uploaded before the upload finished: it declares
    # the field unavailable instead of carrying a guessed value.
    dataset_report = json.loads(sent["outputs/report.json"])
    assert dataset_report["timings"]["output_upload_seconds"] is None
    assert dataset_report["timings"]["unavailable"]["output_upload_seconds"] == \
        "measured_after_dataset_upload"
    assert dataset_report["timings"]["input_download_seconds"] is not None


def test_export_seconds_include_manifest_construction_and_write(tmp_path, monkeypatch):
    clock = {"now": 100.0}
    monkeypatch.setattr(pipeline, "time", SimpleNamespace(monotonic=lambda: clock["now"]))
    real_write_json = export_module.write_json

    def slow_write_json(path, payload):
        # Annotations take 2 s to write, the manifest 3 s: both are export.
        clock["now"] += 3.0 if path.name == "manifest.json" else 2.0
        return real_write_json(path, payload)

    monkeypatch.setattr(export_module, "write_json", slow_write_json)
    report = pipeline.annotate([_images(tmp_path)], ["hand"], tmp_path / "out", _fake, "coco")
    assert report["timings"]["export_seconds"] == 5.0
    assert (tmp_path / "out" / "manifest.json").is_file()


def test_first_use_claim_released_when_no_model_call_starts():
    first_use = ContainerFirstUse(load_seconds=12.5)
    claim = first_use.begin()
    assert claim is not None and claim.load_seconds == 12.5
    assert first_use.begin() is None  # tentatively claimed
    claim.finish()  # job failed before inferring: attribution not consumed
    retry = first_use.begin()
    assert retry is not None
    retry.mark_attempted()
    retry.finish()
    assert first_use.begin() is None  # inference happened: container is warm


def test_runner_first_job_failing_before_inference_does_not_consume_attribution(tmp_path, monkeypatch):
    sent = {}
    payload = {"bytes": b"not an image"}

    class Reply(io.BytesIO):
        def close(self):
            pass

    def fake_call(job, method, path, data=None, headers=None, timeout=300):
        if method == "GET":
            return Reply(payload["bytes"])
        sent.setdefault(job["id"], {})[path] = data
        return Reply(b"{}")

    monkeypatch.setattr(runner, "_call", fake_call)
    first_use = ContainerFirstUse(load_seconds=12.5)
    config = {"objects": ["hand"], "format": "coco", "frames": 10,
              "interval": None, "dedup": None}

    def job(job_id):
        return {"id": job_id, "api": "http://api", "secret": "s",
                "files": ["a.jpg"], "config": config}

    # First job: undecodable input, predict never runs.
    runner.run_job(job("job_1"), _fake, first_use=first_use)
    assert "error" in json.loads(sent["job_1"]["done"])

    # Second job reaches inference: it carries load + first inference,
    # not a warm_container declaration for a warmup that never happened.
    buffer = io.BytesIO()
    Image.new("RGB", (100, 80), "white").save(buffer, format="PNG")
    payload["bytes"] = buffer.getvalue()
    runner.run_job(job("job_2"), _fake, first_use=first_use)
    timings = json.loads(sent["job_2"]["done"])["report"]["timings"]
    assert timings["model_load_seconds"] == 12.5
    assert timings["first_inference_seconds"] is not None
    assert "first_inference_seconds" not in timings["unavailable"]
    assert timings["warmup_seconds"] is None
    assert timings["unavailable"]["warmup_seconds"] == "not_isolated_from_first_call"

    # Third job: container really is warm now.
    runner.run_job(job("job_3"), _fake, first_use=first_use)
    timings = json.loads(sent["job_3"]["done"])["report"]["timings"]
    assert timings["model_load_seconds"] is None
    assert timings["unavailable"]["model_load_seconds"] == "warm_container"
    assert timings["first_inference_seconds"] is None
    assert timings["unavailable"]["first_inference_seconds"] == "warm_container"


def test_runner_reports_container_stamps_and_process_to_enter(tmp_path, monkeypatch):
    sent = {}

    class Reply(io.BytesIO):
        def close(self):
            pass

    def fake_call(job, method, path, data=None, headers=None, timeout=300):
        if method == "GET":
            return Reply(b"abc")
        sent[path] = data
        return Reply(b"{}")

    monkeypatch.setattr(runner, "_call", fake_call)

    def produce(inputs, output, on_progress):
        output.mkdir(parents=True, exist_ok=True)
        from spyglass_engine.timings import new_timings
        report = {"images": 1, "timings": new_timings()}
        (output / "report.json").write_text(json.dumps(report))
        return report

    job = {"id": "job_x", "api": "http://api", "secret": "s", "files": ["a.jpg"]}
    stamps = {"container_process_started_at_ms": 1_000_000,
              "container_enter_started_at_ms": 1_004_500,
              "container_enter_finished_at_ms": 1_034_500}
    runner._execute(job, produce, model_load_seconds=30.0, container_stamps=stamps)
    timings = json.loads(sent["done"])["report"]["timings"]
    # Raw instants ride beside the durations; the same-clock field is
    # measured here, the cross-clock fields stay for the API to derive.
    assert timings["container_process_started_at_ms"] == 1_000_000
    assert timings["container_enter_finished_at_ms"] == 1_034_500
    assert timings["process_to_enter_seconds"] == 4.5
    assert timings["dispatch_to_process_seconds"] is None
    assert timings["unavailable"]["dispatch_to_process_seconds"] == "measured_by_api"
    assert timings["queued_to_dispatch_seconds"] is None
    assert timings["enter_to_first_contact_seconds"] is None


def test_runner_declares_clock_skew_for_impossible_stamps(tmp_path, monkeypatch):
    sent = {}

    class Reply(io.BytesIO):
        def close(self):
            pass

    def fake_call(job, method, path, data=None, headers=None, timeout=300):
        if method == "GET":
            return Reply(b"abc")
        sent[path] = data
        return Reply(b"{}")

    monkeypatch.setattr(runner, "_call", fake_call)

    def produce(inputs, output, on_progress):
        output.mkdir(parents=True, exist_ok=True)
        from spyglass_engine.timings import new_timings
        return {"images": 1, "timings": new_timings()}

    job = {"id": "job_x", "api": "http://api", "secret": "s", "files": ["a.jpg"]}
    runner._execute(job, produce, container_stamps={
        "container_process_started_at_ms": 2_000_000,
        "container_enter_started_at_ms": 1_999_000})
    timings = json.loads(sent["done"])["report"]["timings"]
    assert timings["process_to_enter_seconds"] is None
    assert timings["unavailable"]["process_to_enter_seconds"] == "clock_skew"


def test_container_first_use_carries_stamps_for_warm_jobs_too():
    first_use = ContainerFirstUse(
        load_seconds=12.5, process_started_at_ms=100,
        enter_started_at_ms=200, enter_finished_at_ms=300)
    assert first_use.container_stamps["container_process_started_at_ms"] == 100
    claim = first_use.begin()
    claim.mark_attempted()
    claim.finish()
    assert first_use.begin() is None  # warm now, stamps still describe it
    assert first_use.container_stamps["container_enter_finished_at_ms"] == 300


def test_container_id_is_anonymous_stable_and_unique_per_container():
    one = ContainerFirstUse(load_seconds=1.0)
    two = ContainerFirstUse(load_seconds=1.0)
    assert one.container_id and one.container_id != two.container_id
    assert one.container_stamps["container_id"] == one.container_id


def test_runner_emits_warm_container_id_and_finished_stamp(tmp_path, monkeypatch):
    sent = {}

    class Reply(io.BytesIO):
        def close(self):
            pass

    first_use = ContainerFirstUse(load_seconds=12.5, process_started_at_ms=100,
                                 enter_started_at_ms=200, enter_finished_at_ms=300)
    config = {"objects": ["hand"], "format": "coco", "frames": 10,
              "interval": None, "dedup": None}

    def job(job_id):
        return {"id": job_id, "api": "http://api", "secret": "s",
                "files": ["a.jpg"], "config": config}

    buffer = io.BytesIO()
    Image.new("RGB", (100, 80), "white").save(buffer, format="PNG")
    payload = {"bytes": buffer.getvalue()}

    def fake_call(job, method, path, data=None, headers=None, timeout=300):
        if method == "GET":
            return Reply(payload["bytes"])
        sent.setdefault(job["id"], {})[path] = data
        return Reply(b"{}")

    monkeypatch.setattr(runner, "_call", fake_call)
    runner.run_job(job("job_1"), _fake, first_use=first_use)
    runner.run_job(job("job_2"), _fake, first_use=first_use)
    cold = json.loads(sent["job_1"]["done"])["report"]["timings"]
    warm = json.loads(sent["job_2"]["done"])["report"]["timings"]
    assert cold["warm_container"] is False
    assert warm["warm_container"] is True
    assert cold["container_id"] == warm["container_id"] == first_use.container_id
    assert isinstance(cold["function_finished_at_ms"], int)
    assert warm["function_finished_at_ms"] >= cold["function_finished_at_ms"]


def test_failed_job_still_reports_container_telemetry_after_finalize(monkeypatch):
    import time as time_module

    sent = {}
    order = []

    class Reply(io.BytesIO):
        def close(self):
            pass

    first_use = ContainerFirstUse(load_seconds=12.5, process_started_at_ms=100,
                                 enter_started_at_ms=200, enter_finished_at_ms=300)
    config = {"objects": ["hand"], "format": "coco", "frames": 10,
              "interval": None, "dedup": None}
    job = {"id": "job_fail", "api": "http://api", "secret": "s",
           "files": ["a.jpg"], "config": config}
    buffer = io.BytesIO()
    Image.new("RGB", (100, 80), "white").save(buffer, format="PNG")

    def fake_call(job, method, path, data=None, headers=None, timeout=300):
        if method == "GET":
            return Reply(buffer.getvalue())
        order.append(path)
        sent[path] = data
        return Reply(b"{}")

    def exploding_predict(image, concepts):
        raise RuntimeError("boom")

    finalize_done_at = {}

    def finalize():
        order.append("finalize")
        finalize_done_at["ms"] = int(time_module.time() * 1000)
        raise RuntimeError("commit exploded")  # must never fail the job

    monkeypatch.setattr(runner, "_call", fake_call)
    runner._execute(
        job,
        lambda inputs, output, on_progress: (_ for _ in ()).throw(RuntimeError("boom")),
        container_stamps=first_use.container_stamps, warm_container=False,
        finalize=finalize)
    result = json.loads(sent["done"])
    assert "error" in result and "report" not in result
    telemetry = result["timings"]
    assert telemetry["container_id"] == first_use.container_id
    assert telemetry["warm_container"] is False
    assert telemetry["container_process_started_at_ms"] == 100
    # The stamp marks the real end of the input: after finalize ran,
    # and finalize ran before the done callback.
    assert telemetry["function_finished_at_ms"] >= finalize_done_at["ms"]
    assert order.index("finalize") < order.index("done")
    # The finalize (cache commit) duration is measured and reported
    # even when finalize itself raised: the future decision about
    # finalize-before-done needs this number.
    assert isinstance(telemetry["finalize_seconds"], float)
    assert telemetry["finalize_seconds"] >= 0


def test_discover_app_wires_cache_commit_as_runner_finalize():
    """Source-level (AST) integration test, deliberately: discover_app
    imports the Modal SDK at module import, which CI does not install,
    so the module cannot be imported here. Parsing it still breaks if
    the wiring regresses — run_discover_job must receive finalize
    bound to the cache committer's maybe_commit, and Discover.run
    must not go back to committing in a finally after reporting
    (that would move the commit after the finish stamp/done)."""
    import ast
    from pathlib import Path

    source = (Path(__file__).resolve().parents[1] / "discover_app.py").read_text()
    tree = ast.parse(source)
    calls = [node for node in ast.walk(tree)
             if isinstance(node, ast.Call)
             and isinstance(node.func, ast.Name)
             and node.func.id == "run_discover_job"]
    assert len(calls) == 1
    finalize = {kw.arg: kw.value for kw in calls[0].keywords}.get("finalize")
    assert isinstance(finalize, ast.Attribute) and finalize.attr == "maybe_commit"
    assert isinstance(finalize.value, ast.Attribute)
    assert finalize.value.attr == "cache_committer"

    discover_cls = next(node for node in tree.body
                        if isinstance(node, ast.ClassDef) and node.name == "Discover")
    methods = {node.name: node for node in discover_cls.body
               if isinstance(node, ast.FunctionDef)}
    run_attrs = {node.attr for node in ast.walk(methods["run"])
                 if isinstance(node, ast.Attribute)}
    assert "maybe_commit" not in run_attrs
    # The standalone smoke caption keeps its synchronous commit and
    # returns the same container telemetry a job reports.
    caption_source = ast.get_source_segment(source, methods["caption"])
    for key in ("container_id", "warm_container",
                "function_finished_at_ms", "finalize_seconds",
                "cache_committer.maybe_commit()"):
        assert key in caption_source, key
