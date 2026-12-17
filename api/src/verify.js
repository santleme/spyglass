/** Selective visual verification of discovered concepts with Clef-2 (Workers AI).
 *
 * Only ambiguous concepts are checked: a category conflict (the extractor
 * assigned more than one category) or a head word that is a body part / food
 * cut, where text alone cannot decide ("chicken wing" the food vs the wing
 * of a live chicken). Measured 2026-12-13: absent concepts score 0.006-0.010,
 * present ones mostly above 0.77, so 0.05 separates them with a wide margin.
 * Verification never fails the job: no AI binding or any error leaves the
 * concept in place with verified: null.
 *
 * A dropped concept is preserved in report.evidence.verifier_rejections
 * (phase 0 of the evidence contract): the concept as it was, the reason,
 * the threshold and every checked frame's probability. The rejection used
 * to be silent — the concept vanished with no score kept anywhere. The
 * evidence block is internal: the API strips it from public surfaces and
 * it is purged with the report.
 */

const AMBIGUOUS_HEADS = new Set([
  "wing", "leg", "breast", "thigh", "tail", "paw", "head", "eye", "ear",
  "hand", "foot", "arm", "neck", "nose", "mouth", "finger", "toe", "horn",
  "glasses", "glass",
]);
const THRESHOLD = 0.05;
const MAX_VERIFIED = 20;
const MAX_FRAMES_PER_CONCEPT = 3;
// Matches the engine's evidence budget (discover.EVIDENCE_MAX_BYTES);
// chars here, bytes there — same order, both declared in degradation.
const EVIDENCE_MAX_CHARS = 512 * 1024;

export function isAmbiguous(concept) {
  const categories = concept.categories ?? {};
  if (Object.keys(categories).length > 1) return true;
  const head = String(concept.name ?? "").trim().toLowerCase().split(/\s+/).at(-1);
  return AMBIGUOUS_HEADS.has(head);
}

