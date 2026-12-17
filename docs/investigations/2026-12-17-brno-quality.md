# Brno blind test: quality investigation — tests, replay tool, checked numbers

Status: offline investigation, US$0 spent. No production change in this PR: it lands
characterisation tests, an offline ranking-replay tool with its own tests and CI step,
and this record. Claims are tagged **[confirmed]** (read in code, a recorded benchmark,
or measured offline on the Brno/Maribor outputs), **[hypothesis]**, or **[not verified]**.
Benchmark figures were re-checked against `benchmarks/latest.json` and match
(Clef-2 23.2% / 26.0% / 95.5%, class-vs-detection-prompt F1 0.517 → 0.251,
COCO top-10 precision 0.3 / recall 0.075).

The Brno and Maribor discovery/annotate outputs exist in the working workspace; they
are **not** in this repository. Whether to commit a sanitised fixture (candidates /
concepts only, no job or discovery ids, no balance) is an open decision — see
"What unblocks the next round". Nothing below depends on files being sent anywhere.

## 1. Account isolation (E01) — design holds locally, 10/10

- **[confirmed]** Cross-account access is denied on the routes exercised: another
  account gets 404 on a finished job's result, result files and progress, and 401
  without a token; a logged-out or unknown token reaches nothing (new tests in
  `api/test/api.test.mjs`, alongside the existing job/discovery isolation tests).
  This is evidence of no leak on those paths, not a proof.
- **[confirmed]** One account per email is by design (`issueGrant`,
  `api/src/index.ts`): a new email is a new account with exactly the grant; an
  existing email reuses the account, adds the grant and replaces the link. A tester
  landing in an existing account with its balance and history is that design working
  when the invite was issued to an address already in use.
- **[confirmed]** Same `ref` is idempotent, including 4 concurrent issues in the
  local harness (grant once, one link). Concurrency in the local harness does not
  prove production D1 under real concurrency.
- A local two-account matrix (fresh emails, exact grant, idempotent replay,
  existing-account headline and resulting balance, cross-account job/dataset/
  discovery access, rotated invite, concurrent issue, CLI session replacement)
  passed 10/10. Not covered locally: production storage under real concurrency, and
  the deployed Worker being this code. The production proof is a genuinely new
  guest completing onboarding.

## 2. Agent onboarding (E02) — textual causes, addressed separately

- **[confirmed]** The onboarding block recurred after the 2026-12-16 mitigations.
  The inventory of residual textual causes (setup document carrying the whole
  dataset flow, consent as a closing clause instead of an opening gate, a
  non-visible fragmented prompt in the page script, provenance nowhere stated) led
  to a text-only change landed separately: connection-only join document,
  authorization gate before any command, readable prompt, verifiable package
  provenance, and a recovery authorization the holder can paste.
- **[hypothesis]** That this removes the block. The classifier involved is opaque
  and the sample is tiny; only a genuinely new guest passing proves it. Nothing in
  this PR changes onboarding text.

## 3. Discovery ranking (E03, E04) — selection is the top-10 problem

- **[confirmed]** Class selection is frequency-first: `suggestedNames`
  (`api/src/index.ts`) and the CLI sort order by `frames_seen`, then verified, then
  category evidence, then name, cut at 10. Ubiquitous structure (building / window /
  roof) outranks rarer objects by construction. The discovery prompt is dense
  grounded captioning, not taxonomy extraction (`engine/spyglass_engine/discover.py`).
- **[confirmed]** On 20 COCO images / 40 reference categories the pipeline reached
  recall 0.775 over *all* candidates but top-10 recall 0.075 / precision 0.3 (bf16)
  and 0.05 / 0.2 (fp16) (`benchmarks/results/2026-12-15-captioner-product-quality.json`;
  caveat: COCO lacks shirt/helmet/pants). Selection loses most of what generation
  found; generation dominates the tail (70–78% singletons in Brno/Maribor, and some
  wanted classes are never generated at all). A ranking cannot fix a candidate that
  does not exist.
- **[confirmed, offline replay on the real outputs]** Brno (107 candidates) and
  Maribor (124), against the classes the agent actually chose, with the gate
  declared before measuring (≥6/8 chosen classes in Brno top-10, ≥4/6 in Maribor,
  zero fragments/text, ≤2 structure/material/part slots, nothing removed):
  current `suggested` scores 4/8 and 2/6; `experimental_suggestion`
  (warnings-first) scores 4/8 and **1/6 — worse than current on Maribor, so it
  should not become the default**; diversity alone and verified-first also fail.
  One variant — soft nature penalty plus diversity, no blacklist, subtypes kept
  distinct — passes both (6/8 and 4/6, one structure slot each). Declared
  weaknesses: one threshold was adjusted after looking at Maribor, so the gate is
  weak evidence until validated outside this regression set; near-duplicate
  subtypes (sedan/car/suv) still coexist. **Not implemented**; validation on a
  video outside the regression set needs a new discovery run and a spend decision.
