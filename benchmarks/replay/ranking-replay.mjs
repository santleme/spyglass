#!/usr/bin/env node
// Offline replay of class-selection rankings over an EXISTING discovery.
// Costs nothing: no GPU, no network. Input is either the API discovery view
// (`candidates[]` with warnings) or a raw report (`concepts[]`).
//   node benchmarks/replay/ranking-replay.mjs <discovery.json> [--k 10] [--truth a,b,c]
// With --truth (a human-made list of the classes the dataset SHOULD have),
// prints precision/recall@k per ranking. Without it, only shows the picks and
// their overlap: that is a comparison, not a quality measurement.
import { readFileSync } from "node:fs";

const MAX_K = 10;
const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith("--"));
const opt = (name) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };
if (!file) { console.error("usage: ranking-replay.mjs <discovery.json> [--k 10] [--truth a,b]"); process.exit(2); }
const k = Math.min(Number(opt("k") ?? MAX_K), MAX_K);
const truth = opt("truth")?.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);

export function load(raw) {
  const list = raw.candidates ?? raw.concepts ?? [];
  return list.filter((c) => c?.name).map((c) => ({
    name: String(c.name), frames_seen: Number.isInteger(c.frames_seen) ? c.frames_seen : 0,
    verified: c.verified === true ? true : c.verified === false ? false : null,
    categories: c.categories && typeof c.categories === "object" ? c.categories : {},
    warnings: Array.isArray(c.warnings) ? c.warnings : [],
  }));
}
const catTotal = (c) => Object.values(c.categories).reduce((a, b) => a + (Number(b) || 0), 0);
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
export function diverse(list, { lambda = 0.35, warnPenalty = 0.3 } = {}) {
  const pool = alive(list); const maxSeen = Math.max(1, ...pool.map((c) => c.frames_seen));
  const base = (c) => Math.log1p(c.frames_seen) / Math.log1p(maxSeen) + (c.verified ? 0.1 : 0) - warnPenalty * Math.min(c.warnings.length, 2);
  const picked = [];
  while (picked.length < MAX_K && pool.length) {
    let best = null, bestScore = -Infinity;
    for (const c of pool) {
      const sameHead = picked.some((p) => headNoun(p.name) === headNoun(c.name));
      const sameCat = picked.some((p) => Object.keys(p.categories).some((g) => g in c.categories));
      const s = base(c) - lambda * (sameHead ? 1 : 0) - lambda * 0.5 * (sameCat ? 1 : 0);
      if (s > bestScore || (s === bestScore && c.name < best.name)) { best = c; bestScore = s; }
    }
    picked.push(best); pool.splice(pool.indexOf(best), 1);
  }
  return picked;
}

export const RANKINGS = { current, warnings_first: warningsFirst, diverse_hypothesis: diverse };
const names = (r) => r.slice(0, k).map((c) => c.name);

if (import.meta.url === `file://${process.argv[1]}`) {
  const list = load(JSON.parse(readFileSync(file, "utf8")));
  console.log(`${list.length} candidates, ${list.filter((c) => c.verified === false).length} verified-absent, k=${k}`);
  const out = Object.fromEntries(Object.entries(RANKINGS).map(([n, f]) => [n, names(f(list))]));
  for (const [n, picks] of Object.entries(out)) {
    let line = `${n.padEnd(20)} ${picks.join(", ")}`;
    if (truth) { const hit = picks.filter((p) => truth.includes(p.toLowerCase())).length;
      line += `\n${" ".repeat(20)} precision@${k}=${(hit / picks.length).toFixed(2)} recall@${k}=${(hit / truth.length).toFixed(2)}`; }
    console.log(line);
  }
  const base = new Set(out.current);
  for (const [n, p] of Object.entries(out)) if (n !== "current") console.log(`overlap current∩${n}: ${p.filter((x) => base.has(x)).length}/${k}`);
  if (!truth) console.log("\nNo --truth given: this compares rankings, it does not measure quality.");
}
