"""Concept discovery: SAMTok-v2 names what is in a frame.

The model writes a dense grounded caption with each object phrase wrapped
in ``<p>...</p>`` followed by mask tokens. We keep only the phrases: the
mask count is unreliable (measured 101 masks for 8 phrases on one COCO
image, 2026-12-13) and masks are SAM 3's job anyway. Phrases pass through
``SpanExtractor`` and ``concepts.aggregate_span_discoveries_with_evidence``
to become concept names and the evidence block.
"""

from __future__ import annotations

import os
import re
import time

PROMPT = (
    "Describe this image in detail. For each object you mention, output its "
    "segmentation mask inline, right after the phrase that refers to it."
)
MODEL_ID = "MSALabPKU/SAMTok-v2-2B"
TOKENIZER_ID = "MSALabPKU/SAMTok-v2-Tokenizer"
_PHRASE_RE = re.compile(r"<p>(.*?)</p>", re.DOTALL)

# Evidence preservation caps (phase 0). The raw SAMTok answer is kept
# whole up to a declared per-frame cap: measured 2026-12-15 on the 36
# specialized-benchmark images, raw answers ran 733-5,539 bytes (mean
# 1,718), and generation is capped at 512 tokens, so 8,192 chars keeps
# every observed answer intact with headroom; anything longer is cut
# and flagged (raw_caption_truncated + original length), never silent.
RAW_CAPTION_MAX_CHARS = 8192
# Whole evidence block budget. Worst declared case: 20 frames at the
# raw cap (160 KiB) plus parsed phrases/spans derived from them.
# Overflow degrades the evidence (raw bodies dropped first), declared
# in the block; it never fails the discovery delivery.
EVIDENCE_MAX_BYTES = 512 * 1024


def parse_phrases(answer: str) -> list[str]:
    """Object phrases from a dense grounded caption, in order."""
    phrases = []
    for raw in _PHRASE_RE.findall(answer):
        phrase = " ".join(re.sub(r"<[^>]*>", "", raw).split()).strip(" ,.")
        if phrase:
            phrases.append(phrase)
    return phrases


CAPTION_BATCH_SIZE = 8


def caption_batch_size(env=None) -> int:
    """Frames per captioning pass, from SPYGLASS_CAPTION_BATCH.

    Default (unset): 8. "0" is the rollback kill switch (1, the legacy
    bf16 sequential path); "1" also means 8; any other integer > 1
    sets the chunk size, capped at 8 to bound memory. An unparsable
    value falls back to the legacy path rather than guessing.
    Measured 2026-12-15 on a Kaggle T4, same 20 street frames: fp16
    batch 8 = 66.4 s vs fp16 batch 1 = 348.5 s (5.25x), concept
    equivalence vs fp16 batch 1 recall 0.965 / precision 0.962, and
    heterogeneous left-padding validated against batch 1
    (0.888 / 0.926; right padding reproduced the corruption, 0.449).
    The pre-declared fp16-vs-bf16 exact-phrase equivalence gate FAILED
    (recall 0.713 / precision 0.727 against 0.85) and stays failed on
    record; the product-level experiment that followed (full pipeline
    vs COCO ground truth: recall 0.725 vs 0.775, rare 0.65 vs 0.65)
    and the production smoke on the street video (364 s total vs
    940 s reference, 9/10 classes identical, charged US$0.083334)
    are what made this the default (Lucas, 2026-12-15).
    """
    raw = (os.environ if env is None else env).get(
        "SPYGLASS_CAPTION_BATCH", "").strip()
    if raw == "":
        return CAPTION_BATCH_SIZE
    if raw == "0":
        return 1
    if raw == "1":
        return CAPTION_BATCH_SIZE
    try:
        size = int(raw)
    except ValueError:
        return 1
    return min(size, CAPTION_BATCH_SIZE) if size > 1 else 1


