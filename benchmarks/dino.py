"""Grounding DINO Tiny complementarity experiment on the COCO quality sample.

Question: does an independent detector (Grounding DINO Tiny, Apache-2.0)
confirm SAM 3's true positives, flag its false positives, and recover the
instances SAM 3 missed — better than SAM 3 alone at 0.5 and at its
best-review threshold 0.4 (see verify.py)? Clef-2 crop verification failed
this test (23% FP rejection); DINO is the next candidate because its
evidence is a localized box from a different architecture, and because it
can also recover false negatives, which no verifier can.

Methodology (declared before running, 2026-12-13):
- Same 50 COCO val2017 images, seed 42, GT category prompts as quality.py.
  SAM 3 predictions are the cached threshold-0.1 collection (1796
  detections); DINO runs once per image with all concepts in one prompt,
  boxes collected at score > 0.10 so operating points re-score offline.
- Review-minutes proxy premises (from verify.py): delete FP 5 s, add
  missed instance 30 s. Greedy mask-IoU>=0.5 matching within category.
- Confirmation operating point: a SAM 3 detection is confirmed if a DINO
  box of the same concept with score >= 0.25 has box-IoU >= 0.5 with the
  SAM 3 box. Confirmation arm keeps only confirmed detections at SAM 3
  base thresholds 0.5 and 0.4.
- Recovery operating point: a DINO box with score >= 0.35 and no SAM 3
  detection (score > 0.1, same concept, box-IoU >= 0.5) is a recovery
  candidate. It is sent back to SAM 3 as a geometric (box) prompt; of the
  returned masks we keep the one whose box has max IoU with the DINO box,
  accepted only if its SAM 3 score >= 0.5. Recovery arm = SAM 3 > 0.5
  plus accepted recovered masks; both arm = confirmation + recovery.
- Four cells at GT level (SAM 3 > 0.5 matched x DINO box >= 0.25 with
  box-IoU >= 0.5 against the GT box), prediction level (TP/FP x
  confirmed), wrong-mask potential (SAM 3 FP whose mask IoU vs a GT is in
  [0.1, 0.5) while a DINO box matches that GT's box), and DINO's own new
  errors (boxes >= 0.35 matching no GT box).
- Success criteria (from the OVIS study, pre-declared): confirmation
  rejects >= 50% of FP at >= 95% TP retention, or recovery recovers
  >= 1/3 of the 78 FN at SAM 3 0.5, without the combined arm losing on
  review minutes against SAM 3 alone at 0.4.

SAM 3 threshold arms use the processor's strict > rule (see verify.py);
the recorded 2026-12-13 run used >=, differing only at exact equality.
DINO concept assignment and the wrong-mask indicator were also fixed after
recording (2026-12-14, not re-run): boxes are now assigned to the concept
whose prompt tokens scored highest, not the first concept in a mixed
label, and wrong-mask potential checks every near-miss GT, not the first.

Usage:
    # collect DINO boxes (Modal, from engine/):
    modal run ../benchmarks/dino_modal.py --sample sample.json --out dino.json
    python3 dino.py candidates instances_val2017.json sample.json pred01.json dino.json candidates.json
    # segment recovery candidates (Modal, from engine/):
    modal run ../benchmarks/dino_modal.py --recover candidates.json --out recovered.json
    python3 dino.py evaluate instances_val2017.json sample.json pred01.json dino.json recovered.json
"""

import json
import sys

import numpy as np

from quality import decode_rle, gt_mask, load_gt
from verify import DELETE_FP_SECONDS, ADD_FN_SECONDS, match_image, passes

CONFIRM_DINO_SCORE = 0.25
CONFIRM_BOX_IOU = 0.5
RECOVER_DINO_SCORE = 0.35
RECOVER_SAM3_SCORE = 0.5


def box_iou(a, b):
    x0, y0 = max(a[0], b[0]), max(a[1], b[1])
    x1, y1 = min(a[2], b[2]), min(a[3], b[3])
    inter = max(0.0, x1 - x0) * max(0.0, y1 - y0)
    area = lambda r: max(0.0, r[2] - r[0]) * max(0.0, r[3] - r[1])
    union = area(a) + area(b) - inter
    return inter / union if union else 0.0


