"""Concept-batching A/B on one L4 container. Costs money; not yet run.

Run from engine/ on a machine with Modal auth:

    modal run bench_concept_batch_modal.py --out ../benchmarks/results/YYYY-MM-DD-concept-batch-ab.json

Why: the 2026-12-14 profile put 57% of inference in the image tower
(163 ms/frame, fixed) and 41% in the grounding head (58 ms/concept, linear
in concepts). SPYGLASS_CONCEPT_BATCH=1 routes every concept through one
grounding pass (img_ids=zeros(N), text_ids=arange(N) — the official
training collator's layout) instead of one pass per concept. The head's
FLOPs per concept do not disappear; what is measured here is how much of
the 58 ms is launch/serialisation overhead the L4 can parallelise, at
N = 2/5/10 concepts, plus detection equivalence. No attention crosses
concepts in the head, so equivalence should hold to bf16 kernel noise —
declared gate before running: per N, detection counts equal, max score
diff <= 0.01, min mask IoU >= 0.99; threshold flips counted, not hidden.

Amendments (Lucas, 2026-12-14) — the bottleneck must not just move from
compute to memory (pred_masks is ~33 MB per concept in bf16):
- peak VRAM per arm (reset_peak_memory_stats per round), including a
  chunk=5 arm at N=10 so chunking is measured, not assumed;
- per-frame latency mean/p50/p95 with the sample size declared (two
  rounds over the pool; p95 at that n is the top few frames, labelled);
- estimated cost per 1000 frames per arm, formula explicit, at the
  Dec 2026 list rates recorded in benchmarks/latest.json;
- query-level score drift near the 0.5 threshold: |serial - batched|
  distribution and flips inside the 0.4-0.6 band, from probs captured
  before thresholding on a subset (pairing exact per query);
- dense scenes: the 6 COCO val2017 images with the most instance
  annotations (iscrowd excluded, ties by image id) join the pool, and
  their equivalence is reported separately;
- stage split per arm via CUDA events: grounding head vs mask
  post-processing (interpolate + sigmoid + CPU copy in _detections), so
  post-processing growth with N is visible next to the head's saving.
  'other' is mean frame wall time minus the two stages (image tower,
  text-cache lookups, launch gaps), computed in analysis from the record.

Same container, same model instance, serial/batched toggled by attribute;
two timed rounds per arm after a short warmup. Pool: 24 variants of one
COCO image with real detections (the synthetic e2e video has none, which
would make equivalence trivial) plus the 6 dense images. Expected billed
time: load ~27 s + fetch ~15 s + ~4 min of rounds/capture + 30 s
scaledown, roughly US$ 0.10 at Dec 2026 list prices — inside the ~US$ 0.25
left in the post-#32 budget. Guards mirror modal_app.py: one GPU, none
kept warm, 30 s idle, no retries.
"""

import json
import time
from datetime import date
from pathlib import Path

import modal

from bench_concept_batch_analysis import (GATE, RATE_USD_PER_SECOND, band_analysis, https_url,
                                          compare_detections, cost_per_1000_frames,
                                          gate_passed, summarize_latencies)
from modal_app import GPU, weights
from modal_app import image as _image

image = _image.add_local_python_source(
    "modal_app", "bench_concept_batch_modal", "bench_concept_batch_analysis")
app = modal.App("spyglass-concept-batch-benchmark", image=image)

IMAGE_URL = "https://s3.amazonaws.com/images.cocodataset.org/val2017/000000039769.jpg"
ANNOTATIONS_URL = "https://s3.amazonaws.com/images.cocodataset.org/annotations/annotations_trainval2017.zip"
CONCEPTS = ["cat", "remote", "couch", "dog", "person",
            "chair", "table", "book", "bottle", "cup"]
COUNTS = (2, 5, 10)
DENSE_IMAGES = 6
CAPTURE_IMAGES = 12  # query-level score capture subset: 6 variants + 6 dense


@app.cls(gpu=GPU, cpu=8, volumes={"/weights": weights},
         secrets=[modal.Secret.from_name("huggingface-secret")],
         min_containers=0, max_containers=1, scaledown_window=30, timeout=20 * 60, retries=0)