def caption_dtype_name(capability, env=None) -> str:
    """Captioner dtype for a GPU compute capability (major, minor).

    T4 (sm75) has no bf16 tensor cores: PyTorch emulates bf16, measured
    25.10 s/frame vs fp16 17.80 s/frame batch 1 (2026-12-15). Ampere+
    (L4 sm89 included) runs bf16 natively, so bf16 stays there — fp16 is
    not forced where bf16 is native without evidence. Explicit override:
    SPYGLASS_CAPTION_DTYPE=fp16|bf16. The batch kill switch
    (SPYGLASS_CAPTION_BATCH=0) also restores bf16 unless the dtype is
    overridden explicitly only while batching is on; with the batch
    flag off the legacy bf16 path returns whole, override included.
    """
    env = os.environ if env is None else env
    if caption_batch_size(env) == 1:
        # Rollback is one flag: batch off restores the legacy bf16
        # sequential path whole, whatever else is in the environment.
        return "bfloat16"
    override = env.get("SPYGLASS_CAPTION_DTYPE", "").strip().lower()
    if override in ("fp16", "float16"):
        return "float16"
    if override in ("bf16", "bfloat16"):
        return "bfloat16"
    if not capability or tuple(capability) == (0, 0):
        return "bfloat16"  # no CUDA device: do not force fp16 on CPU
    return "float16" if tuple(capability) < (8, 0) else "bfloat16"


