#!/usr/bin/env node
// Offline replay of class-selection rankings over an EXISTING discovery.
// Costs nothing: no GPU, no network. Input is either the API discovery view
// (`candidates[]` with warnings) or a raw report (`concepts[]`, warnings
// recomputed exactly as the API computes them — see candidateWarnings).
//   node benchmarks/replay/ranking-replay.mjs <discovery.json> [--k 10] [--truth a,b,c]
// With --truth (a human-made list of the classes the dataset SHOULD have),
// prints precision/recall@k per ranking. Without it, only shows the picks and
// their overlap: that is a comparison, not a quality measurement.
import { readFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

const MAX_K = 10;

// Mirrors candidateWarnings in api/src/index.ts. A raw report's concepts[]
// carry no warnings; without recomputing them, warnings_first silently
// degenerates to the frequency ranking and the comparison lies. Keep the
// two copies in step (the test beside this file pins the behaviour).
// Exported so the test beside this file can pin them against api/src/index.ts:
// if the API lists change and this mirror does not, CI goes red instead of the
// replay silently lying.
export const META_TERMS = ["bounding box", "background", "foreground", "image", "scene", "picture",
  "photo", "frame", "view", "sky", "ground", "wall", "floor", "surface", "area", "region"];
export const PART_TERMS = ["windshield", "wheel", "tire", "hand", "head", "leg", "arm", "foot",
  "finger", "mirror", "handle", "roof"];
export const CONTAINED_QUALIFIERS = ["computer", "paper", "office"];
const hasTerm = (name, terms) =>
  terms.some((term) => new RegExp(`(^|[^a-z])${term.replace(" ", "\\s+")}([^a-z]|$)`).test(name));

export function candidateWarnings(name, verified, allNames) {
  const lower = name.toLowerCase();
  const warnings = [];
  if (hasTerm(lower, META_TERMS)) warnings.push("meta_or_stuff_term");
  if (hasTerm(lower, PART_TERMS)) warnings.push("part_term");
  if (/\d/.test(name)) warnings.push("contains_digit");
  if (/^and\s/i.test(name)) warnings.push("fragment");
  if (verified === false) warnings.push("unverified");
  const [first, ...rest] = lower.split(/\s+/);
  if (CONTAINED_QUALIFIERS.includes(first) && rest.length &&
      allNames.some((other) => other !== lower && other === rest.join(" ")))
    warnings.push("contained_duplicate");
  return warnings;
}

// Sanitisation mirrors candidates() in api/src/index.ts: non-string names are
// dropped, categories keep only finite numbers. Two replay-only guards on top:
// frames_seen is clamped at 0 (a negative count is corrupt input, and log1p of
// it used to crash `diverse` after partial output), and duplicate names
// (case-insensitive) collapse to the entry with the most frames_seen, so a
// repeated name cannot inflate precision/recall past 1.
function sanitise(list) {
  const names = list.map((c) => String(c?.name ?? "").toLowerCase());
  const byName = new Map();
  for (const c of list) {
    if (typeof c?.name !== "string" || !c.name) continue;
    const verified = c.verified === true ? true : c.verified === false ? false : null;
    const categories = {};
    if (c.categories && typeof c.categories === "object" && !Array.isArray(c.categories))
      for (const [group, count] of Object.entries(c.categories))
        if (typeof count === "number" && Number.isFinite(count)) categories[group] = count;
    const entry = {
      name: c.name,
      frames_seen: Number.isInteger(c.frames_seen) ? Math.max(0, c.frames_seen) : 0,
      verified,
      categories,
      warnings: Array.isArray(c.warnings) ? c.warnings.filter((w) => typeof w === "string")
        : candidateWarnings(c.name, verified, names),
    };
    const key = c.name.toLowerCase();
    if (!byName.has(key) || entry.frames_seen > byName.get(key).frames_seen) byName.set(key, entry);
  }
  return [...byName.values()];
}

export function load(raw) {
  // candidates[] wins when it yields anything usable; a candidates[] that
  // sanitises to empty falls back to concepts[] instead of reporting zero.
  const fromCandidates = Array.isArray(raw?.candidates) ? sanitise(raw.candidates) : [];
  const list = fromCandidates.length ? fromCandidates
    : Array.isArray(raw?.concepts) ? sanitise(raw.concepts) : [];
  if (!list.length)
    throw new Error("no usable candidates: expected { candidates: [{ name, frames_seen, ... }] } " +
      "(API discovery view) or { concepts: [{ name, frames_seen, ... }] } (raw report)");
  return list;
}

export function parseArgs(argv) {
  let file, k = MAX_K, truth;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--k" || arg === "--truth") {
      const value = argv[++i];
      if (value === undefined) throw new Error(`${arg} needs a value`);
      if (arg === "--k") {
        k = Number(value);
        if (!Number.isInteger(k) || k < 1 || k > MAX_K)
          throw new Error(`--k must be an integer from 1 to ${MAX_K}`);
      } else {
        truth = [...new Set(value.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean))];
        if (!truth.length) throw new Error("--truth needs at least one class name");
      }
    } else if (arg.startsWith("--")) {
      throw new Error(`unknown option ${arg}`);
    } else if (file) {
      throw new Error("exactly one discovery file");
    } else {
      file = arg;
    }
  }
  if (!file) throw new Error("usage: ranking-replay.mjs <discovery.json> [--k 10] [--truth a,b]");
  return { file, k, truth };
}