class Bench:
    @modal.enter()
    def load(self):
        from spyglass_engine.model import Sam3

        started = time.monotonic()
        self.model = Sam3()  # serial by default; arms toggle concept_batch
        self.load_seconds = round(time.monotonic() - started, 2)
        weights.commit()

    @modal.method()
    def run(self, variants=24):
        import torch

        started = time.monotonic()
        images, dense_meta = load_pool(variants)
        fetch_seconds = round(time.monotonic() - started, 2)
        dense_start = variants  # pool = variants first, dense images last
        stages = StageTimer(self.model, torch)

        def timed_round(concepts, chunk):
            """One pass over the pool: per-frame latencies, VRAM peak, stages."""
            self.model.concept_batch = chunk
            stages.reset()
            torch.cuda.reset_peak_memory_stats()
            latencies, out = [], []
            for img in images:
                torch.cuda.synchronize()
                frame_started = time.monotonic()
                out.append(self.model(img, concepts))
                torch.cuda.synchronize()
                latencies.append((time.monotonic() - frame_started) * 1000)
            return {
                "latencies_ms": latencies,
                "peak_vram_bytes": torch.cuda.max_memory_allocated(),
                "stages_ms_per_frame": stages.per_frame(len(images)),
                "detections": out,
            }

        def capture_scores(concepts, chunk, subset):
            """Query probs per (image, concept), captured pre-threshold."""
            self.model.concept_batch = chunk
            captured = []
            original = self.model._detections

            def recording(class_id, probs, boxes, masks, width, height, score_digits=4,
                      presence=None):
                combined = probs * presence if presence is not None else probs
                captured.append([round(float(p), 6) for p in combined.float().cpu()])
                return original(class_id, probs, boxes, masks, width, height,
                                score_digits, presence=presence)

            self.model._detections = recording
            try:
                for img in subset:
                    self.model(img, concepts)
            finally:
                self.model._detections = original
            return captured

        billed = self.load_seconds + fetch_seconds + 30  # scaledown
        capture_subset = images[:CAPTURE_IMAGES - DENSE_IMAGES] + images[dense_start:]
        per_count = {}
        for count in COUNTS:
            concepts = CONCEPTS[:count]
            arms = [("serial", 1), ("batched", None)]
            if count == 10:
                arms.append(("batched_chunk5", 5))
            # Short warmup per arm shape; also fills the text cache.
            for _, chunk in arms:
                self.model.concept_batch = chunk
                for img in images[:4]:
                    self.model(img, concepts)
            arm_results, arm_detections = {}, {}
            for name, chunk in arms:
                rounds = [timed_round(concepts, chunk) for _ in range(2)]
                billed += sum(sum(r["latencies_ms"]) for r in rounds) / 1000
                latencies = [ms for r in rounds for ms in r["latencies_ms"]]
                summary = summarize_latencies(latencies)
                stage_means = {
                    stage: round(sum(r["stages_ms_per_frame"][stage] for r in rounds)
                                 / len(rounds), 1)
                    for stage in ("grounding_head", "mask_postprocess")
                }
                stage_means["other"] = round(
                    summary["mean_ms"] - stage_means["grounding_head"]
                    - stage_means["mask_postprocess"], 1)
                arm_results[name] = {
                    "chunk": chunk,
                    "round_seconds": [round(sum(r["latencies_ms"]) / 1000, 3) for r in rounds],
                    "latency_per_frame": summary,
                    "peak_vram_bytes_per_round": [r["peak_vram_bytes"] for r in rounds],
                    "peak_vram_bytes": max(r["peak_vram_bytes"] for r in rounds),
                    "stages_ms_per_frame": stage_means,
                    "cost_per_1000_frames": cost_per_1000_frames(
                        summary["mean_ms"], fixed_seconds=self.load_seconds + 30),
                }
                arm_detections[name] = rounds[-1]["detections"]
            serial = arm_detections["serial"]
            entry = {"concepts": concepts, "arms": arm_results}
            for name, chunk in arms[1:]:
                equivalence = compare_detections(serial, arm_detections[name])
                dense_equivalence = compare_detections(
                    serial[dense_start:], arm_detections[name][dense_start:])
                started = time.monotonic()
                band = band_analysis(capture_scores(concepts, 1, capture_subset),
                                     capture_scores(concepts, chunk, capture_subset))
                billed += time.monotonic() - started
                entry[name] = {
                    "speedup_mean": round(
                        arm_results["serial"]["latency_per_frame"]["mean_ms"]
                        / arm_results[name]["latency_per_frame"]["mean_ms"], 3),
                    "equivalence": equivalence,
                    "equivalence_dense_scenes": dense_equivalence,
                    "threshold_band": band,
                    "gate_passed": gate_passed(equivalence),
                }
            per_count[str(count)] = entry
        return {
            "operation": "concept_batch_ab",
            "measured": date.today().isoformat(),
            "code": "perf/concept-batch (SPYGLASS_CONCEPT_BATCH, stacked on PR #36)",
            "environment": {"provider": "modal", "gpu": torch.cuda.get_device_name(), "cpu": 8,
                            "model": "SAM 3 (official, bf16)"},
            "workload": f"{variants} variants (mirror/crop) of COCO val2017 000000039769 plus "
                        f"{DENSE_IMAGES} densest val2017 images by instance count, concept "
                        f"counts {list(COUNTS)}, same container/model, serial vs one grounding "
                        "pass per frame (chunk=5 arm at 10), two rounds per arm",
            "metrics": {
                "load_seconds": self.load_seconds,
                "fetch_seconds": fetch_seconds,
                "dense_images": dense_meta,
                "gate_declared_before_running": GATE,
                "per_concept_count": per_count,
                "billed_seconds_estimate": round(billed, 1),
                "cost_usd_estimate": round(billed * RATE_USD_PER_SECOND, 3),
                "cost_basis": "Modal list prices Dec 2026 (benchmarks/latest.json); includes "
                              "load, fetch, timed rounds, score capture and 30 s scaledown; "
                              "excludes warmup (4 frames per arm shape); memory not "
                              "included; estimate, not an invoice",
            },
            "caveats": "One source image's variants plus 6 dense images: timing and "
                       "equivalence on real detections, not a production workload. p95 is "
                       "the top few frames at this sample size. Batched bf16 numerics may "
                       "drift in last bits; equivalence is detection count + score/box "
                       "drift + mask IoU against the pre-declared gate, not bit equality. "
                       "Per-frame deltas extrapolate to jobs only at the same concept count.",
        }