class Discoverer:
    """SAMTok-v2-2B loaded once; caption sampled frames in batches.

    Default path: bf16, one frame at a time, ~30 s/frame
    warm on a Modal T4 (2026-12-13). Batched path: 8 frames per pass,
    fp16 on pre-Ampere GPUs (T4), bf16 where native; 3.32 s/frame
    measured on a Kaggle T4 over 20 frames (2026-12-15), VRAM peak
    3.90 GB vs 3.09 GB sequential fp16. Discovery runs on sampled
    frames only, never on every labeled frame.
    """

    def __init__(self) -> None:
        import torch
        from transformers import AutoModelForImageTextToText, AutoProcessor

        self._torch = torch
        self.batch_size = caption_batch_size()
        capability = (torch.cuda.get_device_capability()
                      if torch.cuda.is_available() else (0, 0))
        self.dtype_name = caption_dtype_name(capability)
        self.model = AutoModelForImageTextToText.from_pretrained(
            MODEL_ID, dtype=getattr(torch, self.dtype_name),
            device_map="auto").eval()
        self.processor = AutoProcessor.from_pretrained(MODEL_ID)
        # Decoder-only generation pads on the left. The tokenizer default
        # is "right" and generation_config.pad_token_id is None: with
        # right padding, shorter rows in a heterogeneous batch end in
        # pads and generation starts from a pad position, duplicating /
        # corrupting tokens (measured 2026-12-15; uniform-size frames
        # hide it because nothing gets padded).
        if self.batch_size > 1:
            self.processor.tokenizer.padding_side = "left"

    @staticmethod
    def _prepare(image):
        # Cap the frame before the processor: visual tokens scale with
        # pixels, and a full-resolution frame OOMs the T4 (measured
        # 13.6/14.6 GiB in production) where smaller frames fit.
        # Concepts do not need full res.
        if max(image.size) > 1024:
            image = image.copy()
            image.thumbnail((1024, 1024))
        return image

    def _generate(self, images) -> list[dict]:
        """One batched generate() pass; phrases per image, in order."""
        started = time.monotonic()
        tokenizer = self.processor.tokenizer
        tokenizer.padding_side = "left"  # defensive: see __init__
        messages = [[{"role": "user", "content": [
            {"type": "image", "image": self._prepare(image)},
            {"type": "text", "text": PROMPT},
        ]}] for image in images]
        inputs = self.processor.apply_chat_template(
            messages, add_generation_prompt=True, tokenize=True,
            return_dict=True, return_tensors="pt", padding=True,
            enable_thinking=False).to(self.model.device)
        try:
            output = self.model.generate(
                **inputs, max_new_tokens=512, do_sample=False,
                pad_token_id=tokenizer.pad_token_id)
        finally:
            self._torch.cuda.empty_cache()
        # Amortized per frame: the chunk's whole wall time (processor
        # included) divided by its size, unrounded so per-frame sums
        # reconcile with the chunk total.
        seconds = (time.monotonic() - started) / len(images)
        prompt_len = inputs["input_ids"].shape[1]
        results = []
        for row in range(len(images)):
            answer = self.processor.decode(
                output[row, prompt_len:],
                skip_special_tokens=False).split("<|im_end|>")[0]
            results.append({"phrases": parse_phrases(answer),
                            "raw_caption": answer,
                            "seconds": seconds})
        return results

    def _caption_legacy(self, image) -> dict:
        # The pre-batching production path, restored verbatim: single
        # message (not a batch of one), no padding argument, no explicit
        # pad_token_id, tokenizer padding_side untouched. With the flag
        # off, rollback must be this code, not a batched lookalike.
        image = self._prepare(image)
        messages = [{"role": "user", "content": [
            {"type": "image", "image": image},
            {"type": "text", "text": PROMPT},
        ]}]
        inputs = self.processor.apply_chat_template(
            messages, add_generation_prompt=True, tokenize=True,
            return_dict=True, return_tensors="pt",
            enable_thinking=False).to(self.model.device)
        started = time.monotonic()
        try:
            output = self.model.generate(
                **inputs, max_new_tokens=512, do_sample=False)
        finally:
            self._torch.cuda.empty_cache()
        seconds = time.monotonic() - started
        answer = self.processor.decode(
            output[0, inputs["input_ids"].shape[1]:],
            skip_special_tokens=False).split("<|im_end|>")[0]
        return {"phrases": parse_phrases(answer), "raw_caption": answer,
                "seconds": round(seconds, 1)}

    def caption(self, image) -> dict:
        if self.batch_size <= 1:
            return self._caption_legacy(image)
        return self._generate([image])[0]

    def caption_batch(self, images, on_progress=None, on_result=None) -> list[dict]:
        """Caption images in chunks of at most 8, order preserved.

        A chunk that fails (e.g. OOM on heterogeneous sizes) falls back
        to one frame at a time on the same model; a frame that still
        fails is reported as {"phrases": None, "error": ...} so the
        caller records it as a per-frame failure instead of losing the
        whole job to an optimisation. Per-frame seconds include the
        failed chunk's wall time (split across its frames) plus any
        fallback time, so reported latency never hides failed work.
        on_progress(completed) fires after each chunk and after each
        fallback frame; on_result(index, result) fires per frame in
        order as soon as its caption exists, so callers can extract and
        report progress during a batch instead of only when the whole
        batch returns.
        """
        notify = on_progress or (lambda _completed: None)
        size = max(1, min(int(self.batch_size), CAPTION_BATCH_SIZE))
        results = []
        for start in range(0, len(images), size):
            chunk = images[start:start + size]
            chunk_started = time.monotonic()
            try:
                batch_results = self._generate(chunk)
            except Exception:
                batch_results = None
            # The exception and its traceback must be gone before retrying:
            # they can retain the failed batch's GPU tensors.
            if batch_results is not None:
                for offset, result in enumerate(batch_results):
                    results.append(result)
                    if on_result is not None:
                        on_result(start + offset, result)
                notify(len(results))
                continue
            failed_share = (time.monotonic() - chunk_started) / len(chunk)
            self._torch.cuda.empty_cache()
            for image in chunk:
                frame_started = time.monotonic()
                try:
                    result = self.caption(image)
                    result = {**result,
                              "seconds": failed_share + (time.monotonic() - frame_started)}
                except Exception as error:
                    result = {
                        "phrases": None,
                        "seconds": failed_share + (time.monotonic() - frame_started),
                        "error": f"{type(error).__name__}: {error}",
                    }
                results.append(result)
                if on_result is not None:
                    on_result(len(results) - 1, result)
                notify(len(results))
        return results


SPAN_MODEL_ID = "fastino/gliner2.5-small-v1"
SPAN_LABELS = ["physical object", "animal", "person", "clothing",
               "vehicle", "furniture", "food", "appliance"]


