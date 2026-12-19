"""Declared class coverage: what was actually searched, per batch.

A class absent from a batch's annotations means two very different
things: it was searched and not detected, or it was never searched at
all. Merging batches with different searched classes while treating
the second as a negative teaches the model false absences. This block
declares the distinction so the consuming agent can mask unknown
negatives (or re-annotate the missing classes) instead.

Coverage and outcome are separate planes. Coverage, per (image,
class), is searched or not searched; the outcome where searched --
detected or not detected -- is derivable from the annotations and is
not recorded here. Not detected is not proven absence: the model
omits instances, mostly small and distant ones.

`searched_classes` derives from execution, not from the request: a
class counts as searched only where inference for it actually ran on
a delivered image. The pipeline records, per delivered image, the
classes whose prompts the predictor executed (a predictor may declare
a subset per call via `last_executed_prompts`; without a declaration,
a returned call executed every prompt it was given, and a failed call
delivers no image at all).

An exception marks one (image, class) pair whose negative supervision
is unknown: the class was not executed on that image, or a potentially
valid instance of it was dropped by sanitization. The exception
invalidates only the negative: positive annotations of that class on
that image stay valid and usable (`positives_preserved`), the same
shape as masking unknown negatives while keeping assigned positives
in partial-annotation training. Proven non-instances do not create
exceptions: an exact-duplicate detection (its positive remains) or a
box lying entirely outside the image. Every other drop reason --
including any reason this module does not know -- fails safe and
invalidates the negative. The exception set is therefore narrower
than the manifest's `potentially_incomplete` flag, which fires on any
drop; the divergence is intentional and the validator crosses them.

`searched_prompts` always carries the effective prompt per searched
class (default: the class name), because coverage identity is the
exported class plus the prompt actually asked: two batches exporting
`person` searched as `person` and as `worker wearing a helmet` did
not investigate the same thing. A divergent prompt is a signal for
the consuming agent to judge, not an automatic incompatibility.
"""

# Drop reasons that prove no instance was lost, so negative
# supervision for that (image, class) stays known. Everything else
# invalidates. validate.py restates this set for its independent
# read; a test pins the two copies equal.
NON_INVALIDATING_DROP_REASONS = frozenset({
    "duplicate",
    "duplicate_detection",
    "box_outside_image",
})


def build_class_coverage(specs, executed_by_image, delivered_images,
                         sanitization):
    """The class_coverage block for manifest and report (identical).

    specs: clean_object_specs output ([{class, prompt, ...}]).
    executed_by_image: delivered image name -> iterable of class names
        whose inference actually ran on that image.
    delivered_images: delivered image names, in delivery order.
    sanitization: the sanitizer report block (its drop records decide
        which (image, class) negatives sanitization invalidated).
    """
    executed = {image: set(executed_by_image.get(image, ()))
                for image in delivered_images}
    searched_classes = [
        spec["class"] for spec in specs
        if any(spec["class"] in executed[image] for image in delivered_images)
    ]
    searched = set(searched_classes)
    searched_prompts = {spec["class"]: spec["prompt"] for spec in specs
                        if spec["class"] in searched}

    # Per image: the classes whose negative is unknown, and why.
    unknown = {image: {} for image in delivered_images}  # class -> reasons
    all_unknown = {image: set() for image in delivered_images}  # reasons
    for image in delivered_images:
        for name in searched_classes:
            if name not in executed[image]:
                unknown[image].setdefault(name, set()).add("not_executed")
    for drop in sanitization.get("drops", []):
        reason = drop.get("reason")
        if reason in NON_INVALIDATING_DROP_REASONS:
            continue
        image = drop.get("image")
        if image not in unknown:
            continue  # a drop on an undelivered image declares nothing
        name = drop.get("class")
        if name in searched:
            unknown[image].setdefault(name, set()).add(reason)
        else:
            # A dropped detection that cannot be attributed to a
            # searched class (malformed class_id, non-dict detection):
            # something was there and is gone, class unknown, so no
            # class on this image keeps a trusted negative.
            all_unknown[image].add(reason)

    exceptions = []
    for image in delivered_images:
        classes = (list(searched_classes) if all_unknown[image] else
                   [name for name in searched_classes
                    if name in unknown[image]])
        reasons = set(all_unknown[image])
        for name in classes:
            reasons |= unknown[image].get(name, set())
        if not reasons:
            continue
        exceptions.append({
            "image": image,
            # Every searched class unknown on this image is stated as
            # such, whether it got there class by class or wholesale.
            "classes": ("all_searched" if len(classes) == len(searched_classes)
                        and searched_classes else classes),
            "reasons": sorted(reasons),
            "negative_supervision": "unknown",
            "positives_preserved": True,
        })

    return {
        "schema_version": 1,
        "scope": "batch",
        "searched_classes": searched_classes,
        "searched_prompts": searched_prompts,
        "unlisted_classes": "unknown_not_absent",
        "searched_absence": "not_detected_not_proven_absent",
        "exceptions": exceptions,
    }
