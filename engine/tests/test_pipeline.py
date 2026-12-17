"""The model is faked here on purpose: these tests cover everything around it."""

import json
import re
import shutil
import subprocess

import numpy as np
import pytest
import supervision as sv
from PIL import Image, ImageChops
from pycocotools.coco import COCO

from spyglass_engine import frames
from spyglass_engine.pipeline import annotate


def _ffmpeg_major():
    """Major version of the ffmpeg on PATH, or None when it cannot be told."""
    try:
        banner = subprocess.run(["ffmpeg", "-version"], capture_output=True, text=True, timeout=10).stdout
    except (OSError, subprocess.SubprocessError):
        return None
    match = re.search(r"ffmpeg version (?:n)?(\d+)\.", banner)
    return int(match.group(1)) if match else None


# The held-frame fixtures are built with the setts bitstream filter, which only
# exists in ffmpeg 5+. On an older toolchain the fixture itself cannot be built,
# so skip instead of failing: the failure would say nothing about the engine.
needs_setts = pytest.mark.skipif(
    (_ffmpeg_major() or 0) < 5, reason="fixture needs the setts bitstream filter (ffmpeg 5+)")


def vfr():
    """The option pair that keeps every frame, spelled for the installed ffmpeg.

    The tests build variable-frame-rate fixtures. ffmpeg 5.1+ calls the passthrough mode
    -fps_mode and 9 removed -vsync (an unknown option fails the whole command), while
    5.0 and older only know -vsync; the fixture is the same either way.
    """
    return [frames.fps_mode_option()[0], "vfr"]


def fake(image, concepts):
    width, height = image.size
    mask = np.zeros((height, width), bool)
    mask[10:30, 20:60] = True
    return [{"class_id": 0, "score": 0.9, "box": [20.0, 10.0, 60.0, 30.0], "mask": mask}]


@pytest.fixture
def images(tmp_path):
    folder = tmp_path / "in"
    folder.mkdir()
    for name in ("a.png", "b.png"):
        Image.new("RGB", (100, 80), "white").save(folder / name)
    return folder


def test_coco_is_readable_and_keeps_coordinates(images, tmp_path):
    report = annotate([images], ["hand", "screwdriver"], tmp_path / "out", fake, "coco")
    coco = COCO(tmp_path / "out" / "annotations.json")
    first = coco.loadAnns(coco.getAnnIds(imgIds=1))[0]
    assert first["bbox"] == [20, 10, 40, 20]
    assert coco.annToMask(first).sum() == 800
    assert report["objects_per_class"] == {"hand": 2, "screwdriver": 0}
    loaded = sv.DetectionDataset.from_coco(str(tmp_path / "out"), str(tmp_path / "out" / "annotations.json"))
    assert loaded.classes == ["hand", "screwdriver"]


def test_class_prompt_separation_keeps_class_and_records_prompt(images, tmp_path):
    seen = []
    def predict(image, concepts):
        seen.append(list(concepts))
        return fake(image, concepts)
    predict.info = {"model": "SAM 3", "score_threshold": 0.5}
    out = tmp_path / "out"
    report = annotate([images], [{"class": "pcb", "prompt": "green board with electronic components"}, "cable"],
                      out, predict, "coco")
    assert seen and all(c == ["green board with electronic components", "cable"] for c in seen), "model gets prompts"
    coco = json.loads((out / "annotations.json").read_text())
    assert [c["name"] for c in coco["categories"]] == ["pcb", "cable"], "dataset keeps class names"
    assert report["objects_per_class"] == {"pcb": 2, "cable": 0}
    manifest = json.loads((out / "manifest.json").read_text())
    for block in (manifest["detection"], report["detection"]):
        assert block["classes"] == [
            {"class": "pcb", "prompt": "green board with electronic components", "prompt_source": "explicit"},
            {"class": "cable", "prompt": "cable", "prompt_source": "class_name"}]
        assert block["score_threshold"] == 0.5
        assert block["consolidation"] == "single_prompt_per_class"
        assert block["model"]["model"] == "SAM 3"


def test_blank_concepts_filtered_and_effective_prompts_distinct():
    from spyglass_engine import frames
    from spyglass_engine.pipeline import clean_concepts, clean_object_specs
    assert clean_concepts("hand,".split(",")) == ["hand"]
    assert clean_concepts("hand,,cup".split(",")) == ["hand", "cup"]
    assert clean_concepts(["hand", "  "]) == ["hand"]
    with pytest.raises(frames.InputError):
        clean_object_specs([{"class": "pcb", "prompt": "board"}, "board"])
    with pytest.raises(frames.InputError):
        clean_object_specs(["", " "])


def test_prompt_token_guard_rejects_what_the_encoder_would_truncate():
    from collections import OrderedDict

    from spyglass_engine.model import MAX_PROMPT_TOKENS, Sam3, check_prompt_tokens
    encoded = []

    class FakeTokenizer:
        def encode(self, text):
            encoded.append(text)
            return text.split()  # one token per word, enough to pin the boundary

    check_prompt_tokens(FakeTokenizer(), [" ".join(["word"] * MAX_PROMPT_TOKENS)])
    with pytest.raises(frames.InputError, match="model tokens") as exc:
        check_prompt_tokens(FakeTokenizer(), [" ".join(["word"] * (MAX_PROMPT_TOKENS + 1))])
    assert isinstance(exc.value, ValueError)

    # Cached concepts bypass re-tokenization on _language_outputs and validate_prompts.
    encoded.clear()
    model = object.__new__(Sam3)
    model._tokenizer = FakeTokenizer()
    model._language = OrderedDict([("cat", {"cached": True})])
    assert model._language_outputs("cat") == {"cached": True}
    model.validate_prompts(["cat"])
    assert encoded == []

    # Direct Sam3.__call__ validates before calling the image encoder.
    image_encoded = []
    model.torch = None
    model.processor = None
    model._encode_image = lambda pixels: image_encoded.append(pixels)
    with pytest.raises(frames.InputError, match="model tokens"):
        model(None, ["cat", " ".join(["word"] * (MAX_PROMPT_TOKENS + 1))])
    assert image_encoded == []


def test_annotate_validates_prompts_before_extracting_or_predicting(tmp_path, monkeypatch):
    from spyglass_engine.model import MAX_PROMPT_TOKENS, check_prompt_tokens

    selected = []
    predicted = []
    monkeypatch.setattr(frames, "select", lambda *args, **kwargs: selected.append(args))

    class Tokenizer:
        def encode(self, text):
            return text.split()

    class Predictor:
        def validate_prompts(self, prompts):
            check_prompt_tokens(Tokenizer(), prompts)

        def __call__(self, image, concepts):
            predicted.append(concepts)
            return []

    too_long = " ".join(["word"] * (MAX_PROMPT_TOKENS + 1))
    with pytest.raises(frames.InputError, match="model tokens"):
        annotate([tmp_path / "missing.jpg"], [{"class": "pcb", "prompt": too_long}], tmp_path / "out", Predictor(), "coco")
    assert selected == []
    assert predicted == []


def test_plain_names_deliver_no_detection_block(images, tmp_path):
    # Default path unchanged: no new manifest/report fields without a prompt.
    out = tmp_path / "out"
    report = annotate([images], ["hand"], out, fake, "coco")
    manifest = json.loads((out / "manifest.json").read_text())
    assert "detection" not in manifest and "detection" not in report


@pytest.mark.parametrize("fmt", ["yolo", "yolo-seg"])
def test_yolo_is_readable_by_an_independent_reader(images, tmp_path, fmt):
    out = tmp_path / "out"
    annotate([images], ["hand"], out, fake, fmt)
    loaded = sv.DetectionDataset.from_yolo(str(out / "images"), str(out / "labels"), str(out / "data.yaml"),
                                           force_masks=fmt == "yolo-seg")
    for _, _, detections in loaded:
        np.testing.assert_allclose(detections.xyxy[0], [20, 10, 60, 30], atol=1.5)


def test_video_frames_are_sampled_and_deduplicated(tmp_path):
    video = tmp_path / "still.mp4"
    subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=c=gray:s=128x96:d=4", str(video)], check=True)
    report = annotate([video], ["hand"], tmp_path / "all", fake, max_frames=4)
    assert report["images"] == 4
    times = [i["timestamp"] for i in json.loads((tmp_path / "all" / "manifest.json").read_text())["images"]]
    assert times == [0.5, 1.5, 2.5, 3.5]
    deduped = annotate([video], ["hand"], tmp_path / "few", fake, max_frames=4, dedup=2)
    assert (deduped["images"], deduped["near_duplicates_removed"]) == (1, 3)


def test_bad_input_is_reported_not_hidden(images, tmp_path):
    (images / "broken.jpg").write_bytes(b"not an image")
    report = annotate([images], ["hand"], tmp_path / "out", fake)
    assert report["images"] == 2 and report["failures"][0]["source"] == "broken.jpg"


def test_limits_apply_before_the_model_runs(images, tmp_path):
    def never(*_):
        raise AssertionError("model must not run")

    for kwargs in ({"concepts": []}, {"concepts": ["x"] * 11}, {"max_frames": 0}, {"fmt": "voc"}):
        call = {"concepts": ["hand"], **kwargs}
        with pytest.raises(frames.InputError):
            annotate([images], call.pop("concepts"), tmp_path / "out", never, **call)


