"""Weak-candidate verification experiment on the COCO quality sample.

Question: does verifying SAM 3's weak candidates (score < 0.8) with Clef-2
produce a better dataset than SAM 3 alone — including SAM 3 alone at its
best threshold — measured in precision/recall/F1 and in human-review
minutes (the product metric)?

Methodology (declared before running, 2026-12-13):
- Same 50 COCO val2017 images, seed 42, GT category prompts as quality.py.
- Predictions collected once at threshold 0.1 (quality_modal.py
  --threshold 0.1 --skip-discover) so every operating point above 0.1 can
  be re-scored offline. The SAM 3 processor keeps score > threshold
  (strict), so offline arms use the same strict comparison on unrounded
  scores; the recorded 2026-12-13 run used >= on 4-decimal scores, which
  differs only for detections scoring exactly at a threshold. Greedy IoU>=0.5 matching within category, as quality.py.
- Review-minutes proxy, premises from the study: deleting a false positive
  costs 5 s, adding a missed instance costs 30 s. Near-miss correction is
  not priced (unmeasured); FP/FN counts are reported so anyone can re-price.
- Clef-2 verification: every candidate with 0.1 <= score < 0.8 is cropped
  (predicted box + 25% margin, min 96 px side) and asked "Is there a
  <concept> visible in this image crop?" (noul). Candidates >= 0.8 pass
  unverified. The verifier never sees GT. Verdict threshold swept offline;
  0.05 is the operating point measured earlier for concept presence.
- Arms compared: SAM 3 alone at 0.5; SAM 3 alone at best-F1 and
  best-review-minutes thresholds from the sweep; verified pipeline at base
  thresholds 0.1/0.3/0.5 (weak band verified, >= 0.8 kept).

Usage:
    python3 verify.py sweep instances_val2017.json sample.json pred01.json
    # on a machine with the Cloudflare token (wrangler config or
    # CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID env):
    python3 verify.py clef sample.json pred01.json verdicts.json
    python3 verify.py evaluate instances_val2017.json sample.json pred01.json verdicts.json
"""

import base64
import io
import json
import os
import sys
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor

import numpy as np

from quality import decode_rle, gt_mask, load_gt

DELETE_FP_SECONDS = 5
ADD_FN_SECONDS = 30
WEAK_BELOW = 0.8
CLEF_OPERATING_POINT = 0.05


def load_sample(sample_path, pred_path):
    items = {i["id"]: i for i in json.load(open(sample_path))}
    pred = json.load(open(pred_path))
    return items, pred


def match_image(gt, preds):
    """Greedy IoU matching within category. gt/preds: [(cat, mask)].
    Returns (matched_pred_idx, matched_gt_idx, ious)."""
    pairs = []
    for gi, (gcat, gmask) in enumerate(gt):
        for pi, (pcat, pmask) in enumerate(preds):
            if gcat != pcat:
                continue
            union = np.logical_or(gmask, pmask).sum()
            iou = np.logical_and(gmask, pmask).sum() / union if union else 0.0
            pairs.append((float(iou), gi, pi))
    used_g, used_p, ious = set(), set(), []
    for iou, gi, pi in sorted(pairs, reverse=True):
        if iou < 0.5 or gi in used_g or pi in used_p:
            continue
        used_g.add(gi)
        used_p.add(pi)
        ious.append(iou)
    return used_p, used_g, ious


def prepare(gt_path, sample_path, pred_path):
    """Per image: GT list and prediction records with decoded masks."""
    cats, images, anns = load_gt(gt_path)
    items, pred = load_sample(sample_path, pred_path)
    prepared = []
    for item in pred["annotate"]["items"]:
        image_id = item["id"]
        info = images[image_id]
        h, w = info["height"], info["width"]
        concepts = items[image_id]["concepts"]
        gt = [(cats[a["category_id"]], gt_mask(a, h, w)) for a in anns[image_id]]
        records = []
        for idx, d in enumerate(item["detections"]):
            records.append({"key": f"{image_id}:{idx}", "image_id": image_id,
                            "concept": concepts[d["class_id"]], "score": d["score"],
                            "box": d["box"], "mask": decode_rle(d["mask"])})
        prepared.append({"id": image_id, "gt": gt, "records": records})
    return prepared


def evaluate(prepared, keep):
    """keep(record) -> bool. Returns aggregate metrics."""
    tp = fp = fn = 0
    ious = []
    for image in prepared:
        kept = [r for r in image["records"] if keep(r)]
        used_p, used_g, matched_ious = match_image(
            image["gt"], [(r["concept"], r["mask"]) for r in kept])
        tp += len(used_p)
        fp += len(kept) - len(used_p)
        fn += len(image["gt"]) - len(used_g)
        ious += matched_ious
    precision = tp / (tp + fp) if tp + fp else 0.0
    recall = tp / (tp + fn) if tp + fn else 0.0
    f1 = 2 * precision * recall / (precision + recall) if precision + recall else 0.0
    review_minutes = (fp * DELETE_FP_SECONDS + fn * ADD_FN_SECONDS) / 60
    return {"tp": tp, "fp": fp, "fn": fn, "precision": round(precision, 4),
            "recall": round(recall, 4), "f1": round(f1, 4),
            "mean_iou_matched": round(float(np.mean(ious)), 4) if ious else None,
            "review_minutes_per_50_images": round(review_minutes, 1)}


