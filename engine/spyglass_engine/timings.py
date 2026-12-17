"""Per-job stage timings: measured, never estimated, null when unknown.

Every job report carries a ``timings`` object with the same fields, whoever
produced it. Each field is measured by exactly one clock:

- client (the CLI process): client_upload_seconds, client_download_seconds,
  and wall_seconds in the CLI's final JSON (the command's wall time);
- API (Cloudflare Worker): queue_seconds, verification_seconds, and
  wall_seconds in the stored job report (created -> finished);
- runner/Modal container (monotonic): process_to_enter_seconds,
  model_load_seconds, warmup_seconds,
  first_inference_seconds, first_caption_batch_seconds,
  input_download_seconds, frame_extraction_seconds, caption_seconds,
  annotation_seconds, export_seconds, output_upload_seconds.

Fields may overlap and must never be summed into a total: queue_seconds
includes container start and model load (model_load_seconds is a measured
subset of it), first_inference_seconds is a subset of annotation_seconds
and first_caption_batch_seconds a subset of caption_seconds, frame
extraction and decode overlap inference, and verification runs after the
runner finishes. The first call/batch duration includes ordinary work, so
it does not isolate warmup overhead: warmup_seconds stays null with reason
not_isolated_from_first_call until a measurement separates the two. wall_seconds is the only total, and it is a measured
clock reading, not a sum. Durations from different clocks are each honest
on their own; subtracting one clock's reading from another's is not.

Queue decomposition: queue_seconds is split, as far as the clocks allow,
into queued_to_dispatch_seconds (API clock), dispatch_to_process_seconds
(API dispatch instant -> runner process-start instant; this one crosses
NTP-synced clocks, Cloudflare vs Modal, and the API nulls it with reason
clock_skew when the subtraction goes negative, warm_container when the
container process predates the job), process_to_enter_seconds (runner
clock, process start -> @modal.enter start: interpreter and imports),
model_load_seconds (the enter body), and enter_to_first_contact_seconds
(cross-clock, enter finished -> runner's first API contact). The runner
reports the raw container instants (container_process_started_at_ms,
container_enter_started_at_ms, container_enter_finished_at_ms, epoch ms
on its own clock) beside the durations; only the API derives the
cross-clock fields, because only it knows the dispatch instant. Pure
Modal capacity wait vs container start stay combined inside
dispatch_to_process_seconds: Modal exposes that split only as aggregate
metrics, never per job, so it is declared, not estimated.

A field that was not measured is null, never 0, and ``unavailable`` inside
the timings object says why per field (not_applicable, warm_container,
measured_by_client, ...). A measured 0 is possible only when a stage ran
and took under the rounding resolution.
"""

FIELDS = (
    "client_upload_seconds",
    "queue_seconds",
    "queued_to_dispatch_seconds",
    "dispatch_to_process_seconds",
    "process_to_enter_seconds",
    "enter_to_first_contact_seconds",
    "model_load_seconds",
    "warmup_seconds",
    "first_inference_seconds",
    "first_caption_batch_seconds",
    "input_download_seconds",
    "frame_extraction_seconds",
    "caption_seconds",
    "verification_seconds",
    "annotation_seconds",
    "export_seconds",
    "output_upload_seconds",
    "client_download_seconds",
    "wall_seconds",
)

# Why a field is null before anyone measures it. Each layer that measures a
# field replaces the null and drops its reason; layers that know a field can
# never apply to this job kind say not_applicable instead.
_DEFAULT_UNAVAILABLE = {
    "client_upload_seconds": "measured_by_client",
    "queue_seconds": "measured_by_api",
    "queued_to_dispatch_seconds": "measured_by_api",
    "dispatch_to_process_seconds": "measured_by_api",
    "process_to_enter_seconds": "not_reported_by_runner",
    "enter_to_first_contact_seconds": "measured_by_api",
    "model_load_seconds": "not_reported_by_runner",
    "warmup_seconds": "not_isolated_from_first_call",
    "first_inference_seconds": "not_measured",
    "first_caption_batch_seconds": "not_measured",
    "input_download_seconds": "measured_by_runner",
    "frame_extraction_seconds": "not_measured",
    "caption_seconds": "not_applicable",
    "verification_seconds": "measured_by_api",
    "annotation_seconds": "not_applicable",
    "export_seconds": "not_measured",
    "output_upload_seconds": "measured_by_runner",
    "client_download_seconds": "measured_by_client",
    "wall_seconds": "measured_by_api",
}


def new_timings():
    """A timings object with every field null and its default reason."""
    timings = dict.fromkeys(FIELDS)
    timings["unavailable"] = dict(_DEFAULT_UNAVAILABLE)
    return timings


def measured(timings, field, seconds):
    """Record a measured duration (monotonic delta), clearing its reason."""
    timings[field] = round(max(0.0, float(seconds)), 3)
    timings.setdefault("unavailable", {}).pop(field, None)
    return timings


def unavailable(timings, field, reason):
    """Declare a field unmeasured for this job, with the reason."""
    timings[field] = None
    timings.setdefault("unavailable", {})[field] = reason
    return timings


class ContainerFirstUse:
    """Attribution of a container's model load and first model call.

    One instance per container/process. ``begin()`` tentatively claims the
    attribution for a job; the claim is only consumed when a model call
    actually starts (``mark_attempted``). A job that fails before its first
    inference/caption releases the claim on ``finish()``, so the next job
    still reports the load and its first-call duration instead of being
    declared warm_container for a warmup that never happened. The load is
    therefore attributed to the first job that reaches a model call, not
    necessarily the first dispatched. If any job (claimant or not) starts
    a model call, the container has inferred and no later job can claim.
    """

    def __init__(self, load_seconds, process_started_at_ms=None,
                 enter_started_at_ms=None, enter_finished_at_ms=None):
        import threading
        import uuid

        self.load_seconds = load_seconds
        # Anonymous per-process id: same value on every job this
        # container serves, different across containers. It measures
        # warm reuse and concurrency from job reports alone and carries
        # no customer data.
        self.container_id = uuid.uuid4().hex
        # Raw container instants (epoch ms, runner clock) for the queue
        # decomposition. They describe the container, not the claiming
        # job, so every job this container serves may carry them; the API
        # decides warm_container/clock_skew from them per job.
        self.container_stamps = {
            "container_id": self.container_id,
            "container_process_started_at_ms": process_started_at_ms,
            "container_enter_started_at_ms": enter_started_at_ms,
            "container_enter_finished_at_ms": enter_finished_at_ms,
        }
        self._lock = threading.Lock()
        self._claimed = False
        self._attempted = False

    def begin(self):
        """Claim first-use attribution, or None if already claimed/used."""
        with self._lock:
            if self._claimed or self._attempted:
                return None
            self._claimed = True
            return _FirstUseClaim(self)

    def mark_attempted(self):
        """Record that a model call started in this container."""
        with self._lock:
            self._attempted = True

    @property
    def attempted(self):
        """Whether any model call has started in this container."""
        with self._lock:
            return self._attempted


class _FirstUseClaim:
    def __init__(self, owner):
        self._owner = owner
        self.load_seconds = owner.load_seconds
        self.attempted = False

    def mark_attempted(self):
        self.attempted = True
        self._owner.mark_attempted()

    def finish(self):
        """Release the claim if no model call ever started."""
        if self.attempted:
            return
        with self._owner._lock:
            if not self._owner._attempted:
                self._owner._claimed = False
