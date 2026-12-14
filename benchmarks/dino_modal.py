"""Remote half of the Grounding DINO complementarity experiment (dino.py).

Run from engine/ on a machine with Modal auth:

    modal run ../benchmarks/dino_modal.py --sample /tmp/quality-sample.json --out /tmp/dino.json
    modal run ../benchmarks/dino_modal.py --recover /tmp/candidates.json --out /tmp/recovered.json

DINO boxes are collected at score > 0.10 (operating points re-score
offline in dino.py). Recovery sends each candidate box back to SAM 3 as a
geometric prompt and returns every mask it produces; dino.py picks the
best by box IoU and applies the acceptance threshold. Costs money
(T4 + L4, scale-to-zero): 50 images is a few US cents of GPU time.
"""

import json
import time

import modal

from discover_app import image as _discover_image
from modal_app import GPU, weights
from modal_app import image as _sam3_image

# The container re-imports this module, so its imports must ship too.
sam3_image = _sam3_image.add_local_python_source("discover_app", "modal_app", "dino_modal")
discover_image = _discover_image.add_local_python_source("discover_app", "modal_app", "dino_modal")

app = modal.App("spyglass-dino-benchmark")

DINO_REPO = "IDEA-Research/grounding-dino-tiny"
COLLECT_SCORE = 0.10


def assign_concept(token_scores, offsets, prompt, concepts):
    """(concept, score) for one DINO query, from per-token scores.

    The stock post-processing scores a box by its best token overall and
    builds the label from every token above threshold, so a mixed label
    ("person pizza") carries the winning concept's score but substring
    matching attributes it to the first concept in the list. Instead,
    each concept is scored by the best token inside its own span of the
    prompt, and the box goes to the highest-scoring concept with that
    concept's score. offsets are the tokenizer's char spans per token;
    special/pad tokens have span (0, 0) and never match."""
    best = None
    start = 0
    for concept in concepts:
        text = concept.lower()
        lo = prompt.find(text, start)
        if lo < 0:
            raise ValueError(f"concept {concept!r} not in prompt {prompt!r}")
        hi = lo + len(text)
        start = hi
        scores = [score for score, (a, b) in zip(token_scores, offsets)
                  if a < hi and b > lo]
        if scores and (best is None or max(scores) > best[1]):
            best = (concept, max(scores))
    return best


@app.cls(gpu="T4", cpu=4, image=discover_image,
         min_containers=0, max_containers=1, scaledown_window=30,
         timeout=15 * 60, retries=0)
class Dino:
    @modal.enter()
    def load(self):
        import torch
        from transformers import (AutoModelForZeroShotObjectDetection,
                                  AutoProcessor)

        started = time.monotonic()
        self.torch = torch
        self.processor = AutoProcessor.from_pretrained(DINO_REPO)
        self.model = AutoModelForZeroShotObjectDetection.from_pretrained(
            DINO_REPO).to("cuda").eval()
        self.load_seconds = round(time.monotonic() - started, 2)

    @modal.method()
    def predict(self, items):
        import io
        import urllib.request

        from PIL import Image

        out = []
        for item in items:
            started = time.monotonic()
            data = urllib.request.urlopen(item["url"], timeout=60).read()
            image = Image.open(io.BytesIO(data)).convert("RGB")
            prompt = ". ".join(c.lower() for c in item["concepts"]) + "."
            inputs = self.processor(images=image, text=prompt,
                                    return_tensors="pt").to("cuda")
            with self.torch.inference_mode():
                outputs = self.model(**inputs)
            # Own post-processing: the stock one scores a box by its best
            # token overall and labels it with every token above threshold,
            # which misattributes mixed-label boxes (see assign_concept).
            token_scores = outputs.logits[0].sigmoid().float().cpu().tolist()
            offsets = self.processor.tokenizer(
                prompt, return_offsets_mapping=True, padding="max_length",
                max_length=len(token_scores[0]))["offset_mapping"]
            if len(offsets) != len(token_scores[0]):
                raise ValueError("tokenizer offsets do not align with logits")
            w, h = image.size
            boxes = []
            for scores, (cx, cy, bw, bh) in zip(
                    token_scores, outputs.pred_boxes[0].float().cpu().tolist()):
                assigned = assign_concept(scores, offsets, prompt,
                                          item["concepts"])
                if assigned is None or assigned[1] <= COLLECT_SCORE:
                    continue
                concept, score = assigned
                box = [max(0.0, (cx - bw / 2) * w), max(0.0, (cy - bh / 2) * h),
                       min(float(w), (cx + bw / 2) * w),
                       min(float(h), (cy + bh / 2) * h)]
                boxes.append({"concept": concept, "label": concept.lower(),
                              "score": round(float(score), 4),
                              "box": [round(v, 2) for v in box]})
            out.append({"id": item["id"],
                        "seconds": round(time.monotonic() - started, 3),
                        "boxes": boxes})
        return {"items": out, "load_seconds": self.load_seconds,
                "info": {"model": DINO_REPO, "gpu": "T4",
                         "collect_score": COLLECT_SCORE}}