def test_model_failure_on_every_frame_is_an_error(images, tmp_path):
    def broken(*_):
        raise RuntimeError("out of memory")

    with pytest.raises(RuntimeError, match="every frame failed"):
        annotate([images], ["hand"], tmp_path / "out", broken)


def test_frames_are_prepared_ahead_without_changing_results(images, tmp_path):
    """The same frames, pixels, order and report whether frames are decoded ahead or in the loop."""
    report = annotate([images], ["hand", "screwdriver"], tmp_path / "loop", fake, "coco", prefetch=0)
    ahead = annotate([images], ["hand", "screwdriver"], tmp_path / "ahead", fake, "coco", prefetch=8)
    for key in ("images", "objects", "objects_per_class", "images_without_detections", "failures"):
        assert ahead[key] == report[key]
    # Same files and pixel content: annotations (with scores and masks) and the frame list.
    assert json.loads((tmp_path / "loop" / "annotations.json").read_text()) == \
        json.loads((tmp_path / "ahead" / "annotations.json").read_text())
    manifest = lambda where: json.loads((tmp_path / where / "manifest.json").read_text())["images"]
    assert manifest("loop") == manifest("ahead")


def test_a_predictor_can_receive_the_model_input_ready(images, tmp_path):
    seen = []

    def prepared(image, concepts):
        # Decoded at original size, NOT resized: the resize is the predictor's,
        # on its device, because CPU and CUDA uint8 resize round differently.
        seen.append((type(image).__name__, image.image.size, (image.width, image.height)))
        return []

    prepared.prepared_input = True
    report = annotate([images], ["hand"], tmp_path / "out", prepared, prefetch=4)
    assert report["images"] == 2 and report["objects"] == 0
    assert seen == [("ModelInput", (100, 80), (100, 80))] * 2


def test_prefetch_is_bounded_by_bytes_not_just_frame_count(tmp_path, monkeypatch):
    """32 high-resolution originals must not pin gigabytes ahead of slow inference."""
    import threading
    import time

    from spyglass_engine import pipeline

    folder = tmp_path / "in"
    folder.mkdir()
    paths = []
    for i in range(10):
        path = folder / f"{i}.png"
        Image.new("RGB", (1000, 1000), "white").save(path)  # 4 MB decoded estimate each
        paths.append((path, path.name, i, None))

    started, lock = [], threading.Lock()
    real_prepared = pipeline._prepared

    def counting_prepared(path, with_model_input):
        with lock:
            started.append(path)
        return real_prepared(path, with_model_input)

    monkeypatch.setattr(pipeline, "_prepared", counting_prepared)
    budget = 9 * 1024 * 1024  # room for two frames, not ten
    slots = pipeline._prefetch(paths, depth=32, with_model_input=True, byte_budget=budget)
    first = next(slots)
    first[0].wait()
    time.sleep(0.3)  # producers had every chance to run ahead
    with lock:
        assert len(started) <= 2, f"byte budget ignored: {len(started)} frames decoded ahead"
    assert first[2] is None
    rest = list(slots)  # draining still yields every frame, in order, no deadlock
    assert len(rest) == 9 and all(slot[2] is None for slot in rest)


def test_a_frame_larger_than_the_byte_budget_still_goes_through(tmp_path):
    from spyglass_engine import pipeline

    path = tmp_path / "big.png"
    Image.new("RGB", (2000, 2000), "white").save(path)
    selected = [(path, "big.png", 0, None)] * 3
    slots = list(pipeline._prefetch(selected, depth=32, with_model_input=False, byte_budget=1024))
    assert len(slots) == 3 and all(slot[2] is None for slot in slots)


def test_concept_text_cache_is_bounded_across_jobs():
    """The persistent runner reuses one Sam3; retained concepts must stabilize."""
    import contextlib
    from collections import OrderedDict
    from types import SimpleNamespace

    from spyglass_engine.model import MAX_CACHED_CONCEPTS, Sam3

    class FakeTensor:
        def detach(self):
            return self

    encoded = []
    model = object.__new__(Sam3)
    model.device = "cuda"  # placement is a no-op off CPU; no torch needed with the stub below
    model.torch = SimpleNamespace(autocast=lambda *a, **k: contextlib.nullcontext(),
                                  inference_mode=contextlib.nullcontext, bfloat16=object())
    model._language = OrderedDict()
    model._tokenizer = SimpleNamespace(encode=lambda text: text.split())
    model.processor = SimpleNamespace(model=SimpleNamespace(backbone=SimpleNamespace(
        forward_text=lambda concepts, device: encoded.append(concepts[0]) or {"f": FakeTensor()})))

    for job in range(20):  # twenty jobs, ten fresh concepts each, one instance
        for i in range(10):
            model._language_outputs(f"job{job}-concept{i}")
        assert len(model._language) <= MAX_CACHED_CONCEPTS
    assert len(model._language) == MAX_CACHED_CONCEPTS
    # LRU: a recent concept is served from cache, an evicted one is re-encoded.
    before = len(encoded)
    model._language_outputs("job19-concept9")
    assert len(encoded) == before
    model._language_outputs("job0-concept0")
    assert len(encoded) == before + 1


def test_a_broken_frame_is_reported_where_it_would_have_been_read(images, tmp_path):
    (images / "broken.jpg").write_bytes(b"not an image")
    report = annotate([images], ["hand"], tmp_path / "out", fake, prefetch=8)
    assert report["images"] == 2
    assert report["failures"][0]["source"] == "broken.jpg"


def test_preselected_frames_are_reused_without_decoding_twice(images, tmp_path, monkeypatch):
    selection = frames.select([images], 2)

    def unexpected_select(*_args, **_kwargs):
        raise AssertionError("pipeline should use the supplied selection")

    monkeypatch.setattr(frames, "select", unexpected_select)
    report = annotate([images], ["hand"], tmp_path / "out", fake, selection=selection)
    assert report["images"] == 2


def test_playlist_disguised_as_video_is_refused(tmp_path):
    from spyglass_engine import frames

    (tmp_path / "evil.mp4").write_text("#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\n/etc/hostname\n#EXT-X-ENDLIST\n")
    with pytest.raises(frames.InputError):
        frames.probe_video(tmp_path / "evil.mp4")


def test_interval_covers_the_whole_video_and_stays_inside_it():
    from spyglass_engine.frames import sample_times

    capped = sample_times(3600, 100, interval=1)
    assert len(capped) == 100 and capped[-1] > 3500
    assert sample_times(10, 100, interval=30) == [5.0]
    assert sample_times(10, 100, interval=4) == [2.0, 6.0]


def test_asking_for_more_frames_than_exist_gives_each_frame_once(tmp_path):
    import hashlib

    from spyglass_engine import frames

    video = tmp_path / "short.mp4"
    subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc=size=64x64:rate=10", "-t", "2",
                    "-pix_fmt", "yuv420p", str(video)], check=True)
    selected, failures, _, workdir = frames.select([video], 100)
    with workdir:
        assert len(selected) == 20 and not failures
        assert len({hashlib.sha256(path.read_bytes()).hexdigest() for path, *_ in selected}) == 20


def test_extraction_falls_back_to_seeks_when_single_pass_misses(tmp_path, monkeypatch):
    video = tmp_path / "short.mp4"
    subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc=size=64x64:rate=10", "-t", "2",
                    "-pix_fmt", "yuv420p", str(video)], check=True)
    monkeypatch.setattr(frames, "_extract_single_pass", lambda *_: False)
    selected, failures, _, workdir = frames.select([video], 20)
    with workdir:
        assert len(selected) == 20 and not failures


def test_single_pass_extracts_the_centre_frames(tmp_path):
    # testsrc frames are all distinct, so hashes identify which frame was picked.
    import hashlib

    video = tmp_path / "counted.mp4"
    subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc=size=128x96:rate=25", "-t", "10",
                    "-pix_fmt", "yuv420p", str(video)], check=True)
    selected, failures, _, workdir = frames.select([video], 25)
    with workdir:
        assert len(selected) == 25 and not failures
        hashes = [hashlib.sha256(path.read_bytes()).hexdigest() for path, *_ in selected]
        assert len(set(hashes)) == 25
        # Every sample is the centre of its 0.4 s slice and must be that exact frame:
        # t=0.2 is frame 5 at 25 fps, t=0.6 frame 15, and so on.
        for i, digest in enumerate(hashes):
            direct = tmp_path / f"direct{i}.jpg"
            assert frames.extract(video, 0.2 + 0.4 * i, direct)
            assert digest == hashlib.sha256(direct.read_bytes()).hexdigest()