class SpanExtractor:
    """GLiNER 2.5 Small (74M, Apache 2.0): object spans from caption phrases.

    Measured 2026-12-13 against the grammar rules it replaces: precision/
    recall 0.79/0.79 vs 0.60/0.64 on the cases the rules broke, compounds
    preserved ("high chair", "drinking fountain"), no false concepts from
    verbs or adjectives. ~0.34 s/phrase on CPU; discovery samples about
    one frame per minute, so this is noise next to the ~30 s caption.
    Spans still need concepts.span_concept cleanup behind them.
    """

    def __init__(self) -> None:
        from gliner2 import AutoExtractor

        self.model = AutoExtractor.from_pretrained(SPAN_MODEL_ID)

    def spans(self, phrases: list[str]) -> list:
        """Spans with their GLiNER category preserved (concepts.Span)."""
        from .concepts import Span

        found: list[Span] = []
        for index, phrase in enumerate(phrases):
            result = self.model.extract_entities(phrase, SPAN_LABELS)
            entities = result.get("entities", result) \
                if isinstance(result, dict) else result
            if isinstance(entities, dict):
                for category, group in entities.items():
                    found += [Span(e["text"] if isinstance(e, dict) else str(e),
                                   category, index) for e in group]
            else:
                found += [Span(e["text"] if isinstance(e, dict) else str(e),
                               None, index) for e in entities]
        return found


MAX_SAMPLED_FRAMES = 20


