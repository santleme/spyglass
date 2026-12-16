"""The deployed runner: `modal deploy modal_service.py`.

Secrets: huggingface-secret (HF_TOKEN) and spyglass-runner (RUNNER_SECRET).
"""

import time as _time

# Earliest instant this container process can claim, stamped before the
# Modal SDK and app imports: dispatch_to_process_seconds is measured
# against it, so it must not wait for anything heavy.
PROCESS_STARTED_AT_MS = int(_time.time() * 1000)

import modal

from modal_app import GPU, image, weights
from spyglass_engine.modal_config import scaledown_window

app = modal.App("spyglass-runner", image=image)


@app.cls(gpu=GPU, cpu=8,  # frame extraction decodes on CPU while the GPU waits
         volumes={"/weights": weights}, secrets=[modal.Secret.from_name("huggingface-secret")],
         min_containers=0, max_containers=10, scaledown_window=scaledown_window(),
         timeout=60 * 60, retries=0)
class Runner:
    @modal.enter()
    def load(self):
        import time

        from spyglass_engine.model import Sam3

        enter_started_at_ms = int(time.time() * 1000)
        started = time.monotonic()
        self.model = Sam3()
        load_seconds = time.monotonic() - started
        from spyglass_engine.timings import ContainerFirstUse

        self.first_use = ContainerFirstUse(
            load_seconds, process_started_at_ms=PROCESS_STARTED_AT_MS,
            enter_started_at_ms=enter_started_at_ms,
            enter_finished_at_ms=int(time.time() * 1000))
        weights.commit()

    @modal.method()
    def run(self, job):
        from spyglass_engine.runner import run_job

        # Only the first job to reach inference in this container carries
        # the model load and its first-inference duration; a job failing
        # before inference does not consume that attribution, and a job on
        # a warm container declares both null (warm_container), never 0.
        # Queue time, measured by the API, includes this load either way.
        run_job(job, self.model, first_use=self.first_use)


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
            job = validate_job(await request.json(), "annotate")
        except Exception as error:
            detail = str(error) if isinstance(error, PayloadError) else "payload must be a JSON object"
            raise HTTPException(400, detail) from error
        call = await Runner().run.spawn.aio(job)
        return {"call_id": call.object_id}

    return web
