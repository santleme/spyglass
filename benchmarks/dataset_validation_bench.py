"""Benchmark sanitization + validate_dataset on synthetic 2,000-frame
datasets (CPU only, no GPU spend).

Images are copies of one 1280x720 noise JPEG (identical bytes = worst case
for the duplicate-file hash check; page-cache warm, as in the runner where
the files were just written). 5 objects per frame. Sanitization runs over
the same 5 detections per frame (full-frame boolean masks) before the
written dataset is validated, mirroring the pipeline order.

Usage: python benchmarks/dataset_validation_bench.py [frames]
Writes datasets under a fresh temp dir and prints one JSON
line per format. Record results in benchmarks/results/ + latest.json.
"""
import json
import os
import shutil
import statistics
import sys
import tempfile
import time
from pathlib import Path

import numpy as np
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "engine"))
from spyglass_engine import export
from spyglass_engine.sanitize import Sanitizer
from spyglass_engine.validate import validate_dataset

FRAMES = int(sys.argv[1]) if len(sys.argv) > 1 else 2000
OBJECTS, W, H = 5, 1280, 720
CLASSES = ["hand", "screwdriver", "glove"]
ROOT = Path(os.environ.get("SPYGLASS_BENCH_ROOT")
            or tempfile.mkdtemp(prefix="spyglass-validation-bench-"))


def base_files(fmt):
    out = ROOT / fmt
    if out.exists():
        shutil.rmtree(out)
    (out / "images").mkdir(parents=True)
    rng = np.random.default_rng(7)
    gradient = np.tile(np.linspace(0, 255, W, dtype=np.float32), (H, 1))
    frame = np.stack([gradient, gradient.T[:H, :W] if False else np.tile(np.linspace(0, 255, H, dtype=np.float32)[:, None], (1, W)),
                      gradient[::-1]], axis=2)
    frame += rng.normal(0, 10, (H, W, 3))  # photo-like entropy, not white noise
    noise = Image.fromarray(np.clip(frame, 0, 255).astype(np.uint8))
    first = out / "images" / "000000.jpg"
    noise.save(first, quality=85)
    blob = first.read_bytes()
    for i in range(1, FRAMES):
        (out / "images" / f"{i:06d}.jpg").write_bytes(blob)
    entries, counts = [], {c: 0 for c in CLASSES}
    for i in range(FRAMES):
        objects = []
        for j in range(OBJECTS):
            class_id = j % len(CLASSES)
            counts[CLASSES[class_id]] += 1
            objects.append({"class_id": class_id, "score": 0.9,
                            "box_xyxy": [100.0 + 10 * j, 100.0, 300.0 + 10 * j, 300.0]})
        entries.append({"image": f"images/{i:06d}.jpg", "source": "bench.mp4", "source_index": 0,
                        "timestamp": float(i), "width": W, "height": H, "objects": objects})
    split = {"status": "unsplit", "evaluation_ready": False,
             "recommended_strategy": "group_by_source", "group_key": "source_index",
             "source_count": 1, "sources": [{"source_index": 0, "source": "bench.mp4", "images": FRAMES}]}
    sanitization = {"dropped_total": 0, "dropped_by_reason": {}, "dropped_by_class": {},
                    "drops": [], "drops_truncated": False,
                    "images_potentially_incomplete": [], "images_emptied_by_sanitization": [], "duration_seconds": 0.0}
    conversion = {}
    if fmt == "yolo-seg":
        block = export.empty_polygon_conversion()
        block["instances"] = FRAMES * OBJECTS
        conversion = {"polygon_conversion": block}
    export.write_json(out / "manifest.json",
                      {"classes": CLASSES, "format": fmt, "model": {}, "split": split,
                       "settings": {}, "annotation_origin": "model, not human reviewed",
                       "sanitization": sanitization, **conversion, "images": entries})
    export.write_json(out / "report.json",
                      {"split": split, "produced": {"video_frames": FRAMES, "images": 0},
                       "images": FRAMES, "objects": FRAMES * OBJECTS, "objects_per_class": counts,
                       "images_without_detections": [], "preview": None,
                       "sanitization": sanitization, **conversion,
                       "images_potentially_incomplete": [], "images_emptied_by_sanitization": []})
    return out


