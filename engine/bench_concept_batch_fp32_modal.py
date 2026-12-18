"""Concept-batching round 3: selective fp32 dot-product scoring. Costs money.

Run from engine/ on a machine with Modal auth:

    modal run bench_concept_batch_fp32_modal.py \
        --out ../benchmarks/results/YYYY-MM-DD-concept-batch-fp32-selective.json

Lucas authorised US$ 0.03 for this diagnostic with a RIGID cap
(2026-12-14): at the recorded rate US$ 0.0003108/s that is ~96 billed
seconds total, load and 30 s scaledown included. Round 2 spent
US$ 0.126 against ~US$ 0.10 authorised; this round is designed to fit
with slack and aborts before the arms if load+fetch already ate the
budget. One L4 session, the 6 dense scenes only (where the divergence
lives), N=10 concepts, no speed re-measurement beyond the passes
themselves plus one latency repeat of the two batched arms.

Why: round 2's gate2 failed narrowly (matched min mask IoU 0.9722,
matched max score diff 0.0117; unmatched and flips passed) and H3
localised the amplification to the dot-product scoring output (max
2.76 logit diff; earlier stages at bf16-noise scale). Full/head fp32
(H2) is blocked by SAM 3's hardcoded bf16. Lucas's cheaper hypothesis:
keep tower and head bf16, run only dot-product scoring in fp32 — if
the outlier dies, most of the bf16 speed stays and the divergence is
explained; if it does not, the information was already degraded
before scoring and converting later cannot recover it.

Arms, same 6 dense images, same 10 concepts, probs captured
pre-threshold (exact per-query pairing) and detections matched by
class+IoU:
  serial_bf16            reference (production path today)
  batched_bf16           round 1/2 arm, reconfirmed on this subset
  batched_selective_fp32 batched, scoring module in fp32
  serial_selective_fp32  serial, scoring module in fp32 (isolates
                         batch-shape divergence under fp32 scoring)

Criterion declared before running (bench_concept_batch_analysis.GATE3):
selective "resolves" if batched_selective vs serial_bf16 per-query max
score diff <= 0.01 and zero threshold flips on the dense subset;
"partial" if the max diff shrinks >= 10x vs batched_bf16 without
reaching the bar; otherwise the degradation predates scoring. The
round-2 equivalence gate stays failed and recorded as failed.

Budget arithmetic (estimate, declared before running): load ~21 s
(rounds 1-2 measured 13.6-21.1 s) + fetch ~2 s (only the 6 dense
jpgs; their ids were identified in round 1, so no annotations zip)
+ warmup ~1.5 s + four capture passes ~15.5 s (serial ~4.7 s,
batched ~3.2 s, selective arms similar) + two latency repeats ~6.6 s
+ 30 s scaledown = ~77 s billed, ~US$ 0.024. Even a 27 s load stays
under the cap. If load+fetch+30+planned compute would exceed the
cap, the session aborts before the arms and records why.

Arm B from the plan (fp32 head with a bench-only LayerNorm patch) is
designed but NOT executed here: backbone-feature sharing plus two
fp32 head arms adds an estimated 15-20 s and the highest bug risk of
the round (three fp32 attempts already failed on hardcoded bf16);
it does not fit the rigid cap with slack. It stays available as a
separately authorised follow-up if selective fp32 reads "partial".
"""

import json
import time
from datetime import date
from pathlib import Path

import modal

from bench_concept_batch_analysis import (GATE3, RATE_USD_PER_SECOND,
                                          band_analysis, match_detections,
                                          selective_verdict,
                                          summarize_latencies)
from bench_concept_batch_modal import CONCEPTS
from modal_app import GPU, weights
from modal_app import image as _image

image = _image.add_local_python_source(
    "modal_app", "bench_concept_batch_modal", "bench_concept_batch_analysis",
    "bench_concept_batch_fp32_modal")
app = modal.App("spyglass-concept-batch-benchmark", image=image)

