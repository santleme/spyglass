// Pins the replay tool's contract: ranking A is what ships, ranking B is
// the API's experimental_suggestion on BOTH input shapes (a raw report's
// concepts[] carry no warnings, so they are recomputed), and bad arguments
// fail loudly instead of printing NaN metrics.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  CONTAINED_QUALIFIERS, META_TERMS, PART_TERMS,
  current, diverse, load, parseArgs, warningsFirst,
} from "./ranking-replay.mjs";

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

test("empty, invalid or nested input is an error, never a 0.00 measurement", () => {
  for (const bad of [{}, [], null, { candidates: [] }, { concepts: [] },
                     { report: { concepts: rawReport.concepts } },
                     { candidates: [{ name: 123 }, { name: "" }, {}] }])
    assert.throws(() => load(bad), /no usable candidates/, JSON.stringify(bad));
  // candidates that sanitise to empty fall back to usable concepts.
  const list = load({ candidates: [{ name: 123 }], concepts: rawReport.concepts });
  assert.equal(list.length, 4);
});

test("sanitisation mirrors the API; duplicates and negative frames cannot break metrics", () => {
  const list = load({ concepts: [
    { name: "person", frames_seen: 5, verified: true, categories: { x: "100", y: 3, z: Infinity } },
    { name: "Person", frames_seen: 9, verified: true, categories: {} },
    { name: 123, frames_seen: 20, verified: true, categories: {} },
    { name: "car", frames_seen: -5, verified: true, categories: {} },
  ] });
  assert.deepEqual(list.map((c) => c.name), ["Person", "car"],
    "duplicate names collapse (most frames_seen wins), non-string names drop");
  assert.deepEqual(list[0].categories, {}, "the surviving duplicate keeps its own categories");
  assert.equal(list.find((c) => c.name === "car").frames_seen, 0, "negative frames_seen clamps to 0");
  assert.deepEqual(diverse(list).map((c) => c.name), ["Person", "car"],
    "diverse does not crash on clamped input");
  const stringCats = load({ concepts: [
    { name: "person", frames_seen: 5, verified: true, categories: { x: "100", y: 3 } },
    { name: "car", frames_seen: 5, verified: true, categories: { x: 50 } },
  ] });
  assert.deepEqual(stringCats[0].categories, { y: 3 }, "only finite numbers survive in categories");
  assert.deepEqual(current(stringCats).map((c) => c.name), ["car", "person"],
    "a string category count must not win the tie-break");
});

test("the CLI actually runs through a symlink and from a path with spaces", () => {
  const tool = fileURLToPath(new URL("./ranking-replay.mjs", import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), "replay probe "));
  const input = join(dir, "discovery.json");
  writeFileSync(input, JSON.stringify(rawReport));
  const link = join(dir, "replay-link.mjs");
  symlinkSync(tool, link);
  const copy = join(dir, "ranking replay copy.mjs");
  copyFileSync(tool, copy);
  for (const entry of [link, copy]) {
    const out = execFileSync(process.execPath, [entry, input], { encoding: "utf8" });
    assert.match(out, /4 candidates/, entry);
    assert.match(out, /current\s+and junk, roof, person/, entry);
  }
  // And bad input exits 2 with the expected shape, not 0 with 0.00 metrics.
  writeFileSync(input, "{}");
  assert.throws(
    () => execFileSync(process.execPath, [tool, input], { encoding: "utf8" }),
    (error) => error.status === 2 && /no usable candidates/.test(error.stderr),
  );
});

test("the candidateWarnings mirror cannot drift from the API unnoticed", () => {
  const api = readFileSync(new URL("../../api/src/index.ts", import.meta.url), "utf8");
  const extract = (name) => {
    const match = api.match(new RegExp(`const ${name} = \\[([\\s\\S]*?)\\];`));
    assert.ok(match, `${name} not found in api/src/index.ts`);
    return [...match[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  };
  assert.deepEqual(extract("META_TERMS"), META_TERMS);
  assert.deepEqual(extract("PART_TERMS"), PART_TERMS);
  assert.deepEqual(extract("CONTAINED_QUALIFIERS"), CONTAINED_QUALIFIERS);
  const replay = readFileSync(new URL("./ranking-replay.mjs", import.meta.url), "utf8");
  for (const warning of ["meta_or_stuff_term", "part_term", "contains_digit",
                         "fragment", "unverified", "contained_duplicate"]) {
    assert.ok(api.includes(`"${warning}"`), `API lost warning ${warning}`);
    assert.ok(replay.includes(`"${warning}"`), `replay lost warning ${warning}`);
  }
});
