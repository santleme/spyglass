from spyglass_engine.discover import parse_phrases

ANSWER = (
    "<p>Two tabby cats</p><|mt_start|><|mt_0123|><|mt_0456|><|mt_end|> "
    "are sleeping side-by-side on <p>a bright pink couch</p>"
    "<|mt_start|><|mt_0789|><|mt_0011|><|mt_end|>. "
    "<p>its striped tail</p><|mt_start|><|mt_0222|><|mt_0333|><|mt_end|>"
)


def test_parse_phrases_keeps_phrases_drops_mask_tokens():
    assert parse_phrases(ANSWER) == [
        "Two tabby cats", "a bright pink couch", "its striped tail",
    ]


def test_parse_phrases_empty_answer():
    assert parse_phrases("A plain caption with no grounding.") == []


def test_discover_job_samples_captions_and_aggregates(tmp_path):
    import json

    from PIL import Image

    from spyglass_engine.concepts import Span
    from spyglass_engine.discover import discover

    inputs = tmp_path / "in"
    inputs.mkdir()
    for name in ("a.jpg", "b.jpg"):
        Image.new("RGB", (32, 32), "red").save(inputs / name)
    captions = iter([["two cats", "a couch"], ["a cat", "fried chicken wings"]])
    spans = {
        "two cats": [Span("two cats", "animal")],
        "a couch": [Span("a couch", "furniture")],
        "a cat": [Span("a cat", "animal")],
        "fried chicken wings": [Span("fried chicken wings", "food")],
    }
    report = discover(inputs, tmp_path / "out",
                      caption=lambda image: next(captions),
                      extract=lambda phrases: [s for p in phrases for s in spans[p]],
                      max_frames=20)
    assert report["kind"] == "discover"
    assert report["sampled_frames"] == 2
    assert report["images"] == report["sampled_frames"] == 2
    by_name = {c["name"]: c for c in report["concepts"]}
    assert by_name["cat"]["frames_seen"] == 2
    assert by_name["cat"]["categories"] == {"animal": 2}
    assert by_name["cat"]["frame_indices"] == [0, 1]
    assert by_name["fried chicken wing"]["categories"] == {"food": 1}
    assert (tmp_path / "out" / "frames" / "frame_000.jpg").exists()
    saved = json.loads((tmp_path / "out" / "concepts.json").read_text())
    assert {c["name"] for c in saved["concepts"]} == set(by_name)


def test_discover_job_frame_failures_keep_stage_timings(tmp_path, monkeypatch):
    from types import SimpleNamespace

    from PIL import Image

    from spyglass_engine import discover
    from spyglass_engine.concepts import Span

    inputs = tmp_path / "in"
    inputs.mkdir()
    for name in ("a.jpg", "b.jpg", "c.jpg", "d.jpg"):
        Image.new("RGB", (32, 32), "blue").save(inputs / name)
    elapsed_ms = 0
    frame = -1
    monkeypatch.setattr(discover, "time",
                        SimpleNamespace(monotonic=lambda: elapsed_ms / 1000))

    def caption(image):
        nonlocal elapsed_ms, frame
        frame += 1
        elapsed_ms += 12_000 if frame == 0 else 4
        if frame == 0:
            raise RuntimeError("caption exploded")
        return ["a dog"]

    def extract(phrases):
        nonlocal elapsed_ms
        elapsed_ms += 8_000 if frame == 1 else 4
        if frame == 1:
            raise RuntimeError("extract exploded")
        return [Span("a dog", "animal")]

    report = discover.discover(inputs, tmp_path / "out", caption=caption,
                               extract=extract, max_frames=20)
    assert report["sampled_frames"] == 4
    assert report["caption_failed"] == 2
    assert [(c["name"], c["frame_indices"]) for c in report["concepts"]] == [
        ("dog", [2, 3]),
    ]
    assert [(f["frame"], f["error"]) for f in report["failures"]] == [
        (0, "RuntimeError: caption exploded"), (1, "RuntimeError: extract exploded"),
    ]
    timings = report["timings"]
    # Legacy keys keep their exact meanings; the shared fields sit beside
    # them, with first_caption_batch the first (failed) caption call and every stage
    # this layer does not measure null with its reason, never 0.
    assert {key: timings[key] for key in (
        "select_seconds", "aggregate_seconds", "total_seconds", "caption_seconds",
        "extract_seconds", "caption_per_frame", "extract_per_frame")} == {
        "select_seconds": 0,
        "aggregate_seconds": 0,
        "total_seconds": 20.02,
        "caption_seconds": 12.01,
        "extract_seconds": 8.01,
        "caption_per_frame": [12, 0, 0, 0],
        "extract_per_frame": [None, 8, 0, 0],
    }
    assert timings["first_caption_batch_seconds"] == 12.0
    assert timings["warmup_seconds"] is None
    assert timings["unavailable"]["warmup_seconds"] == "not_isolated_from_first_call"
    assert timings["frame_extraction_seconds"] == 0.0
    assert timings["export_seconds"] == 0.0
    assert timings["annotation_seconds"] is None
    assert timings["unavailable"]["annotation_seconds"] == "not_applicable"
    assert timings["verification_seconds"] is None
    assert timings["unavailable"]["verification_seconds"] == "measured_by_api"
    assert timings["queue_seconds"] is None
    assert timings["client_upload_seconds"] is None