def prepare(gt_path, sample_path, pred_path, dino_path):
    """Per image: GT (cat, mask, box), SAM 3 records, DINO boxes."""
    cats, images, anns = load_gt(gt_path)
    items = {i["id"]: i for i in json.load(open(sample_path))}
    pred = json.load(open(pred_path))
    dino = {i["id"]: i["boxes"] for i in json.load(open(dino_path))["items"]}
    prepared = []
    for item in pred["annotate"]["items"]:
        image_id = item["id"]
        info = images[image_id]
        h, w = info["height"], info["width"]
        concepts = items[image_id]["concepts"]
        gt = []
        for a in anns[image_id]:
            x, y, bw, bh = a["bbox"]
            gt.append({"concept": cats[a["category_id"]], "mask": gt_mask(a, h, w),
                       "box": [x, y, x + bw, y + bh]})
        records = [{"key": f"{image_id}:{idx}", "image_id": image_id,
                    "concept": concepts[d["class_id"]], "score": d["score"],
                    "box": d["box"], "mask": decode_rle(d["mask"])}
                   for idx, d in enumerate(item["detections"])]
        prepared.append({"id": image_id, "url": items[image_id]["url"],
                         "concepts": concepts, "gt": gt, "records": records,
                         "dino": dino.get(image_id, [])})
    return prepared


def confirmed(record, dino_boxes, score=CONFIRM_DINO_SCORE, iou=CONFIRM_BOX_IOU):
    return any(b["concept"] == record["concept"] and b["score"] >= score
               and box_iou(b["box"], record["box"]) >= iou for b in dino_boxes)


def recovery_candidates(prepared, score=RECOVER_DINO_SCORE):
    """DINO boxes with no SAM 3 detection (> 0.1) explaining them."""
    out = []
    for image in prepared:
        for idx, b in enumerate(image["dino"]):
            if b["score"] < score:
                continue
            explained = any(r["concept"] == b["concept"] and passes(r["score"], 0.1)
                            and box_iou(r["box"], b["box"]) >= CONFIRM_BOX_IOU
                            for r in image["records"])
            if not explained:
                out.append({"key": f"{image['id']}:dino{idx}", "image_id": image["id"],
                            "url": image["url"], "concept": b["concept"],
                            "score": b["score"], "box": b["box"]})
    return out


def metrics(per_image):
    """per_image: [(gt, [(concept, mask), ...]), ...] -> aggregate metrics."""
    tp = fp = fn = 0
    ious = []
    for gt, preds in per_image:
        used_p, used_g, matched = match_image(
            [(g["concept"], g["mask"]) for g in gt], preds)
        tp += len(used_p)
        fp += len(preds) - len(used_p)
        fn += len(gt) - len(used_g)
        ious += matched
    precision = tp / (tp + fp) if tp + fp else 0.0
    recall = tp / (tp + fn) if tp + fn else 0.0
    f1 = 2 * precision * recall / (precision + recall) if precision + recall else 0.0
    return {"tp": tp, "fp": fp, "fn": fn, "precision": round(precision, 4),
            "recall": round(recall, 4), "f1": round(f1, 4),
            "mean_iou_matched": round(float(np.mean(ious)), 4) if ious else None,
            "review_minutes_per_50_images":
                round((fp * DELETE_FP_SECONDS + fn * ADD_FN_SECONDS) / 60, 1)}


def wrong_mask_potential(record, gt, dino_boxes):
    """(near_miss, dino_box_correct) for one SAM 3 false positive.

    Near-miss: mask IoU in [0.1, 0.5) against some same-concept GT.
    Correct: at least one of those same GTs has a DINO box matching its
    box. Every near-miss GT is checked, so annotation order cannot
    change the indicator."""
    near = []
    for g in gt:
        if g["concept"] != record["concept"]:
            continue
        union = np.logical_or(g["mask"], record["mask"]).sum()
        miou = np.logical_and(g["mask"], record["mask"]).sum() / union if union else 0
        if 0.1 <= miou < 0.5:
            near.append(g)
    correct = any(b["concept"] == g["concept"]
                  and b["score"] >= CONFIRM_DINO_SCORE
                  and box_iou(b["box"], g["box"]) >= CONFIRM_BOX_IOU
                  for g in near for b in dino_boxes)
    return bool(near), correct