function base64(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/**
 * Mutates report.concepts: drops concepts verified absent in every frame
 * they were associated with, marks the rest verified true (checked, present
 * in some frame) or null (not checked / inconclusive / check failed).
 * A negative is evidence about that frame only: other candidate frames are
 * checked (up to MAX_FRAMES_PER_CONCEPT per concept, grouped one Clef call
 * per frame per round), any positive keeps the concept, and if the cap or
 * an error leaves frames unchecked the concept stays, verified null.
 * `readFrame(index)` returns the sampled frame bytes or null.
 * `stats`, when given, is mutated with the measured shape of the stage:
 * `calls` counts actual Clef invocations (attempted, failed included)
 * and `ambiguous` the concepts selected for checking, so the caller can
 * record verification_seconds beside verification_calls.
 */
export async function verifyConcepts(ai, report, readFrame, onFailure = () => {}, stats = null) {
  const concepts = Array.isArray(report.concepts) ? report.concepts : [];
  for (const concept of concepts) concept.verified = null;
  let notified = false;
  const fail = () => {
    if (notified) return;
    notified = true;
    try { onFailure(); } catch { /* Logging must not fail a paid job. */ }
  };
  if (!ai || typeof ai.run !== "function") {
    if (concepts.some(isAmbiguous)) fail();
    return report;
  }

  const ambiguous = concepts.filter(isAmbiguous)
    .sort((a, b) => (b.frames_seen ?? 0) - (a.frames_seen ?? 0))
    .slice(0, MAX_VERIFIED)
    .map((concept) => ({
      concept,
      candidates: [...new Set(
        Array.isArray(concept.frame_indices) && concept.frame_indices.length
          ? concept.frame_indices : [0])],
      checked: 0,
      negatives: 0,
      present: false,
      checks: [],
    }));

  if (stats) { stats.calls ??= 0; stats.ambiguous = ambiguous.length; }
  for (let round = 0; round < MAX_FRAMES_PER_CONCEPT; round++) {
    const byFrame = new Map();
    for (const entry of ambiguous) {
      if (entry.present || round >= entry.candidates.length) continue;
      const frame = entry.candidates[round];
      if (!byFrame.has(frame)) byFrame.set(frame, []);
      byFrame.get(frame).push(entry);
    }
    if (!byFrame.size) break;
    for (const [frame, group] of byFrame) {
      try {
        const bytes = await readFrame(frame);
        if (!bytes) { fail(); continue; }
        const questions = {};
        group.forEach((entry, i) => {
          questions[`q${i}`] = {
            type: "noul",
            instructions: `Is there a ${entry.concept.name} visible in this image?`,
          };
        });
        if (stats) stats.calls += 1;
        const response = await ai.run("@cf/cloudflare/clef-2", {
          model: "clef-2",
          state: "A sampled frame from the user's input.",
          images: [`data:image/jpeg;base64,${base64(bytes)}`],
          questions,
        });
        group.forEach((entry, i) => {
          const answer = response?.answers?.[`q${i}`];
          const probability = typeof answer === "number" ? answer : answer?.noul;
          // NaN/Infinity are numbers but not probabilities: NaN < THRESHOLD
          // is false, which used to mark the concept verified.
          if (!Number.isFinite(probability)) { fail(); return; }
          entry.checked += 1;
          entry.checks.push({ frame, probability });
          if (probability < THRESHOLD) entry.negatives += 1;
          else entry.present = true;
        });
      } catch {
        // Verification is best-effort evidence, never a reason to fail a paid job.
        fail();
      }
    }
  }

  const absent = new Set();
  const rejections = [];
  for (const entry of ambiguous) {
    if (entry.present) entry.concept.verified = true;
    // Drop only on a complete negative: every associated frame was checked
    // and none contained the concept. A cap- or error-truncated check is
    // inconclusive, so the concept stays unverified.
    else if (entry.checked > 0 && entry.negatives === entry.checked
        && entry.checked === entry.candidates.length) {
      absent.add(entry.concept);
      const { verified: _verified, ...concept } = entry.concept;
      rejections.push({
        concept,
        reason: "absent_in_all_checked_frames",
        threshold: THRESHOLD,
        candidate_frames: entry.candidates,
        checks: entry.checks,
      });
    }
  }
  report.concepts = concepts.filter((concept) => !absent.has(concept));
  if (rejections.length) {
    // Preserve what did not survive, next to the engine's evidence. An
    // older engine report without an evidence block gets a minimal one so
    // a rejection is never lost for lack of the vehicle. Preservation is
    // best-effort like the preview: a failure or size overflow here
    // degrades the evidence block (declared), never the paid delivery —
    // the concepts above are already final either way.
    try {
      if (!report.evidence || typeof report.evidence !== "object"
          || Array.isArray(report.evidence))
        report.evidence = { version: 1, frames: [], relations: [], verifier_rejections: [] };
      if (!Array.isArray(report.evidence.verifier_rejections))
        report.evidence.verifier_rejections = [];
      report.evidence.verifier_rejections.push(...rejections);
      if (JSON.stringify(report.evidence).length > EVIDENCE_MAX_CHARS) {
        for (const frame of report.evidence.frames ?? []) {
          if (frame && frame.raw_caption != null) {
            frame.raw_caption = null;
            frame.raw_caption_truncated = true;
          }
        }
        report.evidence.degradation = {
          reason: "evidence_size_budget", dropped: ["raw_caption"],
          budget_chars: EVIDENCE_MAX_CHARS,
        };
      }
      if (JSON.stringify(report.evidence).length > EVIDENCE_MAX_CHARS) {
        // Rejections themselves can overflow the budget: keep as many as
        // fit (newest last), declare the drop, never write past the cap.
        const kept = [...rejections];
        while (kept.length && JSON.stringify(kept).length > EVIDENCE_MAX_CHARS - 256) kept.shift();
        report.evidence = { version: 1, frames: [], relations: [],
          verifier_rejections: kept,
          degradation: { reason: "evidence_size_budget",
            dropped: kept.length < rejections.length
              ? ["frames", "relations", "verifier_rejections"] : ["frames", "relations"],
            budget_chars: EVIDENCE_MAX_CHARS } };
      }
    } catch {
      try {
        report.evidence = { version: 1, frames: [], relations: [], verifier_rejections: rejections,
          degradation: { reason: "evidence_preservation_failed",
            dropped: ["frames", "relations"] } };
      } catch { /* delivery stands even if evidence cannot be written */ }
    }
  }
  return report;
}