def test_single_pass_uses_the_sampled_timestamps_not_an_estimated_cadence(tmp_path):
    # 53 frames at 25 fps, one sample every 0.1 s: the last sample, 2.05 s, is frame 51.
    # Estimating the cadence from rounded timestamps (2.5 frames/sample, total 52.5)
    # used to deliver frame 50 under the 2.05 s label.
    import hashlib

    video = tmp_path / "fractional.mp4"
    subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc=size=128x96:rate=25", "-frames:v", "53",
                    "-pix_fmt", "yuv420p", str(video)], check=True)
    selected, failures, _, workdir = frames.select([video], 21, interval=0.1)
    with workdir:
        assert len(selected) == 21 and not failures
        assert selected[-1][3] == 2.05
        # Frame 51 sits at 51/25 = 2.04 s; seeking to 2.05 would land on frame 52.
        direct = tmp_path / "direct.jpg"
        assert frames.extract(video, 51 / 25, direct)
        last = hashlib.sha256(selected[-1][0].read_bytes()).hexdigest()
        assert last == hashlib.sha256(direct.read_bytes()).hexdigest()


def numbered_video(path, frames, rate, *options):
    # Each frame spells its own number in black and white blocks, so no other extraction is needed as a reference.
    raw = b"".join(bytes(255 if n >> (x // 16) & 1 else 0 for x in range(160)) * 16 for n in range(frames))
    subprocess.run(["ffmpeg", "-v", "error", "-f", "rawvideo", "-pix_fmt", "gray", "-s", "160x16", "-r", rate, "-i", "-",
                    *options, "-pix_fmt", "yuv420p", str(path)], input=raw, check=True)


def number_of(path):
    with Image.open(path) as image:
        grey = image.convert("L")
        return sum((grey.getpixel((bit * 16 + 8, 8)) > 127) << bit for bit in range(10))


@pytest.mark.parametrize("sparse", [False, True])
@pytest.mark.parametrize("name, options", [("v.mp4", []), ("v.mkv", []), ("v.avi", []),
                                           ("gap.mp4", ["-vf", "select='not(between(n,100,103))'", *vfr()])])
def test_each_sample_gets_the_frame_on_screen(tmp_path, monkeypatch, name, options, sparse):
    from spyglass_engine import frames
    video = tmp_path / name
    numbered_video(video, 300, "30", *options)
    if sparse:  # take the per-frame seek path
        if name.endswith(".avi"):
            pytest.skip("AVI never seeks")
        monkeypatch.setattr(frames, "_extract_single_pass", lambda *_: False)
    # Just before, exactly on and just after a transition; two samples on one frame; a hole in the timeline.
    times = [0.0, 0.066, 0.067, 0.5, 0.999, 1.0, 1.001, 1.002, 3.4, 5.0, 9.999]
    targets = [tmp_path / f"00000_{i:06d}.jpg" for i in range(len(times))]
    assert all(frames.extract_frames(video, times, targets, 10.0, 30.0))
    shown = [n for n in range(300) if not (options and 100 <= n <= 103)]
    # Matroska stores whole milliseconds, so there a frame starts at its rounded time.
    start = (lambda n: round(n / 30, 3)) if name.endswith(".mkv") else (lambda n: n / 30)
    assert [number_of(t) for t in targets] == [max(n for n in shown if start(n) <= s + 1e-6) for s in times]


def test_large_avi_with_b_frames_is_extracted_in_batches_without_seeking(tmp_path, monkeypatch):
    from spyglass_engine import frames
    video = tmp_path / "long.avi"
    numbered_video(video, 5000, "25", "-c:v", "libx264")
    monkeypatch.setattr(frames, "extract", lambda *_: pytest.fail("seeked in an AVI"))
    times = frames.sample_times(200.0, 5000)
    targets = [tmp_path / f"00000_{i:06d}.jpg" for i in range(len(times))]
    assert all(frames.extract_frames(video, times, targets, 200.0, 25.0))
    assert [number_of(t) for t in targets] == [i % 1024 for i in range(5000)]  # the blocks hold ten bits


def test_avi_with_dropped_frames_keeps_their_time(tmp_path):
    from spyglass_engine import frames
    video = tmp_path / "dropped.avi"
    numbered_video(video, 150, "25", "-vf", "select='not(between(n,40,49))'", *vfr(), "-c:v", "mjpeg")
    times = [1.5, 1.8, 4.5]  # before, inside and after the hole
    targets = [tmp_path / f"00000_{i:06d}.jpg" for i in range(len(times))]
    assert all(frames.extract_frames(video, times, targets, 6.0, 25.0))
    assert [number_of(t) for t in targets] == [37, 39, 112]


@pytest.mark.parametrize("count", [3, 20])  # seeks, then a single pass
def test_the_first_video_stream_is_the_one_extracted(tmp_path, monkeypatch, count):
    from spyglass_engine import frames
    first, second, video = tmp_path / "a.mp4", tmp_path / "b.mp4", tmp_path / "both.mp4"
    numbered_video(first, 90, "30")
    subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=c=gray:s=176x32:r=25:d=3", str(second)], check=True)
    subprocess.run(["ffmpeg", "-v", "error", "-i", str(first), "-i", str(second), "-map", "0:v", "-map", "1:v",
                    "-c", "copy", str(video)], check=True)
    times = [0.15 + 0.1 * i for i in range(count)]
    targets = [tmp_path / f"00000_{i:06d}.jpg" for i in range(count)]
    assert all(frames.extract_frames(video, times, targets, 3.0, 30.0))
    assert [number_of(t) for t in targets] == [int(s * 30 + 1e-6) for s in times]


@pytest.mark.parametrize("name, rate, options", [
    ("slow.avi", "1/2", ["-c:v", "mjpeg"]),
    ("slow.avi", "1/5", ["-c:v", "libx264"]),
    # Ten frames 5 ms apart, then 30 per second: closer together than the average rate can tell apart.
    ("burst.mp4", "30", ["-vf", "setpts='if(lt(N,10),N*0.005,N-9)/TB'", *vfr(), "-enc_time_base", "1/1000"]),
])
def test_single_pass_keeps_every_selected_frame_on_any_clock(tmp_path, name, rate, options):
    from spyglass_engine import frames
    video = tmp_path / name
    numbered_video(video, 40 if name == "burst.mp4" else 12, rate, *options)
    starts, avi, _ = frames.frame_times(video, frames.probe_video(video)[1])
    targets = [tmp_path / f"00000_{i:06d}.jpg" for i in range(6)]
    wanted = list(range(6)) if avi else starts[:6]
    assert frames._extract_single_pass(video, wanted, targets, 60.0, avi)
    assert [number_of(t) for t in targets] == list(range(6))


@pytest.mark.parametrize("delay", [0, 2])
def test_only_the_span_with_pictures_is_sampled(tmp_path, delay):
    # Two seconds of video, six of audio: the video starts `delay` seconds in and ends long before the file.
    from spyglass_engine import frames
    silent, video = tmp_path / "silent.mp4", tmp_path / "long_audio.mp4"
    numbered_video(silent, 60, "30")
    subprocess.run(["ffmpeg", "-v", "error", "-itsoffset", str(delay), "-i", str(silent), "-f", "lavfi", "-i", "sine=duration=6",
                    "-c:v", "copy", str(video)], check=True)
    selected, failures, _, workdir = frames.select([video], 10)
    with workdir:
        assert failures == [] and len(selected) == 10
        assert [number_of(path) for path, *_ in selected] == [3 + 6 * i for i in range(10)]
        assert [seconds for *_, seconds in selected] == [round(delay + 0.1 + 0.2 * i, 3) for i in range(10)]


def test_every_frame_of_a_short_video_can_be_sampled(tmp_path):
    # The last timestamp prints as 0.983333, so a length rebuilt from it falls just short of one second.
    from spyglass_engine import frames
    video = tmp_path / "sixty.mp4"
    numbered_video(video, 60, "60")
    selected, failures, _, workdir = frames.select([video], 100)
    with workdir:
        assert failures == [] and [number_of(path) for path, *_ in selected] == list(range(60))


@needs_setts
@pytest.mark.parametrize("name", ["held.mp4", "held.mkv", "held.webm"])
def test_a_last_frame_held_on_screen_is_sampled(tmp_path, name):
    # Sixty frames in two seconds, then one that stays for a whole second.
    from spyglass_engine import frames
    source, video = tmp_path / ("source" + name[4:]), tmp_path / name
    numbered_video(source, 61, "30", *(["-c:v", "libvpx"] if name.endswith("webm") else ["-bf", "0"]))
    subprocess.run(["ffmpeg", "-v", "error", "-i", str(source), "-c", "copy",
                    "-bsf:v", "setts=duration='if(gte(PTS*TB,1.999),1/TB,DURATION)'", str(video)], check=True)
    selected, failures, _, workdir = frames.select([video], 100, interval=1)
    with workdir:
        assert failures == [] and [number_of(path) for path, *_ in selected] == [15, 45, 60]


@needs_setts
@pytest.mark.parametrize("budget, interval", [(100, None), (50, None), (100, 0.05)])
def test_a_held_frame_is_exported_once(tmp_path, budget, interval):
    # Sixty frames in two seconds, then one that stays for a whole second: many samples land on it.
    from spyglass_engine import frames
    source, video = tmp_path / "source.mp4", tmp_path / "held.mp4"
    numbered_video(source, 61, "30", "-bf", "0")
    subprocess.run(["ffmpeg", "-v", "error", "-i", str(source), "-c", "copy",
                    "-bsf:v", "setts=duration='if(gte(PTS*TB,1.999),1/TB,DURATION)'", str(video)], check=True)
    selected, failures, _, workdir = frames.select([video], budget, interval=interval)
    with workdir:
        numbers = [number_of(path) for path, *_ in selected]
        assert failures == [] and numbers == sorted(set(numbers)) and numbers[-1] == 60
        if interval is None:  # the whole budget goes to different frames
            assert len(numbers) == min(budget, 61)
        for number, (*_, seconds) in zip(numbers, selected):  # each label is a time its frame is on screen
            assert number / 30 - 1e-3 <= seconds and (number == 60 or seconds < (number + 1) / 30)


def test_spare_samples_take_the_nearest_free_frames():
    from spyglass_engine.frames import one_sample_per_frame
    # Frames every 0.1 s up to 0.9, one held until 5 s, then a few more.
    shown = [i / 10 for i in range(10)] + [5.0, 5.1]
    times = [0.05, 1.5, 2.5, 3.5]  # the last three all land on the held frame
    assert one_sample_per_frame(shown, times, spread=True) == [0.05, 0.8, 1.5, 5.0]
    assert one_sample_per_frame(shown, times, spread=False) == [0.05, 1.5]


def test_frames_less_than_a_millisecond_apart_are_each_exported_once(tmp_path):
    from spyglass_engine import frames
    video = tmp_path / "close.mp4"
    # Frames 1 and 2 start 0.4 ms apart; the last one stays up, so spare samples go looking for them.
    ticks = "if(eq(N,0),0,if(eq(N,1),334,if(eq(N,2),338,if(eq(N,9),20000,N*334))))"
    numbered_video(video, 10, "30", "-vf", f"settb=1/10000,setpts='{ticks}'", *vfr(),
                   "-enc_time_base", "1/10000", "-video_track_timescale", "10000", "-bf", "0")
    selected, failures, _, workdir = frames.select([video], 100)
    with workdir:
        assert failures == [] and [number_of(path) for path, *_ in selected] == list(range(10))


def test_single_pass_extraction_returns_the_frames_seeking_would(tmp_path):
    """The select expression on a real decoder: one decode pass against one seek per time.

    The two paths must name the same frames -- same pixels, not merely the same times --
    on a video with a repeated sample (two times on one frame) and a tie (a time between
    two frames). Skipped where ffmpeg or ffprobe is missing; the fake-model tests above
    run everywhere.
    """
    if not shutil.which("ffmpeg") or not shutil.which("ffprobe"):
        pytest.skip("needs ffmpeg and ffprobe")
    video = tmp_path / "clip.mp4"
    subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc=size=160x120:rate=10:duration=6",
                    "-pix_fmt", "yuv420p", str(video)], check=True)
    duration = 6.0
    times = [0.0, 0.05, 0.35, 0.35, 1.1, 1.95, 2.7, 3.3, 4.05, 4.85, 5.5, 5.9]  # ordered, one repeat
    one_pass = [tmp_path / f"pass_{index:03d}.jpg" for index in range(len(times))]
    seeks = [tmp_path / f"seek_{index:03d}.jpg" for index in range(len(times))]
    assert frames.extract_frames(video, times, one_pass, duration, 10.0) == [True] * len(times)
    starts = [frames.shown_at(frames.frame_times(video, 10.0)[0], seconds) for seconds in times]
    for start, target in zip(starts, seeks):
        assert frames.extract(video, f"{max(0, start - 0.00001):.6f}", target)
    for selected, sought in zip(one_pass, seeks):
        with Image.open(selected) as a, Image.open(sought) as b:
            assert ImageChops.difference(a.convert("RGB"), b.convert("RGB")).getbbox() is None


def test_single_pass_extraction_ignores_whatever_the_target_names_are(tmp_path):
    """ffmpeg numbers its own output; the caller's targets must come back under their own
    names, whatever their spelling, and no intermediate file may be left behind. The full
    job path survived this once only because its names happened to be six digits wide."""
    if not shutil.which("ffmpeg") or not shutil.which("ffprobe"):
        pytest.skip("needs ffmpeg and ffprobe")
    video = tmp_path / "clip.mp4"
    subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc=size=160x120:rate=10:duration=3",
                    "-pix_fmt", "yuv420p", str(video)], check=True)
    targets = [tmp_path / f"frame_{index}.jpg" for index in range(3)]  # one digit, no padding
    assert frames._extract_single_pass(video, [0.0, 1.0, 1.5], targets, 3.0) is True
    assert all(target.exists() for target in targets)
    assert sorted(path.name for path in tmp_path.iterdir() if path.name.startswith("frame_")) == \
        ["frame_0.jpg", "frame_1.jpg", "frame_2.jpg"]


