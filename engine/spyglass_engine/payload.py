"""Shape guard for job payloads arriving at the Modal submit endpoints.

The API is the only caller and already enforces these limits when it plans a
job (api/src/index.ts LIMITS). This guard exists so a bug there — or a stray
manual test — is rejected with a clean 400 at submit time instead of crashing
deep inside a GPU container, where the failure is slower, harder to read and
leaves the job to time out. Rejection happens before anything is spawned, so
the API settles the reservation at zero: nothing is charged for a payload
this module refuses.

Unknown keys are allowed on purpose: the API and the engine deploy from the
same push but not atomically, so a new API field must not break the engine
that is still running. Known fields are validated strictly.
"""

import math
import re
import urllib.parse

MAX_FILES = 200
MAX_CONCEPTS = 10
MAX_ANNOTATE_FRAMES = 2000
MAX_DISCOVER_FRAMES = 20
FORMATS = ("coco", "yolo", "yolo-seg")
MEDIA = re.compile(r"\.(jpe?g|png|webp|bmp|mp4|mov|mkv|webm|avi)$", re.IGNORECASE)
# Same control range the API forbids in file names. Deliberately not
# str.isprintable() there: that also rejects Unicode spaces such as U+202F
# (narrow no-break space, common in screenshot names), which the API
# accepts and uploads fine. Class names and prompts are the opposite:
# pipeline.clean_object_specs requires str.isprintable(), so the guard
# checks them the same way and refuses pre-spawn what the pipeline would
# refuse after the container started.
CONTROL = re.compile(r"[\x00-\x1f]")
JOB_ID = re.compile(r"^[A-Za-z0-9_-]{1,128}$")


class PayloadError(ValueError):
    """The payload is not a job this engine can run. Message names the field."""


def _is_int(value):
    return isinstance(value, int) and not isinstance(value, bool)


def _positive_number(value):
    return (isinstance(value, (int, float)) and not isinstance(value, bool)
            and math.isfinite(value) and value > 0)


def validate_job(job, kind):
    """Raise PayloadError unless `job` is a runnable payload for `kind`.

    `kind` is the endpoint's own job kind ("annotate" for the runner,
    "discover" for discovery); a payload planned for the other endpoint is
    refused rather than misrouted.
    """
    if kind not in ("annotate", "discover"):
        raise PayloadError(f"unknown job kind: {kind!r}")
    if not isinstance(job, dict):
        raise PayloadError("payload must be a JSON object")

    if not isinstance(job.get("id"), str) or not JOB_ID.match(job["id"]):
        raise PayloadError("id must be a job id string")

    api = job.get("api")
    parsed = urllib.parse.urlparse(api) if isinstance(api, str) else None
    if (parsed is None or parsed.scheme not in ("http", "https") or not parsed.netloc
            or parsed.username or parsed.password or parsed.path not in ("", "/")
            or parsed.query or parsed.fragment):
        raise PayloadError("api must be an http(s) origin")

    secret = job.get("secret")
    if not isinstance(secret, str) or not 1 <= len(secret) <= 512:
        raise PayloadError("secret must be a non-empty string")

    files = job.get("files")
    if not isinstance(files, list) or not 1 <= len(files) <= MAX_FILES:
        raise PayloadError(f"files must list 1 to {MAX_FILES} file names")
    for name in files:
        if (not isinstance(name, str) or not 1 <= len(name) <= 200
                or name.startswith(".") or "/" in name or "\\" in name
                or CONTROL.search(name) or not MEDIA.search(name)):
            raise PayloadError(f"unsupported file name: {name!r}")
    if len(set(files)) != len(files):
        raise PayloadError("file names must be unique")

    config = job.get("config")
    if not isinstance(config, dict):
        raise PayloadError("config must be an object")
    if config.get("kind", kind) != kind:
        raise PayloadError(f"config.kind must be {kind!r} for this endpoint")

    frames = config.get("frames", MAX_DISCOVER_FRAMES if kind == "discover" else None)
    limit = MAX_DISCOVER_FRAMES if kind == "discover" else MAX_ANNOTATE_FRAMES
    if not _is_int(frames) or not 1 <= frames <= limit:
        raise PayloadError(f"config.frames must be an integer from 1 to {limit}")

    if kind == "discover":
        return job

    objects = config.get("objects")
    if not isinstance(objects, list) or not 1 <= len(objects) <= MAX_CONCEPTS:
        raise PayloadError(f"config.objects must list 1 to {MAX_CONCEPTS} concepts")
    classes = []
    prompts = []
    for concept in objects:
        # A plain name, or {class, prompt}: the class is exported, the
        # single prompt is what the model is asked to find.
        if isinstance(concept, dict):
            if set(concept) - {"class", "prompt"}:
                raise PayloadError(f"unsupported concept: {concept!r}")
            name, prompt = concept.get("class"), concept.get("prompt")
            if prompt is not None and (not isinstance(prompt, str) or not prompt.strip()
                                       or len(prompt.strip()) > 200
                                       or not prompt.strip().isprintable()):
                raise PayloadError(f"unsupported prompt: {prompt!r}")
        else:
            name, prompt = concept, None
        if (not isinstance(name, str) or not name.strip()
                or len(name.strip()) > 100 or not name.strip().isprintable()):
            raise PayloadError(f"unsupported concept: {concept!r}")
        classes.append(name.strip())
        prompts.append(prompt.strip() if isinstance(prompt, str) and prompt.strip()
                       else name.strip())
    if len(set(classes)) != len(classes):
        raise PayloadError("concepts must be distinct")
    if len(set(prompts)) != len(prompts):
        raise PayloadError("effective prompts must be distinct")

    if config.get("format", "coco") not in FORMATS:
        raise PayloadError(f"config.format must be one of {', '.join(FORMATS)}")
    for field in ("dedup", "interval"):
        value = config.get(field)
        if value is not None and not _positive_number(value):
            raise PayloadError(f"config.{field} must be a positive number or null")
    contrast = config.get("experimental_contrast")
    if contrast is not None:
        # Same rule the pipeline enforces, checked pre-spawn: experimental
        # Contrast is validated for person only, with the frozen competitor
        # set, and person must be one of the annotated classes.
        from .contrast import COMPETITORS, CONTRAST_CLASS

        if isinstance(contrast, str):
            contrast = {"class": contrast}
        if (not isinstance(contrast, dict) or set(contrast) - {"class", "against"}
                or contrast.get("class") != CONTRAST_CLASS
                or ("against" in contrast
                    and tuple(contrast["against"] or ()) != COMPETITORS)
                or CONTRAST_CLASS not in classes):
            raise PayloadError(
                "config.experimental_contrast must be {class: 'person'} "
                "with person among config.objects")
    return job
