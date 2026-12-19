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
from .timings import measured, new_timings, unavailable

MAX_CONCEPTS = 10
# Local input sanity bound, not a billing or capacity rule: a local run has no
# wall clock and no one else's worker to occupy. The hosted API is stricter
# (LIMITS.frames = 2000 in api/src/index.ts) because Modal jobs run under a
# hard timeout with no retries (60 minutes in modal_service.py, 15 minutes in
# the modal_app.py experiment script, 20 minutes in discover_app.py), so a
# bigger job could not finish. The two numbers differ on purpose; do not unify
# them without changing that timeout.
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


def clean_object_specs(concepts):
    """[{class, prompt, prompt_source}] from names and/or {class, prompt}.

    The class is the identity the dataset carries; the prompt is the single
    expression the model is asked to find, defaulting to the class name.
    No reformulation happens here: choosing a prompt is the caller's job.
    """
    specs = []
    for entry in concepts:
        if isinstance(entry, dict):
            if set(entry) - {"class", "prompt"}:
                raise frames.InputError("concepts must be names or {class, prompt} objects")
            name, prompt = entry.get("class"), entry.get("prompt")
        else:
            name, prompt = entry, None
            if isinstance(name, str) and not name.strip():
                continue  # blank entries were filtered before {class, prompt} existed
        if not isinstance(name, str) or not name.strip():
            raise frames.InputError("concepts must be names or {class, prompt} objects")
        name = name.strip()
        if prompt is not None:
            if not isinstance(prompt, str) or not prompt.strip():
                raise frames.InputError("prompt must be a non-empty string")
            prompt = prompt.strip()
        specs.append({"class": name, "prompt": prompt or name,
                      "prompt_source": "explicit" if prompt and prompt != name else "class_name"})
    if not 0 < len(specs) <= MAX_CONCEPTS:
        raise frames.InputError(f"give between 1 and {MAX_CONCEPTS} concepts")
    classes = [spec["class"] for spec in specs]
    if len(set(classes)) != len(classes) or any(len(c) > 100 or not c.isprintable() for c in classes):
        raise frames.InputError("concepts must be distinct, printable and at most 100 characters")
    prompts = [spec["prompt"] for spec in specs]
    if len(set(prompts)) != len(prompts):
        raise frames.InputError("effective prompts must be distinct: two classes cannot ask the model for the same thing")
    if any(len(spec["prompt"]) > 200 or not spec["prompt"].isprintable() for spec in specs):
        raise frames.InputError("prompts must be printable and at most 200 characters")
    return specs


def clean_concepts(concepts):
    return [spec["class"] for spec in clean_object_specs(concepts)]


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


def _wrap_legend_text(draw, text, max_width):
    """Wrap a legend name to lines that fit max_width, measured, not guessed.

    Concept names run to 100 characters; in four fixed columns an unwrapped
    long name invaded the neighbouring entry or left the sheet entirely.
    Words wrap whole; a single word wider than the column is hard-broken.
    """
    def width(line):
        box = draw.textbbox((0, 0), line)
        return box[2] - box[0]

    lines, line = [], ""
    for word in text.split():
        while width(word) > max_width:  # one word wider than the column
            cut = max(1, int(len(word) * max_width / width(word)))
            while cut > 1 and width(word[:cut]) > max_width:
                cut -= 1
            if line:
                lines.append(line)
                line = ""
            lines.append(word[:cut])
            word = word[cut:]
        candidate = f"{line} {word}".strip()
        if line and width(candidate) > max_width:
            lines.append(line)
            line = word
        else:
            line = candidate
    if line:
        lines.append(line)
    return lines or [""]



def _preview_label(source, timestamp):
    """Panel caption: where this frame came from. A still image has no
    timestamp, so it is just its name."""
    if timestamp is None:
        return str(source)
    return f"{source} @ {timestamp:.1f}s"