def test_index_mode_extraction_returns_the_frames_a_full_decode_names(tmp_path):
    """AVI stores only decoding times, so it is sampled by decoding index (no seeking)."""
    if not shutil.which("ffmpeg") or not shutil.which("ffprobe"):
        pytest.skip("needs ffmpeg and ffprobe")
    video = tmp_path / "clip.avi"
    subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc=size=160x120:rate=30:duration=8",
                    "-c:v", "mjpeg", str(video)], check=True)
    _, is_avi, duration = frames.frame_times(video, 30.0)
    assert is_avi
    times = [0.0, 0.5, 1.25, 2.0, 3.3333, 5.0, 7.9]
    targets = [tmp_path / f"frame_{index:03d}.jpg" for index in range(len(times))]
    assert frames.extract_frames(video, times, targets, duration, 30.0) == [True] * len(times)
    starts, = frames.frame_times(video, 30.0)[0],
    indices = [starts.index(frames.shown_at(starts, seconds)) for seconds in times]
    all_frames = tmp_path / "all"
    all_frames.mkdir()
    subprocess.run(["ffmpeg", "-v", "error", "-i", str(video), *frames.fps_mode_option(), "-q:v", "2",
                    str(all_frames / "%06d.jpg")], check=True)
    for target, index in zip(targets, indices):
        with Image.open(target) as got, Image.open(all_frames / f"{index + 1:06d}.jpg") as want:
            assert ImageChops.difference(got.convert("RGB"), want.convert("RGB")).getbbox() is None


def test_extraction_speaks_the_installed_ffmpegs_option_names(tmp_path):
    """ffmpeg 9 removed -vsync and aborts on -hwaccel auto without device libraries.

    Both were live on this branch: the single pass failed with "Unrecognized option
    'vsync'", and -hwaccel auto killed the process with a libva-drm assertion. The
    spellings are now chosen from the installed version, and hardware decoding is
    opt-in, so the default must work on a host with no GPU and no VAAPI.
    """
    if not shutil.which("ffmpeg"):
        pytest.skip("needs ffmpeg")
    video = tmp_path / "clip.mp4"
    subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc=size=160x120:rate=10:duration=2",
                    "-pix_fmt", "yuv420p", str(video)], check=True)
    targets = [tmp_path / f"{index:06d}.jpg" for index in range(3)]
    # The default decoder choice, whatever this ffmpeg version is: software only.
    assert frames.hardware_decoder() is None
    assert frames.extract_frames(video, [0.0, 0.5, 1.0], targets, 2.0, 10.0) == [True] * 3
    assert all(target.exists() for target in targets)
    # And the option the single pass used is one this binary accepts.
    mode = frames.fps_mode_option()
    probe = subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc=size=64x64:rate=5",
                            "-frames:v", "1", *mode, "-f", "null", "-"], capture_output=True, text=True)
    assert probe.returncode == 0, probe.stderr


def test_the_last_frame_of_a_video_is_not_lost(tmp_path):
    """Some muxers flag the final packet discarded, since nothing is shown after it.

    That frame is still on screen until it ends: the job must export it and charge for it.
    Seen with ffmpeg 4.x writing a burst-timestamped mp4, where the last of ten frames came
    back 'D' and every sample on it was silently dropped (nine images for ten frames).
    """
    from spyglass_engine import frames
    video = tmp_path / "last.mp4"
    numbered_video(video, 10, "30")
    shown, _, end = frames.frame_times(video, 30.0)
    assert len(shown) == 10, shown  # every frame, including the one nothing follows
    targets = [tmp_path / f"{index:06d}.jpg" for index in range(10)]
    assert frames.extract_frames(video, shown, targets, end, 30.0) == [True] * 10
    assert [number_of(path) for path in targets] == list(range(10))


def test_asking_for_more_samples_than_frames_does_not_crash(tmp_path):
    """len(times) > len(shown) used to raise IndexError instead of returning the frames there are."""
    from spyglass_engine import frames
    shown = [0.0, 0.1, 0.2]
    times = [i / 100 for i in range(10)]  # ten samples, three frames
    assert frames.one_sample_per_frame(shown, times, spread=True) == shown
    # Without spread the spare samples are dropped on purpose: only the frames actually
    # asked for come back, never a copy of one already taken (here every sample is early).
    assert frames.one_sample_per_frame(shown, times, spread=False) == [0.0]


@pytest.mark.parametrize("listed, option", [("-vsync  set video sync", "-vsync"),
                                            ("-vsync  deprecated, use -fps_mode\n-fps_mode  set", "-fps_mode")])