class StageTimer:
    """CUDA-event split of grounding head vs mask post-processing.

    Wraps the two methods the model already isolates: _forward_grounding
    (the head) and _detections (interpolate + sigmoid + CPU copy of kept
    masks). Events sit on the stream, so the split adds no synchronisation
    of its own; _detections syncs on .cpu() anyway, so its event span
    includes waiting for the head's kernels — read the two stages as
    stream time attributable to each call, not pure kernel time.
    """

    def __init__(self, model, torch):
        self.torch = torch
        self.events = {"grounding_head": [], "mask_postprocess": []}
        for stage, attr in (("grounding_head", "_forward_grounding"),
                            ("mask_postprocess", "_detections")):
            original = getattr(model, attr)

            def wrapped(*args, _stage=stage, _original=original, **kwargs):
                start = torch.cuda.Event(enable_timing=True)
                end = torch.cuda.Event(enable_timing=True)
                start.record()
                result = _original(*args, **kwargs)
                end.record()
                self.events[_stage].append((start, end))
                return result

            setattr(model, attr, wrapped)

    def reset(self):
        self.events = {"grounding_head": [], "mask_postprocess": []}

    def per_frame(self, frames):
        self.torch.cuda.synchronize()
        return {stage: sum(s.elapsed_time(e) for s, e in pairs) / frames
                for stage, pairs in self.events.items()}


def load_pool(variants):
    """24 variants of the cat image + the densest COCO val2017 images.

    Dense criterion, declared: most instance annotations in val2017,
    iscrowd excluded, ties broken by image id. The annotations zip is
    fetched in-container; ids and counts land in the result record.
    """
    import io
    import json as json_module
    import urllib.request
    import zipfile
    from collections import Counter

    from PIL import Image, ImageOps

    data = urllib.request.urlopen(IMAGE_URL, timeout=60).read()
    base = Image.open(io.BytesIO(data)).convert("RGB")
    images = []
    for i in range(variants):
        img = base
        if i % 2:
            img = ImageOps.mirror(img)
        if i % 3:
            w, h = img.size
            img = img.crop((0, 0, int(w * (0.8 + 0.05 * (i % 4))), h))
        images.append(img)

    raw = urllib.request.urlopen(ANNOTATIONS_URL, timeout=120).read()
    with zipfile.ZipFile(io.BytesIO(raw)) as archive:
        annotations = json_module.loads(
            archive.read("annotations/instances_val2017.json"))
    counts = Counter(a["image_id"] for a in annotations["annotations"]
                     if not a.get("iscrowd"))
    file_names = {img["id"]: img["file_name"] for img in annotations["images"]}
    densest = sorted(counts.items(), key=lambda kv: (-kv[1], kv[0]))[:DENSE_IMAGES]
    dense_meta = []
    for image_id, instances in densest:
        url = f"https://s3.amazonaws.com/images.cocodataset.org/val2017/{file_names[image_id]}"
        data = urllib.request.urlopen(url, timeout=60).read()
        images.append(Image.open(io.BytesIO(data)).convert("RGB"))
        dense_meta.append({"image_id": image_id, "file_name": file_names[image_id],
                           "instance_annotations": instances})
    return images, dense_meta


@app.local_entrypoint()
def main(out: str = "", variants: int = 24):
    if not out:
        raise SystemExit("--out is required: results land in benchmarks/results/, never just stdout")
    target = Path(out)
    if target.exists():
        raise SystemExit(f"result already exists: {target}; choose a new --out path")
    record = Bench().run.remote(variants)
    try:
        with target.open("x", encoding="utf-8") as output:
            output.write(json.dumps(record, indent=2) + "\n")
    except FileExistsError:
        print(json.dumps(record, indent=2), flush=True)
        raise SystemExit(
            f"{target} appeared during the run; refusing to overwrite it — "
            "the record was printed to stdout, save it under a unique name")
    print(json.dumps(record, indent=2))