def evaluate_all(gt_path, sample_path, pred_path, dino_path, recovered_path=None):
    prepared = prepare(gt_path, sample_path, pred_path, dino_path)
    recovered = {}
    if recovered_path:
        for item in json.load(open(recovered_path))["items"]:
            recovered.setdefault(item["image_id"], []).append(item)

    def sam_preds(image, base, confirm=False):
        return [(r["concept"], r["mask"]) for r in image["records"]
                if passes(r["score"], base)
                and (not confirm or confirmed(r, image["dino"]))]

    def recovered_preds(image):
        out = []
        for item in recovered.get(image["id"], []):
            best = item.get("best")
            if best and best["score"] >= RECOVER_SAM3_SCORE:
                out.append((item["concept"], decode_rle(best["mask"])))
        return out

    arms = {}
    for name, base, confirm, recover in [
            ("sam3_alone_0.5", 0.5, False, False),
            ("sam3_alone_0.4", 0.4, False, False),
            ("confirmation_0.5", 0.5, True, False),
            ("confirmation_0.4", 0.4, True, False),
            ("recovery_0.5", 0.5, False, True),
            ("both_0.5", 0.5, True, True),
            ("both_0.4", 0.4, True, True)]:
        arms[name] = metrics([(img["gt"], sam_preds(img, base, confirm)
                               + (recovered_preds(img) if recover else []))
                              for img in prepared])

    # Prediction-level cells at SAM 3 > 0.5: TP/FP x confirmed.
    pred_cells = {"tp_confirmed": 0, "tp_unconfirmed": 0,
                  "fp_confirmed": 0, "fp_unconfirmed": 0}
    # GT-level cells: SAM 3 matched x DINO box matches GT box.
    gt_cells = {"both": 0, "sam3_only": 0, "dino_only": 0, "neither": 0}
    wrong_mask = {"near_miss_fp": 0, "near_miss_dino_box_correct": 0}
    dino_new_errors = {"boxes_ge_0.35": 0, "boxes_no_gt": 0}
    fn_total = fn_dino_box = 0
    for img in prepared:
        kept = [r for r in img["records"] if passes(r["score"], 0.5)]
        used_p, used_g, _ = match_image(
            [(g["concept"], g["mask"]) for g in img["gt"]],
            [(r["concept"], r["mask"]) for r in kept])
        for idx, r in enumerate(kept):
            cell = ("tp" if idx in used_p else "fp") + \
                   ("_confirmed" if confirmed(r, img["dino"]) else "_unconfirmed")
            pred_cells[cell] += 1
            if idx not in used_p:  # near-miss? mask IoU in [0.1, 0.5) vs a GT
                near, correct = wrong_mask_potential(r, img["gt"], img["dino"])
                wrong_mask["near_miss_fp"] += near
                wrong_mask["near_miss_dino_box_correct"] += correct
        for gi, g in enumerate(img["gt"]):
            dino_hit = any(b["concept"] == g["concept"]
                           and b["score"] >= CONFIRM_DINO_SCORE
                           and box_iou(b["box"], g["box"]) >= CONFIRM_BOX_IOU
                           for b in img["dino"])
            sam_hit = gi in used_g
            gt_cells["both" if sam_hit and dino_hit else
                     "sam3_only" if sam_hit else
                     "dino_only" if dino_hit else "neither"] += 1
            if not sam_hit:
                fn_total += 1
                fn_dino_box += dino_hit
        for b in img["dino"]:
            if b["score"] >= RECOVER_DINO_SCORE:
                dino_new_errors["boxes_ge_0.35"] += 1
                if not any(g["concept"] == b["concept"]
                           and box_iou(b["box"], g["box"]) >= CONFIRM_BOX_IOU
                           for g in img["gt"]):
                    dino_new_errors["boxes_no_gt"] += 1

    candidates = recovery_candidates(prepared)
    cand_class = {"candidates": len(candidates), "box_matches_unmatched_gt": 0,
                  "box_matches_matched_gt": 0, "box_matches_no_gt": 0}
    by_id = {img["id"]: img for img in prepared}
    for cand in candidates:
        img = by_id[cand["image_id"]]
        kept = [r for r in img["records"] if passes(r["score"], 0.5)]
        _, used_g, _ = match_image(
            [(g["concept"], g["mask"]) for g in img["gt"]],
            [(r["concept"], r["mask"]) for r in kept])
        hits = [gi for gi, g in enumerate(img["gt"])
                if g["concept"] == cand["concept"]
                and box_iou(cand["box"], g["box"]) >= CONFIRM_BOX_IOU]
        if any(gi not in used_g for gi in hits):
            cand_class["box_matches_unmatched_gt"] += 1
        elif hits:
            cand_class["box_matches_matched_gt"] += 1
        else:
            cand_class["box_matches_no_gt"] += 1

    sensitivity = {}
    for ds in (0.15, 0.25, 0.35, 0.45):
        for iou in (0.3, 0.5):
            tp = fp = tp_kept = fp_flagged = 0
            for img in prepared:
                kept = [r for r in img["records"] if passes(r["score"], 0.5)]
                used_p, _, _ = match_image(
                    [(g["concept"], g["mask"]) for g in img["gt"]],
                    [(r["concept"], r["mask"]) for r in kept])
                for idx, r in enumerate(kept):
                    conf = confirmed(r, img["dino"], ds, iou)
                    if idx in used_p:
                        tp += 1
                        tp_kept += conf
                    else:
                        fp += 1
                        fp_flagged += not conf
            sensitivity[f"dino>={ds},iou>={iou}"] = {
                "fp_rejection_rate": round(fp_flagged / fp, 4) if fp else None,
                "tp_retention_rate": round(tp_kept / tp, 4) if tp else None}

    tp_total = pred_cells["tp_confirmed"] + pred_cells["tp_unconfirmed"]
    fp_total = pred_cells["fp_confirmed"] + pred_cells["fp_unconfirmed"]
    result = {
        "premises": {"delete_fp_seconds": DELETE_FP_SECONDS,
                     "add_fn_seconds": ADD_FN_SECONDS,
                     "confirm_dino_score": CONFIRM_DINO_SCORE,
                     "confirm_box_iou": CONFIRM_BOX_IOU,
                     "recover_dino_score": RECOVER_DINO_SCORE,
                     "recover_sam3_score": RECOVER_SAM3_SCORE},
        "arms": arms,
        "prediction_cells_sam3_0.5": pred_cells,
        "confirmation_at_operating_point": {
            "fp_flagged": pred_cells["fp_unconfirmed"], "fp_total": fp_total,
            "fp_rejection_rate": round(pred_cells["fp_unconfirmed"] / fp_total, 4),
            "tp_retained": pred_cells["tp_confirmed"], "tp_total": tp_total,
            "tp_retention_rate": round(pred_cells["tp_confirmed"] / tp_total, 4)},
        "gt_cells": gt_cells,
        "fn_at_sam3_0.5": {"total": fn_total, "with_dino_box": fn_dino_box},
        "recovery_candidates": cand_class,
        "wrong_mask": wrong_mask,
        "dino_new_errors": dino_new_errors,
        "confirmation_sensitivity": sensitivity,
    }
    print(json.dumps(result, indent=1))
    return result


if __name__ == "__main__":
    command = sys.argv[1]
    if command == "candidates":
        prepared = prepare(sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5])
        cands = recovery_candidates(prepared)
        json.dump(cands, open(sys.argv[6], "w"), indent=1)
        print(f"{len(cands)} recovery candidates -> {sys.argv[6]}")
    elif command == "evaluate":
        evaluate_all(sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5],
                     sys.argv[6] if len(sys.argv) > 6 else None)