def test_the_sync_option_is_the_one_the_binary_lists(monkeypatch, listed, option):
    monkeypatch.setattr(frames.subprocess, "run", lambda *_, **__: subprocess.CompletedProcess([], 0, listed, ""))
    frames.fps_mode_option.cache_clear()
    try:
        assert frames.fps_mode_option() == (option, "passthrough")
    finally:
        frames.fps_mode_option.cache_clear()


def test_a_frame_trimmed_by_an_edit_list_is_not_sampled(tmp_path):
    video = tmp_path / "trimmed.mp4"
    numbered_video(video, 51, "25", "-bf", "0")
    data = bytearray(video.read_bytes())
    # elst: version/flags, entry count, then the first entry's duration, in milliseconds. Show 2 s of 2.04 s.
    at = data.index(b"elst") + 12
    assert int.from_bytes(data[at:at + 4], "big") == 2040
    data[at:at + 4] = (2000).to_bytes(4, "big")
    video.write_bytes(data)
    assert len(frames.frame_times(video, 25.0)[0]) == 50
    selected, failures, _, workdir = frames.select([video], 50)
    with workdir:
        assert failures == [] and [number_of(path) for path, *_ in selected] == list(range(50))


@pytest.mark.parametrize("key", ["pts_time", "pkt_pts_time"])  # ffprobe 4.x uses the second
@pytest.mark.parametrize("decoded, expected", [(["0.0", "0.1"], 2), (["0.0"], 1)])
def test_a_discarded_last_packet_counts_only_if_it_decodes(monkeypatch, tmp_path, decoded, expected, key):
    """Stands in for the muxers that flag a visible final frame, which current ffmpeg does not reproduce."""
    packets = {"format": {"format_name": "mov,mp4", "start_time": "0"}, "streams": [{}],
               "packets": [{"pts_time": "0.0", "flags": "K__"}, {"pts_time": "0.1", "flags": "_D_"}]}
    frame_list = {"frames": [{key: t} for t in decoded]}

    def run(command, **_):
        out = frame_list if "-read_intervals" in command else packets
        return subprocess.CompletedProcess(command, 0, json.dumps(out), "")

    monkeypatch.setattr(frames.subprocess, "run", run)
    assert len(frames.frame_times(tmp_path / "v.mp4", 10.0)[0]) == expected


def test_concept_batching_strategy_is_stamped_in_report_and_manifest(images, tmp_path):
    strategy = {"mode": "batched", "setting": "adaptive", "concepts": 2,
                "chunk_size": 2, "passes_per_frame": 1}

    def predict(image, concepts):
        predict.last_concept_strategy = strategy
        return fake(image, concepts)

    report = annotate([images], ["hand", "screwdriver"], tmp_path / "out", predict, "coco")
    assert report["concept_batching"] == strategy
    manifest = json.loads((tmp_path / "out" / "manifest.json").read_text())
    assert manifest["concept_batching"] == strategy
    on_disk = json.loads((tmp_path / "out" / "report.json").read_text())
    assert on_disk["concept_batching"] == strategy


def test_strategy_field_absent_for_predictors_that_do_not_declare_it(images, tmp_path):
    report = annotate([images], ["hand"], tmp_path / "out", fake, "coco")
    assert "concept_batching" not in report
    manifest = json.loads((tmp_path / "out" / "manifest.json").read_text())
    assert "concept_batching" not in manifest


def test_preview_contact_sheet_is_delivered(images, tmp_path):
    report = annotate([images], ["hand"], tmp_path / "out", fake, "coco")
    preview = tmp_path / "out" / "preview.jpg"
    assert report["preview"] == "preview.jpg"
    assert preview.exists() and report["preview_bytes"] == preview.stat().st_size > 0
    with Image.open(preview) as sheet:
        # Two 100x80 thumbs at 375x300 plus the 4px grid gap: the sheet
        # is as wide as its panels, not a fixed 3-slot 1440.
        assert sheet.size[0] == 754


def _sheet(tmp_path, sizes, colors=None, detections=None, labels=None, concepts=("cat",)):
    """Render _preview over synthetic exported images; (pixels, size)."""
    from spyglass_engine import pipeline

    out = tmp_path / "sheet"
    (out / "images").mkdir(parents=True)
    records = []
    for i, (width, height) in enumerate(sizes):
        color = colors[i] if colors else (200, 100, 50)
        Image.new("RGB", (width, height), color).save(out / "images" / f"{i:06d}.jpg")
        records.append((f"images/{i:06d}.jpg", width, height,
                        detections[i] if detections else []))
    assert pipeline._preview(out, records, list(concepts), labels=labels) == "preview.jpg"
    with Image.open(out / "preview.jpg") as sheet:
        return np.asarray(sheet.convert("RGB")).astype(int), sheet.size


def test_preview_wide_source_has_no_letterbox_band(tmp_path):
    """2558x1062 (the desk/blind case): thumbs are 480x199, so each row
    is 199 + 18 caption, not a fixed 300 slot with a 101px dark band
    merging across the row."""
    pixels, size = _sheet(tmp_path, [(2558, 1062)] * 6,
                          labels=[("desk.mp4", float(i * 3)) for i in range(6)])
    # 3 thumbs + gaps wide; two rows of 217 + gap + 26 legend tall.
    assert size == (1448, 464)
    # The second row starts right after caption + gap: thumb, not band.
    assert (pixels[230, 10] > [150, 60, 20]).all()
    # No run of near-uniform background rows taller than caption + gap
    # anywhere in the panel area (legend excluded).
    background = (pixels[:438] < 40).all(axis=2).mean(axis=1) > 0.9
    runs, run = [], 0
    for is_background in background:
        run = run + 1 if is_background else 0
        runs.append(run)
    assert max(runs) <= 22


@pytest.mark.parametrize("count,expected", [
    (1, (375, 344)), (2, (754, 344)), (3, (1133, 344)),
    (4, (754, 666)), (5, (1133, 666)), (6, (1133, 666)),
])
def test_preview_grid_is_exact_for_pick_counts(tmp_path, count, expected):
    """100x80 thumbs are 375x300 (+18 caption): 1/2/3 in one row, 4 as
    2x2, 5 as 3+2, 6 as 3x2 — never an empty 480x300 slot of
    background. Height adds the 26px one-class legend."""
    _pixels, size = _sheet(tmp_path, [(100, 80)] * count)
    assert size == expected


def test_preview_short_last_row_is_centred_not_padded(tmp_path):
    pixels, _size = _sheet(tmp_path, [(100, 80)] * 5)
    # Bottom row (y from 322) holds two panels centred: margin, then
    # thumb at x=189..563 and 568..942, then margin — no empty panel.
    assert (pixels[340, 10] < 40).all()
    assert (pixels[340, 200] > [150, 60, 20]).all()
    assert (pixels[340, 1100] < 40).all()


def test_preview_portrait_width_follows_the_thumb(tmp_path):
    """9:16 thumb is 169x300: the sheet is 169 wide, not a 480 slot
    that is 64.8% background."""
    pixels, size = _sheet(tmp_path, [(1080, 1920)],
                          labels=[("phone.mp4", 4.2)])
    assert size == (169, 344)
    assert (pixels[150, 84] > [150, 60, 20]).all()


def test_preview_mixed_aspects_centre_in_the_row(tmp_path):
    """Wide (480x199) beside portrait (169x300): the row is the taller
    panel, the wide panel centres vertically, and the sheet is exactly
    the two panels wide."""
    pixels, size = _sheet(tmp_path, [(2558, 1062), (1080, 1920)])
    assert size == (653, 344)
    assert (pixels[10, 10] < 40).all()          # above the centred wide thumb
    assert (pixels[60, 10] > [150, 60, 20]).all()   # wide thumb, top at y=50
    assert (pixels[10, 500] > [150, 60, 20]).all()  # portrait fills the row


def test_preview_caption_names_source_and_timestamp(tmp_path):
    from spyglass_engine.pipeline import _preview_label

    assert _preview_label("video.mp4", 12.34) == "video.mp4 @ 12.3s"
    assert _preview_label("photo.png", None) == "photo.png"
    pixels, size = _sheet(tmp_path, [(2558, 1062)],
                          labels=[("video.mp4", 12.3)])
    # Thumb 199 + caption strip 18 + legend 26.
    assert size == (480, 243)
    strip = pixels[199:217, :480]
    assert (strip > 180).all(axis=2).sum() > 20, "caption text in its strip"
    # The strip is below the thumb: it covers no detection area.
    assert (pixels[100, 240] > [150, 60, 20]).all()


def test_preview_keeps_image_without_detections_in_picks(tmp_path):
    """An empty image is a valid negative: picks are over all records,
    so the magenta no-detection frame (record 4 of 12, a pick) shows."""
    colors = [(240, 240, 240)] * 12
    colors[4] = (255, 0, 255)
    detections = []
    for i in range(12):
        if i == 4:
            detections.append([])
        else:
            mask = np.zeros((80, 100), bool)
            mask[10:30, 20:60] = True
            detections.append([{"class_id": 0, "score": 0.9,
                                "box": [20.0, 10.0, 60.0, 30.0], "mask": mask}])
    pixels, _size = _sheet(tmp_path, [(100, 80)] * 12, colors=colors,
                           detections=detections)
    panel = pixels[:300, 758:1133]  # third pick, top row
    magenta = (panel[:, :, 0] > 200) & (panel[:, :, 1] < 80) & (panel[:, :, 2] > 200)
    assert magenta.sum() > 1000