def discover(inputs, output, caption, extract, max_frames=MAX_SAMPLED_FRAMES, on_progress=None, caption_batch=None, batch_size=CAPTION_BATCH_SIZE, caption_config=None, first_caption_expected=None, on_first_caption=None):
    """Sample frames, caption each, aggregate concepts. Returns the report.

    caption(image) -> phrases; extract(phrases) -> spans with category.
    caption_batch(images) -> [{"phrases", "seconds", optional "error"}]
    captions all decoded frames in chunks when given (Discoverer.
    caption_batch); per-frame caption timings are then amortized chunk
    times. Without it, frames are captioned one at a time as before.
    Sampled frames are written to output/frames/ at full resolution
    (JPEG) so the API can verify ambiguous concepts against the stored
    frame. The captioner sees a prepared copy capped at 1024 px on the
    long side, so the verifier's pixels are the fuller originals, not
    byte-identical to the caption input.
    One frame failing never sinks the job; it is recorded in failures.
    Only frames decoded and prepared for captioning are charged: a file
    that passes header checks but does not decode (truncated JPEG) is a
    failure, not a sampled frame. A frame that reaches captioning and
    fails there is charged — the work was attempted. If no frame reaches
    captioning the job fails and nothing is charged.

    The per-frame timing arrays use the same indices as the frame list. A
    skipped stage is None; attempted stages include time spent before errors.
    on_progress(stage, processed, total, failed) observes the loop, as in annotate.

    timings carries the shared per-job fields (spyglass_engine.timings)
    beside the legacy select/aggregate/total and per-frame arrays:
    frame_extraction is the sampling select, caption is the captioner-
    reported sum (extract runs interleaved with it in batch mode, so the
    two overlap), first_caption_batch_seconds is the whole first caption
    chunk/call — ordinary work included, a subset of caption — unless
    first_caption_expected is False (warm container), and export is
    aggregation, evidence and the concepts.json write. It does not isolate
    warmup overhead, so warmup_seconds stays null with reason
    not_isolated_from_first_call. on_first_caption, when given, is called
    as the first caption call starts. Annotation does not apply;
    verification is measured by the API after this returns.
    """
    import json
    from pathlib import Path

    from PIL import Image, ImageOps

    from . import frames
    from .concepts import aggregate_span_discoveries_with_evidence
    from .timings import measured, new_timings, unavailable

    max_frames = max(1, min(MAX_SAMPLED_FRAMES, int(max_frames)))
    output = Path(output)
    (output / "frames").mkdir(parents=True, exist_ok=True)
    notify = on_progress or (lambda *_: None)
    started = time.monotonic()
    notify("extracting", 0, None, 0)
    select_started = time.monotonic()
    selected, failures, _duplicates, workdir = frames.select([inputs], max_frames)
    select_seconds = time.monotonic() - select_started
    # Match the frame indices in the report. None means the stage was skipped.
    caption_per_frame: list[float | None] = [None] * len(selected)
    extract_per_frame: list[float | None] = [None] * len(selected)
    per_frame_spans = []
    frame_names = []
    sampled = 0
    decoded = 0
    caption_failed = 0
    with workdir:
        if not selected:
            raise frames.InputError(f"no usable input: {failures}")
        total, frames_failed = len(selected), 0
        notify("discovering", 0, total, 0)
        # Store at most one small batch of caption inputs, and keep report
        # positions aligned even if decoding or captioning fails.
        per_frame_spans = [[] for _ in selected]
        # Original caption phrases per frame, for the evidence block.
        # None = no caption (decode/caption failure); a list (possibly
        # empty) = the captioner answered. Extract failure keeps the
        # phrases and is tracked apart, so "no spans extracted" is never
        # confused with "extraction never ran".
        per_frame_phrases: list[list[str] | None] = [None] * len(selected)
        # Raw SAMTok answer per frame, before parse_phrases discards
        # everything outside <p>...</p> (prose, mask tokens). None when
        # the caption path did not provide one (legacy callable, fakes)
        # or the frame never captioned — never reconstructed.
        per_frame_raw: list[str | None] = [None] * len(selected)
        extract_failed: set[int] = set()
        frame_names = [None for _ in selected]
        pending = []
        resolved = 0
        first_caption_seconds = None
        limit = max(1, min(int(batch_size), CAPTION_BATCH_SIZE)) if caption_batch else 1

        def process_pending():
            nonlocal caption_failed, frames_failed, resolved, first_caption_seconds
            if not pending:
                return

            def handle(item, result):
                nonlocal caption_failed, frames_failed, resolved
                index, source, timestamp, _image = item
                if caption_batch is not None:
                    caption_per_frame[index] = result.get("seconds", 0)
                try:
                    if result.get("phrases") is None:
                        raise RuntimeError(result.get("error", "caption failed"))
                    per_frame_phrases[index] = list(result["phrases"])
                    raw = result.get("raw_caption")
                    per_frame_raw[index] = raw if isinstance(raw, str) else None
                    extract_started = time.monotonic()
                    try:
                        per_frame_spans[index] = extract(result["phrases"])
                    except Exception:
                        extract_failed.add(index)
                        raise
                    finally:
                        extract_per_frame[index] = time.monotonic() - extract_started
                except Exception as error:
                    caption_failed += 1
                    message = result.get("error") if result.get("phrases") is None else None
                    failures.append({"source": source, "timestamp": timestamp, "frame": index,
                                     "error": message or f"{type(error).__name__}: {error}"})
                    frames_failed += 1
                resolved += 1
                notify("discovering", resolved, total, frames_failed)

            if caption_batch is not None:
                if first_caption_seconds is None and on_first_caption is not None:
                    on_first_caption()
                batch_started = time.monotonic()
                handled = [False] * len(pending)

                def on_result(offset, result):
                    # Extract and report each frame as its caption lands
                    # (fallback frames included), not after the chunk.
                    handled[offset] = True
                    handle(pending[offset], result)

                try:
                    import inspect
                    if "on_result" in inspect.signature(caption_batch).parameters:
                        results = caption_batch([item[3] for item in pending],
                                                on_result=on_result)
                    else:
                        results = caption_batch([item[3] for item in pending])
                except Exception as error:
                    # The batch callable itself failed: frames not yet
                    # handled reached captioning, so record each as a
                    # per-frame failure with its share of the elapsed
                    # time instead of losing the job and the latency.
                    share = (time.monotonic() - batch_started) / len(pending)
                    if first_caption_seconds is None:
                        first_caption_seconds = share * len(pending)
                    for offset, item in enumerate(pending):
                        if not handled[offset]:
                            handle(item, {"phrases": None, "seconds": share,
                                          "error": f"{type(error).__name__}: {error}"})
                    pending.clear()
                    return
                if len(results) != len(pending):
                    raise ValueError("caption batch returned the wrong number of results")
                if first_caption_seconds is None:
                    # Captioner-reported chunk time (amortized per frame,
                    # failed-chunk share included), not the wall here:
                    # extract already ran interleaved via on_result.
                    first_caption_seconds = sum(r.get("seconds", 0) or 0 for r in results)
                for offset, (item, result) in enumerate(zip(pending, results, strict=True)):
                    if not handled[offset]:
                        handle(item, result)
            else:
                index, _, _, image = pending[0]
                if first_caption_seconds is None and on_first_caption is not None:
                    on_first_caption()
                caption_started = time.monotonic()
                try:
                    result = {"phrases": caption(image)}
                except Exception as error:
                    result = {"phrases": None,
                              "error": f"{type(error).__name__}: {error}"}
                finally:
                    caption_per_frame[index] = time.monotonic() - caption_started
                    if first_caption_seconds is None:
                        first_caption_seconds = caption_per_frame[index]
                handle(pending[0], result)
            pending.clear()

        for index, (path, source, _source_index, timestamp) in enumerate(selected):
            name = f"frames/frame_{index:03d}.jpg"
            try:
                with Image.open(path) as opened:
                    image = ImageOps.exif_transpose(opened).convert("RGB")
                    image.load()
            except Exception as error:
                failures.append({"source": source, "timestamp": timestamp, "frame": index,
                                 "error": f"{type(error).__name__}: {error}"})
                frames_failed += 1
                resolved += 1
                notify("discovering", resolved, total, frames_failed)
                continue
            decoded += 1
            try:
                image.save(output / name, quality=90)
                frame_names[index] = name
            except Exception as error:
                # Never reached captioning: a frame failure, not a
                # caption failure, and not a sampled (charged) frame.
                failures.append({"source": source, "timestamp": timestamp, "frame": index,
                                 "error": f"{type(error).__name__}: {error}"})
                frame_names[index] = name if (output / name).exists() else None
                frames_failed += 1
                resolved += 1
                notify("discovering", resolved, total, frames_failed)
                continue
            # Keep the stored verification image unchanged, but bound RAM for
            # pending caption inputs just as the model's own preparation does.
            prepare_started = time.monotonic()
            try:
                prepared = Discoverer._prepare(image) if caption_batch is not None else image
            except Exception as error:
                caption_per_frame[index] = time.monotonic() - prepare_started
                # Same as a save failure: preparation is before
                # captioning, so this is not a caption failure and the
                # frame is not sampled/charged.
                failures.append({"source": source, "timestamp": timestamp, "frame": index,
                                 "error": f"{type(error).__name__}: {error}"})
                frames_failed += 1
                resolved += 1
                notify("discovering", resolved, total, frames_failed)
                continue
            # Sampled means decoded, saved and prepared — the frame is
            # about to reach captioning, which is what the charge and
            # the all-failed guard below are defined over.
            sampled += 1
            pending.append((index, source, timestamp, prepared))
            del image, prepared
            if len(pending) >= limit:
                process_pending()
        process_pending()
    if not sampled:
        # No frame reached captioning — every selected frame failed to
        # decode, save or prepare. That is our/input failure, never an
        # empty scene: fail uncharged instead of returning a successful
        # empty discovery. No failures dump here either: save/prepare
        # entries carry raw exception text (see below).
        if not decoded:
            raise frames.InputError(f"no frame could be decoded: {failures}")
        raise frames.InputError(
            "captioning failed on every frame (no frame reached captioning)")
    if caption_failed >= sampled:
        # Every frame that reached captioning failed there (e.g. GPU OOM):
        # that is our failure, not an empty scene. Fail the job so it
        # settles at $0 instead of keeping the discovery fee.
        # No failures dump: those entries carry raw exception text (GPU OOM
        # internals), and InputError text now reaches the account holder.
        raise frames.InputError(f"captioning failed on every frame ({caption_failed} of {sampled} sampled)")
    notify("exporting", total, total, frames_failed)
    aggregate_started = time.monotonic()
    aggregated, span_records = aggregate_span_discoveries_with_evidence(per_frame_spans)
    concepts = []
    for concept in aggregated:
        concepts.append({
            "name": concept.name,
            "categories": concept.categories,
            "frames_seen": concept.frames_seen,
            "example_phrases": concept.example_phrases,
            "aliases": concept.aliases,
            "frame_indices": concept.frame_indices,
        })
    evidence = _evidence_safe(per_frame_phrases, per_frame_raw, span_records,
                              extract_failed,
                              [concept["name"] for concept in concepts])
    (output / "concepts.json").write_text(
        json.dumps({"concepts": concepts}, indent=2, ensure_ascii=False))
    finished = time.monotonic()
    timings = new_timings()
    unavailable(timings, "annotation_seconds", "not_applicable")
    unavailable(timings, "first_inference_seconds", "not_applicable")
    measured(timings, "frame_extraction_seconds", select_seconds)
    measured(timings, "export_seconds", finished - aggregate_started)
    if first_caption_expected is False:
        unavailable(timings, "first_caption_batch_seconds", "warm_container")
    elif first_caption_seconds is None:
        unavailable(timings, "first_caption_batch_seconds", "no_caption_attempted")
    else:
        measured(timings, "first_caption_batch_seconds", first_caption_seconds)
    # Legacy keys, same meanings and rounding as before; caption_seconds
    # and extract_seconds below are both the legacy sums and the shared
    # fields (extract is an extra field beyond the shared contract).
    timings["select_seconds"] = round(select_seconds, 2)
    timings["aggregate_seconds"] = round(finished - aggregate_started, 2)
    timings["total_seconds"] = round(finished - started, 2)
    for stage, durations in (("caption", caption_per_frame), ("extract", extract_per_frame)):
        timings[f"{stage}_seconds"] = round(sum(d for d in durations if d is not None), 2)
        timings[f"{stage}_per_frame"] = [round(d, 2) if d is not None else None for d in durations]
    timings["unavailable"].pop("caption_seconds", None)
    return {
        "kind": "discover",
        # What actually ran (batch size, dtype, library versions),
        # stamped by the app: a smoke must not have to infer it.
        "caption_config": caption_config,
        "timings": timings,
        "sampled_frames": sampled,
        "caption_failed": caption_failed,
        "images": sampled,
        "concepts": concepts,
        # Evidence block v1: stored with the report, stripped from the public
        # report by the API, summarised compactly beside candidates on
        # single-job views, served verbatim via GET /v1/jobs/:id/evidence, and
        # purged on retention expiry or explicit delete. Concepts/candidates/
        # suggested are computed independently; this block records what they
        # were computed from, including what did not survive.
        "evidence": evidence,
        "frames": frame_names,
        "failures": failures,
    }