- The replay tool (`benchmarks/replay/ranking-replay.mjs`) reproduces the recorded
  `suggested` and `experimental_suggestion` exactly on the real Brno output. Its
  only committed fixture is synthetic and proves the tool runs, nothing about
  quality. Input that yields zero usable candidates is an error (exit 2), never a
  0.00 measurement; without `--truth` it compares rankings and does not measure
  quality. Not doing: a global blacklist (building inspection and robotics want
  exactly those classes), and no discovery-model research is reopened by this
  document — that front stays paused by decision.

## 4. Annotation quality — duplicates measured, error rates not derivable

- **[confirmed]** "0 duplicates" at IoU ≥ 0.9 is true and nearly empty: Brno has
  255 intra-class pairs at IoU 0.5–0.9 and 1,223 nested part–whole pairs
  (facade ⊃ storefront ⊃ sign). Cross-class IoU ≥ 0.5 is only 23 pairs.
- **[confirmed]** Risk indicators computable from delivered fields separate known
  failure modes: `person` boxes ≥80% contained in a `sign` box (≥2 and ≥25% of the
  frame's persons) fired on exactly 4 frames, all 4 with printed people, 0 on
  controls. Coverage/density indicators for `tree`, `sign`, `street lamp` also
  passed their pre-declared checks. These are risk flags for a report, never error
  rates.
- **[confirmed, negative]** No precision/recall is derivable from the delivered
  dataset: there is no ground truth, and scores are truncated at the 0.5 collection
  threshold (`engine/spyglass_engine/model.py`), so a threshold sweep on stored
  output measures retention only (e.g. >0.65 retains 64.8% Brno / 67.6% Maribor).
  The only valid threshold curve is the saved COCO sweep (F1 maximum at 0.65,
  review-minutes minimum at 0.4) — insufficient to move the 0.5 default. A second
  VLM over every box already failed its test (Clef-2 above); do not re-run it.
  Selective `--prompt` stays a hypothesis needing an A/B with ground truth or a
  counterfactual; the F1 0.517 → 0.251 result says never apply it to everything.

## 5. Media architecture (E07) — frames cut bytes 283×, serial still loses

- **[confirmed]** Discovery uses at most 20 frames (`LIMITS.discoverFrames`) but
  the whole video is uploaded first (2 GiB limit). Measured on Brno: 20 discovery
  frames are 4.59 MB against the 1.3 GB video (283× fewer bytes); 900 annotate
  frames are the same bytes as delivered (−0.08%). Annotations-only download is
  20× smaller than the full dataset.
- **[confirmed, negative]** Serially extracting and uploading 900 frames loses to
  uploading the video on the measured machine. The gain needs overlap: speculative
  frame extraction during discovery (frames do not depend on classes) gives an
  estimated −32% wall time on long video, with explicit assumptions. Crossover
  rules are measured (frames lose above ~1.34 fps at this bitrate/quality, and for
  very short video), so any implementation needs a per-file rule with full-upload
  fallback, a `files: 200` limit workaround, and an ffmpeg availability story on
  the agent's machine. **Not implemented**; first performance front after real
  users, not a beta blocker.
- **[hypothesis]** Presigned direct upload removes the Worker from the byte path.
  Nobody has measured the Worker as the bottleneck; A/B before building.

## 6. Dataset report and splits

- Empty frames are mixed true negatives and misses; report them with samples, do
  not drop or discount them.
- Keep datasets `unsplit` unless there are independent videos; random frame splits
  from one video leak.

## What unblocks the next round (corrected)

- The Brno/Maribor JSONs already exist in the workspace. The decision is whether
  to commit a **sanitised fixture** (candidates/concepts only) so the replay runs
  on a real case in CI, or keep real outputs out of the public repository. Raw
  files should not be committed: they carry job/discovery/container ids and a
  balance.
- `annotate.json` is a job summary with **no scores**; it does not unblock a
  threshold sweep. That needs the delivered COCO `annotations.json` scores, and
  even then, without ground truth, only retention is measurable. A criterion of
  the form "precision up, recall drop ≤ 2 points" is **not measurable** offline
  and must not be pre-declared as if it were; use retention curves, the COCO
  sweep, or a hand-labelled sample with the taxonomy written first.
- Ranking validation outside the regression set needs one new discovery on a
  different video (small spend, owner's call) scored against the same pre-declared
  gate without re-tuning.

## Remaining experiments (measurable criteria only)

| What | Cost | Criterion declared before running |
|---|---|---|
| Production isolation proof (genuinely new guest) | US$0 | New-account headline, exact grant, empty jobs, balance confirmed |
| Ranking variant validation outside regression | small, approval needed | Same gate as §3, no threshold re-tuning |
| Discovery+annotate in frames (prototype) | engineering | Overlapped path cuts ≥25% wall time on long video, full-upload fallback intact |
| Risk indicators in the dataset report | engineering, small | Indicators from §4 with definitions and thresholds written in the report |
| Hand-labelled Brno sample | human hours | ±5 pp on major classes; rare classes declared without estimate |

Held-out rule: pick prompts, thresholds and rankings on development videos only;
Brno and Maribor are regression cases, not both dev and test set.
