"""Input -> validation -> frame selection -> model -> export."""

import os
import queue
import threading
import time
from collections import deque
from pathlib import Path
from typing import NamedTuple

from PIL import Image, ImageOps

from . import frames

MAX_CONCEPTS = 10
MAX_FRAMES = 5000
DEFAULT_PREFETCH = 32
DEFAULT_PREFETCH_BYTES = 512 * 1024 * 1024
MODEL_SIZE = 1008  # Sam3Processor's resolution


class ModelInput(NamedTuple):
    """One decoded frame, ready for the predictor to transform on its own device.

    `image` is the upright RGB PIL image at original size; `width`/`height` are its
    size (the coordinates annotations use). The resize deliberately does NOT happen
    here: torchvision's CPU uint8 resize rounds differently from the CUDA kernel the
    official processor uses (integer round-half-up on AVX2/AVX-512 vs round-half-even
    in float on CUDA), so resizing on a decode thread would feed the backbone
    different pixels. Decode, EXIF and RGB conversion still overlap inference; the
    predictor moves the tensor to its device and applies the processor's transform
    there, exactly as Sam3Processor.set_image does.
    """

    image: object
    width: int
    height: int


def clean_concepts(concepts):
    cleaned = [c.strip() for c in concepts if c.strip()]
    if not 0 < len(cleaned) <= MAX_CONCEPTS:
        raise frames.InputError(f"give between 1 and {MAX_CONCEPTS} concepts")
    if len(set(cleaned)) != len(cleaned) or any(len(c) > 100 or not c.isprintable() for c in cleaned):
        raise frames.InputError("concepts must be distinct, printable and at most 100 characters")
    return cleaned


def prefetch_depth():
    """Frames decoded ahead of the model, so the GPU never waits on ffmpeg, disk or JPEG.

    An explicit SPYGLASS_PREFETCH wins, then the CPU count (ffmpeg uses every core while
    it extracts), capped at DEFAULT_PREFETCH. 0 or 1 turns pipelining off. Depth alone
    does not bound memory — a queued frame is a full-size decoded original — so the
    queue is also bounded by bytes (see prefetch_bytes).
    """
    raw = os.environ.get("SPYGLASS_PREFETCH", "").strip()
    if raw:
        try:
            return max(0, int(raw))
        except ValueError:
            pass
    return min(DEFAULT_PREFETCH, os.cpu_count() or 1)


def prefetch_bytes():
    """Byte budget for frames decoded or being decoded ahead of the model.

    SPYGLASS_PREFETCH_BYTES overrides. A frame larger than the whole budget still
    goes through, alone: the budget bounds how much is held *ahead*, it must not
    refuse a frame the sequential loop would have processed.
    """
    raw = os.environ.get("SPYGLASS_PREFETCH_BYTES", "").strip()
    if raw:
        try:
            return max(1, int(raw))
        except ValueError:
            pass
    return DEFAULT_PREFETCH_BYTES


def _frame_bytes(path):
    """Decoded size estimate from the header, before paying for the decode.

    Pillow's RGB buffer is 4 bytes per pixel; the model input shares the same PIL
    image, so there is no second copy to count. An unreadable header reserves a
    nominal amount — the decode will fail at its own position anyway.
    """
    try:
        with Image.open(path) as opened:
            width, height = opened.size
        return max(1, width) * max(1, height) * 4
    except Exception:
        return 64 * 1024 * 1024


def _prepared(path, with_model_input):
    """(original RGB image, ModelInput or None) for one selected frame."""
    with Image.open(path) as opened:
        # Upright, as the camera meant it. Coordinates refer to the pixels exactly as saved later.
        image = ImageOps.exif_transpose(opened).convert("RGB")
    if not with_model_input:
        return image, None
    return image, ModelInput(image, *image.size)


def _prefetch(selected, depth, with_model_input, byte_budget=None):
    """Decode frames ahead of the inference loop, in order, on a few threads.

    Yields one slot per selected frame: [ready event, value, error], in the same order
    as `selected`, so a failed frame is reported exactly where the sequential loop
    would report it. Bounded twice: at most `depth` unconsumed slots, and at most
    `byte_budget` of decoded originals held or in preparation (reserved from the
    header estimate before decoding starts, released once the consumer moves past
    the slot). 32 frames of 8192x8192 would otherwise pin 8 GiB. A single frame
    bigger than the budget is still admitted, alone.
    """
    if byte_budget is None:
        byte_budget = prefetch_bytes()
    slots = deque()
    done = object()
    work = queue.Queue()

    def produce():
        while True:
            job = work.get()
            if job is done:
                return
            path, slot = job
            try:
                slot[1] = _prepared(path, with_model_input)
            except BaseException as error:  # reported at the frame's own position, like a sequential read
                slot[2] = error
            slot[0].set()

    threads = [threading.Thread(target=produce, name=f"spyglass-decode-{i}", daemon=True)
               for i in range(max(1, min(depth, 4)))]
    for thread in threads:
        thread.start()
    try:
        next_to_start, next_to_yield, held_bytes = 0, 0, 0
        sizes = {}
        while next_to_yield < len(selected):
            while next_to_start < len(selected) and next_to_start - next_to_yield < depth:
                size = _frame_bytes(selected[next_to_start][0])
                if held_bytes and held_bytes + size > byte_budget:
                    break  # wait for the consumer to release a slot first
                slot = [threading.Event(), None, None]
                sizes[next_to_start] = size
                held_bytes += size
                work.put((selected[next_to_start][0], slot))
                slots.append(slot)
                next_to_start += 1
            slot = slots.popleft()
            slot[0].wait()
            yield slot
            held_bytes -= sizes.pop(next_to_yield)
            next_to_yield += 1
    finally:
        for _ in threads:
            work.put(done)