def _evidence(per_frame_phrases, per_frame_raw, span_records, extract_failed,
              concept_names):
    """Evidence block v1: raw captions, parsed phrases, span fates.

    Per frame: ``raw_caption`` is the SAMTok answer verbatim (prose,
    ``<p>`` tags and mask tokens included), capped at
    RAW_CAPTION_MAX_CHARS with ``raw_caption_truncated`` and the
    original ``raw_caption_chars`` declared when cut; None when the
    caption path provided no raw answer. ``parsed_phrases`` is what
    parse_phrases extracted from it — only the ``<p>...</p>`` contents,
    inner tags and edge punctuation removed; everything else in the
    raw answer (measured: most of its bytes) never reaches extraction,
    which is exactly why both are preserved separately. None means the
    frame never captioned. ``parsed_phrases_without_spans`` lists
    parsed-phrase indices the extractor produced nothing for, or is
    None when unknowable (no caption, extract failed, unattributed
    spans) — never a guessed empty list. ``verifier_rejections``
    starts empty; the API appends Clef-2 rejections with scores.
    ``degradation`` is None unless preservation had to drop something
    to stay inside EVIDENCE_MAX_BYTES (see _evidence_safe).
    """
    from .concepts import evidence_relations

    frames = []
    phrases_total = spans_total = dropped_total = without_total = 0
    raw_total = raw_truncated = 0
    for index, phrases in enumerate(per_frame_phrases):
        spans = span_records[index] if index < len(span_records) else []
        if phrases is None or index in extract_failed or any(
                not isinstance(span["phrase_index"], int)
                or not 0 <= span["phrase_index"] < len(phrases)
                for span in spans):
            without = None
        else:
            covered = {span["phrase_index"] for span in spans}
            without = [i for i in range(len(phrases)) if i not in covered]
            without_total += len(without)
        phrases_total += len(phrases) if phrases else 0
        spans_total += len(spans)
        dropped_total += sum(1 for span in spans if span["dropped_reason"])
        raw = per_frame_raw[index] if index < len(per_frame_raw) else None
        if raw is not None:
            raw_total += 1
            raw_truncated += len(raw) > RAW_CAPTION_MAX_CHARS
        frames.append({
            "frame": index,
            "raw_caption": (raw[:RAW_CAPTION_MAX_CHARS]
                            if raw is not None else None),
            "raw_caption_chars": len(raw) if raw is not None else None,
            "raw_caption_truncated": (len(raw) > RAW_CAPTION_MAX_CHARS
                                      if raw is not None else None),
            "parsed_phrases": phrases,
            "spans": spans,
            "parsed_phrases_without_spans": without,
        })
    return {
        "version": 1,
        "frames": frames,
        "relations": evidence_relations(concept_names),
        "verifier_rejections": [],
        "degradation": None,
        "counts": {
            "frames": len(frames),
            "raw_captions": raw_total,
            "raw_captions_truncated": raw_truncated,
            "parsed_phrases": phrases_total,
            "spans": spans_total,
            "dropped_spans": dropped_total,
            "parsed_phrases_without_spans": without_total,
        },
    }


