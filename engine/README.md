# spyglass engine

Images or videos plus text concepts in, annotated dataset out (COCO, YOLO detection, YOLO segmentation).
Discovery (`discover_app.py`, Modal app `spyglass-discover`) captions sampled frames with SAMTok-v2,
extracts object spans with GLiNER (category preserved), and returns concepts; the API verifies
ambiguous ones with Clef-2. Its submit endpoint takes the same job payload as the runner.
Proprietary: the engine and infrastructure are not open source and are not
published with the CLI. See ../LICENSING.md for the component map.

## Run locally (no GPU, no cost)

Needs `ffmpeg`/`ffprobe` on PATH, about 8 GB of free RAM and access to
[facebook/sam3](https://huggingface.co/facebook/sam3) (`hf auth login`).

```bash
uv venv --python 3.12 .venv && source .venv/bin/activate
uv pip install -r requirements-dev.txt --extra-index-url https://download.pytorch.org/whl/cpu --index-strategy unsafe-best-match
uv pip install --no-deps git+https://github.com/facebookresearch/sam3@e5c4f025d249bee7882e25251e6c331f3830d101
python -m spyglass_engine ./images --objects "hand,screwdriver" --format yolo-seg --output ./out/dataset
pytest -q tests        # the model is faked; ffmpeg is used for video tests
```

The API's runner is `RUNNER_SECRET=... python -m spyglass_engine.runner`. `RUNNER_SECRET` must match the
API's, and `RUNNER_PORT` sets the port (default 8788).

## Run on Modal (costs money)

`modal_service.py` is the deployed runner (`modal deploy modal_service.py`) and `discover_app.py` the
deployed discovery app (`modal deploy discover_app.py`); `.github/workflows/deploy.yml` deploys both.
`modal_app.py` is a one-off experiment script; see its docstring. Both select/extract frames before
inference; the experiment script passes that same selection to export after GPU inference so video probing
and decoding are not repeated.
Deployed guards, exactly as coded: the runner (`modal_service.py`) is an L4 (`GPU` in `modal_app.py`) with
8 CPU, `min_containers=0`, `max_containers=10`, `scaledown_window=30`, `timeout=60 * 60` (60 min) and
`retries=0`; discovery (`discover_app.py`) is a T4 with 4 CPU, `min_containers=0`, `max_containers=10`,
`scaledown_window=30`, `timeout=20 * 60` (20 min) and `retries=0`. Each submit endpoint is also capped at
`max_containers=10`. Nothing is kept warm in either app. (The one-GPU, 15 min, 100-images-per-run guards
belong to the `modal_app.py` experiment script only — `max_containers=1`, `timeout=15 * 60`,
`MAX_IMAGES = 100` — not to the deployed services.)
Set a spending limit in the Modal dashboard before the first run.

## Licence of the model

SAM 3 code and weights are under the [SAM License](https://github.com/facebookresearch/sam3/blob/main/LICENSE)
(read 2026-12-12): royalty-free use including hosting, redistribution only under the same licence, no military,
weapons, nuclear, espionage or sanctioned uses; privacy law applies to what you process. It is not an OSI
licence and Meta may amend it. Get legal review, and pass the use restrictions into spyglass's own terms,
before selling.

## Known limits

- Input folders diverge by entry point, deliberately: the engine CLI (`python -m spyglass_engine`, via
  `frames.collect`) reads a folder **recursively**, while the `spyglass` CLI collects only the folder's top
  level and warns that subdirectories are not read. Same folder, different file set — flatten first if the
  two must agree.
- Output tree depth is a contract with the API: delivered paths are root files plus one directory level (`images/`, `labels/`), because the API's `safePath` accepts at most one `/` and no dot-prefixed segment. Nesting deeper (e.g. per-split `train/val` folders) fails delivery with `400 bad_path` after inference; `tests/test_output_contract.py` pins the layout for every format.
- Instances are annotated per frame; no tracking.
- YOLO segmentation joins disconnected parts of each instance into one polygon with narrow seams (lossy: seam pixels added, holes filled, sub-polygon parts dropped; magnitude in the `polygon_conversion` block of report.json and manifest.json). COCO RLE is lossless.
- `--dedup` is a plain grey-level difference. It can drop a frame where only something small changed.
- On CPU the official code's hard-coded CUDA placements are redirected (see `model.py`); use it for checks, not production.

## Tuning (environment variables)

All optional; every default is the measured production behavior, and invalid
values fall back to the default instead of failing a job, except where noted.

| Variable | Default | Effect |
|---|---|---|
| `SPYGLASS_CONCEPT_BATCH` | unset = adaptive | Grounding-head batching: serial for 1–2 concepts, one batched pass at 3+. `0` forces serial (kill switch), `1` forces batched at any count. Any other value behaves as unset. |
| `SPYGLASS_CONCEPT_BATCH_SIZE` | unset = one pass | Caps concepts per batched pass. A memory valve for very large counts; chunking measured slower at 10 concepts, so it is not the default path. Values ≤ 1 clamp to 1; unparsable values are ignored. |
| `SPYGLASS_COMPILE` | off | `1`/`true`/`yes` opts into guarded `torch.compile` of the image tower. A lazy compile failure retries eagerly and stays eager for the process; a job never dies because an optimisation did. |
| `SPYGLASS_PREFETCH` | `min(32, cpu_count)` | Frames decoded ahead of inference. `0` or `1` turns pipelining off. Unparsable values fall back to the default. |
| `SPYGLASS_PREFETCH_BYTES` | 512 MiB | Byte budget for decoded frames held ahead of inference. A single frame larger than the budget is still admitted, alone. Unparsable values fall back to the default. |
| `SPYGLASS_FFMPEG_THREADS` | CPU count | Threads per ffmpeg decode, so a host can hand CPU to something else. `0`, empty or non-numeric leaves the CPU-count default. |
| `SPYGLASS_FFMPEG_HW` | software decoding | `auto`/`cuda`/`vaapi`/`qsv` (or `1`/`true`/`yes`/`on` for auto) opts into hardware decoding. `0`/`software`/`none`/`false`/`no` states the default. **No graceful fallback:** where device libraries are absent, hardware probing can abort the process — that is why it is opt-in, and unknown values are passed through to ffmpeg as-is. |
| `SPYGLASS_CAPTION_BATCH` | `8` (unset) | Discovery frames captioned per pass (baked into `discover_app.py` at deploy time). `0` rolls back to the legacy bf16 sequential path (`1`); `1` also means `8`; integers `> 1` cap at `8`. Unparsable values fall back to `1`. |
| `SPYGLASS_CAPTION_DTYPE` | `fp16` on `< sm80` (T4), `bf16` on Ampere+/CPU | Discovery captioner dtype override (`fp16`/`float16` or `bf16`/`bfloat16`) when batching is active (baked into `discover_app.py` at deploy time). Ignored when `SPYGLASS_CAPTION_BATCH=0` (rollback restores bf16 whole). |
| `SPYGLASS_TRITON_CACHE` | on (unset) | Persists the compiled Triton kernel cache for `discover_app.py` on the weights volume (seed-copy per container). `0` at deploy time rolls back to the per-container cache. |

## Benchmark scripts (`bench_*.py`)

Measurement code lives flat next to the package on purpose: results in
`../benchmarks/` cite these paths, so they are indexed here instead of moved.
GPU scripts cost money; read `../benchmarks/README.md` before running any.

Current:

- `bench_annotate_e2e.py` + `bench_annotate_e2e_modal.py` — end-to-end annotate
  A/B and tower/head profile (the e2e half is unit-tested with a fake model).
- `bench_concept_batch_gt_modal.py` + `bench_concept_batch_gt_score.py` +
  `bench_concept_batch_analysis.py` — concept-batching quality gate against
  ground truth; the score/analysis halves are local, no GPU, unit-tested.
- `bench_compile_modal.py` — guarded `torch.compile` A/B; the feature stays
  experimental and default-off.

Historical (results recorded in `../benchmarks/`, superseded; do not re-run
to re-derive what is already measured):

- `bench_concept_batch_modal.py` — round 1 latency/VRAM A/B.
- `bench_concept_batch_round2_modal.py` — round 2 numeric-divergence study.
- `bench_concept_batch_fp32_modal.py` — round 3 selective-fp32 scoring.