def passes(score, threshold):
    """SAM 3's own keep rule: the processor compares out_probs > threshold
    (strict), so a detection scoring exactly at the threshold is dropped
    in direct inference and must be dropped offline too."""
    return score > threshold


def sweep(prepared):
    rows = []
    for t in [0.1, 0.15, 0.2, 0.25, 0.3, 0.35, 0.4, 0.45, 0.5, 0.55, 0.6,
              0.65, 0.7, 0.75, 0.8, 0.85, 0.9]:
        rows.append({"threshold": t,
                     **evaluate(prepared, lambda r, t=t: passes(r["score"], t))})
    return rows


def clef_credentials():
    token = os.environ.get("CLOUDFLARE_API_TOKEN")
    account = os.environ.get("CLOUDFLARE_ACCOUNT_ID")
    if not token:
        import pathlib
        import tomllib
        cfg = tomllib.load(open(pathlib.Path.home() / ".config/.wrangler/config/default.toml", "rb"))
        token = cfg["oauth_token"]
    if not account:
        raise SystemExit("set CLOUDFLARE_ACCOUNT_ID")
    return token, account


def crop_box(image_size, box):
    """Predicted box + 25% margin, at least 96 px per side where the image
    allows it. Near a border the window shifts back inside instead of
    being clipped, so a small box at the edge still gets a 96 px crop."""
    w, h = image_size
    x0, y0, x1, y1 = box
    mx, my = 0.25 * (x1 - x0), 0.25 * (y1 - y0)

    def fit(lo, hi, limit):
        size = min(max(hi - lo, 96), limit)
        start = min(max((lo + hi) / 2 - size / 2, 0), limit - size)
        return int(round(start)), int(round(start + size))

    left, right = fit(x0 - mx, x1 + mx, w)
    top, bottom = fit(y0 - my, y1 + my, h)
    return (left, top, right, bottom)


def crop_jpeg(image, box):
    buf = io.BytesIO()
    image.crop(crop_box(image.size, box)).save(buf, "JPEG", quality=90)
    return buf.getvalue()


def mask_crop_jpeg(image, box, mask):
    """Crop with the predicted mask highlighted in translucent red."""
    from PIL import Image

    box_px = crop_box(image.size, box)
    crop = np.asarray(image.crop(box_px)).astype(np.float32)
    region = mask[box_px[1]:box_px[3], box_px[0]:box_px[2]]
    crop[region] = 0.45 * crop[region] + 0.55 * np.array([255, 0, 0], np.float32)
    buf = io.BytesIO()
    Image.fromarray(crop.astype(np.uint8)).save(buf, "JPEG", quality=90)
    return buf.getvalue()


def clef(sample_path, pred_path, out_path, mode="presence"):
    from PIL import Image

    items, pred = load_sample(sample_path, pred_path)
    candidates = []
    for item in pred["annotate"]["items"]:
        concepts = items[item["id"]]["concepts"]
        for idx, d in enumerate(item["detections"]):
            if d["score"] < WEAK_BELOW:
                candidates.append({"key": f"{item['id']}:{idx}", "image_id": item["id"],
                                   "concept": concepts[d["class_id"]],
                                   "score": d["score"], "box": d["box"],
                                   "mask_rle": d["mask"] if mode == "mask" else None})
    print(f"{len(candidates)} weak candidates (score < {WEAK_BELOW})")
    images = {}
    for image_id in {c["image_id"] for c in candidates}:
        data = urllib.request.urlopen(items[image_id]["url"], timeout=60).read()
        images[image_id] = Image.open(io.BytesIO(data)).convert("RGB")

    token, account = clef_credentials()
    url = f"https://api.cloudflare.com/client/v4/accounts/{account}/ai/run/@cf/cloudflare/clef-2"

    def ask(candidate):
        image = images[candidate["image_id"]]
        if mode == "mask":
            jpeg = mask_crop_jpeg(image, candidate["box"],
                                  decode_rle(candidate["mask_rle"]))
            state = ("The red highlighted region is a proposed segmentation mask. "
                     "Judge whether it tightly covers exactly one whole object.")
            question = (f"Does the red highlighted region tightly cover exactly one "
                        f"whole {candidate['concept']}, and nothing else?")
        else:
            jpeg = crop_jpeg(image, candidate["box"])
            state = "Verify whether the named object is visible in the attached image crop."
            question = f"Is there a {candidate['concept']} visible in this image crop?"
        body = {"model": "clef-2", "state": state,
                "images": ["data:image/jpeg;base64," + base64.b64encode(jpeg).decode()],
                "questions": {"present": {"type": "noul", "instructions": question}}}
        req = urllib.request.Request(url, data=json.dumps(body).encode(),
                                     headers={"Authorization": f"Bearer {token}",
                                              "Content-Type": "application/json"})
        started = time.monotonic()
        for attempt in range(3):
            try:
                resp = json.load(urllib.request.urlopen(req, timeout=120))
                break
            except Exception as error:  # retry transient API failures
                if attempt == 2:
                    return {**{k: v for k, v in candidate.items() if k != "mask_rle"}, "error": str(error)[:200]}
                time.sleep(2 * (attempt + 1))
        result = resp.get("result") or resp
        answer = (result.get("answers") or {}).get("present")
        if isinstance(answer, dict):  # {"type": "noul", "noul": 0.965}
            answer = answer.get("noul")
        return {**{k: v for k, v in candidate.items() if k != "mask_rle"}, "clef": answer, "usage": result.get("usage"),
                "seconds": round(time.monotonic() - started, 2)}

    started = time.monotonic()
    with ThreadPoolExecutor(max_workers=8) as pool:
        verdicts = list(pool.map(ask, candidates))
    errors = [v for v in verdicts if "error" in v or v.get("clef") is None]
    json.dump({"mode": mode, "weak_below": WEAK_BELOW, "candidates": len(candidates),
               "errors": len(errors), "wall_seconds": round(time.monotonic() - started, 1),
               "verdicts": verdicts}, open(out_path, "w"), indent=1)
    print(f"{len(verdicts)} verdicts, {len(errors)} errors, "
          f"{time.monotonic() - started:.0f}s wall -> {out_path}")


