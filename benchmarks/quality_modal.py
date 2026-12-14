"""Remote half of the quality benchmark. Run from engine/ on a machine with Modal auth:

    modal run ../benchmarks/quality_modal.py --sample /tmp/quality-sample.json --out /tmp/quality-pred.json

Sample JSON: [{"id": int, "url": str, "concepts": [str], "discover": bool}]
Images are fetched inside the container from COCO URLs; only predictions come back.
Costs money (L4 + T4, scale-to-zero): 50 images is a few US cents of GPU time.
"""

import json
import time

import modal

from discover_app import image as _discover_image
from modal_app import GPU, weights
from modal_app import image as _sam3_image

# The container re-imports this module, so its imports must ship too.
sam3_image = _sam3_image.add_local_python_source("discover_app", "modal_app", "quality_modal")
discover_image = _discover_image.add_local_python_source("discover_app", "modal_app", "quality_modal")

app = modal.App("spyglass-quality-benchmark")


@app.cls(gpu=GPU, cpu=4, image=sam3_image, volumes={"/weights": weights},
         secrets=[modal.Secret.from_name("huggingface-secret")],
         min_containers=0, max_containers=1, scaledown_window=30, timeout=15 * 60, retries=0)
class Annotate:
    @modal.enter()
    def load(self):
        from spyglass_engine.model import Sam3

        started = time.monotonic()
        self.model = Sam3()
        self.load_seconds = round(time.monotonic() - started, 2)
        weights.commit()

    @modal.method()
    def predict(self, items, threshold=0.5):
        import io
        import urllib.request

        from PIL import Image

        from spyglass_engine.export import rle

        # Collection threshold only: unrounded scores are kept so any
        # operating point above threshold can be re-scored offline with
        # the processor's strict > rule (see verify.py).
        self.model.processor.confidence_threshold = threshold
        info = {**self.model.info, "score_threshold": threshold}
        out = []
        for item in items:
            started = time.monotonic()
            data = urllib.request.urlopen(item["url"], timeout=60).read()
            image = Image.open(io.BytesIO(data)).convert("RGB")
            detections = self.model(image, item["concepts"], score_digits=None)
            out.append({
                "id": item["id"],
                "seconds": round(time.monotonic() - started, 3),
                "detections": [{**d, "mask": rle(d["mask"])} for d in detections],
            })
        return {"items": out, "load_seconds": self.load_seconds, "info": info}


@app.cls(gpu="T4", cpu=4, image=discover_image, volumes={"/weights": weights},
         secrets=[modal.Secret.from_name("huggingface-secret")],
         min_containers=0, max_containers=10, scaledown_window=30, timeout=20 * 60, retries=0)
class Discover:
    @modal.enter()
    def load(self):
        from spyglass_engine.discover import Discoverer, SpanExtractor

        started = time.monotonic()
        self.discoverer = Discoverer()
        self.extractor = SpanExtractor()
        self.load_seconds = round(time.monotonic() - started, 2)
        weights.commit()

    @modal.method()
    def caption(self, item):
        import io
        import urllib.request

        from PIL import Image

        from spyglass_engine.concepts import aggregate_span_discoveries

        started = time.monotonic()
        data = urllib.request.urlopen(item["url"], timeout=60).read()
        image = Image.open(io.BytesIO(data)).convert("RGB")
        result = self.discoverer.caption(image)
        concepts = [c.name for c in aggregate_span_discoveries([self.extractor.spans(result["phrases"])])]
        return {"id": item["id"], "seconds": round(time.monotonic() - started, 3),
                "phrases": result["phrases"], "concepts": concepts,
                "load_seconds": self.load_seconds}


@app.local_entrypoint()
def main(sample: str, out: str, threshold: float = 0.5, skip_discover: bool = False):
    items = json.load(open(sample))
    annotate = Annotate().predict.remote(items, threshold)
    discover_items = [] if skip_discover else [i for i in items if i.get("discover")]
    discover = list(Discover().caption.map(discover_items)) if discover_items else []
    json.dump({"annotate": annotate, "discover": discover}, open(out, "w"))
    print(json.dumps({"annotated": len(annotate["items"]), "discovered": len(discover),
                      "annotate_load_seconds": annotate["load_seconds"]}))
