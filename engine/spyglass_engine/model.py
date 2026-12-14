"""SAM 3, official implementation, image concept segmentation. No training, no changes to the model."""

import contextlib
from collections import OrderedDict

SAM3_COMMIT = "e5c4f025d249bee7882e25251e6c331f3830d101"
# Concepts per job are capped at 10, but the runner reuses one Sam3 across jobs:
# an unbounded text cache would pin device tensors for every concept ever seen.
MAX_CACHED_CONCEPTS = 64
CHECKPOINT_REPO = "facebook/sam3"
CHECKPOINT_REVISION = "3c879f39826c281e95690f02c7821c4de09afae7"
CHECKPOINT_FILE = "sam3.pt"


def _cpu_only():
    """The official code hard-codes "cuda" in a few places. On a machine without a GPU, redirect those
    device requests to the CPU. This changes where tensors live, not the computation, and is never used on GPU."""
    import torch
    from torch.overrides import TorchFunctionMode

    class CudaToCpu(TorchFunctionMode):
        def __torch_function__(self, func, types, args=(), kwargs=None):
            kwargs = dict(kwargs or {})
            if str(kwargs.get("device", "")).startswith("cuda"):
                kwargs["device"] = "cpu"
            if func in (torch.Tensor.cuda, torch.Tensor.pin_memory):
                return args[0]
            args = tuple("cpu" if isinstance(a, str) and a.startswith("cuda") else a for a in args)
            return func(*args, **kwargs)

    return CudaToCpu()


class Sam3:
    """predict(image, concepts) -> detections, for the pipeline.

    The text encoding of each concept is paid once instead of once per frame (the
    language tower never looks at the image), in a bounded LRU cache. The input
    transform is the processor's own, applied on the device exactly as
    Sam3Processor.set_image applies it — resizing on CPU would round differently
    from the CUDA kernel and change the backbone's input pixels.
    """

    prepared_input = True

    def __init__(self, device=None, threshold=0.5):
        import torch
        from huggingface_hub import hf_hub_download
        from sam3.model.sam3_image_processor import Sam3Processor
        from sam3.model_builder import build_sam3_image_model

        self.torch = torch
        self.device = device or ("cuda" if torch.cuda.is_available() else "cpu")
        checkpoint = hf_hub_download(CHECKPOINT_REPO, CHECKPOINT_FILE, revision=CHECKPOINT_REVISION)
        with self._placement():
            model = build_sam3_image_model(checkpoint_path=checkpoint, load_from_HF=False, device=self.device)
            self.processor = Sam3Processor(model, device=self.device, confidence_threshold=threshold)
        # The two calls that dominate a frame, bound once.
        self._encode_image = model.backbone.forward_image
        self._forward_grounding = model.forward_grounding
        self._language = OrderedDict()
        self._dummy_prompt = None
        self.info = {"model": "SAM 3", "code_commit": SAM3_COMMIT, "checkpoint": f"{CHECKPOINT_REPO}/{CHECKPOINT_FILE}",
                     "checkpoint_revision": CHECKPOINT_REVISION, "device": self.device, "precision": "bfloat16",
                     "score_threshold": threshold}

    def _placement(self):
        return _cpu_only() if self.device == "cpu" else contextlib.nullcontext()

    def _pixels(self, image):
        """The processor's transform: (1, 3, 1008, 1008) float32 in [-1, 1] on the device.

        Byte-for-byte what Sam3Processor.set_image feeds the backbone: the uint8
        tensor moves to the device first, then the processor's own transform
        (Resize, ToDtype, Normalize) runs there. Resizing on CPU instead would use
        torchvision's integer kernel (round-half-up on AVX2/AVX-512) where CUDA
        interpolates in float (round-half-even) — different backbone pixels.
        """
        from torchvision.transforms import v2

        pil = image.image if hasattr(image, "image") else image  # pipeline.ModelInput or PIL
        tensor = v2.functional.to_image(pil).to(self.device)
        return self.processor.transform(tensor).unsqueeze(0)

    def _language_outputs(self, concept):
        """The text prompt encoded once, then reused from a bounded LRU cache.

        Identical features do not need a second forward, but the runner reuses this
        instance across jobs, so retention is capped: past MAX_CACHED_CONCEPTS the
        least recently used concept's tensors are dropped.
        """
        cached = self._language.get(concept)
        if cached is not None:
            self._language.move_to_end(concept)
            return cached
        with self._placement(), self.torch.autocast(self.device, dtype=self.torch.bfloat16), \
                self.torch.inference_mode():
            cached = {key: value.detach() for key, value in
                      self.processor.model.backbone.forward_text([concept], device=self.device).items()}
        self._language[concept] = cached
        while len(self._language) > MAX_CACHED_CONCEPTS:
            self._language.popitem(last=False)
        return cached

    def __call__(self, image, concepts, score_digits=4):
        # score_digits=None exports the unrounded score: benchmarks re-score
        # operating points offline and must reproduce the strict
        # probs > threshold keep rule exactly, which 4-decimal rounding
        # breaks for detections landing on a threshold.
        # The image embedding is computed once and reused for every concept.
        import torch
        from sam3.model import box_ops
        from sam3.model.data_misc import interpolate

        processor = self.processor
        detections = []
        with self._placement(), torch.autocast(self.device, dtype=torch.bfloat16), torch.inference_mode():
            if hasattr(image, "image"):  # pipeline.ModelInput
                width, height = image.width, image.height
            else:
                width, height = image.size
            backbone_out = self._encode_image(self._pixels(image))
            if self._dummy_prompt is None:
                self._dummy_prompt = processor.model._get_dummy_prompt()
            for class_id, concept in enumerate(concepts):
                # Exactly what Sam3Processor.set_text_prompt does, with the per-concept text
                # encoding cached and the head's post-processing inlined: one reset, one
                # backbone pass per frame and one grounding pass per concept, as before.
                processor.reset_all_prompts({"backbone_out": backbone_out})
                backbone_out.update(self._language_outputs(concept))
                output = self._forward_grounding(backbone_out=backbone_out, find_input=processor.find_stage,
                                                 geometric_prompt=self._dummy_prompt, find_target=None)
                probs = (output["pred_logits"].sigmoid()
                         * output["presence_logit_dec"].sigmoid().unsqueeze(1)).squeeze(-1)
                keep = probs > processor.confidence_threshold
                boxes = box_ops.box_cxcywh_to_xyxy(output["pred_boxes"][keep]) * \
                    torch.tensor([width, height, width, height], device=self.device)[None, :]
                masks = interpolate(output["pred_masks"][keep].unsqueeze(1), (height, width),
                                    mode="bilinear", align_corners=False).sigmoid() > 0.5
                for box, score, mask in zip(boxes, probs[keep], masks):
                    value = float(score.float())
                    detections.append({"class_id": class_id,
                                       "score": round(value, score_digits)
                                       if score_digits is not None else value,
                                       "box": [round(float(v), 2) for v in box.float()],
                                       "mask": mask[0].cpu().numpy()})
        return detections