# The 6 densest COCO val2017 images, identified in round 1 by instance
# annotation count (iscrowd excluded). Hardcoded here so this round
# fetches 6 jpgs instead of the annotations zip — fetch time is budget.
DENSE = [
    {"image_id": 435081, "file_name": "000000435081.jpg", "instance_annotations": 62},
    {"image_id": 470924, "file_name": "000000470924.jpg", "instance_annotations": 55},
    {"image_id": 18380, "file_name": "000000018380.jpg", "instance_annotations": 53},
    {"image_id": 303566, "file_name": "000000303566.jpg", "instance_annotations": 53},
    {"image_id": 31296, "file_name": "000000031296.jpg", "instance_annotations": 52},
    {"image_id": 36494, "file_name": "000000036494.jpg", "instance_annotations": 49},
]
CAP_USD = GATE3["rigid_cap_usd"]
CAP_SECONDS = CAP_USD / RATE_USD_PER_SECOND  # ~96.5 billed seconds
PLANNED_COMPUTE_SECONDS = 26.0  # warmup + 4 passes + 2 repeats, conservative
SCALEDOWN_SECONDS = 30


def _cast_fp32(value, torch):
    """Floating tensors to fp32, recursively; masks/ints untouched."""
    if isinstance(value, torch.Tensor):
        return value.float() if value.is_floating_point() else value
    if isinstance(value, (list, tuple)):
        return type(value)(_cast_fp32(item, torch) for item in value)
    if isinstance(value, dict):
        return {key: _cast_fp32(item, torch) for key, item in value.items()}
    return value


class SelectiveScoring:
    """Run the dot-product scoring module(s) in fp32, bench-only.

    Wraps forward: floating inputs cast to fp32, autocast disabled
    inside (weights already load fp32; autocast is what makes the
    matmuls bf16), output left fp32 for the sigmoid downstream. The
    rest of the tower/head stays bf16 autocast exactly as production.
    Records observed input/output dtypes so the record proves the
    cast actually happened. Restores the original forward on exit.
    """

    def __init__(self, model, torch):
        self.torch = torch
        inner = model.processor.model
        self.modules = {}
        for name in ("dot_prod_scoring", "instance_dot_prod_scoring"):
            module = getattr(inner, name, None)
            if module is not None:
                self.modules[name] = module
        if not self.modules:
            raise RuntimeError("no dot_prod_scoring module on the model")
        self.observed = {}
        self._originals = {}

    def __enter__(self):
        torch = self.torch
        for name, module in self.modules.items():
            original = module.forward
            self._originals[name] = original
            observed = self.observed.setdefault(
                name, {"calls": 0, "input_dtypes": set(), "output_dtypes": set()})

            def wrapped(*args, _original=original, _observed=observed, **kwargs):
                _observed["calls"] += 1
                for value in list(args) + list(kwargs.values()):
                    if isinstance(value, torch.Tensor):
                        _observed["input_dtypes"].add(str(value.dtype))
                with torch.autocast("cuda", enabled=False):
                    output = _original(
                        *_cast_fp32(args, torch),
                        **{key: _cast_fp32(value, torch)
                           for key, value in kwargs.items()})
                if isinstance(output, torch.Tensor):
                    _observed["output_dtypes"].add(str(output.dtype))
                return output

            module.forward = wrapped
        return self

    def __exit__(self, *exc):
        for name, module in self.modules.items():
            module.forward = self._originals[name]
        return False

    def record(self):
        return {name: {"calls": obs["calls"],
                       "input_dtypes": sorted(obs["input_dtypes"]),
                       "output_dtypes": sorted(obs["output_dtypes"])}
                for name, obs in self.observed.items()}


@app.cls(gpu=GPU, cpu=8, volumes={"/weights": weights},
         secrets=[modal.Secret.from_name("huggingface-secret")],
         min_containers=0, max_containers=1, scaledown_window=30,
         timeout=10 * 60, retries=0)
