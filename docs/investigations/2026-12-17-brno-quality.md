# Brno blind test: quality and architecture investigation (round 1)

Status: round 1, free and offline only. No production change, no deploy, no paid run.
Every claim is tagged **[confirmed]** (read in code or in a recorded benchmark, with a pointer),
**[hypothesis]** (plausible, untested) or **[not verified]** (could not be checked here).
An outside review (pasted by Lucas) seeded this list; its figures that touch our own benchmarks
were re-checked against `benchmarks/latest.json` and match (Clef-2 23.2% / 26.0% / 95.5%,
SKILL.md F1 0.517 → 0.251, COCO top-10 precision 0.3 / recall 0.075).

## What this round could not do
- The Brno `discover.json`, `annotate.json`, ground truth, ledger and Modal invoice are **not in this
  repository**. Anything about Brno-specific counts (13,579 annotations, 59 empty frames, class shares)
  comes from the report text and is **[not verified]** here. **To run E03/E05 on Brno, drop the two JSON
  files somewhere local and point `benchmarks/replay/ranking-replay.mjs` at them.**
- The deployed CLI in the test (0.16.2 per the review) was not compared with this tree.

## 1. Security and isolation (E01)
- **[confirmed]** Cross-account access is denied on every job route we can reach: get/cancel/start/
  result/delete/upload (existing test), result *file* download and balance (new), discovery_id and
  `/v1/discoveries/:id` of another account (existing), logged-out/unknown tokens (new).
  100/100 API tests pass locally on this branch. This is evidence of no leak on those paths, not a proof.
- **[confirmed]** One account per email is by design (`issueGrant`, `api/src/index.ts`): a repeated email
  reuses the account, adds the grant and replaces the link. So "the tester landed in an existing account"
  is consistent with the design if the invite was issued to an address already in use. Whether that
  happened on Brno is **[not verified]**: it needs the ledger.
- **[confirmed]** Same `ref` is idempotent, including 4 concurrent issues (grant once, one link). New.
- **[confirmed, finding F-INVITE-REUSE]** `POST /v1/auth/invite` mints a new token on every call with no
  use limit and no expiry; the link works until someone replaces it. The same invite code also approves
  device logins at `/activate`, so a single-use fix must cover both redemption paths, not just
  `/v1/auth/invite`. It is a permanent credential posted in chat. Pinned by a characterisation test.
  Fix options (not done): single-use redemption that swaps the link for a session, or a short TTL.
  This changes onboarding behaviour, so it needs your call.
- **[confirmed]** Session tokens have no expiry either: `tokens` (`api/schema.sql`) has no expiry column
  and the auth lookup checks only the hash. Logout deletes the one token presented; other tokens minted
  from the same invite keep working.

## 2. Agent onboarding (E02)
- **[not verified]** The exact refusal reason in the blind test is unknown without the transcript.
- **[hypothesis]** Indirect-prompt-injection defences are the likely cause: a page that tells an agent to
  install software, authenticate and spend. `cli/SKILL.md` already separates setup from spending and
  treats workspace files as untrusted. Needs per-agent runs (Claude Code, Codex, Antigravity, plain
  terminal) with one small video, recording where each asks for approval. Free apart from the invite.
- **[confirmed]** The CLI is published on npm as `@spyglass-ai/cli` (`cli/SKILL.md` installs it from
  there) by `.github/workflows/publish-cli.yml` with npm OIDC after green CI on `main`, so provenance
  is already the mechanism in place, not a future step.

## 3. Discovery ranking (E03, E04)
- **[confirmed]** Class selection is frequency-first: `suggestedNames` (`api/src/index.ts`) and the CLI
  sort (`cli/src/index.ts`) order by `frames_seen`, then verified, then category evidence, then name,
  cut at 10. `cli/SKILL.md` says "chosen by frequency ranking alone". Ubiquitous structure
  (building/window/roof) outranks rarer objects by construction.
- **[confirmed]** The discovery prompt is dense grounded captioning, not taxonomy extraction
  (`engine/spyglass_engine/discover.py:17`). Phrase quality is already recorded as unclean
  (`2026-12-13-samtok-discovery.json` notes).
- **[confirmed, our own number]** On 20 COCO images / 40 reference categories the pipeline reached
  recall 0.775 over *all* candidates but top-10 recall 0.075 / precision 0.3 (bf16) and 0.05 / 0.2 (fp16
  batch 8) (`2026-12-15-captioner-product-quality.json`). Caveat from that file: COCO does not contain
  shirt/helmet/pants, so top-10 numbers understate quality. They show the selection step loses most of
  what generation found; they do not give absolute precision.
- **[confirmed]** Today's `experimental_suggestion` (warnings-first) already exists and did not pass its
  pre-declared bar on its own (comment above `experimentalNames`).
