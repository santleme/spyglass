"""Experimental semantic Contrast for `person` (investigation signal only).

Validated 2026-12-18 (London AUC 0.925, Brno 0.927, retail 0.91): the margin
score(person) - max(score(competitor)) over the frozen competitors
poster/statue/reflection/mannequin ranks representation errors (a poster or
mannequin labelled person) far better than the person score alone, and a
negative margin was only ever an error/unsure, never a real person, in those
adjudicated sets. That makes margin < 0 a strong *investigation* flag. It is
never an exclusion rule: most errors keep a positive margin, the adjudication
was LLM-based without a human kappa, and nothing here is validated beyond
`person`. This module therefore only *describes* delivered annotations; it
must never remove, relabel or re-score one, and the dataset files
(annotations.json / labels) carry none of it.

Association and states are the frozen measurement protocol: a competitor
detection belongs to an annotation when IoU >= 0.5 or the detection centre
falls inside the annotation box; the concept score is the max over associated
detections. Competitors are measured at MEASUREMENT_THRESHOLD (0.02), below
the 0.5 delivery threshold, so each competitor is in exactly one state:

- matched:       associated detection at >= 0.05 (would survive a 0.05 cut)
- filtered:      associated detection in [0.02, 0.05) (exists, low)
- unmatched:     no associated detection >= 0.02 — the score is *censored*
                 below 0.02, not a measured zero; exported as null with
                 `censored_below`, and the margin uses the 0.0 floor with
                 `margin_censored: true` (sensitivity: AUC moves <= 0.017
                 if the floor is 0.02 instead, measured 2026-12-18)
- not_evaluated: the competitor pass did not run for this frame (predictor
                 without a contrast path, or it failed); margin is null and
                 the summary abstains rather than guessing.
"""

from .frames import InputError

# The only class with validation behind it. Anything else abstains at the
# API/CLI boundary instead of borrowing person's evidence.
CONTRAST_CLASS = "person"
COMPETITORS = ("poster", "statue", "reflection", "mannequin")
MEASUREMENT_THRESHOLD = 0.02
MATCHED_THRESHOLD = 0.05
# Suspects are every negative-margin annotation (the strong flag); `closest`
# additionally ranks the lowest margins so an agent with a review budget has
# a queue even when nothing crosses zero. 20 mirrors lookout contrast.
CLOSEST_LIMIT = 20

NOTE = ("EXPERIMENTAL investigation signal only: a negative margin flags a "
        "person annotation a competing concept (poster/statue/reflection/"
        "mannequin) scored higher on the same region. Suspects are not "
        "confirmed errors; adjudicate visually and never auto-delete, "
        "relabel or exclude from margin alone. Annotations are unchanged.")


def clean_contrast_spec(spec, classes):
    """Validate an experimental_contrast request against the job's classes.

    Returns the canonical spec {class, against} or None when not requested.
    Raises InputError for anything unvalidated: another class, a class the
    job is not annotating, or a caller-chosen competitor set (the frozen set
    is the validated one; choosing competitors is a research decision, not a
    per-job knob, until there is evidence for it).
    """
    if spec is None:
        return None
    if isinstance(spec, str):
        spec = {"class": spec}
    if not isinstance(spec, dict) or set(spec) - {"class", "against"}:
        raise InputError("experimental_contrast must be {class: 'person'}")
    if spec.get("class") != CONTRAST_CLASS:
        raise InputError(
            f"experimental_contrast is validated only for {CONTRAST_CLASS!r}; "
            "other classes abstain")
    if "against" in spec and tuple(spec["against"] or ()) != COMPETITORS:
        raise InputError(
            f"experimental_contrast competitors are frozen: {', '.join(COMPETITORS)}")
    if CONTRAST_CLASS not in classes:
        raise InputError(
            f"experimental_contrast needs {CONTRAST_CLASS!r} among the annotated classes")
    return {"class": CONTRAST_CLASS, "against": list(COMPETITORS)}


def _iou(a, b):
    x0, y0 = max(a[0], b[0]), max(a[1], b[1])
    x1, y1 = min(a[2], b[2]), min(a[3], b[3])
    inter = max(0.0, x1 - x0) * max(0.0, y1 - y0)
    area_a = max(0.0, a[2] - a[0]) * max(0.0, a[3] - a[1])
    area_b = max(0.0, b[2] - b[0]) * max(0.0, b[3] - b[1])
    union = area_a + area_b - inter
    return inter / union if union > 0 else 0.0


def _associated(box, detection_box):
    """Frozen association: IoU >= 0.5 OR detection centre inside the box."""
    if _iou(box, detection_box) >= 0.5:
        return True
    cx = (detection_box[0] + detection_box[2]) / 2
    cy = (detection_box[1] + detection_box[3]) / 2
    return box[0] <= cx <= box[2] and box[1] <= cy <= box[3]


def _state(score):
    if score is None:
        return "unmatched"
    return "matched" if score >= MATCHED_THRESHOLD else "filtered"