def evaluate_all(gt_path, sample_path, pred_path, verdicts_path):
    prepared = prepare(gt_path, sample_path, pred_path)
    def probability(value):
        return value.get("noul") if isinstance(value, dict) else value

    verdicts = {v["key"]: probability(v.get("clef"))
                for v in json.load(open(verdicts_path))["verdicts"]}

    # Label weak candidates TP/FP at the full collected set for the
    # rejection/retention rates (matching with everything present).
    weak_tp = weak_fp = 0
    rejected_tp = rejected_fp = 0
    for image in prepared:
        used_p, _, _ = match_image(image["gt"],
                                   [(r["concept"], r["mask"]) for r in image["records"]])
        for idx, record in enumerate(image["records"]):
            if record["score"] >= WEAK_BELOW:
                continue
            verdict = verdicts.get(record["key"])
            rejected = verdict is None or verdict < CLEF_OPERATING_POINT
            if idx in used_p:
                weak_tp += 1
                rejected_tp += rejected
            else:
                weak_fp += 1
                rejected_fp += rejected

    rows = sweep(prepared)
    best_f1 = max(rows, key=lambda r: r["f1"])
    best_review = min(rows, key=lambda r: r["review_minutes_per_50_images"])
    arms = {
        "sam3_alone_0.5": evaluate(prepared, lambda r: passes(r["score"], 0.5)),
        "sam3_alone_best_f1": best_f1,
        "sam3_alone_best_review": best_review,
    }
    for base in (0.1, 0.3, 0.5):
        arms[f"verified_base_{base}"] = evaluate(
            prepared,
            lambda r, base=base: passes(r["score"], base) and (
                r["score"] >= WEAK_BELOW
                or (verdicts.get(r["key"]) or 0) >= CLEF_OPERATING_POINT))
    # Verdict-threshold sensitivity at base 0.1.
    sensitivity = {}
    for vt in (0.01, 0.05, 0.1, 0.2, 0.3, 0.5):
        sensitivity[str(vt)] = evaluate(
            prepared,
            lambda r, vt=vt: r["score"] >= WEAK_BELOW
            or (verdicts.get(r["key"]) or 0) >= vt)
    result = {
        "premises": {"delete_fp_seconds": DELETE_FP_SECONDS,
                     "add_fn_seconds": ADD_FN_SECONDS,
                     "weak_below": WEAK_BELOW,
                     "clef_operating_point": CLEF_OPERATING_POINT},
        "sweep": rows,
        "weak_candidates": {"tp": weak_tp, "fp": weak_fp,
                            "fp_rejection_rate": round(rejected_fp / weak_fp, 4) if weak_fp else None,
                            "tp_retention_rate": round(1 - rejected_tp / weak_tp, 4) if weak_tp else None},
        "arms": arms,
        "verdict_threshold_sensitivity_base_0.1": sensitivity,
    }
    print(json.dumps(result, indent=1))
    return result


if __name__ == "__main__":
    command = sys.argv[1]
    if command == "sweep":
        prepared = prepare(sys.argv[2], sys.argv[3], sys.argv[4])
        print(json.dumps(sweep(prepared), indent=1))
    elif command == "clef":
        clef(sys.argv[2], sys.argv[3], sys.argv[4],
             mode=sys.argv[5] if len(sys.argv) > 5 else "presence")
    elif command == "evaluate":
        evaluate_all(sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5])