def _truncated_jpeg(path):
    """Passes Image.verify() (header intact) but fails full decode."""
    import io
    import random

    from PIL import Image

    rng = random.Random(1)
    image = Image.new("RGB", (100, 100))
    image.putdata([(rng.randrange(256),) * 3 for _ in range(10000)])
    buffer = io.BytesIO()
    image.save(buffer, format="JPEG", quality=90)
    data = buffer.getvalue()
    path.write_bytes(data[: len(data) // 2])


def test_discover_truncated_image_is_not_counted(tmp_path):
    from PIL import Image

    from spyglass_engine.concepts import Span
    from spyglass_engine.discover import discover

    inputs = tmp_path / "in"
    inputs.mkdir()
    _truncated_jpeg(inputs / "a.jpg")
    Image.new("RGB", (32, 32), "red").save(inputs / "b.jpg")
    captioned = []

    def caption(image):
        captioned.append(image)
        return ["a cat"]

    report = discover(inputs, tmp_path / "out", caption=caption,
                      extract=lambda phrases: [Span("a cat", "animal")],
                      max_frames=20)
    assert report["sampled_frames"] == 1, "only the decoded frame is sampled/charged"
    assert report["images"] == report["sampled_frames"] == 1
    assert len(captioned) == 1
    assert [c["name"] for c in report["concepts"]] == ["cat"]
    assert len(report["failures"]) == 1
    assert report["failures"][0]["source"] == "a.jpg"
    failed_index = report["failures"][0]["frame"]
    for stage in ("caption", "extract"):
        durations = report["timings"][f"{stage}_per_frame"]
        assert len(durations) == len(report["frames"])
        assert durations[failed_index] is None
        assert durations[1 - failed_index] is not None


def test_discover_no_decodable_frame_fails_without_charge(tmp_path):
    import pytest

    from spyglass_engine import frames
    from spyglass_engine.discover import discover

    inputs = tmp_path / "in"
    inputs.mkdir()
    _truncated_jpeg(inputs / "a.jpg")
    captioned = []
    with pytest.raises(frames.InputError):
        discover(inputs, tmp_path / "out",
                 caption=lambda image: captioned.append(image) or ["a cat"],
                 extract=lambda phrases: [], max_frames=20)
    assert captioned == [], "captioning never ran, so the job fails uncharged"


def test_discover_all_caption_failures_fail_the_job_uncharged(tmp_path):
    from PIL import Image

    from spyglass_engine.discover import discover

    inputs = tmp_path / "in"
    inputs.mkdir()
    Image.new("RGB", (32, 32), "blue").save(inputs / "a.jpg")
    Image.new("RGB", (32, 32), "green").save(inputs / "b.jpg")

    def caption(image):
        raise RuntimeError("caption exploded")

    # Every frame failing in captioning is our failure (e.g. GPU OOM),
    # not an empty scene: the job fails and settles at $0.
    import pytest

    from spyglass_engine import frames

    with pytest.raises(frames.InputError, match="captioning failed on every frame"):
        discover(inputs, tmp_path / "out", caption=caption,
                 extract=lambda phrases: [], max_frames=20)


def test_discover_skipped_files_do_not_fail_empty_discovery(tmp_path):
    from PIL import Image

    from spyglass_engine.discover import discover

    inputs = tmp_path / "in"
    inputs.mkdir()
    Image.new("RGB", (32, 32), "blue").save(inputs / "a.jpg")
    Image.new("RGB", (32, 32), "green").save(inputs / "b.jpg")

    # One frame captioned fine with zero concepts; the second file is
    # skipped by the frame cap and recorded in failures by selection.
    # That is an empty discovery, not a captioning failure.
    report = discover(inputs, tmp_path / "out",
                      caption=lambda image: ["nothing here"],
                      extract=lambda phrases: [], max_frames=1)
    assert report["sampled_frames"] == 1
    assert report["concepts"] == []


# --- Captioner batching: fake model, heterogeneous padding -----------------
# The fake processor makes prompt length depend on image width, so a batch
# of different-sized images really pads. The fake model simulates a
# decoder-only generate: a row whose last prompt token is pad (right
# padding) generates duplicated garbage; a left-padded row generates the
# phrase naming its own image width, then EOS, then post-EOS junk that
# must be cut. This proves association/mask/EOS handling in our code;
# real-model equivalence is measured separately on GPU (benchmarks/).

_PAD, _EOS = 0, 1


class _Rows(list):
    @property
    def shape(self):
        return (len(self), len(self[0]) if self else 0)

    def __getitem__(self, key):
        if isinstance(key, tuple):
            row, cols = key
            return self[row][cols]
        return super().__getitem__(key)


class _Inputs(dict):
    def to(self, _device):
        return self


class _FakeTokenizer:
    padding_side = "right"  # SAMTok tokenizer default: the bug
    pad_token_id = _PAD
    eos_token_id = _EOS


class _FakeProcessor:
    def __init__(self):
        self.tokenizer = _FakeTokenizer()
        self.seen = []  # (input_ids, attention_mask) per generate call
        self.calls = []  # (messages, kwargs) per apply_chat_template call

    def apply_chat_template(self, messages, padding=False, **kw):
        self.calls.append((messages, {"padding": padding, **kw}))
        if messages and isinstance(messages[0], dict):
            messages = [messages]  # legacy single-message shape
        rows = []
        for message in messages:
            image = message[0]["content"][0]["image"]
            rows.append([100 + image.size[0]] * (image.size[0] // 10))
        width = max(len(r) for r in rows)
        input_ids, attention_mask = [], []
        for row in rows:
            pad = [_PAD] * (width - len(row))
            if self.tokenizer.padding_side == "left":
                input_ids.append(pad + row)
                attention_mask.append([0] * len(pad) + [1] * len(row))
            else:
                input_ids.append(row + pad)
                attention_mask.append([1] * len(row) + [0] * len(pad))
        self.seen.append((input_ids, attention_mask))
        return _Inputs(input_ids=_Rows(input_ids),
                       attention_mask=_Rows(attention_mask))

    def decode(self, token_ids, skip_special_tokens=False):
        words = []
        for token in token_ids:
            if token == _EOS:
                words.append("<|im_end|>")
            elif token == 999:
                words.append("post-eos-junk")
            elif token == 555:
                words.append("<p>duplicated</p> <p>duplicated</p>")
            else:
                words.append(f"<p>object-{token}</p>")
        return " ".join(words)


class _FakeModel:
    device = "cpu"

    def __init__(self, fail_batch=False):
        self.fail_batch = fail_batch
        self.pad_token_ids = []

    def generate(self, input_ids, attention_mask, pad_token_id=None, **_kw):
        self.pad_token_ids.append(pad_token_id)
        if self.fail_batch and len(input_ids) > 1:
            raise RuntimeError("CUDA out of memory")
        rows = []
        for row, mask in zip(input_ids, attention_mask):
            real = [t for t, m in zip(row, mask) if m]
            if row[-1] == _PAD:  # generation starts from a pad position
                generated = [555, 555, _EOS]
            else:
                generated = [real[0] - 100, _EOS, 999]
            rows.append(list(row) + generated)
        width = max(len(r) for r in rows)
        return _Rows([r + [_PAD] * (width - len(r)) for r in rows])


def _fake_discoverer(batch_size=8, fail_batch=False):
    from types import SimpleNamespace

    from spyglass_engine.discover import Discoverer

    discoverer = object.__new__(Discoverer)
    discoverer._torch = SimpleNamespace(
        cuda=SimpleNamespace(empty_cache=lambda: None))
    discoverer.batch_size = batch_size
    discoverer.model = _FakeModel(fail_batch=fail_batch)
    discoverer.processor = _FakeProcessor()
    return discoverer


def test_caption_batch_heterogeneous_padding_association_and_eos():
    from PIL import Image

    discoverer = _fake_discoverer()
    images = [Image.new("RGB", (w, 40)) for w in (30, 120, 70, 200)]
    results = discoverer.caption_batch(images)
    # Each caption names its own image: association preserved, no
    # duplication, post-EOS junk cut.
    assert [r["phrases"] for r in results] == [
        ["object-30"], ["object-120"], ["object-70"], ["object-200"]]
    input_ids, attention_mask = discoverer.processor.seen[-1]
    assert len({len(r) for r in input_ids}) == 1  # padded to one width
    assert input_ids[0][0] == _PAD and input_ids[0][-1] != _PAD  # left pad
    assert [sum(m) for m in attention_mask] == [3, 12, 7, 20]
    assert discoverer.model.pad_token_ids == [_PAD]  # explicit pad id
    assert discoverer.processor.tokenizer.padding_side == "left"


def test_caption_batch_chunk_failure_falls_back_per_frame():
    from PIL import Image

    discoverer = _fake_discoverer(fail_batch=True)
    images = [Image.new("RGB", (w, 40)) for w in (30, 120)]
    results = discoverer.caption_batch(images)
    assert [r["phrases"] for r in results] == [["object-30"], ["object-120"]]


def test_caption_batch_flag_and_dtype_by_gpu():
    from spyglass_engine.discover import caption_batch_size, caption_dtype_name

    # Default on since the 2026-12-15 production smoke; "0" is the
    # rollback kill switch, junk falls back to the legacy path.
    assert caption_batch_size({}) == 8
    assert caption_batch_size({"SPYGLASS_CAPTION_BATCH": ""}) == 8
    assert caption_batch_size({"SPYGLASS_CAPTION_BATCH": "0"}) == 1
    assert caption_batch_size({"SPYGLASS_CAPTION_BATCH": "1"}) == 8
    assert caption_batch_size({"SPYGLASS_CAPTION_BATCH": "4"}) == 4
    assert caption_batch_size({"SPYGLASS_CAPTION_BATCH": "junk"}) == 1
    # Batched path: T4 sm75 bf16 is emulated -> fp16;
    # L4 sm89 bf16 is native -> stays bf16.
    on = {"SPYGLASS_CAPTION_BATCH": "1"}
    assert caption_dtype_name((7, 5), on) == "float16"
    assert caption_dtype_name((8, 9), on) == "bfloat16"
    assert caption_dtype_name((7, 5), {}) == "float16"  # default batched
    assert caption_dtype_name((8, 9), {}) == "bfloat16"
    # Kill switch restores the legacy bf16 path whole.
    assert caption_dtype_name((7, 5), {"SPYGLASS_CAPTION_BATCH": "0"}) == "bfloat16"
    assert caption_dtype_name((7, 5), {"SPYGLASS_CAPTION_DTYPE": "bf16"}) == "bfloat16"
    # Dtype override applies while batching is on (the default);
    # batch off is a whole rollback whatever else the env holds.
    assert caption_dtype_name((8, 9), {**on, "SPYGLASS_CAPTION_DTYPE": "fp16"}) == "float16"
    assert caption_dtype_name((7, 5), {"SPYGLASS_CAPTION_BATCH": "0",
                                       "SPYGLASS_CAPTION_DTYPE": "fp16"}) == "bfloat16"
    assert caption_batch_size({"SPYGLASS_CAPTION_BATCH": "100"}) == 8  # capped
    assert caption_dtype_name((0, 0), on) == "bfloat16"  # no CUDA device


def test_discover_job_batched_caption_path(tmp_path):
    from PIL import Image

    from spyglass_engine.concepts import Span
    from spyglass_engine.discover import discover

    inputs = tmp_path / "in"
    inputs.mkdir()
    for name in ("a.jpg", "b.jpg", "c.jpg"):
        Image.new("RGB", (32, 32), "red").save(inputs / name)
    batches = []

    def caption_batch(images):
        batches.append(len(images))
        return [{"phrases": ["a cat"], "seconds": 3.3},
                {"phrases": None, "seconds": 0, "error": "RuntimeError: oom"},
                {"phrases": ["a dog"], "seconds": 3.3}]

    report = discover(inputs, tmp_path / "out",
                      caption=lambda image: ["unused"],
                      extract=lambda phrases: [Span(p.split()[-1], "animal")
                                               for p in phrases],
                      max_frames=20, caption_batch=caption_batch)
    assert batches == [3]  # one batched call for all decoded frames
    assert report["sampled_frames"] == 3
    assert report["caption_failed"] == 1
    assert [c["name"] for c in report["concepts"]] == ["cat", "dog"]
    assert report["timings"]["caption_per_frame"] == [3.3, 0, 3.3]
    assert report["frames"][1] == "frames/frame_001.jpg"


def test_failed_batch_releases_traceback_before_retry():
    import weakref

    discoverer = _fake_discoverer()
    refs, alive_on_retry = [], []

    class Buffer:
        pass

    def generate(images):
        if len(images) > 1:
            buffer = Buffer()
            refs.append(weakref.ref(buffer))
            raise RuntimeError("oom")
        alive_on_retry.append(refs[0]() is not None)
        return [{"phrases": ["ok"], "seconds": 0}]

    discoverer._generate = generate
    assert len(discoverer.caption_batch([object(), object()])) == 2
    assert alive_on_retry == [False, False]


def test_discovery_streams_batches_and_progress(tmp_path):
    from PIL import Image

    from spyglass_engine.discover import discover

    inputs = tmp_path / "in"
    inputs.mkdir()
    for index in range(10):
        Image.new("RGB", (1100, 50), "red").save(inputs / f"{index:02}.jpg")
    events, batches = [], []

    def batch(images):
        batches.append(len(images))
        assert all(max(image.size) <= 1024 for image in images)
        if len(batches) == 2:
            assert ("discovering", 4, 10, 0) in events
        return [{"phrases": [], "seconds": 1} for _ in images]

    report = discover(inputs, tmp_path / "out", caption=lambda _: [], extract=lambda _: [],
                      caption_batch=batch, batch_size=4,
                      on_progress=lambda *event: events.append(event))
    assert batches == [4, 4, 2]
    assert report["sampled_frames"] == 10
    assert [e[1] for e in events if e[0] == "discovering"] == list(range(11))


def test_sequential_progress_precedes_next_caption(tmp_path):
    from PIL import Image

    from spyglass_engine.discover import discover

    inputs = tmp_path / "in"
    inputs.mkdir()
    for name in ("a.jpg", "b.jpg"):
        Image.new("RGB", (32, 32)).save(inputs / name)
    events, calls = [], []

    def caption(image):
        calls.append(image.size)
        if len(calls) == 2:
            assert ("discovering", 1, 2, 0) in events
        return []

    discover(inputs, tmp_path / "out", caption=caption, extract=lambda _: [],
             on_progress=lambda *event: events.append(event))


def test_caption_legacy_path_is_pre_batching_shape():
    from PIL import Image

    discoverer = _fake_discoverer(batch_size=1)
    result = discoverer.caption(Image.new("RGB", (70, 40)))
    assert result["phrases"] == ["object-70"]
    messages, kwargs = discoverer.processor.calls[-1]
    # Single message dict list, not a batch of one; no padding argument
    # beyond the processor default, no explicit pad_token_id, and the
    # tokenizer padding side is left exactly as loaded.
    assert isinstance(messages[0], dict)
    assert kwargs["padding"] is False
    assert discoverer.model.pad_token_ids == [None]
    assert discoverer.processor.tokenizer.padding_side == "right"


def test_caption_batch_failed_chunk_time_is_accounted(monkeypatch):
    from types import SimpleNamespace

    from PIL import Image

    from spyglass_engine import discover as discover_module

    elapsed = [0.0]
    monkeypatch.setattr(discover_module, "time",
                        SimpleNamespace(monotonic=lambda: elapsed[0]))
    discoverer = _fake_discoverer(fail_batch=True)
    real_generate = discoverer.model.generate

    def generate(input_ids, attention_mask, pad_token_id=None, **kw):
        elapsed[0] += 16.0 if len(input_ids) > 1 else 2.0
        return real_generate(input_ids, attention_mask,
                             pad_token_id=pad_token_id, **kw)

    discoverer.model.generate = generate
    progress = []
    results = discoverer.caption_batch(
        [Image.new("RGB", (30, 40)), Image.new("RGB", (120, 40))],
        on_progress=progress.append)
    # Each frame: half the failed 16 s chunk + its own 2 s fallback.
    assert [r["seconds"] for r in results] == [10.0, 10.0]
    assert sum(r["seconds"] for r in results) == elapsed[0]
    assert progress == [1, 2]  # streamed per fallback frame


def test_discover_batch_callable_failure_records_frames_and_time(tmp_path, monkeypatch):
    from types import SimpleNamespace

    from PIL import Image

    from spyglass_engine import discover as discover_module
    from spyglass_engine.concepts import Span

    inputs = tmp_path / "in"
    inputs.mkdir()
    for name in ("a.jpg", "b.jpg", "c.jpg"):
        Image.new("RGB", (32, 32)).save(inputs / name)
    elapsed = [0.0]
    monkeypatch.setattr(discover_module, "time",
                        SimpleNamespace(monotonic=lambda: elapsed[0]))
    calls = []

    def caption_batch(images, on_result=None):
        calls.append(len(images))
        elapsed[0] += 9.0
        if len(calls) == 1:
            raise RuntimeError("batch exploded")
        return [{"phrases": ["a cat"], "seconds": 1.0} for _ in images]

    events = []
    report = discover_module.discover(
        inputs, tmp_path / "out", caption=lambda _: [],
        extract=lambda phrases: [Span("cat", "animal")],
        caption_batch=caption_batch, batch_size=2,
        on_progress=lambda *event: events.append(event))
    assert report["caption_failed"] == 2
    assert report["timings"]["caption_per_frame"] == [4.5, 4.5, 1.0]
    assert [c["name"] for c in report["concepts"]] == ["cat"]
    discovering = [e[1] for e in events if e[0] == "discovering"]
    assert discovering == [0, 1, 2, 3]


def test_batch_prepare_failure_is_isolated_and_reported(tmp_path, monkeypatch):
    from PIL import Image

    from spyglass_engine.concepts import Span
    from spyglass_engine.discover import Discoverer, discover

    inputs = tmp_path / "in"
    inputs.mkdir()
    for name, width in (("a.png", 40), ("b.png", 50), ("c.png", 60)):
        Image.new("RGB", (width, 32)).save(inputs / name)
    original = Discoverer._prepare

    def prepare(image):
        if image.width == 50:
            raise MemoryError("resize failed")
        return original(image)

    monkeypatch.setattr(Discoverer, "_prepare", staticmethod(prepare))
    batches, progress = [], []

    def batch(images):
        batches.append([image.width for image in images])
        return [{"phrases": ["cat"], "seconds": 1} for _ in images]

    report = discover(inputs, tmp_path / "out", caption=lambda _: [],
                      extract=lambda _: [Span("cat", "animal")],
                      caption_batch=batch, batch_size=2,
                      on_progress=lambda *event: progress.append(event))
    assert batches == [[40, 60]]
    # The prepare-failed frame never reached captioning: it is not a
    # sampled (charged) frame and not a caption failure.
    assert report["sampled_frames"] == 2
    assert report["caption_failed"] == 0
    assert report["failures"][0]["frame"] == 1
    assert report["failures"][0]["error"] == "MemoryError: resize failed"
    assert report["frames"][1] == "frames/frame_001.jpg"
    assert report["timings"]["caption_per_frame"][1] is not None
    assert report["timings"]["extract_per_frame"][1] is None
    assert report["concepts"][0]["frame_indices"] == [0, 2]
    assert [event[1:] for event in progress if event[0] == "discovering"] == [
        (0, 3, 0), (1, 3, 1), (2, 3, 1), (3, 3, 1)]


def test_all_prepare_failures_fail_job(tmp_path, monkeypatch):
    import pytest
    from PIL import Image

    from spyglass_engine import frames
    from spyglass_engine.discover import Discoverer, discover

    inputs = tmp_path / "in"
    inputs.mkdir()
    Image.new("RGB", (32, 32)).save(inputs / "a.png")

    def fail(_image):
        raise MemoryError("resize failed")

    monkeypatch.setattr(Discoverer, "_prepare", staticmethod(fail))
    with pytest.raises(frames.InputError, match="captioning failed on every frame"):
        discover(inputs, tmp_path / "out", caption=lambda _: [], extract=lambda _: [],
                 caption_batch=lambda _: [])


def test_discover_mixed_pre_caption_failures_fail_the_job(tmp_path, monkeypatch):
    # One frame fails to decode, the other decodes but fails before
    # captioning (save, then prepare): no frame reached captioning, so
    # the job fails instead of returning a successful empty discovery.
    import pytest
    from PIL import Image

    from spyglass_engine import frames
    from spyglass_engine.discover import Discoverer, discover

    inputs = tmp_path / "in"
    inputs.mkdir()
    _truncated_jpeg(inputs / "a.jpg")
    Image.new("RGB", (32, 32), "red").save(inputs / "b.jpg")

    real_save = Image.Image.save

    def failing_save(self, fp, *args, **kwargs):
        if "frame_" in str(fp):
            raise OSError("disk full")
        return real_save(self, fp, *args, **kwargs)

    monkeypatch.setattr(Image.Image, "save", failing_save)
    with pytest.raises(frames.InputError, match="no frame reached captioning"):
        discover(inputs, tmp_path / "out", caption=lambda _: ["a cat"],
                 extract=lambda _: [], max_frames=20)
    monkeypatch.undo()

    def failing_prepare(_image):
        raise MemoryError("resize failed")

    monkeypatch.setattr(Discoverer, "_prepare", staticmethod(failing_prepare))
    with pytest.raises(frames.InputError, match="no frame reached captioning"):
        discover(inputs, tmp_path / "out2", caption=lambda _: ["a cat"],
                 extract=lambda _: [], caption_batch=lambda _: [], max_frames=20)


def test_discover_save_failure_is_not_sampled_or_a_caption_failure(tmp_path, monkeypatch):
    from PIL import Image

    from spyglass_engine.concepts import Span
    from spyglass_engine.discover import discover

    inputs = tmp_path / "in"
    inputs.mkdir()
    Image.new("RGB", (40, 32), "red").save(inputs / "a.jpg")
    Image.new("RGB", (50, 32), "blue").save(inputs / "b.jpg")

    real_save = Image.Image.save

    def failing_save(self, fp, *args, **kwargs):
        if "frame_" in str(fp) and self.width == 50:
            raise OSError("disk full")
        return real_save(self, fp, *args, **kwargs)

    monkeypatch.setattr(Image.Image, "save", failing_save)
    report = discover(inputs, tmp_path / "out", caption=lambda _: ["a cat"],
                      extract=lambda _: [Span("a cat", "animal")], max_frames=20)
    assert report["sampled_frames"] == 1, "only the frame that reached captioning is sampled/charged"
    assert report["caption_failed"] == 0, "a save failure is not a caption failure"
    assert [c["name"] for c in report["concepts"]] == ["cat"]
    assert len(report["failures"]) == 1


def test_discover_genuinely_empty_caption_is_still_empty_success(tmp_path):
    from PIL import Image

    from spyglass_engine.discover import discover

    inputs = tmp_path / "in"
    inputs.mkdir()
    Image.new("RGB", (32, 32), "red").save(inputs / "a.jpg")
    report = discover(inputs, tmp_path / "out", caption=lambda _: [],
                      extract=lambda _: [], max_frames=20)
    assert report["sampled_frames"] == 1
    assert report["caption_failed"] == 0
    assert report["concepts"] == []
