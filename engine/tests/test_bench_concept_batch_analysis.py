"""The concept-batch A/B analysis, validated locally: percentiles, cost,
equivalence gate and threshold-band drift on synthetic inputs."""

import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from bench_concept_batch_analysis import (band_analysis, compare_detections,
                                          cost_per_1000_frames, gate_passed,
                                          percentile, summarize_latencies)


def test_percentile_and_summary_declare_sample():
    assert percentile([10, 20, 30, 40], 50) == 25
    assert percentile([], 95) is None
    summary = summarize_latencies([100.0] * 57 + [200.0, 300.0, 400.0])
    assert summary["sample_frames"] == 60
    assert summary["p50_ms"] == 100.0
    assert summary["p95_ms"] > 100.0  # top frames, labelled by sample size
    assert summary["max_ms"] == 400.0


def test_cost_per_1000_uses_recorded_rates():
    cost = cost_per_1000_frames(743.0, fixed_seconds=57.0)
    assert cost["inference_seconds_per_1000"] == 743.0
    assert cost["cost_usd_per_1000_estimate"] == round(
        743 * (0.000206 + 8 * 0.0000131), 4)
    assert cost["with_fixed_cost"]["cost_usd_per_1000_estimate"] == round(
        800 * (0.000206 + 8 * 0.0000131), 4)
    assert "estimate not invoice" in cost["cost_basis"]


def _detection(score, mask):
    return {"class_id": 0, "score": score, "box": [0.0, 0.0, 10.0, 10.0],
            "mask": mask}


def test_compare_and_gate():
    mask = np.ones((4, 4), dtype=bool)
    serial = [[_detection(0.9, mask)], []]
    same = [[_detection(0.905, mask)], []]
    equivalence = compare_detections(serial, same)
    assert equivalence["counts_equal_per_image"] is True
    assert equivalence["min_mask_iou"] == 1.0
    assert gate_passed(equivalence) is True
    flipped = [[_detection(0.9, mask), _detection(0.51, mask)], []]
    assert gate_passed(compare_detections(serial, flipped)) is False


def test_band_analysis_counts_flips_and_drift():
    serial = [[0.49, 0.51, 0.9, 0.1]]
    batched = [[0.51, 0.49, 0.905, 0.1]]
    band = band_analysis(serial, batched)
    assert band["queries_compared"] == 4
    assert band["threshold_flips"] == 2
    assert band["flips_with_both_scores_in_band"] == 2
    assert band["queries_in_band_0.4_0.6"] == 2
    assert band["score_diff_max"] == 0.02


def test_match_detections_survives_a_flip():
    # Round 1 paired in output order: one extra batched detection shifted
    # every later pair. Class+IoU matching must pair the real matches and
    # report the flip as unmatched instead.
    from bench_concept_batch_analysis import gate2_passed, match_detections

    mask_a = np.zeros((4, 4), dtype=bool)
    mask_a[:2] = True
    mask_b = np.zeros((4, 4), dtype=bool)
    mask_b[2:] = True
    serial = [[_detection(0.9, mask_a), _detection(0.8, mask_b)]]
    batched = [[_detection(0.9, mask_a), _detection(0.51, mask_a),
                _detection(0.8, mask_b)]]
    matched = match_detections(serial, batched)
    assert matched["matched_pairs"] == 2
    assert matched["unmatched_batched"] == 1
    assert matched["unmatched_serial"] == 0
    assert matched["matched_min_mask_iou"] == 1.0
    band = {"threshold_flips": 1, "queries_compared": 200}
    # 1 flip / 200 queries = 50 per 10k: gate2 must fail on flips alone.
    assert gate2_passed(matched, band)["passed"] is False
    clean_band = {"threshold_flips": 4, "queries_compared": 24000}
    clean = match_detections(serial, serial)
    assert clean["unmatched_rate_vs_serial"] == 0.0
    assert gate2_passed(clean, clean_band)["passed"] is True


def test_selective_verdict_criterion_declared():
    from bench_concept_batch_analysis import selective_verdict

    batched = {"score_diff_max": 0.49, "threshold_flips": 4}
    resolved = selective_verdict(
        batched, {"score_diff_max": 0.008, "threshold_flips": 0})
    assert resolved["verdict"] == "resolves"
    # A flip alone blocks "resolves" even with a tiny max diff.
    flipped = selective_verdict(
        batched, {"score_diff_max": 0.008, "threshold_flips": 1})
    assert flipped["verdict"] == "partial"
    partial = selective_verdict(
        batched, {"score_diff_max": 0.04, "threshold_flips": 2})
    assert partial["verdict"] == "partial"
    assert partial["shrink_factor"] == 12.25
    no = selective_verdict(
        batched, {"score_diff_max": 0.30, "threshold_flips": 4})
    assert no["verdict"] == "no"


from bench_concept_batch_analysis import (  # noqa: E402
    RATE_USD_PER_SECOND, WORST_RATE_USD_PER_SECOND, _arm_metrics,
    cap_deadline_seconds, divergence_examples, gt_gate_verdict, https_url,
    paired_bootstrap, score_image)


def _mask(x0, x1):
    mask = np.zeros((4, 8), dtype=bool)
    mask[:, x0:x1] = True
    return mask


