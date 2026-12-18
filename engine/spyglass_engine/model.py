"""SAM 3, official implementation, image concept segmentation. No training, no changes to the model."""

import contextlib
import os
from collections import OrderedDict

from .frames import InputError

SAM3_COMMIT = "e5c4f025d249bee7882e25251e6c331f3830d101"
# Concepts per job are capped at 10, but the runner reuses one Sam3 across jobs:
# an unbounded text cache would pin device tensors for every concept ever seen.
MAX_CACHED_CONCEPTS = 64
CHECKPOINT_REPO = "facebook/sam3"
CHECKPOINT_REVISION = "3c879f39826c281e95690f02c7821c4de09afae7"
CHECKPOINT_FILE = "sam3.pt"
# forward_text returns seq-first features/embeds and batch-first mask; the
# concatenation axis per key is what turns cached single-concept encodings
# into one batched language input without re-encoding (see _language_batch).
_LANGUAGE_CAT_DIM = {"language_features": 1, "language_embeds": 1, "language_mask": 0}


ADAPTIVE_MIN_CONCEPTS = 3  # measured curve: batching loses at 2 (0.97x),
# wins from 3 (1.09x) and structurally from 4 (rounds 1-2, PR #38)


def _chunk_cap():
    """Explicit SPYGLASS_CONCEPT_BATCH_SIZE cap, or None for one pass.

    pred_masks is ~33 MB per concept in bf16; the cap is a memory
    valve for very large concept counts, not the default path
    (chunking measured slower with VRAM to spare at 10 concepts).
    """
    raw = os.environ.get("SPYGLASS_CONCEPT_BATCH_SIZE", "").strip()
    if not raw:
        return None
    try:
        size = int(raw)
    except ValueError:
        return None
    return size if size > 1 else 1


def concept_batch_size():
    """Grounding-head batching strategy, from SPYGLASS_CONCEPT_BATCH.

    Default (unset): "adaptive" — serial for 1-2 concepts, one batched
    pass at 3+, no client configuration. Validated 2026-12-14: speed
    curve measured rounds 1-2, GT quality gate preliminary (50 images)
    and independent validation (300 images, seed 20261214) both inside
    pre-declared non-inferiority margins; the numeric equivalence
    gate2 failed narrowly and stays recorded as failed — divergence is
    bf16 batch-shape numerics predating scoring, with no measured GT
    quality cost. Kill switch: SPYGLASS_CONCEPT_BATCH=0 forces the
    serial path. SPYGLASS_CONCEPT_BATCH=1 forces batched at any count.
    SPYGLASS_CONCEPT_BATCH_SIZE caps concepts per pass in either
    batched mode.
    """
    flag = os.environ.get("SPYGLASS_CONCEPT_BATCH", "").strip()
    if flag == "0":
        return 1  # kill switch: serial, one pass per concept
    if flag == "1":
        return _chunk_cap()  # forced batched; None = all in one pass
    return "adaptive"


def resolve_concept_chunk(setting, n_concepts):
    """Concepts per grounding pass for one call, from the strategy."""
    if setting == "adaptive":
        if n_concepts < ADAPTIVE_MIN_CONCEPTS:
            return 1
        return _chunk_cap() or n_concepts
    return setting or n_concepts