def annotation_signal(detection, competitor_detections):
    """Separable Contrast signals for one delivered person annotation.

    `detection` is the delivered annotation (its combined score is the
    original score; factors ride separately when the predictor supplied
    them). `competitor_detections` is the competitor pass for the frame, or
    None when the pass did not run: every competitor is then not_evaluated
    and the margin is null — abstention, never a fabricated zero.
    """
    original = detection.get("combined_score", detection["score"])
    signal = {
        "experimental": True,
        "class": CONTRAST_CLASS,
        "original_score": original,
        "localization_score": detection.get("localization_score"),
        "concept_presence_score": detection.get("concept_presence_score"),
        "box_xyxy": detection["box"],
    }
    if competitor_detections is None:
        signal.update({
            "state": "not_evaluated",
            "margin": None,
            "margin_censored": None,
            "best_competitor": None,
            "competitor_score": None,
            "flag": None,
            "competitors": {name: {"state": "not_evaluated", "score": None,
                                   "censored_below": None, "box_xyxy": None,
                                   "iou": None}
                            for name in COMPETITORS},
        })
        return signal
    competitors = {}
    for index, name in enumerate(COMPETITORS):
        best = None
        for candidate in competitor_detections:
            if candidate["class_id"] != index:
                continue
            if not _associated(detection["box"], candidate["box"]):
                continue
            score = candidate.get("combined_score", candidate["score"])
            if best is None or score > best[0]:
                best = (score, candidate)
        if best is None:
            competitors[name] = {"state": "unmatched", "score": None,
                                 "censored_below": MEASUREMENT_THRESHOLD,
                                 "box_xyxy": None, "iou": None}
        else:
            score, candidate = best
            competitors[name] = {
                "state": _state(score),
                "score": score,
                "censored_below": None,
                "box_xyxy": candidate["box"],
                "iou": round(_iou(detection["box"], candidate["box"]), 4),
            }
    # The winning competitor is the highest measured score; an unmatched
    # competitor contributes the 0.0 censored floor, declared as such.
    winner = max(COMPETITORS,
                 key=lambda name: competitors[name]["score"] or 0.0)
    winner_score = competitors[winner]["score"]
    margin = original - (winner_score or 0.0)
    signal.update({
        "state": "evaluated",
        "margin": margin,
        "margin_censored": winner_score is None,
        "best_competitor": winner if winner_score is not None else None,
        "competitor_score": winner_score,
        # The only threshold with evidence behind it. Everything else is a
        # ranking, not a verdict.
        "flag": "strong_investigation" if margin < 0 else None,
        "competitors": competitors,
    })
    return signal


def summarize(signals, *, frames_total, frames_evaluated, seconds):
    """Job-level experimental_contrast block for report.json / manifest.json.

    `signals` is [(image, signal)] for every delivered person annotation.
    Verdicts: suspects_found (a negative margin exists), no_suspects (all
    evaluated, none negative — not proof of cleanliness), abstained (nothing
    could be evaluated: no person annotations, or the pass never ran).
    """
    evaluated = [(image, s) for image, s in signals if s["state"] == "evaluated"]
    ranked = sorted(evaluated, key=lambda pair: pair[1]["margin"])
    suspects = [(image, s) for image, s in ranked if s["margin"] < 0]

    def entry(image, signal):
        return {"image": image, "box_xyxy": signal["box_xyxy"],
                "original_score": signal["original_score"],
                "margin": signal["margin"],
                "margin_censored": signal["margin_censored"],
                "best_competitor": signal["best_competitor"],
                "competitor_score": signal["competitor_score"],
                "flag": signal["flag"]}

    if not signals:
        verdict, reason = "abstained", "no_person_annotations"
    elif not evaluated:
        verdict, reason = "abstained", "competitor_pass_not_evaluated"
    elif suspects:
        verdict, reason = "suspects_found", None
    else:
        verdict, reason = "no_suspects", None
    states = {name: {"matched": 0, "filtered": 0, "unmatched": 0,
                     "not_evaluated": 0} for name in COMPETITORS}
    for _, signal in signals:
        for name in COMPETITORS:
            states[name][signal["competitors"][name]["state"]] += 1
    return {
        "experimental": True,
        "class": CONTRAST_CLASS,
        "against": list(COMPETITORS),
        "margin": "score(person) - max(score(competitor))",
        "measurement_threshold": MEASUREMENT_THRESHOLD,
        "matched_threshold": MATCHED_THRESHOLD,
        "association": "iou>=0.5 or competitor centre inside annotation box; max score",
        "verdict": verdict,
        **({"abstain_reason": reason} if reason else {}),
        "coverage": {
            "person_annotations": len(signals),
            "evaluated": len(evaluated),
            "not_evaluated": len(signals) - len(evaluated),
            "frames_total": frames_total,
            "frames_evaluated": frames_evaluated,
        },
        "competitor_states": states,
        "suspects": [entry(image, s) for image, s in suspects],
        "closest": [entry(image, s) for image, s in ranked[:CLOSEST_LIMIT]],
        "seconds": round(seconds, 3),
        "annotations_modified": False,
        "note": NOTE,
    }