def test_score_image_counts_and_review_model():
    gt = [("cat", _mask(0, 4)), ("dog", _mask(4, 8))]
    preds = [("cat", _mask(0, 4), 0.9), ("dog", _mask(0, 2), 0.8),
             ("cat", _mask(6, 8), 0.7)]
    scored = score_image(gt, preds)
    assert (scored["tp"], scored["fp"], scored["fn"]) == (1, 2, 1)
    metrics = _arm_metrics([scored])
    assert metrics["precision"] == 1 / 3
    assert metrics["recall"] == 0.5
    # 2 FP x 5 s + 1 FN x 30 s = 40 s/image -> 666.67 min per 1000,
    # full precision (rounding is presentation-only).
    assert metrics["review_minutes_per_1000_images"] == 2000 / 3


def test_gt_gate_verdict_margins():
    def arm(tp, fp, fn, iou):
        return {"images": 50, "gt_instances": tp + fn,
                "predictions": tp + fp, "tp": tp, "fp": fp, "fn": fn,
                "precision": tp / (tp + fp), "recall": tp / (tp + fn),
                "mean_iou_matched": iou,
                "review_minutes_per_1000_images":
                    (fp * 5 + fn * 30) / 50 * 1000 / 60}
    serial = arm(264, 132, 78, 0.8224)
    same = arm(264, 132, 78, 0.8224)
    verdict = gt_gate_verdict(serial, same, serial, same)
    assert verdict["passed"] is True
    worse = arm(260, 140, 82, 0.815)
    verdict = gt_gate_verdict(serial, worse, serial, same)
    assert verdict["passed"] is False
    assert verdict["checks"]["recall"] is False
    assert verdict["diff_batched_minus_serial"]["tp_delta"] == -4


def test_paired_bootstrap_identical_arms_zero_diff():
    per_image = [score_image([("cat", _mask(0, 4))],
                             [("cat", _mask(0, 4), 0.9)])
                 for _ in range(10)]
    boot = paired_bootstrap(per_image, per_image, rounds=200)
    assert boot["recall_delta_pp"]["ci95_low"] == 0.0
    assert boot["recall_delta_pp"]["ci95_high"] == 0.0


def test_divergence_examples_kinds():
    gt = [("cat", _mask(0, 4)), ("dog", _mask(4, 8))]
    serial = [score_image(gt, [("cat", _mask(0, 4), 0.9)])]
    batched = [score_image(gt, [("dog", _mask(4, 8), 0.8),
                                ("cat", _mask(6, 8), 0.7)])]
    items = [{"id": 1, "subset": "sample50", "concepts": ["cat", "dog"]}]
    result = divergence_examples(
        items, serial, batched, [["cat", "dog"]],
        {"serial": [[("cat", _mask(0, 4), 0.9)]],
         "batched": [[("dog", _mask(4, 8), 0.8),
                      ("cat", _mask(6, 8), 0.7)]]})
    assert result["by_kind"]["recall_lost_by_batched"] == 1
    assert result["by_kind"]["recall_gained_by_batched"] == 1
    assert result["by_kind"]["fp_added_by_batched"] == 1


def test_gt_gate_boundary_precision_drop_not_rounded_into_margin():
    # Review example: 342 GT; serial 251 TP / 407 pred, batched
    # 252 TP / 412 pred -> precision drop 0.5057 pp, above the 0.5 pp
    # margin. Rounded metrics once computed exactly -0.500 and passed.
    def stats(tp, fp, fn):
        return {"gt": tp + fn, "pred": tp + fp, "tp": tp, "fp": fp,
                "fn": fn, "iou_sum": tp * 0.82}
    serial = _arm_metrics([stats(251, 156, 91)])
    batched = _arm_metrics([stats(252, 160, 90)])
    verdict = gt_gate_verdict(serial, batched, serial, serial)
    drop = verdict["diff_batched_minus_serial"]["precision_delta_pp"]
    assert drop < -0.5
    assert verdict["checks"]["precision"] is False
    assert verdict["passed"] is False


def test_https_url_upgrades_coco_http():
    # images.cocodataset.org serves an invalid certificate; the same
    # objects come from the S3 bucket path over verified TLS.
    assert https_url("http://images.cocodataset.org/val2017/x.jpg") == \
        "https://s3.amazonaws.com/images.cocodataset.org/val2017/x.jpg"
    assert https_url("https://images.cocodataset.org/annotations/a.zip") == \
        "https://s3.amazonaws.com/images.cocodataset.org/annotations/a.zip"
    assert https_url("https://example.com/x.jpg") == "https://example.com/x.jpg"


def test_bench_recording_wrappers_accept_score_digits():
    # The model passes score_digits as a seventh positional argument and
    # presence as a keyword on both serial and batched paths; every bench
    # capture wrapper must accept and forward both or the first captured
    # image crashes.
    import ast
    engine = Path(__file__).resolve().parent.parent
    found = 0
    for name in ("bench_concept_batch_modal.py",
                 "bench_concept_batch_round2_modal.py",
                 "bench_concept_batch_fp32_modal.py"):
        tree = ast.parse((engine / name).read_text())
        for node in ast.walk(tree):
            if isinstance(node, ast.FunctionDef) and node.name == "recording":
                found += 1
                args = [a.arg for a in node.args.args]
                assert args[-2:] == ["score_digits", "presence"], (name, args)
    assert found == 4


def test_cap_deadline_bounds_worst_case_billing():
    # US$ 0.04 cap: deadline + scaledown, billed at the worst-case
    # rate (GPU + 8 cores + 16 GiB memory), never exceeds the cap.
    deadline = cap_deadline_seconds(0.04, scaledown_seconds=30)
    assert (deadline + 30) * WORST_RATE_USD_PER_SECOND <= 0.04 + 1e-12
    assert WORST_RATE_USD_PER_SECOND > RATE_USD_PER_SECOND
