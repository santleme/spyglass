import assert from "node:assert/strict";
import { test } from "node:test";
import { isAmbiguous, verifyConcepts } from "../src/verify.js";

const frame = async () => new Uint8Array([1, 2, 3]);

test("only category conflicts and body-part heads are ambiguous", () => {
  assert.equal(isAmbiguous({ name: "cat", categories: { animal: 2 } }), false);
  assert.equal(isAmbiguous({ name: "chicken wing", categories: { food: 1 } }), true);
  assert.equal(isAmbiguous({ name: "glasses", categories: { physical_object: 1, clothing: 1 } }), true);
  assert.equal(isAmbiguous({ name: "table", categories: { furniture: 1, physical_object: 1 } }), true);
});

test("verified-absent concepts drop, present stay verified, others untouched", async () => {
  const calls = [];
  const ai = {
    run: async (model, input) => {
      calls.push({ model, input });
      const answers = {};
      for (const [key, question] of Object.entries(input.questions))
        answers[key] = { noul: question.instructions.includes("chicken wing") ? 0.008 : 0.93 };
      return { answers };
    },
  };
  const report = { concepts: [
    { name: "cat", categories: { animal: 2 }, frames_seen: 2, frame_indices: [0] },
    { name: "chicken wing", categories: { food: 1 }, frames_seen: 1, frame_indices: [0] },
    { name: "glasses", categories: { physical_object: 1, clothing: 1 }, frames_seen: 1, frame_indices: [0] },
  ] };
  await verifyConcepts(ai, report, frame);
  assert.deepEqual(report.concepts.map((c) => [c.name, c.verified]), [["cat", null], ["glasses", true]]);
  assert.equal(calls.length, 1, "one Clef call groups the frame's ambiguous concepts");
  assert.equal(calls[0].model, "@cf/cloudflare/clef-2");
  assert.equal(calls[0].input.model, "clef-2");
  assert.match(calls[0].input.images[0], /^data:image\/jpeg;base64,/);
});

test("no AI binding or a failing check keeps every concept, verified null", async () => {
  const concepts = () => [{ name: "chicken wing", categories: { food: 1 }, frames_seen: 1, frame_indices: [0] }];
  const noAi = { concepts: concepts() };
  await verifyConcepts(undefined, noAi, frame);
  assert.deepEqual(noAi.concepts.map((c) => c.verified), [null]);
  const failing = { concepts: concepts() };
  await verifyConcepts({ run: async () => { throw new Error("down"); } }, failing, frame);
  assert.deepEqual(failing.concepts.map((c) => [c.name, c.verified]), [["chicken wing", null]]);
});

test("verification failure is reported once without changing the delivery", async () => {
  const failures = [];
  const report = { concepts: [{ name: "chicken wing", categories: { food: 1 }, frames_seen: 2, frame_indices: [0, 1] }] };
  await verifyConcepts({ run: async () => { throw new Error("sensitive details"); } }, report, frame,
    () => failures.push("verification failed"));
  assert.deepEqual(report.concepts.map((c) => c.verified), [null]);
  assert.deepEqual(failures, ["verification failed"]);
  const unavailable = { concepts: [{ name: "chicken wing", categories: { food: 1 }, frame_indices: [0] }] };
  await verifyConcepts(undefined, unavailable, frame, () => failures.push("unavailable"));
  assert.deepEqual(failures, ["verification failed", "unavailable"]);
  await verifyConcepts({ run: async () => { throw new Error("down"); } }, unavailable, frame,
    () => { throw new Error("logging failed"); });
  assert.equal(unavailable.concepts[0].verified, null, "logging cannot fail the job");
  await verifyConcepts({ run: async () => ({ answers: {} }) }, unavailable, frame,
    () => failures.push("malformed response"));
  await verifyConcepts({ run: async () => ({ answers: {} }) }, unavailable, async () => null,
    () => failures.push("missing frame"));
  assert.deepEqual(failures, ["verification failed", "unavailable", "malformed response", "missing frame"]);
});

test("a negative on one frame checks the other candidate frames", async () => {
  // Frame bytes encode the frame index; glasses are absent in frame 0, present in frame 1.
  const readFrame = async (index) => new Uint8Array([index]);
  const ai = {
    run: async (model, input) => {
      const frameIndex = Buffer.from(input.images[0].split(",")[1], "base64")[0];
      const answers = {};
      for (const key of Object.keys(input.questions))
        answers[key] = { noul: frameIndex === 1 ? 0.93 : 0.008 };
      return { answers };
    },
  };
  const report = { concepts: [
    { name: "glasses", categories: { physical_object: 1, clothing: 1 }, frames_seen: 2, frame_indices: [0, 1] },
  ] };
  await verifyConcepts(ai, report, readFrame);
  assert.deepEqual(report.concepts.map((c) => [c.name, c.verified]), [["glasses", true]]);
});