def annotate(inputs, concepts, output, predict, fmt="coco", max_frames=500, interval=None, dedup=None, selection=None,
             prefetch=None):
    """predict(image, concepts) -> detections. Returns the report.

    Frames are decoded and prepared on worker threads while the previous frame runs
    through `predict`, so video extraction and JPEG decoding overlap inference instead
    of taking turns. Outputs are identical to annotating one frame at a time: same
    frames, same decoded pixels, same order, same error reporting. The model's own
    resize stays on the model's device (see ModelInput).
    Predictors that declare `prepared_input = True` receive a `ModelInput`.
    """
    from . import export  # lazy: export needs cv2/pycocotools, discovery does not

    started = time.monotonic()
    concepts = clean_concepts(concepts)
    if fmt not in export.FORMATS:
        raise frames.InputError(f"format must be one of {', '.join(export.FORMATS)}")
    if not 0 < max_frames <= MAX_FRAMES:
        raise frames.InputError(f"max_frames must be between 1 and {MAX_FRAMES}")
    if interval is not None and interval <= 0:
        raise frames.InputError("interval must be positive")
    output = Path(output)
    if output.exists() and any(output.iterdir()):
        raise frames.InputError(f"output directory is not empty: {output}")

    # Callers that need to inspect/transform selected frames (e.g. remote inference) can pass
    # the same selection through, avoiding a second video probe and decode pass.
    selected, failures, duplicates, workdir = selection or frames.select(inputs, max_frames, interval, dedup)
    with workdir:
        if not selected:
            raise frames.InputError(f"no usable input: {failures}")
        (output / "images").mkdir(parents=True, exist_ok=True)
        if fmt != "coco":
            (output / "labels").mkdir(exist_ok=True)
        records, entries, empty, lossy = [], [], [], 0
        counts = dict.fromkeys(concepts, 0)
        inference_seconds = 0.0
        prepared_input = bool(getattr(predict, "prepared_input", False))
        depth = prefetch if prefetch is not None else prefetch_depth()
        frames_in_order = (_prefetch(selected, depth, prepared_input) if depth > 1
                           else _sequential(selected, prepared_input))
        for number, ((path, source, source_index, timestamp), slot) in enumerate(zip(selected, frames_in_order)):
            name = f"{number:06d}"
            _, value, decoding_error = slot
            try:
                if decoding_error is not None:
                    raise decoding_error
                image, model_input = value
                before = time.monotonic()
                detections = predict(model_input if prepared_input else image, concepts)
                inference_seconds += time.monotonic() - before
            except Exception as error:  # one bad frame must not silently sink or pass the whole job
                failures.append({"source": source, "timestamp": timestamp, "error": f"{type(error).__name__}: {error}"})
                continue
            image.save(output / "images" / f"{name}.jpg", quality=95)
            width, height = image.size
            if fmt != "coco":
                lines, dropped = export.yolo_lines(detections, width, height, fmt == "yolo-seg")
                lossy += dropped
                (output / "labels" / f"{name}.txt").write_text("".join(line + "\n" for line in lines))
            records.append((f"images/{name}.jpg", width, height, detections))
            entries.append({"image": f"images/{name}.jpg", "source": source, "source_index": source_index,
                            "timestamp": timestamp, "width": width, "height": height,
                            "objects": [{"class_id": d["class_id"], "score": d["score"], "box_xyxy": d["box"]}
                                        for d in detections]})
            if not detections:
                empty.append(f"images/{name}.jpg")
            for d in detections:
                counts[concepts[d["class_id"]]] += 1

    if not records:
        raise RuntimeError(f"every frame failed: {failures}")
    if fmt == "coco":
        export.write_json(output / "annotations.json", export.coco(concepts, records))
    else:
        # A single set: splitting near-identical video frames would leak between train and test.
        names = "".join(f"  {i}: {export.json.dumps(c)}\n" for i, c in enumerate(concepts))
        (output / "data.yaml").write_text(f"train: images\nval: images\nnames:\n{names}")

    info = getattr(predict, "info", {})
    export.write_json(output / "manifest.json", {
        "classes": concepts, "format": fmt, "model": info,
        "settings": {"max_frames": max_frames, "interval": interval, "dedup_threshold": dedup},
        "annotation_origin": "model, not human reviewed", "images": entries})
    report = {
        "images": len(records), "objects": sum(counts.values()), "objects_per_class": counts,
        "images_without_detections": empty, "failures": failures, "near_duplicates_removed": duplicates,
        "seconds_total": round(time.monotonic() - started, 2), "seconds_inference": round(inference_seconds, 2),
        "device": info.get("device"),
        "limitations": [
            "Annotations come from a model and were not reviewed by a person.",
            "No detection does not prove an object is absent.",
            "Each frame is annotated on its own; objects are not tracked across frames.",
            "data.yaml uses the same images for train and val; split by source before evaluating.",
        ] + ([f"{lossy} instances lost parts or were skipped in polygon export."] if lossy else []),
    }
    export.write_json(output / "report.json", report)
    return report


def _sequential(selected, with_model_input):
    """The no-prefetch path: decode in the loop, exactly as before pipelining."""
    for path, *_ in selected:
        try:
            value = _prepared(path, with_model_input)
        except BaseException as error:  # same reporting as the prefetch path
            yield (None, None, error)
            continue
        yield (None, value, None)