def build_coco():
    out = base_files("coco")
    annotations = []
    mask = np.zeros((H, W), bool)
    mask[100:300, 100:300] = True
    rle = export.rle(mask)
    ann_id = 0
    for i in range(FRAMES):
        for j in range(OBJECTS):
            ann_id += 1
            annotations.append({"id": ann_id, "image_id": i + 1, "category_id": j % 3 + 1,
                                "bbox": [100.0 + 10 * j, 100.0, 200.0, 200.0],
                                "segmentation": rle, "area": int(mask.sum()),
                                "iscrowd": 0, "score": 0.9})
    export.write_json(out / "annotations.json", {
        "images": [{"id": i + 1, "file_name": f"images/{i:06d}.jpg", "width": W, "height": H}
                   for i in range(FRAMES)],
        "annotations": annotations,
        "categories": [{"id": i + 1, "name": c} for i, c in enumerate(CLASSES)]})
    return out


def build_yolo(fmt):
    out = base_files(fmt)
    (out / "labels").mkdir()
    names = "".join(f"  {i}: {json.dumps(c)}\n" for i, c in enumerate(CLASSES))
    (out / "data.yaml").write_text(f"train: images\nval: images\nnames:\n{names}")
    # Each label derives from its manifest object's box_xyxy, in
    # manifest order — the exporter contract the validator pairs by.
    # (Writing one shared box for every object made the fixture a
    # dataset the validator correctly rejects as box_mismatch.)
    manifest = json.loads((out / "manifest.json").read_text())
    for i, entry in enumerate(manifest["images"]):
        lines = []
        for obj in entry["objects"]:
            x0, y0, x1, y1 = obj["box_xyxy"]
            cx, cy = (x0 + x1) / 2 / W, (y0 + y1) / 2 / H
            if fmt == "yolo":
                lines.append(f"{obj['class_id']} {cx:.6f} {cy:.6f} "
                             f"{(x1 - x0) / W:.6f} {(y1 - y0) / H:.6f}")
            else:
                points = []
                for k in range(20):  # 20-point polygon around the box centre
                    angle = 2 * np.pi * k / 20
                    points.append(f"{cx + 0.07 * np.cos(angle):.6f} {cy + 0.12 * np.sin(angle):.6f}")
                lines.append(f"{obj['class_id']} " + " ".join(points))
        (out / "labels" / f"{i:06d}.txt").write_text("\n".join(lines) + "\n")
    return out


for fmt, build in (("coco", build_coco), ("yolo", lambda: build_yolo("yolo")),
                   ("yolo-seg", lambda: build_yolo("yolo-seg"))):
    started = time.monotonic()
    out = build()
    build_seconds = time.monotonic() - started
    mask = np.zeros((H, W), bool)
    mask[100:300, 100:300] = True
    detections = [{"class_id": j % 3, "score": 0.9,
                   "box": [100.0 + 10 * j, 100.0, 300.0 + 10 * j, 300.0],
                   "mask": mask} for j in range(OBJECTS)]
    sanitize_runs = []
    for _ in range(3):
        sanitizer = Sanitizer(CLASSES)
        started = time.monotonic()
        for i in range(FRAMES):
            kept, dropped = sanitizer.sanitize(
                detections, f"images/{i:06d}.jpg", W, H, fmt,
                polygon_fn=export.polygon if fmt == "yolo-seg" else None)
            assert len(kept) == OBJECTS and dropped == 0
        sanitize_runs.append(time.monotonic() - started)
    runs = []
    for _ in range(3):
        started = time.monotonic()
        result = validate_dataset(out)
        runs.append(time.monotonic() - started)
        assert result["status"] == "passed", result["errors"][:3]
    size_mb = sum(p.stat().st_size for p in out.rglob("*") if p.is_file()) / 1e6
    print(json.dumps({"format": fmt, "frames": FRAMES, "objects": FRAMES * OBJECTS,
                      "dataset_mb": round(size_mb, 1), "build_seconds": round(build_seconds, 2),
                      "validate_runs_seconds": [round(r, 3) for r in runs],
                      "validate_median_seconds": round(statistics.median(runs), 3),
                      "sanitize_runs_seconds": [round(r, 3) for r in sanitize_runs],
                      "sanitize_median_seconds": round(statistics.median(sanitize_runs), 3),
                      "combined_median_seconds": round(
                          statistics.median(runs) + statistics.median(sanitize_runs), 3),
                      "ms_per_frame": round(statistics.median(runs) / FRAMES * 1000, 3),
                      "warnings": [w["code"] for w in result["warnings"]]}))
    shutil.rmtree(out)  # ~400 MB per format; never hold all three