test("absent in every associated frame drops; cap-truncated checks keep verified null", async () => {
  const absentAi = {
    run: async (model, input) => {
      const answers = {};
      for (const key of Object.keys(input.questions)) answers[key] = { noul: 0.008 };
      return { answers };
    },
  };
  const dropped = { concepts: [
    { name: "glasses", categories: { physical_object: 1, clothing: 1 }, frames_seen: 2, frame_indices: [0, 1] },
  ] };
  await verifyConcepts(absentAi, dropped, frame);
  assert.deepEqual(dropped.concepts, [], "checked absent everywhere it was claimed");

  // Five candidate frames, cap is 3: three negatives cannot conclude absence.
  let calls = 0;
  const countingAi = { run: async (...args) => { calls += 1; return absentAi.run(...args); } };
  const capped = { concepts: [
    { name: "glasses", categories: { physical_object: 1, clothing: 1 }, frames_seen: 5, frame_indices: [0, 1, 2, 3, 4] },
  ] };
  await verifyConcepts(countingAi, capped, frame);
  assert.deepEqual(capped.concepts.map((c) => [c.name, c.verified]), [["glasses", null]]);
  assert.equal(calls, 3, "verification stays bounded at 3 frames per concept");
});

test("a verifier rejection is preserved with scores, not silent", async () => {
  const absentAi = { run: async () => ({ answers: { q0: { noul: 0.008 } } }) };
  const concept = { name: "chicken wing", categories: { food: 1, animal: 1 },
    frames_seen: 2, example_phrases: ["chicken wings"], aliases: [],
    frame_indices: [0, 1] };
  // Engine evidence already present: the rejection appends, never replaces.
  const report = { concepts: [{ ...concept }],
    evidence: { version: 1, frames: [{ frame: 0, parsed_phrases: ["chicken wings"] }],
      verifier_rejections: [] } };
  await verifyConcepts(absentAi, report, frame);
  assert.deepEqual(report.concepts, [], "still dropped from concepts");
  assert.equal(report.evidence.frames.length, 1, "engine evidence untouched");
  assert.deepEqual(report.evidence.verifier_rejections, [{
    concept,
    reason: "absent_in_all_checked_frames",
    threshold: 0.05,
    candidate_frames: [0, 1],
    checks: [{ frame: 0, probability: 0.008 }, { frame: 1, probability: 0.008 }],
  }]);

  // Older engine report without an evidence block: a minimal one is
  // created so the rejection is not lost for lack of the vehicle.
  const legacy = { concepts: [{ ...concept, frame_indices: [0] }] };
  await verifyConcepts(absentAi, legacy, frame);
  assert.equal(legacy.evidence.version, 1);
  assert.equal(legacy.evidence.verifier_rejections[0].concept.name, "chicken wing");

  // Present or unchecked concepts produce no rejection record.
  const presentAi = { run: async () => ({ answers: { q0: { noul: 0.93 } } }) };
  const present = { concepts: [{ ...concept, frame_indices: [0] }],
    evidence: { version: 1, verifier_rejections: [] } };
  await verifyConcepts(presentAi, present, frame);
  assert.deepEqual(present.evidence.verifier_rejections, []);
  const unchecked = { concepts: [{ ...concept }],
    evidence: { version: 1, verifier_rejections: [] } };
  await verifyConcepts(undefined, unchecked, frame);
  assert.deepEqual(unchecked.evidence.verifier_rejections, []);
});

test("evidence preservation failure or overflow never sinks delivery", async () => {
  const absentAi = { run: async () => ({ answers: { q0: { noul: 0.008 } } }) };
  const concept = { name: "chicken wing", categories: { food: 1, animal: 1 },
    frames_seen: 1, example_phrases: ["chicken wings"], aliases: [],
    frame_indices: [0] };

  // Oversized engine evidence (raw captions at the cap, 20 frames,
  // plus padding): raw bodies drop first, degradation is declared,
  // the rejection survives and the block fits the budget.
  const frames = Array.from({ length: 20 }, (_, i) => ({
    frame: i, raw_caption: "x".repeat(8192), raw_caption_chars: 8192,
    raw_caption_truncated: false, parsed_phrases: ["y".repeat(20000)],
  }));
  const big = { concepts: [{ ...concept }],
    evidence: { version: 1, frames, relations: [], verifier_rejections: [],
      degradation: null } };
  await verifyConcepts(absentAi, big, frame);
  assert.deepEqual(big.concepts, [], "concepts still delivered (dropped)");
  assert.equal(big.evidence.verifier_rejections.length, 1);
  assert.equal(big.evidence.degradation.reason, "evidence_size_budget");
  assert.ok(JSON.stringify(big.evidence).length <= 512 * 1024);

  // Unserializable evidence: preservation fails, is declared, and
  // verifyConcepts still returns instead of failing the paid job.
  const circular = { version: 1, verifier_rejections: [] };
  circular.frames = [circular];
  const broken = { concepts: [{ ...concept }], evidence: circular };
  await verifyConcepts(absentAi, broken, frame);
  assert.deepEqual(broken.concepts, []);
  assert.equal(broken.evidence.degradation.reason,
    "evidence_preservation_failed");
  assert.equal(broken.evidence.verifier_rejections.length, 1);
});