@app.cls(gpu=GPU, cpu=4, image=sam3_image, volumes={"/weights": weights},
         secrets=[modal.Secret.from_name("huggingface-secret")],
         min_containers=0, max_containers=1, scaledown_window=30,
         timeout=15 * 60, retries=0)
class Recover:
    @modal.enter()
    def load(self):
        from spyglass_engine.model import Sam3

        started = time.monotonic()
        self.model = Sam3(threshold=COLLECT_SCORE)
        self.load_seconds = round(time.monotonic() - started, 2)
        weights.commit()

    @modal.method()
    def segment(self, candidates):
        import io
        import urllib.request
        from collections import defaultdict

        from PIL import Image

        from spyglass_engine.export import rle

        by_image = defaultdict(list)
        for cand in candidates:
            by_image[(cand["image_id"], cand["url"])].append(cand)
        out = []
        for (image_id, url), cands in by_image.items():
            data = urllib.request.urlopen(url, timeout=60).read()
            image = Image.open(io.BytesIO(data)).convert("RGB")
            w, h = image.size
            torch = self.model.torch
            precision = torch.autocast(self.model.device, dtype=torch.bfloat16)
            with precision, torch.inference_mode():
                state = self.model.processor.set_image(image)
                for cand in cands:
                    started = time.monotonic()
                    x0, y0, x1, y1 = cand["box"]
                    # Official processor: normalized cxcywh geometric prompt.
                    norm_box = [(x0 + x1) / 2 / w, (y0 + y1) / 2 / h,
                                (x1 - x0) / w, (y1 - y0) / h]
                    self.model.processor.reset_all_prompts(state)
                    result = self.model.processor.add_geometric_prompt(
                        box=norm_box, label=True, state=state)
                    output = result if isinstance(result, dict) and "masks" in result else state
                    detections = []
                    for box, score, mask in zip(output["boxes"], output["scores"],
                                                output["masks"]):
                        detections.append({
                            "score": round(float(score.float()), 4),
                            "box": [round(float(v), 2) for v in box.float()],
                            "mask": rle(mask[0].cpu().numpy())})
                    out.append({**cand, "seconds": round(time.monotonic() - started, 3),
                                "detections": detections})
        return {"items": out, "load_seconds": self.load_seconds,
                "info": self.model.info}


@app.local_entrypoint()
def main(sample: str = "", recover: str = "", out: str = "/tmp/dino.json"):
    if recover:
        candidates = json.load(open(recover))
        result = Recover().segment.remote(candidates)
        # Pick best mask per candidate by box IoU with the DINO box.
        def box_iou(a, b):
            x0, y0 = max(a[0], b[0]), max(a[1], b[1])
            x1, y1 = min(a[2], b[2]), min(a[3], b[3])
            inter = max(0.0, x1 - x0) * max(0.0, y1 - y0)
            area = lambda r: max(0.0, r[2] - r[0]) * max(0.0, r[3] - r[1])
            union = area(a) + area(b) - inter
            return inter / union if union else 0.0

        for item in result["items"]:
            best = max(item["detections"],
                       key=lambda d: box_iou(d["box"], item["box"]), default=None)
            item["best"] = ({**best, "box_iou_with_prompt":
                             round(box_iou(best["box"], item["box"]), 4)}
                            if best else None)
            item["detections_returned"] = len(item.pop("detections"))
        json.dump(result, open(out, "w"))
        print(json.dumps({"recovered_candidates": len(result["items"]),
                          "load_seconds": result["load_seconds"]}))
    else:
        items = json.load(open(sample))
        result = Dino().predict.remote(items)
        json.dump(result, open(out, "w"))
        print(json.dumps({"images": len(result["items"]),
                          "boxes": sum(len(i["boxes"]) for i in result["items"]),
                          "load_seconds": result["load_seconds"]}))