- **[hypothesis]** A diversity-aware, coverage-preserving selection beats frequency. A replay harness is
  added (`benchmarks/replay/ranking-replay.mjs`) with three rankings: current, warnings-first, and an
  untuned diversity hypothesis. Its only fixture is synthetic (hand-written) and proves nothing about
  quality; it exists to prove the tool runs. **No result is claimed.**
- Not doing: a global blacklist (building inspection and robotics want exactly those classes).

## 4. Annotation false positives (person / sign / tree / bench / lamp)
- **[confirmed]** The class-vs-prompt feature exists (`--prompt`), and SKILL.md records it can help
  (`pcb` 0/12 → 11/12) or wreck results when applied to everything (F1 0.517 → 0.251). So: selective
  and validated per ambiguous class, never automatic.
- **[confirmed, negative result]** A second VLM over every box does not pay: Clef-2 rejected 23.2% of
  false positives (26.0% with mask overlay), kept 95.5% of true positives, and did not beat SAM 3's best
  threshold (`2026-12-13-clef-verification.json`). Do not re-run; at most a *selective* trigger
  (risk indicators) is worth a design.
- **[hypothesis]** Per-class thresholds help. **[confirmed]** Stored output cannot sweep below the
  collection threshold: detections are kept only above it (`engine/spyglass_engine/model.py`, default
  0.5) and the COCO export carries the score of kept detections only. Raising a per-class threshold
  above 0.5 can be swept offline on stored output; lowering one needs a new paid run at a lower
  collection threshold.
- **[not verified]** Which of taxonomy / prompt / classification / localisation / duplicate causes each
  Brno error. Needs the raw annotations plus a small hand-labelled sample.

## 5. Media architecture (E07, E12, E14)
- **[confirmed]** Discovery uses at most 20 frames (`LIMITS.discoverFrames`) but the whole video is
  uploaded first (limit 2 GiB per file/job). Per the report, discovery took 12m18s with ~8m49s upload;
  that split is **[not verified]** (report timings only).
- **[hypothesis]** Extracting the discovery frames on the client and uploading only those cuts bytes by
  orders of magnitude for long videos. Risk: ffmpeg availability and behaviour across OSes (local ffmpeg
  here segfaults, see memory), frame identity/timestamps for the later annotate, and VFR video. Keep
  both paths and measure the crossover.
- **[hypothesis]** Presigned R2 uploads remove the Worker from the byte path; they do not help if the
  user's uplink is the bottleneck. Do it after reducing bytes.
- Note the order of the review: volume first, path second. Agreed.

## 6. Dataset report and splits
- **[confirmed]** Zero duplicates at IoU ≥ 0.9 only rules out near-identical boxes. A lower-IoU duplicate
  check (0.6–0.8) on stored annotations is free and offline.
- **[hypothesis]** Empty frames are mixed true negatives and misses; report them with samples, do not
  drop or discount them.
- Keep datasets `unsplit` unless there are independent videos; random frame splits from one video leak.

## Experiments, ordered (free first)
| ID | What | Cost | Needs | Approval criterion (declared before running) |
|---|---|---|---|---|
| E01 | Isolation + invite semantics | done, free | none | 100/100 tests; see section 1 |
| E03 | Replay rankings on Brno `discover.json` and the 2026-12-15 street run | free | the JSON files | with a small hand-made truth list, a ranking must raise precision@10 without losing recall@10 vs current, on a dev video; verified on a held-out video |
| E04 | Normalisation/hierarchy pass on stored candidates | free | same | fewer fragments/text/duplicates in top 10; no true class lost |
| E05 | Threshold sweep on stored predictions (raising only; scores below 0.5 are not stored) | free | stored annotate output | precision up with recall drop ≤ 2 points per class |
| E02 | Onboarding per agent | ~invite only | your accounts on 3 agents | each agent finishes with only user approvals |
| E06 | Selective prompts on ambiguous classes | small GPU | dev frames, frozen protocol | beats name-only per class; no class regresses |
| E07 | Local discovery-frame extraction vs full upload | small | a long video | ≥70% fewer bytes; same discovery output |
| E08–E14 | RAM++/Grounding DINO, pilot grounding, exemplars, selective verifier, R2, downstream training | paid GPU | your approval + licence check | defined after E03–E05 |

Held-out rule: pick prompts/thresholds/rankings on development videos only; keep other videos untouched
for the final check. Brno should be a regression case, not both the dev and the test set.

## Decisions for you
1. F-INVITE-REUSE: single-use or TTL invites? (changes onboarding.)
2. Can you send the Brno `discover.json` / `annotate.json` (and the ledger rows for the invite)?
3. Approve the free offline runs (E03–E05) once the files exist.