class Bench:
    @modal.enter()
    def load(self):
        from spyglass_engine.model import Sam3

        started = time.monotonic()
        self.model = Sam3()
        self.load_seconds = round(time.monotonic() - started, 2)
        weights.commit()

    @modal.method()
    def run(self):
        import torch

        self.torch = torch
        concepts = CONCEPTS[:10]
        started = time.monotonic()
        images = load_dense()
        fetch_seconds = round(time.monotonic() - started, 2)
        fixed = self.load_seconds + fetch_seconds + SCALEDOWN_SECONDS
        record = {
            "operation": "concept_batch_fp32_selective",
            "measured": date.today().isoformat(),
            "code": "perf/concept-batch (PR #38, stacked on PR #36); "
                    "bench-only selective fp32 scoring, production untouched",
            "environment": {"provider": "modal",
                            "gpu": torch.cuda.get_device_name(), "cpu": 8,
                            "model": "SAM 3 (official, bf16 autocast; "
                                     "selective arms fp32 scoring only)"},
            "workload": "6 densest COCO val2017 images (round-1 criterion), "
                        "10 concepts, four arms serial/batched x "
                        "bf16/selective-fp32-scoring, probs captured "
                        "pre-threshold, one latency repeat of each batched arm",
            "metrics": {
                "load_seconds": self.load_seconds,
                "fetch_seconds": fetch_seconds,
                "dense_images": DENSE,
                "rigid_cap_usd": CAP_USD,
                "rigid_cap_billed_seconds": round(CAP_SECONDS, 1),
                "criterion_declared_before_running": GATE3,
            },
            "caveats": "Dense subset only (12k queries): where round 1/2 "
                       "divergence concentrated, not a production workload. "
                       "Latency samples are 12 frames for batched arms, 6 "
                       "for serial arms — enough to see a large selective "
                       "overhead, not a speed claim. Gate2 from round 2 "
                       "stays failed; this round judges the diagnostic.",
        }
        if fixed + PLANNED_COMPUTE_SECONDS > CAP_SECONDS:
            record["metrics"]["aborted_before_arms"] = (
                f"load+fetch+scaledown {fixed:.1f} s + planned compute "
                f"{PLANNED_COMPUTE_SECONDS} s would exceed the rigid cap "
                f"of {CAP_SECONDS:.1f} billed seconds (US$ {CAP_USD})")
            record["metrics"]["billed_seconds_estimate"] = round(fixed, 1)
            record["metrics"]["cost_usd_estimate"] = round(
                fixed * RATE_USD_PER_SECOND, 4)
            return record

        compute_started = time.monotonic()
        try:
            arms = self.run_arms(images, concepts)
        except Exception as error:  # failure is recorded, never re-run
            import traceback

            record["metrics"]["error"] = f"{type(error).__name__}: {error}"
            record["metrics"]["traceback_tail"] = traceback.format_exc()[-1500:]
            billed = fixed + (time.monotonic() - compute_started)
            record["metrics"]["billed_seconds_estimate"] = round(billed, 1)
            record["metrics"]["cost_usd_estimate"] = round(
                billed * RATE_USD_PER_SECOND, 4)
            record["metrics"]["within_rigid_cap"] = billed <= CAP_SECONDS
            return record
        compute_seconds = time.monotonic() - compute_started
        billed = fixed + compute_seconds

        serial_scores = arms["serial_bf16"]["scores"]
        band_batched = band_analysis(serial_scores, arms["batched_bf16"]["scores"])
        band_selective = band_analysis(
            serial_scores, arms["batched_selective_fp32"]["scores"])
        record["metrics"].update({
            "compute_seconds": round(compute_seconds, 2),
            "arms": {name: {key: value for key, value in arm.items()
                            if key not in ("scores", "detections")}
                     for name, arm in arms.items()},
            "per_query_vs_serial_bf16": {
                "batched_bf16": band_batched,
                "batched_selective_fp32": band_selective,
                "serial_selective_fp32": band_analysis(
                    serial_scores, arms["serial_selective_fp32"]["scores"]),
            },
            "per_query_selective_serial_vs_batched": band_analysis(
                arms["serial_selective_fp32"]["scores"],
                arms["batched_selective_fp32"]["scores"]),
            "matched_class_iou_vs_serial_bf16": {
                name: match_detections(arms["serial_bf16"]["detections"],
                                       arms[name]["detections"])
                for name in ("batched_bf16", "batched_selective_fp32",
                             "serial_selective_fp32")},
            "verdict": selective_verdict(band_batched, band_selective),
            "billed_seconds_estimate": round(billed, 1),
            "cost_usd_estimate": round(billed * RATE_USD_PER_SECOND, 4),
            "cost_basis": "Modal list prices Dec 2026 (benchmarks/latest.json): "
                          f"{billed:.1f} billed seconds (load + fetch + compute "
                          "+ 30 s scaledown) x US$ "
                          f"{RATE_USD_PER_SECOND:.7f}/s; memory not included; "
                          "estimate, not an invoice",
            "within_rigid_cap": billed <= CAP_SECONDS,
        })
        return record

    def run_arms(self, images, concepts):
        torch = self.torch
        # Warmup doubles as wrapper validation: selective first, so a
        # broken cast fails in the first second, not after the bf16 arms.
        with SelectiveScoring(self.model, torch) as selective:
            self.model.concept_batch = None
            self.model(images[0], concepts)
            warmup_observed = selective.record()
        arms = {}
        plan = [("serial_bf16", 1, False),
                ("batched_bf16", None, False),
                ("batched_selective_fp32", None, True),
                ("serial_selective_fp32", 1, True)]
        for name, chunk, use_selective in plan:
            arms[name] = self.capture_pass(images, concepts, chunk, use_selective)
        # One latency repeat of each batched arm (no capture): selective
        # overhead is the question, sample declared in the summary.
        for name, chunk, use_selective in (("batched_bf16", None, False),
                                           ("batched_selective_fp32", None, True)):
            repeat = self.capture_pass(images, concepts, chunk, use_selective,
                                       capture=False)
            latencies = arms[name]["latencies_ms"] + repeat["latencies_ms"]
            arms[name]["latencies_ms"] = latencies
            arms[name]["latency_per_frame"] = summarize_latencies(latencies)
        arms["batched_selective_fp32"]["selective_observed_warmup"] = warmup_observed
        serial_mean = arms["serial_bf16"]["latency_per_frame"]["mean_ms"]
        for name in ("batched_bf16", "batched_selective_fp32"):
            arms[name]["speedup_vs_serial_bf16_mean"] = round(
                serial_mean / arms[name]["latency_per_frame"]["mean_ms"], 3)
        return arms

    def capture_pass(self, images, concepts, chunk, use_selective, capture=True):
        """One pass over the dense images: latencies, probs, detections."""
        torch = self.torch
        self.model.concept_batch = chunk
        scores, detections, latencies = [], [], []
        original = self.model._detections

        def recording(class_id, probs, boxes, masks, width, height, score_digits=4,
                      presence=None):
            if capture:
                combined = probs * presence if presence is not None else probs
                scores.append([round(float(p), 6) for p in combined.float().cpu()])
            return original(class_id, probs, boxes, masks, width, height,
                                score_digits, presence=presence)

        self.model._detections = recording
        selective = SelectiveScoring(self.model, torch) if use_selective else None
        try:
            if selective is not None:
                selective.__enter__()
            for img in images:
                torch.cuda.synchronize()
                frame_started = time.monotonic()
                detections.append(self.model(img, concepts))
                torch.cuda.synchronize()
                latencies.append((time.monotonic() - frame_started) * 1000)
        finally:
            if selective is not None:
                selective.__exit__()
            self.model._detections = original
        result = {"chunk": chunk, "selective_fp32_scoring": use_selective,
                  "latencies_ms": latencies,
                  "latency_per_frame": summarize_latencies(latencies),
                  "scores": scores, "detections": detections}
        if selective is not None:
            result["selective_observed"] = selective.record()
        return result


def load_dense():
    """Only the 6 dense jpgs; ids/counts were identified in round 1."""
    import io
    import urllib.request

    from PIL import Image

    images = []
    for meta in DENSE:
        url = ("https://s3.amazonaws.com/images.cocodataset.org/val2017/"
               + meta["file_name"])
        data = urllib.request.urlopen(url, timeout=60).read()
        images.append(Image.open(io.BytesIO(data)).convert("RGB"))
    return images


@app.local_entrypoint()
def main(out: str = ""):
    if not out:
        raise SystemExit("--out is required: results land in benchmarks/results/, never just stdout")
    target = Path(out)
    if target.exists():
        raise SystemExit(f"result already exists: {target}; choose a new --out path")
    record = Bench().run.remote()
    try:
        with target.open("x", encoding="utf-8") as output:
            output.write(json.dumps(record, indent=2) + "\n")
    except FileExistsError:
        print(json.dumps(record, indent=2), flush=True)
        raise SystemExit(
            f"{target} appeared during the run; refusing to overwrite it — "
            "the record was printed to stdout, save it under a unique name")
    print(json.dumps(record, indent=2))