def _evidence_safe(per_frame_phrases, per_frame_raw, span_records,
                   extract_failed, concept_names):
    """Evidence preservation must never sink a paid discovery.

    Same principle as the preview (#94): any failure or size overflow
    while building the block degrades the evidence — declared in
    ``degradation`` — and the concepts/report are delivered regardless.
    Overflow drops raw caption bodies first (lengths/flags stay), then
    falls back to a minimal block; the report size stays bounded by
    EVIDENCE_MAX_BYTES either way.
    """
    import json

    def minimal(reason):
        return {"version": 1, "frames": [], "relations": [],
                "verifier_rejections": [],
                "degradation": {"reason": reason,
                                "dropped": ["frames", "relations"]},
                "counts": {"frames": len(per_frame_phrases)}}

    try:
        evidence = _evidence(per_frame_phrases, per_frame_raw, span_records,
                             extract_failed, concept_names)
        size = len(json.dumps(evidence, ensure_ascii=False).encode())
        if size <= EVIDENCE_MAX_BYTES:
            return evidence
        for frame in evidence["frames"]:
            if frame["raw_caption"] is not None:
                frame["raw_caption"] = None
                frame["raw_caption_truncated"] = True
        evidence["degradation"] = {
            "reason": "evidence_size_budget",
            "dropped": ["raw_caption"],
            "budget_bytes": EVIDENCE_MAX_BYTES,
            "size_bytes_before": size,
        }
        size = len(json.dumps(evidence, ensure_ascii=False).encode())
        if size <= EVIDENCE_MAX_BYTES:
            return evidence
        return minimal("evidence_size_budget")
    except Exception as error:  # preservation is best-effort, delivery is not
        return minimal(f"evidence_build_failed:{type(error).__name__}")
