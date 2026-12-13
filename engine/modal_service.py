"""The deployed runner: `modal deploy modal_service.py`.

Secrets: huggingface-secret (HF_TOKEN) and spyglass-runner (RUNNER_SECRET).
"""

import modal

from modal_app import GPU, image, weights

app = modal.App("spyglass-runner", image=image)


@app.cls(gpu=GPU, cpu=8,  # frame extraction decodes on CPU while the GPU waits
         volumes={"/weights": weights}, secrets=[modal.Secret.from_name("huggingface-secret")],
         min_containers=0, max_containers=10, scaledown_window=30, timeout=60 * 60, retries=0)
class Runner:
    @modal.enter()
    def load(self):
        from spyglass_engine.model import Sam3

        self.model = Sam3()
        weights.commit()

    @modal.method()
    def run(self, job):
        from spyglass_engine.runner import run_job

        run_job(job, self.model)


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
        call = await Runner().run.spawn.aio(await request.json())
        return {"call_id": call.object_id}

    return web