def describe_concept_strategy(setting, n_concepts):
    """JSON-safe record of the grounding path one job actually takes.

    The configured setting alone cannot answer "serial or batched?" after
    the fact — under the adaptive default the answer depends on the
    concept count, and a chunk cap changes the pass layout again. This
    resolves all three into the record the pipeline stamps into the job
    report and manifest, so the path is confirmable per job instead of
    inferred from the deployment. `setting` is the raw
    concept_batch_size() value ("adaptive", 1 for the kill switch, None
    for forced batched, or an int chunk cap).
    """
    chunk = min(resolve_concept_chunk(setting, n_concepts), n_concepts)
    return {
        "mode": "batched" if chunk > 1 else "serial",
        "setting": setting,
        "concepts": n_concepts,
        "chunk_size": chunk,
        "passes_per_frame": -(-n_concepts // chunk),
    }


def compile_enabled(env=None):
    """SPYGLASS_COMPILE=1 opts in. Default off: compile is measured, not assumed."""
    return (os.environ if env is None else env).get("SPYGLASS_COMPILE", "").strip().lower() in ("1", "true", "yes")


class GuardedCompile:
    """torch.compile with a fallback for its lazy failure mode.

    torch.compile returns fine and the error surfaces on the first compiled
    call, mid-job. This wrapper catches that first failure, retries the same
    call eagerly, and stays eager for the rest of the process, remembering
    why. A job never dies because an optimisation did.
    """

    def __init__(self, torch, fn, name):
        self.name = name
        self._fn = fn
        self._compiled = torch.compile(fn)
        self.failed = False
        self.failure = None

    def __call__(self, *args, **kwargs):
        if self.failed:
            return self._fn(*args, **kwargs)
        try:
            return self._compiled(*args, **kwargs)
        except Exception as exc:  # lazy compile errors land here, not at wrap time
            self.failed = True
            self.failure = f"{type(exc).__name__}: {exc}"
            return self._fn(*args, **kwargs)

    def status(self):
        return {"failed": self.failed, "failure": self.failure}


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


MAX_PROMPT_TOKENS = 30  # SAM 3 text context is 32 tokens incl. SOT/EOT; beyond that it truncates silently


def check_prompt_tokens(tokenizer, prompts):
    """Reject prompts the text encoder would silently truncate (tokens[:32]).

    The manifest records the prompt as what was used, so a truncated prompt
    would make the dataset lie about its own provenance. encode() excludes
    SOT/EOT, hence 30. Raises InputError (a ValueError subclass) so the runner
    surfaces the message to the caller rather than masking it."""
    for prompt in prompts:
        count = len(tokenizer.encode(prompt))
        if count > MAX_PROMPT_TOKENS:
            raise InputError(
                f"detection prompt {prompt!r} is {count} model tokens; "
                f"the limit is {MAX_PROMPT_TOKENS} (the text encoder truncates beyond it)")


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
        from sam3.model import box_ops
        from sam3.model.data_misc import interpolate
        from sam3.model.sam3_image_processor import Sam3Processor
        from sam3.model_builder import build_sam3_image_model

        self.torch = torch
        self._box_ops = box_ops
        self._interpolate = interpolate
        self.device = device or ("cuda" if torch.cuda.is_available() else "cpu")
        checkpoint = hf_hub_download(CHECKPOINT_REPO, CHECKPOINT_FILE, revision=CHECKPOINT_REVISION)
        with self._placement():
            model = build_sam3_image_model(checkpoint_path=checkpoint, load_from_HF=False, device=self.device)
            self.processor = Sam3Processor(model, device=self.device, confidence_threshold=threshold)
        # The two calls that dominate a frame, bound once. Profiled 2026-12-14
        # (benchmarks/results/2026-12-14-annotate-e2e-prefetch-ab.json): image
        # tower 57% of inference, grounding head 41% at 2 concepts. Only the
        # tower compiles: the head's geometry encoder calls pin_memory on a
        # fake tensor under Dynamo and hard-fails (measured 2026-12-14,
        # benchmarks/results/2026-12-14-torch-compile-ab.json) — the guard
        # caught it and fell back, but paying the failed attempt per process
        # is waste, so the head stays eager.
        self._encode_image = model.backbone.forward_image
        self._forward_grounding = model.forward_grounding
        self._compile_wrappers = {}
        if compile_enabled() and self.device == "cuda":
            self._encode_image = GuardedCompile(torch, self._encode_image, "image_tower")
            self._compile_wrappers = {"image_tower": self._encode_image}
        self._tokenizer = model.backbone.language_backbone.tokenizer
        self._language = OrderedDict()
        self._dummy_prompt = None
        self._find_stages = {}  # concepts-per-pass -> (FindStage, dummy prompt)
        self.concept_batch = concept_batch_size()
        self.last_concept_strategy = None  # set per call; see describe_concept_strategy
        self.info = {"model": "SAM 3", "code_commit": SAM3_COMMIT, "checkpoint": f"{CHECKPOINT_REPO}/{CHECKPOINT_FILE}",
                     "checkpoint_revision": CHECKPOINT_REVISION, "device": self.device, "precision": "bfloat16",
                     "score_threshold": threshold, "concept_batch": self.concept_batch,
                     "torch_compile": bool(self._compile_wrappers)}

    def compile_status(self):
        """Per-stage compile state, so a silent fallback is visible in reports."""
        return {name: wrapper.status() for name, wrapper in self._compile_wrappers.items()}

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

    def validate_prompts(self, prompts):
        """Reject any prompt over MAX_PROMPT_TOKENS before extracting or encoding frames."""
        uncached = [prompt for prompt in prompts if prompt not in self._language]
        if uncached:
            check_prompt_tokens(self._tokenizer, uncached)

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
        check_prompt_tokens(self._tokenizer, [concept])
        with self._placement(), self.torch.autocast(self.device, dtype=self.torch.bfloat16), \
                self.torch.inference_mode():
            cached = {key: value.detach() for key, value in
                      self.processor.model.backbone.forward_text([concept], device=self.device).items()}
        self._language[concept] = cached
        while len(self._language) > MAX_CACHED_CONCEPTS:
            self._language.popitem(last=False)
        return cached

    def _language_batch(self, concepts):
        """Cached per-concept text encodings concatenated into one language input.

        forward_text pads to a fixed context length, so a single-concept
        encoding (32, 1, 256) / (1, 32) concatenates exactly; the tensors the
        head sees are bit-for-bit the serial ones, only stacked. Encoding the
        list jointly per frame would throw the cache away and repay the text
        tower every frame.
        """
        parts = [self._language_outputs(concept) for concept in concepts]
        unknown = set(parts[0]) - set(_LANGUAGE_CAT_DIM)
        if unknown:
            raise ValueError(f"forward_text returned keys with no batch axis: {sorted(unknown)}")
        return {key: self.torch.cat([part[key] for part in parts], dim=_LANGUAGE_CAT_DIM[key])
                for key in parts[0]}

    def _find_stage(self, count):
        """(FindStage, dummy prompt) routing `count` concepts over one frame.

        The grounding head's batch is a set of find-queries by design — this
        is the official training collator's layout (img_ids all pointing at
        the one image, text_ids arange over the prompt batch), not a hack.
        Only Sam3Processor pins it to one prompt. Cached per count (1..10).
        """
        if not hasattr(self, "_find_stages"):
            self._find_stages = {}
        if count not in self._find_stages:
            factory = getattr(self, "_find_stage_factory", None)
            if factory is None:
                from sam3.model.data_misc import FindStage as factory

            find_stage = factory(
                img_ids=self.torch.zeros(count, device=self.device, dtype=self.torch.long),
                text_ids=self.torch.arange(count, device=self.device, dtype=self.torch.long),
                input_boxes=None, input_boxes_mask=None, input_boxes_label=None,
                input_points=None, input_points_mask=None)
            dummy = self.processor.model._get_dummy_prompt(num_prompts=count)
            self._find_stages[count] = (find_stage, dummy)
        return self._find_stages[count]

    def _detections(self, class_id, probs, boxes, masks, width, height, score_digits=4,
                    presence=None, threshold=None):
        """One concept's slice of a grounding output -> detection dicts.

        Shared by the serial and batched paths, so the A/B measures the head
        and nothing else. probs/boxes/masks are (queries,), (queries, 4),
        (queries, h, w) for this concept only.

        probs is the per-query localization score (sigmoid of pred_logits)
        and presence the per-concept concept-presence score (sigmoid of
        presence_logit_dec, a scalar tensor): the keep rule and the legacy
        `score` use their product, exactly as before, while the two factors
        and the unrounded product ride along as telemetry so score-vs-error
        analysis can tell a weak localization from a weak presence.
        presence=None is the legacy combined-probs call (bench harnesses
        that captured combined scores): the factors are then unknown and
        exported as None, never fabricated.
        """
        combined = probs * presence if presence is not None else probs
        # threshold=None is the delivery rule; the experimental Contrast
        # pass measures competitors below it (see contrast.py) without
        # moving what annotate delivers.
        keep = combined > (self.processor.confidence_threshold
                           if threshold is None else threshold)
        boxes = self._box_ops.box_cxcywh_to_xyxy(boxes[keep]) * \
            self.torch.tensor([width, height, width, height], device=self.device)[None, :]
        masks = self._interpolate(masks[keep].unsqueeze(1), (height, width),
                                  mode="bilinear", align_corners=False).sigmoid() > 0.5
        presence_value = float(presence.float()) if presence is not None else None
        return [{"class_id": class_id,
                 "score": round(float(score.float()), score_digits)
                 if score_digits is not None else float(score.float()),
                 "localization_score": float(local.float())
                 if presence is not None else None,
                 "concept_presence_score": presence_value,
                 "combined_score": float(score.float()),
                 "box": [round(float(v), 2) for v in box.float()],
                 "mask": mask[0].cpu().numpy()}
                for box, local, score, mask in zip(
                    boxes, probs[keep], combined[keep], masks, strict=True)]

    def _ground(self, backbone_out, concepts, class_offset, width, height, score_digits=4,
                threshold=None):
        """One grounding pass for `concepts` (a chunk), detections in order."""
        backbone_out.update(self._language_batch(concepts))
        find_stage, dummy = self._find_stage(len(concepts))
        output = self._forward_grounding(backbone_out=backbone_out, find_input=find_stage,
                                         geometric_prompt=dummy, find_target=None)
        # (concepts, queries): presence is per concept, as in the serial path.
        localization = output["pred_logits"].sigmoid().squeeze(-1)
        presence = output["presence_logit_dec"].sigmoid().squeeze(-1)
        detections = []
        for index in range(len(concepts)):
            detections += self._detections(class_offset + index, localization[index],
                                           output["pred_boxes"][index],
                                           output["pred_masks"][index], width, height,
                                           score_digits, presence=presence[index],
                                           threshold=threshold)
        return detections

    def contrast(self, image, competitors):
        """Experimental Contrast competitor pass (see contrast.py).

        A separate grounding pass at the measurement threshold, scores
        unrounded, class_id indexing `competitors`. Separate on purpose:
        folding competitors into the annotate call would change the batched
        grounding shape the delivered annotations were computed under, and
        Contrast must never move the dataset it describes. The cost is one
        extra image-tower + grounding pass per frame that has a person
        annotation; reusing the annotate backbone is a later optimisation,
        to be measured before it is claimed.
        """
        from .contrast import MEASUREMENT_THRESHOLD

        return self._predict(image, competitors, score_digits=None,
                             threshold=MEASUREMENT_THRESHOLD, stamp_strategy=False)

    def __call__(self, image, concepts, score_digits=4):
        return self._predict(image, concepts, score_digits=score_digits)

    def _predict(self, image, concepts, score_digits=4, threshold=None,
                 stamp_strategy=True):
        # score_digits=None exports the unrounded score: benchmarks re-score
        # operating points offline and must reproduce the strict
        # probs > threshold keep rule exactly, which 4-decimal rounding
        # breaks for detections landing on a threshold.
        # Validate any uncached prompt before paying the vision backbone cost,
        # so direct callers (outside pipeline.annotate) also fail fast.
        self.validate_prompts(concepts)
        # The image embedding is computed once and reused for every concept.
        torch = self.torch
        processor = self.processor
        detections = []
        with self._placement(), torch.autocast(self.device, dtype=torch.bfloat16), torch.inference_mode():
            if hasattr(image, "image"):  # pipeline.ModelInput
                width, height = image.width, image.height
            else:
                width, height = image.size
            backbone_out = self._encode_image(self._pixels(image))
            chunk = resolve_concept_chunk(
                getattr(self, "concept_batch", 1), len(concepts))
            # Stamped before branching so the record describes the path
            # this call takes, even if a later frame fails. The Contrast
            # pass does not stamp: concept_batching describes the annotate
            # pass that produced the dataset, not the measurement after it.
            if stamp_strategy:
                self.last_concept_strategy = describe_concept_strategy(
                    getattr(self, "concept_batch", 1), len(concepts))
            if chunk > 1 and len(concepts) > 1:
                # All concepts (or chunks of them) in one grounding pass each:
                # same backbone_out, language inputs stacked from the cache.
                # No attention crosses concepts in the head; only bf16 kernel
                # tiling changes with batch shape. Fails loud, no fallback.
                for start in range(0, len(concepts), chunk):
                    detections += self._ground(backbone_out, concepts[start:start + chunk],
                                               start, width, height, score_digits,
                                               threshold=threshold)
                return detections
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
                localization = output["pred_logits"].sigmoid().squeeze(-1)
                presence = output["presence_logit_dec"].sigmoid().squeeze(-1)
                detections += self._detections(class_id, localization[0],
                                               output["pred_boxes"][0],
                                               output["pred_masks"][0], width, height,
                                               score_digits, presence=presence[0],
                                               threshold=threshold)
        return detections