test("stats count actual Clef calls, grouped per frame", async () => {
  const ai = { run: async (model, input) => ({
    answers: Object.fromEntries(Object.keys(input.questions).map((key) => [key, { noul: 0.9 }])),
  }) };
  const report = { concepts: [
    { name: "chicken wing", categories: { food: 1 }, frames_seen: 1, frame_indices: [0] },
    { name: "glasses", categories: { physical_object: 1, clothing: 1 }, frames_seen: 1, frame_indices: [1] },
  ] };
  const stats = { calls: 0, ambiguous: 0 };
  await verifyConcepts(ai, report, frame, () => {}, stats);
  assert.equal(stats.ambiguous, 2);
  assert.equal(stats.calls, 2, "one call per frame round, not per concept");
  const noAi = { concepts: report.concepts };
  const noAiStats = { calls: 0, ambiguous: 0 };
  await verifyConcepts(undefined, noAi, frame, () => {}, noAiStats);
  assert.equal(noAiStats.calls, 0);
});

test("NaN and Infinity probabilities never verify a concept", async () => {
  for (const bad of [NaN, Infinity, -Infinity]) {
    const report = { concepts: [{ name: "chicken wing", categories: { food: 1 }, frames_seen: 1, frame_indices: [0] }] };
    const failures = [];
    await verifyConcepts({ run: async () => ({ answers: { q0: { noul: bad } } }) }, report, frame,
      () => failures.push(1));
    assert.deepEqual(report.concepts.map((c) => [c.name, c.verified]), [["chicken wing", null]],
      `${bad} is inconclusive, not present`);
    assert.equal(failures.length, 1);
  }
});

test("rejection without engine evidence still carries frames and relations", async () => {
  const absentAi = { run: async () => ({ answers: { q0: { noul: 0.008 } } }) };
  const report = { concepts: [{ name: "chicken wing", categories: { food: 1 }, frames_seen: 1, frame_indices: [0] }] };
  await verifyConcepts(absentAi, report, frame);
  assert.deepEqual(report.evidence.frames, []);
  assert.deepEqual(report.evidence.relations, []);
  assert.equal(report.evidence.verifier_rejections.length, 1);
});

test("verifier rejections alone cannot overflow the evidence budget", async () => {
  const absentAi = { run: async (model, input) => ({ answers: Object.fromEntries(
    Object.keys(input.questions).map((k) => [k, { noul: 0.008 }])) }) };
  const big = "x".repeat(60_000);
  const report = { concepts: Array.from({ length: 20 }, (_, i) => ({
    name: `chicken wing ${i}`, categories: { food: 1, animal: 1 }, frames_seen: 1,
    frame_indices: [0], example_phrases: [big] })) };
  await verifyConcepts(absentAi, report, frame);
  assert.ok(JSON.stringify(report.evidence).length <= 512 * 1024,
    `evidence is ${JSON.stringify(report.evidence).length} chars`);
  assert.ok(report.evidence.degradation.dropped.includes("verifier_rejections"));
});

test("the 0.05 threshold is exclusive below, present at and above", async () => {
  // Semantics pinned at the boundary: probability < 0.05 is absent
  // (dropped when every candidate frame agrees), >= 0.05 is present.
  for (const [probability, kept] of [[0.049, false], [0.05, true], [0.051, true]]) {
    const report = { concepts: [
      { name: "chicken wing", categories: { food: 1 }, frames_seen: 1, frame_indices: [0] },
    ] };
    await verifyConcepts(
      { run: async () => ({ answers: { q0: { noul: probability } } }) }, report, frame);
    assert.deepEqual(report.concepts.map((c) => [c.name, c.verified]),
      kept ? [["chicken wing", true]] : [],
      `${probability} ${kept ? "keeps and verifies" : "drops"} the concept`);
  }
});