const catTotal = (c) => Object.values(c.categories)
  .reduce((a, b) => a + (typeof b === "number" && Number.isFinite(b) ? b : 0), 0);
const headNoun = (name) => name.toLowerCase().split(/\s+/).at(-1);
const alive = (list) => list.filter((c) => c.verified !== false);

// A. exactly what ships today (api/src/index.ts suggestedNames, CLI --objects auto).
export const current = (list) => alive(list).sort((a, b) => b.frames_seen - a.frames_seen
  || Number(b.verified === true) - Number(a.verified === true) || catTotal(b) - catTotal(a) || a.name.localeCompare(b.name)).slice(0, MAX_K);

// B. today's experimental_suggestion: warned names sink below clean ones.
export const warningsFirst = (list) => alive(list).sort((a, b) => a.warnings.length - b.warnings.length
  || Number(b.verified === true) - Number(a.verified === true) || b.frames_seen - a.frames_seen
  || catTotal(b) - catTotal(a) || a.name.localeCompare(b.name)).slice(0, MAX_K);

// C. HYPOTHESIS, not a recommendation: greedy diversity (MMR-like). Frequency
// is one term, softened by log so a 20/20 frame class does not crush a 6/20 one;
// each pick penalises candidates that share its head noun or its category
// group. Weights are untuned placeholders: calibrate on a dev set before use.
// The head-noun penalty is a selection heuristic only: it never merges or
// renames classes, and subtype classes stay distinct in the output.
export function diverse(list, { lambda = 0.35, warnPenalty = 0.3 } = {}) {
  const pool = alive(list); const maxSeen = Math.max(1, ...pool.map((c) => Math.max(0, c.frames_seen)));
  const base = (c) => Math.log1p(Math.max(0, c.frames_seen)) / Math.log1p(maxSeen) + (c.verified ? 0.1 : 0) - warnPenalty * Math.min(c.warnings.length, 2);
  const picked = [];
  while (picked.length < MAX_K && pool.length) {
    let best = null, bestScore = -Infinity;
    for (const c of pool) {
      const sameHead = picked.some((p) => headNoun(p.name) === headNoun(c.name));
      const sameCat = picked.some((p) => Object.keys(p.categories).some((g) => g in c.categories));
      const s = base(c) - lambda * (sameHead ? 1 : 0) - lambda * 0.5 * (sameCat ? 1 : 0);
      if (s > bestScore || (s === bestScore && c.name < best.name)) { best = c; bestScore = s; }
    }
    if (!best) break;
    picked.push(best); pool.splice(pool.indexOf(best), 1);
  }
  return picked;
}

export const RANKINGS = { current, warnings_first: warningsFirst, diverse_hypothesis: diverse };

// realpath + pathToFileURL: a plain `file://${argv[1]}` comparison silently
// never matches through a symlink or a path with spaces, exiting 0 with no
// output — the tool lying by omission at its front door.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  let parsed, list;
  try {
    parsed = parseArgs(process.argv.slice(2));
    list = load(JSON.parse(readFileSync(parsed.file, "utf8")));
  } catch (error) {
    console.error(error.message);
    process.exit(2);
  }
  const { k, truth } = parsed;
  console.log(`${list.length} candidates, ${list.filter((c) => c.verified === false).length} verified-absent, k=${k}`);
  const out = Object.fromEntries(Object.entries(RANKINGS).map(([n, f]) => [n, f(list).slice(0, k).map((c) => c.name)]));
  for (const [n, picks] of Object.entries(out)) {
    let line = `${n.padEnd(20)} ${picks.join(", ")}`;
    if (truth) { const hit = [...new Set(picks.map((p) => p.toLowerCase()))]
        .filter((p) => truth.includes(p)).length;
      line += `\n${" ".repeat(20)} precision@${k}=${(hit / k).toFixed(2)} recall@${k}=${(hit / truth.length).toFixed(2)}`; }
    console.log(line);
  }
  const base = new Set(out.current);
  for (const [n, p] of Object.entries(out)) if (n !== "current")
    console.log(`overlap current∩${n}: ${p.filter((x) => base.has(x)).length}/${out.current.length}`);
  if (!truth) console.log("\nNo --truth given: this compares rankings, it does not measure quality.");
}