def test_preview_black_frame_stays_black_with_visible_edge(tmp_path):
    """Content is not 'fixed': a black frame renders black, bounded by
    the hairline edge and its caption so it cannot be mistaken for
    sheet background."""
    pixels, _size = _sheet(tmp_path, [(100, 80)], colors=[(0, 0, 0)],
                           labels=[("night.mp4", 1.0)])
    assert (pixels[150, 187] < 10).all()
    assert 60 < pixels[150, 0].mean() < 120, "hairline edge"
    assert (pixels[300:318, :375] > 180).all(axis=2).sum() > 20


def test_preview_failure_never_blocks_delivery(images, tmp_path, monkeypatch):
    """A preview exception delivers the full dataset with preview: null
    and a structured preview_error, instead of failing the whole job."""
    from spyglass_engine import pipeline

    def boom(*args, **kwargs):
        raise RuntimeError("x" * 600)

    monkeypatch.setattr(pipeline, "_preview", boom)
    out = tmp_path / "out"
    report = annotate([images], ["hand"], out, fake, "coco")
    assert report["preview"] is None
    assert report["preview_bytes"] == 0
    assert report["preview_error"]["type"] == "RuntimeError"
    assert report["preview_error"]["message"] == "x" * 500
    assert report["images"] == 2 and report["objects"] == 2
    on_disk = json.loads((out / "report.json").read_text())
    assert on_disk["preview"] is None
    assert on_disk["preview_error"] == report["preview_error"]
    manifest = json.loads((out / "manifest.json").read_text())
    assert len(manifest["images"]) == 2
    coco = COCO(out / "annotations.json")
    assert len(coco.loadAnns(coco.getAnnIds())) == 2
    assert len(list((out / "images").glob("*.jpg"))) == 2
    assert not (out / "preview.jpg").exists()


def test_preview_yolo_seg_shows_only_exported_polygons(tmp_path):
    folder = tmp_path / "in"
    folder.mkdir()
    Image.new("RGB", (100, 80), "white").save(folder / "a.png")

    def two_regions(image, concepts):
        mask = np.zeros((80, 100), bool)
        mask[10:30, 10:40] = True   # main region
        mask[50:58, 70:78] = True   # disconnected region: seam-joined
        tiny = np.zeros((80, 100), bool)
        tiny[60, 10] = True         # no valid contour: not exported at all
        return [{"class_id": 0, "score": 0.9, "box": [10.0, 10.0, 78.0, 58.0], "mask": mask},
                {"class_id": 0, "score": 0.8, "box": [10.0, 60.0, 11.0, 61.0], "mask": tiny}]

    report = annotate([folder], ["screw"], tmp_path / "out", two_regions, "yolo-seg")
    labels = (tmp_path / "out" / "labels" / "000000.txt").read_text().strip().splitlines()
    assert len(labels) == 1, "one instance, one label line"
    coords = [float(v) for v in labels[0].split()[1:]]
    xs, ys = coords[0::2], coords[1::2]
    assert max(xs) > 0.7 and max(ys) > 0.65, "polygon spans both regions"
    manifest = json.loads((tmp_path / "out" / "manifest.json").read_text())
    assert [o["score"] for o in manifest["images"][0]["objects"]] == [0.9]
    assert report["objects"] == 1 and report["objects_per_class"] == {"screw": 1}
    assert report["images_without_detections"] == []
    with Image.open(tmp_path / "out" / "preview.jpg") as sheet:
        pixels = np.asarray(sheet.convert("RGB")).astype(int)
    # Frame scaled 3.75x: both region centres are tinted -- the preview
    # draws the same seam-joined polygon the label file carries.
    assert not (pixels[202, 277] > 240).all(), "joined region is coloured"
    assert not (pixels[75, 93] > 240).all(), "main region is coloured"
    # The conversion accounting is identical in report and manifest.
    conversion = report["polygon_conversion"]
    assert conversion == manifest["polygon_conversion"]
    assert conversion["lossless"] is False
    assert conversion["merged_instances"] == 1
    assert conversion["parts_joined"] == 1
    assert conversion["added_pixels"] > 0  # the seam itself
    # The 1px mask the sanitizer dropped as invalid_polygon is still
    # accounted: skipped, one unrepresentable component, its single
    # pixel removed.
    assert conversion["skipped_instances"] == 1
    assert conversion["unrepresentable_components"] == 1
    assert conversion["removed_pixels"] == 1


def test_yolo_seg_image_with_no_usable_polygon_is_empty_everywhere(images, tmp_path):
    def speck(image, concepts):
        mask = np.zeros((image.size[1], image.size[0]), bool)
        mask[0, 0] = True
        return [{"class_id": 0, "score": 0.9, "box": [0.0, 0.0, 1.0, 1.0], "mask": mask}]

    out = tmp_path / "out"
    report = annotate([images], ["screw"], out, speck, "yolo-seg")
    entries = json.loads((out / "manifest.json").read_text())["images"]
    assert entries and all(entry["objects"] == [] for entry in entries)
    assert all(path.read_text() == "" for path in (out / "labels").iterdir())
    assert report["images_without_detections"] == [entry["image"] for entry in entries]
    assert report["objects"] == 0 and report["classes_without_annotations"] == ["screw"]


def test_progress_counts_every_frame_and_separates_failures(images, tmp_path):
    def second_fails(image, concepts):
        second_fails.calls += 1
        if second_fails.calls == 2:
            raise RuntimeError("boom")
        return fake(image, concepts)
    second_fails.calls = 0
    seen = []
    annotate([images], ["cat"], tmp_path / "out", second_fails, on_progress=lambda *a: seen.append(a))
    assert seen == [("extracting", 0, None, 0), ("labeling", 0, 2, 0), ("labeling", 1, 2, 0),
                    ("labeling", 2, 2, 1), ("exporting", 2, 2, 1)]


