"""Concept discovery on Modal: `modal deploy discover_app.py`.

Separate app from the SAM 3 runner on purpose: discovery is rare and slow
(~30 s/sampled frame on a T4), labeling is frequent and fast. Sharing a
container would pay the SAMTok load on every labeling job. Scale-to-zero,
nothing stays warm.

Smoke test (costs about a cent):
    modal run discover_app.py --url https://s3.amazonaws.com/images.cocodataset.org/val2017/000000039769.jpg
"""

import os
import time as _time

# Earliest instant this container process can claim, stamped before the
# Modal SDK and image definition: dispatch_to_process_seconds is
# measured against it, so it must not wait for anything heavy.
PROCESS_STARTED_AT_MS = int(_time.time() * 1000)

import modal

image = (
    modal.Image.debian_slim(python_version="3.12")
    .apt_install("ffmpeg", "libgl1", "libglib2.0-0")  # ffmpeg samples video frames
    # Every pin that also exists in requirements.txt carries the same version
    # here (engine/tests/test_requirements_pins.py enforces it): an image that
    # silently resolves a newer pillow or numpy than the runner is tested
    # against makes a discovery job's output a different program from the one CI
    # validates. The three entries without a source pin are the captioning
    # stack, listed in that test's IMAGE_ONLY_UNPINNED allowlist until someone
    # measures a version worth freezing.
    .pip_install("torch==2.10.0", "torchvision==0.25.0", "transformers>=5.6",
                 "accelerate", "pillow==13.0.0", "numpy==1.26.4", "gliner2[local]",
                 "fastapi[standard]==0.119.0",
                 "opencv-python-headless==4.11.0.86")
    # Captioner batching is the code default since the 2026-12-15
    # production smoke; SPYGLASS_CAPTION_BATCH=0 baked here is the
    # rollback to the legacy bf16 sequential path.
    .env({"HF_HOME": "/weights",
          "SPYGLASS_CAPTION_BATCH": os.environ.get("SPYGLASS_CAPTION_BATCH", ""),
          "SPYGLASS_CAPTION_DTYPE": os.environ.get("SPYGLASS_CAPTION_DTYPE", ""),
          # Triton cache on the weights volume; =0 at deploy time is
          # the rollback to the per-container cache (see triton_cache).
          "SPYGLASS_TRITON_CACHE": os.environ.get("SPYGLASS_TRITON_CACHE", "")})
    .add_local_python_source("spyglass_engine")
)
weights = modal.Volume.from_name("spyglass-weights", create_if_missing=True)
app = modal.App("spyglass-discover", image=image)


@app.cls(gpu="T4", cpu=4, volumes={"/weights": weights},
         secrets=[modal.Secret.from_name("huggingface-secret")],
         min_containers=0, max_containers=10, scaledown_window=30,
         timeout=20 * 60, retries=0)  # 20 sampled frames x ~30 s caption + model load
