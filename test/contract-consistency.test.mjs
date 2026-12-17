/** The per-job timings contract is one list of fields, copied into three
 *  runtimes, and each copy says "keep this in sync" in a comment. Comments do
 *  not fail builds: the API decides which fields exist, the CLI fills every
 *  field so an older server still answers the full shape, and the engine
 *  measures the subset it owns. A field added in one place and not the others
 *  silently disappears from the JSON an agent reads (or arrives as an
 *  unexplained null), which is exactly the kind of drift the pricing guard
 *  exists to prevent for money.
 *
 *  Guarded here: the same field names, in the same order, in all three, and a
 *  default `unavailable` reason for every one of them on the engine side.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

const root = path.join(import.meta.dirname, "..");
const read = (relative) => readFileSync(path.join(root, relative), "utf8");

/** Fields of a TypeScript `const TIMING_FIELDS = [ ... ]` (the API keeps it
 *  `as const`, the CLI a plain array; only the names and order are the
 *  contract). */
function typescriptFields(relative) {
  const source = read(relative);
  const start = source.indexOf("const TIMING_FIELDS = [");
  assert.ok(start >= 0, `${relative} no longer declares TIMING_FIELDS; update this guard`);
  const end = source.slice(start).search(/\];|] as const;/);
  assert.ok(end > 0, `${relative}: could not find the end of TIMING_FIELDS; update this guard`);
  return [...source.slice(start, start + end).matchAll(/"([a-z0-9_]+)"/g)].map((match) => match[1]);
}

/** The engine's `FIELDS = ( ... )` tuple and its `_DEFAULT_UNAVAILABLE` map. */
function engineContract() {
  const source = read("engine/spyglass_engine/timings.py");
  const start = source.indexOf("FIELDS = (");
  const end = source.indexOf("\n)", start);
  assert.ok(start >= 0 && end > start, "engine/spyglass_engine/timings.py no longer declares FIELDS; update this guard");
  const fields = [...source.slice(start, end).matchAll(/"([a-z0-9_]+)"/g)].map((match) => match[1]);
  const reasonsStart = source.indexOf("_DEFAULT_UNAVAILABLE = {");
  const reasonsEnd = source.indexOf("\n}", reasonsStart);
  assert.ok(reasonsStart >= 0 && reasonsEnd > reasonsStart, "timings.py no longer declares _DEFAULT_UNAVAILABLE");
  const reasons = Object.fromEntries(
    [...source.slice(reasonsStart, reasonsEnd).matchAll(/"([a-z0-9_]+)":\s*"([^"]+)"/g)]
      .map((match) => [match[1], match[2]]));
  return { fields, reasons };
}

test("the API, the CLI and the engine agree on the timing fields, in order", () => {
  const api = typescriptFields("api/src/index.ts");
  const cli = typescriptFields("cli/src/index.ts");
  const { fields: engine } = engineContract();
  assert.ok(api.length >= 10, "TIMING_FIELDS could not be parsed; update this guard with the new shape");
  assert.deepEqual(new Set(api).size, api.length, "api/src/index.ts lists a timing field twice");
  assert.deepEqual(cli, api,
    "cli/src/index.ts TIMING_FIELDS drifted from the API's; the CLI fills every field, so a missing one vanishes from agent output");
  assert.deepEqual(engine, api,
    "engine FIELDS drifted from the API's; the runner measures these and the API derives the rest");
});

test("every engine timing field declares why it is null before measurement", () => {
  const { fields, reasons } = engineContract();
  assert.deepEqual(Object.keys(reasons).sort(), [...fields].sort(),
    "an unmeasured field with no reason ships as a null an agent cannot interpret");
  for (const [field, reason] of Object.entries(reasons))
    assert.ok(reason.trim().length > 3, `${field}: the unavailable reason is empty`);
});

/** A `name = N * 1024 ** 2` byte-size constant, evaluated. */
function partSizeConstant(relative, pattern) {
  const match = read(relative).match(pattern);
  assert.ok(match, `${relative} no longer declares the part size in the expected shape; update this guard`);
  return Number(match[1]) * 1024 ** Number(match[2]);
}

test("the CLI fallback part size matches the API partBytes", () => {
  // The CLI follows the part_size the API returns; FALLBACK_PART_SIZE only
  // covers an older API that omits it and the first single-PUT attempt.
  // If the API constant moves and the fallback does not, that path breaks
  // for already-published CLIs, so the two values are pinned together.
  const api = partSizeConstant("api/src/index.ts", /partBytes: (\d+) \* 1024 \*\* (\d+)/);
  const cli = partSizeConstant("cli/src/index.ts", /FALLBACK_PART_SIZE = (\d+) \* 1024 \*\* (\d+)/);
  assert.equal(cli, api, "cli FALLBACK_PART_SIZE drifted from api LIMITS.partBytes");
});