def test_preview_legend_wraps_long_names_inside_their_column(images, tmp_path):
    from PIL import ImageDraw

    from spyglass_engine.pipeline import _wrap_legend_text

    long_name = ("worker wearing a high-visibility vest and carrying "
                 "a large cardboard box with both hands")
    draw = ImageDraw.Draw(Image.new("RGB", (1440, 10)))
    lines = _wrap_legend_text(draw, long_name, 1440 // 4 - 32)
    assert len(lines) > 1
    assert " ".join(lines) == long_name
    for line in lines:
        box = draw.textbbox((0, 0), line)
        assert box[2] - box[0] <= 1440 // 4 - 32
    # A single word wider than the column is hard-broken, never overflowing.
    lines = _wrap_legend_text(draw, "x" * 100, 1440 // 4 - 32)
    assert len(lines) > 1
    assert "".join(lines) == "x" * 100
    for line in lines:
        box = draw.textbbox((0, 0), line)
        assert box[2] - box[0] <= 1440 // 4 - 32

    # Long names in an inner column and the last column: the legend grows
    # taller instead of the text leaving the sheet.
    concepts = ["cat", long_name, "dog", long_name.replace("worker", "person")]
    report = annotate([images], concepts, tmp_path / "out", fake, "coco")
    assert report["preview"] == "preview.jpg"
    with Image.open(tmp_path / "out" / "preview.jpg") as sheet:
        # Two 375-wide panels + gap; the legend adapts to the narrower
        # sheet (3 columns) and still grows instead of overflowing.
        assert sheet.size[0] == 754
        # One row of panels (300 thumb + 18 caption) plus a legend
        # taller than one 18px row.
        assert sheet.size[1] > 318 + 26


@pytest.mark.parametrize("fmt", ["coco", "yolo", "yolo-seg"])
def test_unsplit_state_in_manifest_and_report(images, tmp_path, fmt):
    """Multi-source job: identical structured split object in both files,
    per-source counts summing to delivered images. The images fixture holds
    a.png and b.png, one delivered image each."""
    out = tmp_path / "out"
    report = annotate([images], ["hand"], out, fake, fmt)
    manifest = json.loads((out / "manifest.json").read_text())
    on_disk = json.loads((out / "report.json").read_text())
    expected = {
        "status": "unsplit",
        "evaluation_ready": False,
        "recommended_strategy": "group_by_source",
        "group_key": "source_index",
        "source_count": 2,
        "sources": [{"source_index": 0, "source": "a.png", "images": 1}, {"source_index": 1, "source": "b.png", "images": 1}],
    }
    assert report["split"] == expected
    assert on_disk["split"] == expected
    assert manifest["split"] == expected
    assert sum(s["images"] for s in expected["sources"]) == report["images"] == 2
    if fmt == "coco":
        assert report["limitations"][3] == "Dataset is unsplit; split by source before evaluating."
        assert not (out / "data.yaml").exists()
    else:
        assert report["limitations"][3] == \
            "data.yaml uses the same images for train and val; split by source before evaluating."
        yaml = (out / "data.yaml").read_text()
        assert yaml == (
            "# Spyglass delivery: UNSPLIT. train and val point at the same images.\n"
            "# Validation metrics from this file are not meaningful until you split\n"
            "# by source (see manifest.json: split.recommended_strategy).\n"
            "train: images\n"
            "val: images\n"
            "spyglass:\n"
            "  split_status: unsplit\n"
            "  evaluation_ready: false\n"
            "names:\n"
            '  0: "hand"\n')


@pytest.mark.parametrize("fmt", ["coco", "yolo", "yolo-seg"])
def test_unsplit_state_single_source(tmp_path, fmt):
    """One source: source_count 1, stated honestly -- group_by_source cannot
    produce an internal validation set from a single source."""
    folder = tmp_path / "in"
    folder.mkdir()
    Image.new("RGB", (100, 80), "white").save(folder / "only.png")
    out = tmp_path / "out"
    report = annotate([folder], ["hand"], out, fake, fmt)
    assert report["split"]["source_count"] == 1
    assert report["split"]["sources"] == [{"source_index": 0, "source": "only.png", "images": 1}]
    assert report["split"]["evaluation_ready"] is False
    assert json.loads((out / "manifest.json").read_text())["split"] == report["split"]


@pytest.mark.parametrize("fmt", ["coco", "yolo", "yolo-seg"])
def test_unsplit_distinguishes_same_named_sources(tmp_path, fmt):
    root = tmp_path / "input"
    for folder, color in (("a", "red"), ("b", "blue")):
        (root / folder).mkdir(parents=True)
        Image.new("RGB", (100, 80), color).save(root / folder / "same.png")
    out = tmp_path / "out"
    report = annotate([root], ["hand"], out, fake, fmt)
    manifest = json.loads((out / "manifest.json").read_text())
    split = report["split"]
    assert split == manifest["split"] == json.loads((out / "report.json").read_text())["split"]
    assert split["group_key"] == "source_index"
    assert split["sources"] == [
        {"source_index": 0, "source": "same.png", "images": 1},
        {"source_index": 1, "source": "same.png", "images": 1},
    ]
    assert split["source_count"] == 2
    assert [entry["source_index"] for entry in manifest["images"]] == [0, 1]


def test_split_state_groups_frames_from_same_source():
    from spyglass_engine.pipeline import _split_state

    state = _split_state([
        {"source": "video.mp4", "source_index": 3},
        {"source": "other.mp4", "source_index": 5},
        {"source": "video.mp4", "source_index": 3},
    ])
    assert state["sources"] == [
        {"source_index": 3, "source": "video.mp4", "images": 2},
        {"source_index": 5, "source": "other.mp4", "images": 1},
    ]


def test_repeated_input_keeps_one_source_group(tmp_path):
    image = tmp_path / "same.png"
    Image.new("RGB", (100, 80), "red").save(image)
    out = tmp_path / "out"
    report = annotate([image, image], ["hand"], out, fake, "coco")
    entries = json.loads((out / "manifest.json").read_text())["images"]
    assert [entry["source_index"] for entry in entries] == [0, 0]
    assert report["split"]["sources"] == [
        {"source_index": 0, "source": "same.png", "images": 2}
    ]


def _video(path, seconds, rate=5):
    subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi",
                    "-i", f"testsrc=size=64x64:rate={rate}:duration={seconds}",
                    "-pix_fmt", "yuv420p", str(path)], check=True)
    return path


def _by_source(selected):
    grouped = {}
    for _path, source, _index, seconds in selected:
        grouped.setdefault(source, []).append(seconds)
    return grouped


def test_video_budget_is_shared_by_duration_not_split_equally():
    from spyglass_engine.frames import allocate_video_frames

    # No interval: the same time spacing in every video, remainder included.
    assert allocate_video_frames([10, 100], [1000, 1000], 110) == [10, 100]
    assert allocate_video_frames([10, 100], [1000, 1000], 55) == [5, 50]
    assert allocate_video_frames([60, 60, 60], [60, 60, 60], 100) == [34, 33, 33]
    # A cap (the interval, or the frames that exist) frees its share for the rest.
    assert allocate_video_frames([10, 10], [2, 100], 50) == [2, 48]
    # Caps below the budget are left unspent, never densified past.
    assert allocate_video_frames([10, 10], [3, 3], 100) == [3, 3]
    # No source vanishes while one frame each is affordable.
    assert allocate_video_frames([1000, 10, 10], [1000, 10, 10], 3) == [1, 1, 1]
    for durations, caps, budget in [([3, 7, 11], [3, 7, 11], 10), ([1, 999], [1, 5], 500),
                                    ([8, 8], [8, 8], 3), ([5], [5], 5)]:
        allocation = allocate_video_frames(durations, caps, budget)
        assert sum(allocation) <= budget
        assert all(0 < count <= cap for count, cap in zip(allocation, caps))


def test_interval_is_a_density_cap_and_the_budget_is_fully_used(tmp_path):
    # 2 s and 20 s at a 1 s interval with room for 11 frames: the interval
    # cannot be covered everywhere, so it widens evenly -- 2 s spacing in
    # both -- and every budgeted frame is used. The old equal split gave
    # the short video 2 frames and the long one 5, wasting 4 of the 11.
    short = _video(tmp_path / "short.mp4", 2)
    long = _video(tmp_path / "long.mp4", 20)
    selected, failures, _, workdir = frames.select([short, long], 11, interval=1)
    with workdir:
        assert failures == [] and len(selected) == 11
        grouped = _by_source(selected)
        assert len(grouped["short.mp4"]) == 1 and len(grouped["long.mp4"]) == 10
        for times in grouped.values():  # never denser than the interval
            assert all(b - a >= 1 - 1e-9 for a, b in zip(times, times[1:]))
    # With budget to spare the interval is honoured exactly and the rest of
    # the budget stays unspent instead of sampling denser than asked.
    selected, failures, _, workdir = frames.select([short, long], 100, interval=1)
    with workdir:
        assert failures == [] and len(selected) == 22
        grouped = _by_source(selected)
        assert grouped["short.mp4"] == [0.5, 1.5]
        assert len(grouped["long.mp4"]) == 20
        assert all(b - a == 1 for a, b in zip(grouped["long.mp4"], grouped["long.mp4"][1:]))


def test_without_interval_density_is_equal_across_videos(tmp_path):
    short = _video(tmp_path / "short.mp4", 2)
    long = _video(tmp_path / "long.mp4", 20)
    selected, failures, _, workdir = frames.select([short, long], 22)
    with workdir:
        assert failures == [] and len(selected) == 22
        grouped = _by_source(selected)
        assert len(grouped["short.mp4"]) == 2 and len(grouped["long.mp4"]) == 20
        # Source order and indices survive the shared allocation.
        assert [index for _p, _s, index, _t in selected] == [0, 0] + [1] * 20


def test_frame_budget_is_a_hard_ceiling_with_images_and_short_budgets(tmp_path):
    short = _video(tmp_path / "short.mp4", 2)
    long = _video(tmp_path / "long.mp4", 20)
    photo = tmp_path / "photo.png"
    Image.new("RGB", (64, 64), "white").save(photo)
    # The still image counts against the same ceiling.
    selected, failures, _, workdir = frames.select([photo, short, long], 12, interval=1)
    with workdir:
        assert failures == [] and len(selected) == 12
        assert len(_by_source(selected)["photo.png"]) == 1
    # Fewer frames than sources: served in the order given, the rest are
    # reported skipped, and the ceiling still holds.
    selected, failures, _, workdir = frames.select([long, photo, short], 2)
    with workdir:
        assert len(selected) == 2
        assert [source for _p, source, _i, _t in selected] == ["long.mp4", "photo.png"]
        assert failures == [{"source": "short.mp4", "error": "skipped: max_frames reached"}]
    selected, failures, _, workdir = frames.select([photo, short, long], 1)
    with workdir:
        assert len(selected) == 1 and len(failures) == 2


def test_an_unreadable_video_does_not_consume_the_budget(tmp_path):
    broken = tmp_path / "broken.mp4"
    broken.write_bytes(b"not a video")
    short = _video(tmp_path / "short.mp4", 2)
    long = _video(tmp_path / "long.mp4", 20)
    selected, failures, _, workdir = frames.select([broken, short, long], 22)
    with workdir:
        # The broken file's share is redistributed, not lost, and its
        # failure is still reported in source order.
        assert len(selected) == 22
        assert [f["source"] for f in failures] == ["broken.mp4"]
        grouped = _by_source(selected)
        assert len(grouped["short.mp4"]) == 2 and len(grouped["long.mp4"]) == 20


def _counting_probes(monkeypatch):
    """Wrap the three inspection entry points, recording what was probed."""
    probed = {"probe_video": [], "frame_times": [], "check_image": []}
    for name in probed:
        original = getattr(frames, name)

        def counting(path, *args, _name=name, _original=original):
            probed[_name].append(path.name)
            return _original(path, *args)

        monkeypatch.setattr(frames, name, counting)
    return probed