class Discover:
    @modal.enter()
    def load(self):
        import time

        from spyglass_engine.triton_cache import CacheCommitter, configure

        # Before any model call compiles kernels: the first generate
        # on a cold container measured 136.9-147.3 s in production,
        # ~120 s of it Triton compilation a populated cache removes.
        self.triton_cache = configure("discover", "T4")
        from spyglass_engine.discover import Discoverer, SpanExtractor

        enter_started_at_ms = int(time.time() * 1000)
        started = time.monotonic()
        self.discoverer = Discoverer()
        self.extractor = SpanExtractor()
        load_seconds = time.monotonic() - started
        from spyglass_engine.timings import ContainerFirstUse

        self.first_use = ContainerFirstUse(
            load_seconds, process_started_at_ms=PROCESS_STARTED_AT_MS,
            enter_started_at_ms=enter_started_at_ms,
            enter_finished_at_ms=int(time.time() * 1000))
        self.cache_committer = CacheCommitter(
            weights, self.first_use, self.triton_cache)
        weights.commit()

    @modal.method()
    def run(self, job):
        # Only the first job to reach captioning in this container carries
        # the model load and its first-caption-batch duration; a job
        # failing before captioning does not consume that attribution, and
        # a job on a warm container declares both null (warm_container),
        # never 0.
        # The cache commit runs as the runner's finalize step, after
        # the dataset upload and before the finish stamp/done callback,
        # so function_finished_at_ms marks the real end of the input
        # (the container is billed until then). Once per container,
        # best-effort, never fails the job (see triton_cache).
        self._run_discover(job)

    def _run_discover(self, job):
        from importlib.metadata import version

        from spyglass_engine.runner import run_discover_job

        def resolved(name):
            try:
                return version(name)
            except Exception:
                return None

        run_discover_job(
            job,
            first_use=self.first_use,
            finalize=self.cache_committer.maybe_commit,
            caption=lambda image: self.discoverer.caption(image)["phrases"],
            extract=self.extractor.spans,
            # Batched captioning by default; SPYGLASS_CAPTION_BATCH=0
            # at deploy time restores the legacy sequential path.
            caption_batch=(self.discoverer.caption_batch
                           if self.discoverer.batch_size > 1 else None),
            batch_size=self.discoverer.batch_size,
            caption_config={
                "batch_size": self.discoverer.batch_size,
                "dtype": self.discoverer.dtype_name,
                "gpu": "T4",
                "versions": {name: resolved(name) for name in
                             ("torch", "transformers", "gliner2", "accelerate")},
            },
        )

    @modal.method()
    def caption(self, image_bytes: bytes) -> dict:
        # Standalone caption: only the local_entrypoint smoke below
        # calls this; the API spawns run() and never this method. The
        # cache commit stays synchronous here (unlike the job path,
        # where the runner measures it as finalize): the smoke has no
        # done callback to order against, and committing before
        # returning guarantees the compiled-kernel cache is persisted
        # before this container can die. The return carries the same
        # container telemetry as a job (container_id, warm_container,
        # function_finished_at_ms after the commit, and the measured
        # commit duration as finalize_seconds) so a smoke measures the
        # same quantities production jobs report.
        import io
        import time

        from PIL import Image

        from spyglass_engine.concepts import aggregate_span_discoveries

        image = Image.open(io.BytesIO(image_bytes)).convert("RGB")
        warm_container = self.first_use.attempted
        self.first_use.mark_attempted()
        try:
            result = self.discoverer.caption(image)
        finally:
            finalize_started = time.monotonic()
            self.cache_committer.maybe_commit()
        finalize_seconds = round(time.monotonic() - finalize_started, 3)
        result["concepts"] = [
            {"name": c.name, "categories": c.categories,
             "example_phrases": c.example_phrases}
            for c in aggregate_span_discoveries([self.extractor.spans(result["phrases"])])
        ]
        result["container_id"] = self.first_use.container_id
        result["warm_container"] = warm_container
        result["finalize_seconds"] = finalize_seconds
        result["function_finished_at_ms"] = int(time.time() * 1000)
        return result


@app.function(secrets=[modal.Secret.from_name("spyglass-runner")], max_containers=10)
@modal.asgi_app()
def submit():
    import hmac
    import os

    from fastapi import FastAPI, HTTPException, Request

    web = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)

    @web.post("/", status_code=202)
    async def accept(request: Request):
        if not hmac.compare_digest(request.headers.get("authorization", ""), f"Bearer {os.environ['RUNNER_SECRET']}"):
            raise HTTPException(401)
        # Validate before spawning: a refused payload costs no GPU time and
        # the API settles its reservation at zero (nothing charged).
        from spyglass_engine.payload import PayloadError, validate_job

        try:
            job = validate_job(await request.json(), "discover")
        except Exception as error:
            detail = str(error) if isinstance(error, PayloadError) else "payload must be a JSON object"
            raise HTTPException(400, detail) from error
        call = await Discover().run.spawn.aio(job)
        return {"call_id": call.object_id}

    return web


@app.local_entrypoint()
def main(url: str):
    import json
    import urllib.request

    result = Discover().caption.remote(urllib.request.urlopen(url).read())
    print(json.dumps(result, indent=2, ensure_ascii=False))
