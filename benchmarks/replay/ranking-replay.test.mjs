// Pins the replay tool's contract: ranking A is what ships, ranking B is
// the API's experimental_suggestion on BOTH input shapes (a raw report's
// concepts[] carry no warnings, so they are recomputed), and bad arguments
// fail loudly instead of printing NaN metrics.
import assert from "node:assert/strict";
import { test } from "node:test";
import { current, load, parseArgs, warningsFirst } from "./ranking-replay.mjs";

const rawReport = { concepts: [
  { name: "and junk", frames_seen: 20, verified: true, categories: {} },
  { name: "roof", frames_seen: 19, verified: true, categories: {} },
  { name: "person", frames_seen: 18, verified: true, categories: {} },
  { name: "ghost", frames_seen: 20, verified: false, categories: {} },
] };

test("raw concepts get the API's warnings recomputed, so warnings_first is not current", () => {
  const list = load(rawReport);
  assert.deepEqual(list.find((c) => c.name === "and junk").warnings, ["fragment"]);
  assert.deepEqual(list.find((c) => c.name === "roof").warnings, ["part_term"]);
  assert.deepEqual(current(list).map((c) => c.name), ["and junk", "roof", "person"]);
  assert.deepEqual(warningsFirst(list).map((c) => c.name), ["person", "and junk", "roof"]);
});

test("candidates with warnings keep them; empty candidates fall back to concepts", () => {
  const view = load({ candidates: [{ name: "person", frames_seen: 3, verified: true, categories: {}, warnings: [] }] });
  assert.deepEqual(view[0].warnings, []);
  assert.equal(load({ candidates: [], concepts: rawReport.concepts }).length, 4);
});

test("arguments parse in any order and reject nonsense", () => {
  assert.deepEqual(parseArgs(["--k", "5", "d.json", "--truth", "person, car,person"]),
    { file: "d.json", k: 5, truth: ["person", "car"] });
  for (const bad of [[], ["d.json", "--k", "0"], ["d.json", "--k", "abc"], ["d.json", "--k", "11"],
                     ["d.json", "--truth"], ["d.json", "--nope"], ["a.json", "b.json"]])
    assert.throws(() => parseArgs(bad), undefined, JSON.stringify(bad));
});