def test_sources_past_a_full_budget_are_skipped_without_probing(tmp_path, monkeypatch):
    videos = [_video(tmp_path / f"v{i}.mp4", 2) for i in range(3)]
    probed = _counting_probes(monkeypatch)
    selection = frames.select(videos, 1, interval=1)
    selected, failures, _, workdir = selection
    with workdir:
        assert [source for _p, source, _i, _t in selected] == ["v0.mp4"]
    # Only the served video was inspected; the other two were already
    # certain to be skipped once the budget was claimed.
    assert probed["probe_video"] == ["v0.mp4"]
    assert probed["frame_times"] == ["v0.mp4"]  # extraction reuses the probe scan without re-running ffprobe
    assert failures == [{"source": "v1.mp4", "error": "skipped: max_frames reached"},
                        {"source": "v2.mp4", "error": "skipped: max_frames reached"}]
    # Unprobed sources are declared in the sampling block with no invented
    # duration.
    per_source = {s["source"]: s for s in selection.sampling["per_source"]}
    assert per_source["v1.mp4"] == {"source": "v1.mp4", "source_index": 1, "kind": "video",
                                    "duration_seconds": None, "frames_allocated": 0,
                                    "effective_interval_seconds": None,
                                    "interval_honoured": False, "reason": "max_frames budget"}
    assert selection.sampling["interval_honoured"] is False
    assert selection.sampling["reason"] == "max_frames budget"


def test_probing_continues_past_an_unreadable_source_until_the_budget_is_claimed(tmp_path, monkeypatch):
    broken = tmp_path / "broken.mp4"
    broken.write_bytes(b"not a video")
    good = _video(tmp_path / "good.mp4", 2)
    late = _video(tmp_path / "late.mp4", 2)
    probed = _counting_probes(monkeypatch)
    selected, failures, _, workdir = frames.select([broken, good, late], 1)
    with workdir:
        assert [source for _p, source, _i, _t in selected] == ["good.mp4"]
    # The unreadable file consumed no budget, so the next source was still
    # inspected and served; the one after it never was.
    assert probed["probe_video"] == ["broken.mp4", "good.mp4"]
    assert probed["frame_times"] == ["good.mp4"]
    assert [f["source"] for f in failures] == ["broken.mp4", "late.mp4"]
    assert failures[1]["error"] == "skipped: max_frames reached"


def test_images_past_a_full_budget_are_not_checked(tmp_path, monkeypatch):
    photos = []
    for i in range(2):
        photo = tmp_path / f"photo{i}.png"
        Image.new("RGB", (64, 64), "white").save(photo)
        photos.append(photo)
    video = _video(tmp_path / "late.mp4", 2)
    probed = _counting_probes(monkeypatch)
    selection = frames.select([*photos, video], 1)
    selected, failures, _, workdir = selection
    with workdir:
        assert [source for _p, source, _i, _t in selected] == ["photo0.png"]
    assert probed["check_image"] == ["photo0.png"]
    assert probed["probe_video"] == [] and probed["frame_times"] == []
    assert [f["source"] for f in failures] == ["photo1.png", "late.mp4"]
    per_source = {s["source"]: s for s in selection.sampling["per_source"]}
    assert per_source["photo1.png"]["kind"] == "image"
    assert per_source["photo1.png"]["frames_allocated"] == 0
    assert per_source["late.mp4"]["duration_seconds"] is None


def test_select_scans_frame_times_once_and_preserves_avi_duplicates(tmp_path, monkeypatch):
    mp4 = tmp_path / "clip.mp4"
    avi = tmp_path / "clip.avi"
    mp4.write_bytes(b"")
    avi.write_bytes(b"")
    calls = []
    single_pass_wanted = []

    monkeypatch.setattr(frames, "probe_video", lambda path: (2.0, 1.0))

    def fake_frame_times(path, fps):
        calls.append(path.name)
        if path.suffix == ".avi":
            # Duplicate PTS 0.0 occupies decoded indices 0 and 1; timestamp 1.0 sits at index 2.
            return ([0.0, 0.0, 1.0], True, 2.0)
        return ([0.0, 1.0, 2.0], False, 2.0)

    monkeypatch.setattr(frames, "frame_times", fake_frame_times)

    def fake_extract(video, ts, target, threads):
        target.write_bytes(b"jpg")
        return True

    def fake_single_pass(video, wanted, targets, duration, by_index):
        single_pass_wanted.append((video.name, wanted, by_index))
        for target in targets:
            target.write_bytes(b"jpg")
        return True

    monkeypatch.setattr(frames, "extract", fake_extract)
    monkeypatch.setattr(frames, "_extract_single_pass", fake_single_pass)

    selected, failures, _, workdir = frames.select([mp4, avi], 4)
    with workdir:
        assert failures == []
        assert len(selected) == 4
    assert calls == ["clip.mp4", "clip.avi"]
    assert single_pass_wanted == [("clip.avi", [1, 2], True)]


def test_extract_frames_handles_unknown_cpu_count(tmp_path, monkeypatch):
    monkeypatch.delenv("SPYGLASS_FFMPEG_THREADS", raising=False)
    monkeypatch.setattr(frames.os, "cpu_count", lambda: None)
    assert frames.decode_threads() is None  # single-pass keeps omitting -threads when unknown
    seen_threads = []
    monkeypatch.setattr(frames, "extract", lambda video, ts, target, threads: seen_threads.append(threads) or True)
    ok = frames.extract_frames(tmp_path / "clip.mp4", [0.0], [tmp_path / "0.jpg"], 10.0, 30.0,
                               probed_times=([0.0, 1.0], False))
    assert ok == [True]
    assert seen_threads == [1]


def test_a_zero_budget_probes_nothing(tmp_path, monkeypatch):
    video = _video(tmp_path / "v.mp4", 2)
    photo = tmp_path / "photo.png"
    Image.new("RGB", (64, 64), "white").save(photo)
    probed = _counting_probes(monkeypatch)
    selected, failures, _, workdir = frames.select([video, photo], 0)
    with workdir:
        assert selected == []
    assert probed == {"probe_video": [], "frame_times": [], "check_image": []}
    assert failures == [{"source": "v.mp4", "error": "skipped: max_frames reached"},
                        {"source": "photo.png", "error": "skipped: max_frames reached"}]


def test_sampling_block_reports_requested_vs_effective_interval(tmp_path):
    short = _video(tmp_path / "short.mp4", 2)
    long = _video(tmp_path / "long.mp4", 20)
    # Budget cannot cover the 1 s interval: widened evenly to 2 s, and the
    # block says so explicitly instead of leaving the user to discover it
    # from the timestamps after downloading.
    selection = frames.select([short, long], 11, interval=1)
    with selection[3]:
        sampling = selection.sampling
    assert sampling["requested_interval_seconds"] == 1
    assert sampling["effective_interval_seconds"] == 2
    assert sampling["interval_honoured"] is False
    assert sampling["reason"] == "max_frames budget"
    assert sampling["budget_frames"] == 11
    assert sampling["allocated_frames"] == 11
    assert sampling["produced_frames"] == 11
    per_source = {s["source"]: s for s in sampling["per_source"]}
    assert per_source["short.mp4"]["frames_allocated"] == 1
    assert per_source["short.mp4"]["effective_interval_seconds"] == 2
    assert per_source["short.mp4"]["duration_seconds"] == 2
    assert per_source["long.mp4"]["frames_allocated"] == 10
    assert per_source["long.mp4"]["effective_interval_seconds"] == 2
    assert per_source["long.mp4"]["interval_honoured"] is False
    # Budget to spare: the interval is honoured exactly.
    selection = frames.select([short, long], 100, interval=1)
    with selection[3]:
        sampling = selection.sampling
    assert sampling["interval_honoured"] is True
    assert sampling["effective_interval_seconds"] == 1
    assert sampling["reason"] is None
    # No interval requested: nothing to honour, effective spacing still told.
    selection = frames.select([short, long], 22)
    with selection[3]:
        sampling = selection.sampling
    assert sampling["requested_interval_seconds"] is None
    assert sampling["interval_honoured"] is None
    assert sampling["effective_interval_seconds"] == 1
    assert sampling["reason"] is None
    # A video shorter than the interval gets its one frame: not a violation.
    selection = frames.select([short], 100, interval=30)
    with selection[3]:
        sampling = selection.sampling
    assert sampling["interval_honoured"] is True
    assert sampling["per_source"][0]["frames_allocated"] == 1


def test_report_and_manifest_carry_the_sampling_block(tmp_path):
    short = _video(tmp_path / "short.mp4", 2)
    long = _video(tmp_path / "long.mp4", 20)
    report = annotate([short, long], ["hand"], tmp_path / "out", fake,
                      max_frames=11, interval=1)
    assert report["sampling"]["interval_honoured"] is False
    assert report["sampling"]["requested_interval_seconds"] == 1
    assert report["sampling"]["effective_interval_seconds"] == 2
    assert any("not honoured" in line for line in report["limitations"])
    manifest = json.loads((tmp_path / "out" / "manifest.json").read_text())
    assert manifest["sampling"] == report["sampling"]
    on_disk = json.loads((tmp_path / "out" / "report.json").read_text())
    assert on_disk["sampling"] == report["sampling"]
