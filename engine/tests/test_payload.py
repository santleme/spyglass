"""Payload guard: what the API sends passes, what would crash in the
container is refused at submit time (before spawn, so nothing is charged).
"""

import copy

import pytest

from spyglass_engine.payload import PayloadError, validate_job

ANNOTATE = {
    "id": "job_0123456789abcdef0123456789abcdef",
    "api": "https://api.spyglass-ai.workers.dev",
    "secret": "run_secret",
    "files": ["clip.mp4", "photo.jpg"],
    "config": {"kind": "annotate", "objects": ["hand", "screwdriver"],
               "format": "yolo-seg", "frames": 500, "dedup": None, "interval": 1.5},
}
DISCOVER = {
    "id": "job_0123456789abcdef0123456789abcdef",
    "api": "https://api.spyglass-ai.workers.dev",
    "secret": "run_secret",
    "files": ["clip.mp4"],
    "config": {"kind": "discover", "objects": [], "format": "coco",
               "frames": 20, "dedup": None, "interval": None},
}


def mutated(base, path, value):
    job = copy.deepcopy(base)
    target = job
    for key in path[:-1]:
        target = target[key]
    if value is ...:
        del target[path[-1]]
    else:
        target[path[-1]] = value
    return job


def test_api_payloads_pass():
    assert validate_job(copy.deepcopy(ANNOTATE), "annotate") == ANNOTATE
    assert validate_job(copy.deepcopy(DISCOVER), "discover") == DISCOVER


def test_unicode_space_in_file_name_passes_both_kinds():
    # U+202F narrow no-break space, as in macOS screenshot names. The API
    # accepts and uploads it; str.isprintable() would refuse the whole batch.
    name = "Screenshot at 7.44.57\u202fPM.jpg"
    validate_job(mutated(ANNOTATE, ["files"], ["foto.jpg", name]), "annotate")
    validate_job(mutated(DISCOVER, ["files"], [name]), "discover")


def test_unicode_space_in_class_or_prompt_is_refused_pre_spawn():
    # pipeline.clean_object_specs requires str.isprintable() for classes and
    # prompts, and the API/CLI reject U+202F there too. The guard must refuse
    # at submit time instead of spawning a job that fails in the container.
    # File names keep accepting it (test above).
    for objects in (["red\u202fcar"],
                    [{"class": "car", "prompt": "red\u202fcar"}],
                    [{"class": "red\u202fcar", "prompt": "car"}]):
        with pytest.raises(PayloadError):
            validate_job(mutated(ANNOTATE, ["config", "objects"], objects), "annotate")


def test_class_with_detection_prompt_passes():
    job = mutated(ANNOTATE, ["config", "objects"],
                  [{"class": "pcb", "prompt": "green board with electronic components"}, "cable"])
    assert validate_job(job, "annotate") == job


def test_unknown_keys_are_forward_compatible():
    job = mutated(ANNOTATE, ["config", "future_field"], {"anything": True})
    job["future_top_level"] = 1
    validate_job(job, "annotate")


@pytest.mark.parametrize("job,kind", [
    (None, "annotate"),
    ([], "annotate"),
    ("job", "discover"),
    (mutated(ANNOTATE, ["id"], ""), "annotate"),
    (mutated(ANNOTATE, ["id"], 42), "annotate"),
    (mutated(ANNOTATE, ["api"], "ftp://example.com"), "annotate"),
    (mutated(ANNOTATE, ["api"], "https://example.com/some/path"), "annotate"),
    (mutated(ANNOTATE, ["api"], None), "annotate"),
    (mutated(ANNOTATE, ["secret"], ""), "annotate"),
    (mutated(ANNOTATE, ["files"], []), "annotate"),
    (mutated(ANNOTATE, ["files"], ["a.jpg"] * 201), "annotate"),
    (mutated(ANNOTATE, ["files"], ["../escape.jpg"]), "annotate"),
    (mutated(ANNOTATE, ["files"], ["notes.txt"]), "annotate"),
    (mutated(ANNOTATE, ["files"], ["bad\x01name.jpg"]), "annotate"),
    (mutated(ANNOTATE, ["files"], ["a.jpg", "a.jpg"]), "annotate"),
    (mutated(ANNOTATE, ["config"], None), "annotate"),
    (mutated(ANNOTATE, ["config", "kind"], "discover"), "annotate"),
    (mutated(DISCOVER, ["config", "kind"], "annotate"), "discover"),
    (mutated(ANNOTATE, ["config", "frames"], "500"), "annotate"),
    (mutated(ANNOTATE, ["config", "frames"], True), "annotate"),
    (mutated(ANNOTATE, ["config", "frames"], 0), "annotate"),
    (mutated(ANNOTATE, ["config", "frames"], 2001), "annotate"),
    (mutated(DISCOVER, ["config", "frames"], 21), "discover"),
    (mutated(ANNOTATE, ["config", "objects"], []), "annotate"),
    (mutated(ANNOTATE, ["config", "objects"], ["hand"] * 11), "annotate"),
    (mutated(ANNOTATE, ["config", "objects"], ["hand", "hand"]), "annotate"),
    (mutated(ANNOTATE, ["config", "objects"], ["x" * 101]), "annotate"),
    (mutated(ANNOTATE, ["config", "objects"], [{"class": "pcb", "prompt": "x"}, {"class": "pcb", "prompt": "y"}]), "annotate"),
    (mutated(ANNOTATE, ["config", "objects"], [{"class": "a", "prompt": "board"}, {"class": "b", "prompt": "board"}]), "annotate"),
    (mutated(ANNOTATE, ["config", "objects"], ["board", {"class": "b", "prompt": "board"}]), "annotate"),
    (mutated(ANNOTATE, ["config", "objects"], [{"class": "pcb", "prompt": "x" * 201}]), "annotate"),
    (mutated(ANNOTATE, ["config", "objects"], [{"class": "pcb", "prompt": ["x"]}]), "annotate"),
    (mutated(ANNOTATE, ["config", "objects"], [{"class": "pcb", "prompt": "x", "extra": 1}]), "annotate"),
    (mutated(ANNOTATE, ["config", "objects"], [{"prompt": "x"}]), "annotate"),
    (mutated(ANNOTATE, ["config", "format"], "xml"), "annotate"),
    (mutated(ANNOTATE, ["config", "dedup"], -1), "annotate"),
    (mutated(ANNOTATE, ["config", "interval"], "fast"), "annotate"),
    (mutated(ANNOTATE, ["config", "interval"], float("inf")), "annotate"),
])
def test_bad_payloads_are_refused(job, kind):
    with pytest.raises(PayloadError):
        validate_job(job, kind)