def _preview(output, records, concepts, fmt='coco', count=6, labels=None):
    """Contact sheet of evenly spaced frames with exported annotations
    drawn on: representative, not best-of, so quality problems show.
    Reuses detections already computed; no extra inference.

    Layout follows the thumbs instead of forcing them into fixed slots:
    each row is as tall as its tallest thumb (plus a caption strip under
    every thumb naming its source and timestamp), rows are only as wide
    as the panels in them, and a shorter row is centred. A fixed
    480x300 slot left the uncovered remainder as a dark band that merged
    across the row and read as a black panel (measured 2026-12-15:
    101 of 300 px per row on a 2558x1062 source); background now appears
    only as the thin grid gap, the caption strips, and the genuine
    aspect difference inside a mixed row. `labels` is parallel to
    `records`, (source, timestamp) per record; without it the exported
    file name captions the panel."""
    import colorsys

    import numpy as np
    from PIL import Image, ImageDraw

    if not records:
        return None
    picks = sorted({round(i * (len(records) - 1) / max(1, min(count, len(records)) - 1))
                    for i in range(min(count, len(records)))}) if len(records) > 1 else [0]
    thumb_w, thumb_h = 480, 300
    palette = [tuple(int(c * 255) for c in colorsys.hsv_to_rgb(i / max(1, len(concepts)), 0.75, 0.95))
               for i in range(len(concepts))]
    panels = []
    for index in picks:
        path, width, height, detections = records[index]
        with Image.open(output / path) as opened:
            frame = opened.convert("RGB")
        scale = min(thumb_w / width, thumb_h / height)
        frame = frame.resize((max(1, round(width * scale)), max(1, round(height * scale))))
        # Draw only what was exported: COCO keeps the full mask, YOLO-seg
        # keeps the exact seam-merged polygon written to the label file
        # (dropped detections vanish), YOLO detection exports boxes only.
        from . import export as _export

        visible = []
        for d in detections:
            if fmt == "yolo-seg":
                # The serialised polygon itself, cached by the
                # sanitizer; recompute only for records built
                # outside the pipeline.
                points = d.get("_polygon_points")
                if points is None:
                    points, _conversion = _export.polygon(
                        d["mask"], accounting=False)
                if points is None:
                    continue
                visible.append((d, points))
            else:
                visible.append((d, None))
        overlay = np.asarray(frame).astype(np.float32)
        for d, points in visible:
            if fmt == "yolo":
                continue
            if points is not None:
                mask_img = Image.new("L", (width, height), 0)
                ImageDraw.Draw(mask_img).polygon(
                    [(points[i], points[i + 1]) for i in range(0, len(points), 2)], fill=255)
                mask = np.asarray(mask_img) > 127
            else:
                mask = d.get("mask")
                if mask is None:
                    continue
            small = np.asarray(Image.fromarray((mask > 0).astype(np.uint8) * 255)
                               .resize(frame.size)) > 127
            color = np.array(palette[d["class_id"] % len(palette)], dtype=np.float32)
            overlay[small] = overlay[small] * 0.82 + color * 0.18
        frame = Image.fromarray(overlay.astype(np.uint8))
        draw = ImageDraw.Draw(frame)
        for d, points in visible:
            if points is not None:  # YOLO-seg exports the polygon, not the model box
                xs, ys = points[0::2], points[1::2]
                box = [min(xs), min(ys), max(xs), max(ys)]
            else:
                box = d["box"]
            x0, y0, x1, y1 = [v * scale for v in box]
            color = palette[d["class_id"] % len(palette)]
            draw.rectangle([x0, y0, x1, y1], outline=color, width=1)
        source, timestamp = labels[index] if labels else (path.rsplit("/", 1)[-1], None)
        panels.append((frame, _preview_label(source, timestamp)))
    # Exact grid for the picks: no empty slot. Four panels go 2x2 rather
    # than 3+1, five go 3+2 with the short row centred below.
    cols = 2 if len(panels) == 4 else min(3, len(panels))
    gap, caption_h, min_panel_w = 4, 18, 160
    # A panel is its thumb plus the caption strip under it. The minimum
    # width only bites on extreme portrait thumbs, whose caption would
    # otherwise have nowhere to sit; the thumb centres in the panel.
    panel_w = [max(frame.width, min_panel_w) for frame, _ in panels]
    panel_h = [frame.height + caption_h for frame, _ in panels]
    rows = [range(start, min(start + cols, len(panels))) for start in range(0, len(panels), cols)]
    row_w = [sum(panel_w[i] for i in row) + gap * (len(row) - 1) for row in rows]
    row_h = [max(panel_h[i] for i in row) for row in rows]
    sheet = Image.new("RGB", (max(row_w), sum(row_h) + gap * (len(rows) - 1)), (24, 24, 24))
    draw = ImageDraw.Draw(sheet)
    y = 0
    for row, width, height in zip(rows, row_w, row_h, strict=True):
        x = (sheet.width - width) // 2
        for i in row:
            frame, caption = panels[i]
            # Centre the whole panel (thumb + caption) in the row, so a
            # shorter thumb in a mixed-aspect row floats mid-row instead
            # of leaving one merged band under the row.
            top = y + (height - panel_h[i]) // 2
            left = x + (panel_w[i] - frame.width) // 2
            sheet.paste(frame, (left, top))
            # A hairline edge: a genuinely black frame stays black, but
            # its boundary against the sheet background is visible.
            draw.rectangle([left, top, left + frame.width - 1, top + frame.height - 1],
                           outline=(90, 90, 90))
            text = caption
            while text and draw.textbbox((0, 0), text)[2] > panel_w[i] - 8:
                text = text[:-4].rstrip() + "..." if len(text) > 4 else ""
            draw.text((x + 4, top + frame.height + 4), text, fill=(230, 230, 230))
            x += panel_w[i] + gap
        y += height + gap
    # External legend instead of per-box labels: with many classes the
    # repeated names made the sheet unreadable (measured 2026-12-15).
    # Up to four columns, fewer when the sheet is narrow (a single
    # portrait panel), names wrapped to the column width and rows as
    # tall as their tallest entry, so a long name stays in its column.
    legend_cols = max(1, min(4, len(concepts), sheet.width // 240))
    col_w = sheet.width // legend_cols
    wrapped = [_wrap_legend_text(draw, name, col_w - 32) for name in concepts]
    line_h = 14
    row_heights = [max(len(lines) for lines in wrapped[i:i + legend_cols]) * line_h + 4
                   for i in range(0, len(wrapped), legend_cols)]
    legend_h = 6 + sum(row_heights) + 2
    full = Image.new("RGB", (sheet.width, sheet.height + legend_h), (24, 24, 24))
    full.paste(sheet, (0, 0))
    draw = ImageDraw.Draw(full)
    row_y = sheet.height + 6
    for row, row_h in enumerate(row_heights):
        for col in range(legend_cols):
            i = row * legend_cols + col
            if i >= len(concepts):
                break
            x = 8 + col * col_w
            draw.rectangle([x, row_y + 2, x + 12, row_y + 12],
                           fill=palette[i % len(palette)])
            for j, line in enumerate(wrapped[i]):
                draw.text((x + 16, row_y + j * line_h), line, fill=(230, 230, 230))
        row_y += row_h
    full.save(output / "preview.jpg", quality=85)
    return "preview.jpg"


def _split_state(entries):
    """Structured unsplit state for manifest/report: one delivered set, no
    train/val split. Counts cover delivered images only (entries), in
    first-seen source order, and sum to the delivered image count."""
    counts = {}
    for entry in entries:
        index = entry["source_index"]
        if index not in counts:
            counts[index] = {"source_index": index, "source": entry["source"], "images": 0}
        counts[index]["images"] += 1
    return {
        "status": "unsplit",
        "evaluation_ready": False,
        "recommended_strategy": "group_by_source",
        "group_key": "source_index",
        "source_count": len(counts),
        "sources": list(counts.values()),
    }


def annotate(inputs, concepts, output, predict, fmt="coco", max_frames=500, interval=None, dedup=None, selection=None,
             prefetch=None, on_progress=None, first_inference_expected=None, on_first_inference=None):
    """predict(image, concepts) -> detections. Returns the report.

    on_progress(stage, processed, total, failed), when given, is told how far the job
    is: "extracting" (total still unknown), "labeling" after each frame, "exporting".
    It only observes; it must not raise or block.

    Frames are decoded and prepared on worker threads while the previous frame runs
    through `predict`, so video extraction and JPEG decoding overlap inference instead
    of taking turns. Outputs are identical to annotating one frame at a time: same
    frames, same decoded pixels, same order, same error reporting. The model's own
    resize stays on the model's device (see ModelInput).
    Predictors that declare `prepared_input = True` receive a `ModelInput`.

    The report carries `timings` (see spyglass_engine.timings): frame
    extraction, annotation (every predict call, failed attempts included)
    and the final export phase are measured here. first_inference_seconds
    is the whole first predict call — ordinary work included, a subset of
    annotation — unless first_inference_expected is False (an earlier job
    already inferred in this container), when it is null with reason
    warm_container instead of a misleading ordinary call. It does not
    isolate warmup overhead, so warmup_seconds stays null with reason
    not_isolated_from_first_call. on_first_inference, when given, is
    called as the first predict call starts. Export is the final phase:
    annotations/data.yaml, split state and manifest construction and
    write; per-frame writes (overlapped with inference), preview and the
    report.json write are excluded and measured or declared elsewhere.
    """
    from . import export  # lazy: export needs cv2/pycocotools, discovery does not

    started = time.monotonic()
    specs = clean_object_specs(concepts)
    concepts = [spec["class"] for spec in specs]
    prompts = [spec["prompt"] for spec in specs]
    if fmt not in export.FORMATS:
        raise frames.InputError(f"format must be one of {', '.join(export.FORMATS)}")
    if not 0 < max_frames <= MAX_FRAMES:
        raise frames.InputError(f"max_frames must be between 1 and {MAX_FRAMES}")
    if interval is not None and interval <= 0:
        raise frames.InputError("interval must be positive")
    output = Path(output)
    if output.exists() and any(output.iterdir()):
        raise frames.InputError(f"output directory is not empty: {output}")
    # Fail before extracting frames or entering the per-frame try/except so an
    # over-length prompt never burns video decode or image-encoding work and
    # surfaces cleanly as InputError rather than failing every frame.
    validate_prompts = getattr(predict, "validate_prompts", None)
    if validate_prompts is not None:
        validate_prompts(prompts)

    # Callers that need to inspect/transform selected frames (e.g. remote inference) can pass
    # the same selection through, avoiding a second video probe and decode pass.
    notify = on_progress or (lambda *_: None)
    timings = new_timings()
    unavailable(timings, "caption_seconds", "not_applicable")
    unavailable(timings, "first_caption_batch_seconds", "not_applicable")
    unavailable(timings, "verification_seconds", "not_applicable")
    notify("extracting", 0, None, 0)
    if selection is None:
        select_started = time.monotonic()
        selection = frames.select(inputs, max_frames, interval, dedup)
        measured(timings, "frame_extraction_seconds", time.monotonic() - select_started)
    else:
        # The caller selected before calling: that time is real but was not
        # measured here, so it stays null rather than being guessed.
        unavailable(timings, "frame_extraction_seconds", "selection_provided_by_caller")
    selected, failures, duplicates, workdir = selection
    # Requested vs effective interval, from the allocator itself: the user
    # must not discover a widened spacing only after downloading. Absent
    # only when a caller hand-built a plain-tuple selection.
    sampling = getattr(selection, "sampling", None)
    sampling_field = {"sampling": sampling} if sampling else {}
    with workdir:
        if not selected:
            raise frames.InputError(f"no usable input: {failures}")
        (output / "images").mkdir(parents=True, exist_ok=True)
        if fmt != "coco":
            (output / "labels").mkdir(exist_ok=True)
        records, entries, empty = [], [], []
        # Executed coverage per delivered image (see coverage.py): the
        # classes whose inference actually ran there, recorded as each
        # frame is delivered. A failed frame delivers no image and
        # declares nothing.
        executed_by_image = {}
        class_by_prompt = {spec["prompt"]: spec["class"] for spec in specs}
        polygon_conversion = export.empty_polygon_conversion() if fmt == "yolo-seg" else None
        from .sanitize import Sanitizer

        sanitizer = Sanitizer(concepts)
        sanitize_seconds = 0.0
        total, frames_failed = len(selected), 0
        notify("labeling", 0, total, 0)
        counts = dict.fromkeys(concepts, 0)
        inference_seconds = 0.0
        first_predict_seconds = None
        prepared_input = bool(getattr(predict, "prepared_input", False))
        depth = prefetch if prefetch is not None else prefetch_depth()
        frames_in_order = (_prefetch(selected, depth, prepared_input) if depth > 1
                           else _sequential(selected, prepared_input))
        for number, ((_path, source, source_index, timestamp), slot) in enumerate(zip(selected, frames_in_order, strict=True)):
            name = f"{number:06d}"
            _, value, decoding_error = slot
            try:
                if decoding_error is not None:
                    raise decoding_error
                image, model_input = value
                before = time.monotonic()
                if first_predict_seconds is None and on_first_inference is not None:
                    on_first_inference()
                try:
                    detections = predict(model_input if prepared_input else image, prompts)
                finally:
                    # Failed attempts consumed the same GPU time; annotation
                    # time that hid them would understate the bottleneck.
                    predict_seconds = time.monotonic() - before
                    inference_seconds += predict_seconds
                    if first_predict_seconds is None:
                        first_predict_seconds = predict_seconds
                # Coverage is what executed, not what was requested. A
                # predictor that ran only part of the prompts on this
                # frame declares them in last_executed_prompts (updated
                # on every call); without a declaration, a returned
                # call executed every prompt it was given. A malformed
                # declaration fails the frame like any predictor error:
                # guessing coverage is how false negatives ship.
                declared = getattr(predict, "last_executed_prompts", None)
                if declared is None:
                    executed_classes = list(concepts)
                elif isinstance(declared, (list, tuple)) and all(
                        prompt in class_by_prompt for prompt in declared):
                    executed_classes = [class_by_prompt[prompt]
                                        for prompt in declared]
                else:
                    raise ValueError(
                        f"last_executed_prompts {declared!r} is not a "
                        f"subset of the requested prompts")
            except Exception as error:  # one bad frame must not silently sink or pass the whole job
                failures.append({"source": source, "timestamp": timestamp, "error": f"{type(error).__name__}: {error}"})
                frames_failed += 1
                notify("labeling", number + 1, total, frames_failed)
                continue
            width, height = image.size
            # Deterministic sanitization before anything is written: a
            # structurally invalid annotation is dropped and recorded,
            # never repaired and never allowed to sink the whole job.
            # Everything downstream (export, manifest, report, preview)
            # describes only the survivors. Artifact corruption remains
            # the strict validator's blocking job at the end.
            sanitize_started = time.monotonic()
            detections, dropped_here = sanitizer.sanitize(
                detections, f"images/{name}.jpg", width, height, fmt,
                # Full accounting here, once: survivors carry the
                # judged polygon+accounting into yolo_lines, and
                # invalid_polygon drops carry theirs into the block
                # below, so no magnitude is computed twice or lost.
                polygon_fn=export.polygon if fmt == "yolo-seg" else None)
            sanitize_seconds += time.monotonic() - sanitize_started
            if polygon_conversion is not None:
                for conversion in sanitizer.polygon_drops:
                    export.accumulate_polygon_conversion(
                        polygon_conversion, conversion, written=False)
                sanitizer.polygon_drops.clear()
            image.save(output / "images" / f"{name}.jpg", quality=95)
            if fmt != "coco":
                # From here on only what has a label line: manifest, report and preview must agree with it.
                lines, detections, conversion = export.yolo_lines(detections, width, height, fmt == "yolo-seg")
                if conversion is not None:
                    export.merge_polygon_conversion(polygon_conversion, conversion)
                (output / "labels" / f"{name}.txt").write_text("".join(line + "\n" for line in lines))
            records.append((f"images/{name}.jpg", width, height, detections))
            entry = {"image": f"images/{name}.jpg", "source": source, "source_index": source_index,
                     "timestamp": timestamp, "width": width, "height": height,
                     "objects": [{"class_id": d["class_id"], "score": d["score"],
                                  "box_xyxy": d["box"],
                                  **export.mask_telemetry(d, width, height, fmt)}
                                 for d in detections]}
            if dropped_here:
                entry["dropped_detections"] = dropped_here
                # Any drop, partial or total: the survivors may not be
                # the whole picture, and an emptied image is never a
                # trusted negative.
                entry["potentially_incomplete"] = True
            entries.append(entry)
            executed_by_image[entry["image"]] = executed_classes
            if not detections:
                empty.append(f"images/{name}.jpg")
            for d in detections:
                counts[concepts[d["class_id"]]] += 1
            notify("labeling", number + 1, total, frames_failed)

        notify("exporting", total, total, frames_failed)
    export_started = time.monotonic()

    if not records:
        raise RuntimeError(f"every frame failed: {failures}")
    if fmt == "coco":
        export.write_json(output / "annotations.json", export.coco(concepts, records))
    else:
        # A single set: splitting near-identical video frames would leak between train and test.
        names = "".join(f"  {i}: {export.json.dumps(c)}\n" for i, c in enumerate(concepts))
        (output / "data.yaml").write_text(
            "# Spyglass delivery: UNSPLIT. train and val point at the same images.\n"
            "# Validation metrics from this file are not meaningful until you split\n"
            "# by source (see manifest.json: split.recommended_strategy).\n"
            "train: images\n"
            "val: images\n"
            "spyglass:\n"
            "  split_status: unsplit\n"
            "  evaluation_ready: false\n"
            f"names:\n{names}")

    info = getattr(predict, "info", {})
    # Additive observability: which grounding path this job actually took
    # (serial vs batched, chunk layout), as resolved by the predictor.
    # Absent for predictors that do not declare it; consumers must treat
    # the field as optional.
    strategy = getattr(predict, "last_concept_strategy", None)
    strategy_field = {"concept_batching": strategy} if strategy else {}
    split_state = _split_state(entries)
    # Recorded only when a caller actually separated class from prompt, so
    # a plain-names job delivers byte-identical manifest/report to before.
    detection = ({"detection": {
        "classes": specs,
        "model": info,
        "score_threshold": info.get("score_threshold"),
        "consolidation": "single_prompt_per_class",
    }} if any(spec["prompt_source"] == "explicit" for spec in specs) else {})
    sanitization = sanitizer.report_block(sanitize_seconds)
    # Declared coverage, identical in manifest and report: which classes
    # were actually searched on the delivered images, with which prompt,
    # and where negative supervision is unknown (see coverage.py). A
    # class outside searched_classes was not investigated in this batch;
    # its absence is unknown, never a negative.
    from .coverage import build_class_coverage

    class_coverage = build_class_coverage(
        specs, executed_by_image,
        [entry["image"] for entry in entries], sanitization)
    export.write_json(output / "manifest.json", {
        "classes": concepts, "format": fmt, "model": info, **strategy_field, **detection,
        "class_coverage": class_coverage,
        "sanitization": sanitization,
        **({"polygon_conversion": polygon_conversion} if polygon_conversion is not None else {}),
        "split": split_state,
        "settings": {"max_frames": max_frames, "interval": interval, "dedup_threshold": dedup},
        **sampling_field,
        "annotation_origin": "model, not human reviewed", "images": entries})
    # Final export phase only, manifest included: annotations file /
    # data.yaml, split state, manifest construction and write. Per-frame
    # image and label writes happen inside the labeling loop, overlapped
    # with inference; preview is measured separately below and the
    # report.json write follows it — neither is folded into export_seconds.
    measured(timings, "export_seconds", time.monotonic() - export_started)
    measured(timings, "annotation_seconds", inference_seconds)
    if first_inference_expected is False:
        unavailable(timings, "first_inference_seconds", "warm_container")
    elif first_predict_seconds is None:
        unavailable(timings, "first_inference_seconds", "no_inference_attempted")
    else:
        measured(timings, "first_inference_seconds", first_predict_seconds)
    # Produced split by source type: the API prices video frames and still
    # images at different rates, so settlement needs both counts.
    video_exts = (".mp4", ".mov", ".mkv", ".webm", ".avi")
    produced_video = sum(1 for e in entries if e["source"].lower().endswith(video_exts))
    report = {
        "timings": timings,
        **strategy_field,
        **sampling_field,
        **detection,
        "split": split_state,
        "produced": {"video_frames": produced_video, "images": len(records) - produced_video},
        "images": len(records), "objects": sum(counts.values()), "objects_per_class": counts,
        "images_without_detections": empty,
        "class_coverage": class_coverage,
        "sanitization": sanitization,
        **({"polygon_conversion": polygon_conversion} if polygon_conversion is not None else {}),
        "images_potentially_incomplete": sanitization["images_potentially_incomplete"],
        "images_emptied_by_sanitization": sanitization["images_emptied_by_sanitization"],
        "classes_without_annotations": [c for c, n in counts.items() if n == 0],
        "failures": failures, "near_duplicates_removed": duplicates,
        "seconds_total": round(time.monotonic() - started, 2), "seconds_inference": round(inference_seconds, 2),
        "device": info.get("device"),
        "limitations": [
            "Annotations come from a model and were not reviewed by a person.",
            "No detection does not prove an object is absent.",
            "Each frame is annotated on its own; objects are not tracked across frames.",
            ("Dataset is unsplit; split by source before evaluating." if fmt == "coco" else
             "data.yaml uses the same images for train and val; split by source before evaluating."),
        ] + ([f"Requested interval {sampling['requested_interval_seconds']}s was not honoured: "
              f"effective spacing {sampling['effective_interval_seconds']}s ({sampling['reason']})."]
             if sampling and sampling["interval_honoured"] is False else [])
        + ([f"YOLO-seg polygon conversion is lossy: "
            f"{polygon_conversion['merged_instances']} instances joined from disconnected parts, "
            f"{polygon_conversion['added_pixels']} pixels added, "
            f"{polygon_conversion['removed_pixels']} pixels removed, "
            f"{polygon_conversion['hole_pixels_filled']} hole pixels filled, "
            f"{polygon_conversion['unrepresentable_components']} unrepresentable components dropped; "
            "see polygon_conversion in this report. COCO RLE keeps the exact mask."]
           if polygon_conversion is not None and polygon_conversion["lossy_instances"] else [])
        + ([f"{sanitization['boxes_clipped_to_image']} boxes extended past the image edge "
            "and were clipped to the visible part; masks and areas are unchanged. "
            "See sanitization.boxes_clipped_to_image in this report."]
           if sanitization["boxes_clipped_to_image"] else [])
        + ([f"{sanitization['dropped_total']} structurally invalid annotations were dropped "
            "before export; see sanitization in this report."] if sanitization["dropped_total"] else [])
        + ([f"{len(sanitization['images_potentially_incomplete'])} images lost detections to "
            "sanitization and are potentially incomplete"
            + (f"; {len(sanitization['images_emptied_by_sanitization'])} of them lost every "
               "detection and are not trusted negatives"
               if sanitization["images_emptied_by_sanitization"] else "")
            + ". Conventional COCO/YOLO training tools do not read manifest.json, so this "
              "flag informs the consuming agent; it does not by itself stop training on "
              "incomplete annotations."]
           if sanitization["images_potentially_incomplete"] else [])
        + ([f"Negative supervision is unknown for "
            f"{len(class_coverage['exceptions'])} image(s) in class_coverage.exceptions "
            "(a searched class was not executed there, or a potentially valid instance "
            "was dropped); positive annotations on those images remain valid. Classes "
            "outside class_coverage.searched_classes were not investigated in this "
            "batch: their absence is unknown, not a negative. Conventional COCO/YOLO "
            "training tools do not read manifest.json, so masking unknown negatives "
            "when merging batches is the consuming agent's job."]
           if class_coverage["exceptions"] else []),
    }
    preview_started = time.monotonic()
    # The preview is visual evidence, not the dataset: a failure here must
    # never discard annotations, manifest and report that already exist.
    # Deliver with preview: null and a structured, truncated error instead.
    try:
        preview = _preview(output, records, concepts, fmt,
                           labels=[(entry["source"], entry["timestamp"]) for entry in entries])
    except Exception as error:
        preview = None
        report["preview_error"] = {"type": type(error).__name__,
                                   "message": str(error)[:500]}
        # A half-written sheet must not ride along as if it were delivered.
        try:
            (output / "preview.jpg").unlink(missing_ok=True)
        except OSError:
            pass
    report["preview"] = preview
    report["preview_seconds"] = round(time.monotonic() - preview_started, 3)
    timings["preview_seconds"] = report["preview_seconds"]
    try:
        report["preview_bytes"] = (output / preview).stat().st_size if preview else 0
    except OSError:
        report["preview_bytes"] = 0
    export.write_json(output / "report.json", report)
    # Structural self-validation of the written dataset, read back from
    # disk, before anything is delivered: a corrupt artifact must fail the
    # job here (the runner uploads only after annotate returns, and a
    # failed job is not charged) instead of reaching the customer. The
    # block lands in report.json either way, so a local run can inspect
    # exactly what was rejected. Statistical warnings never block.
    from .validate import DatasetValidationError, validate_dataset

    validation = validate_dataset(output)
    report["validation"] = validation
    report["seconds_total"] = round(report["seconds_total"] + validation["duration_seconds"], 2)
    export.write_json(output / "report.json", report)
    if validation["status"] != "passed":
        raise DatasetValidationError(validation)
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
