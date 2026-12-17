/** Every error the CLI can raise carries a hint, and every `next` names a
 *  command that exists.
 *
 *  In JSON mode an error is one object: {code, message, hint, next}. Agents
 *  read `next` to get out of the failure on their own — a code with no entry
 *  in HINTS ships a bare message and the agent has to ask a human. That is a
 *  contract, so it is parsed from the source rather than trusted: this guard
 *  was written because nine raised codes had no entry and nothing noticed.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";

const read = (name) => readFileSync(fileURLToPath(new URL(`../src/${name}`, import.meta.url)), "utf8");
const sources = { "index.ts": read("index.ts"), "remote.ts": read("remote.ts") };

/** Codes that may legitimately ship without a hint. Empty by default: add a
 *  code here only with a reason, never to silence a failure. */
const NO_HINT_NEEDED = new Set([
  "error", // the base code of a CliError built without one
]);

const hints = (() => {
  const block = sources["index.ts"].slice(sources["index.ts"].indexOf("const HINTS"), sources["index.ts"].indexOf("class CliError"));
  const entries = {};
  for (const [, code, hint] of block.matchAll(/^\s{2}([a-z_]+): \{ hint: "((?:[^"\\]|\\.)*)"/gm)) entries[code] = hint;
  return entries;
})();

/** `throw new CliError(message, exit, "code")`, exit literal or variable.
 *  Anchored on the construction so unrelated `, name, "text"` triples in the
 *  file are not mistaken for error codes; the message may span lines and
 *  contain parentheses of its own, hence the bounded lazy scan. */
const literalCodes = new Set(Object.values(sources).flatMap((source) =>
  [...source.matchAll(/new CliError\([\s\S]{0,400}?,\s*(?:\d+|[A-Za-z_][\w.]*)\s*,\s*"([a-z_]+)"/g)]
    .map((match) => match[1])));

/** Codes built from the job's state at runtime (follow(): `job_${state}`). */
const DYNAMIC_CODES = ["job_failed", "job_cancelled"];

const nextCommands = (() => {
  const block = sources["index.ts"].slice(sources["index.ts"].indexOf("const HINTS"), sources["index.ts"].indexOf("class CliError"));
  return [...block.matchAll(/next: "(spyglass [^"]*)"/g)].map((match) => match[1]);
})();

const declaredCommands = new Set([...sources["index.ts"].matchAll(/program\.command\("([a-z]+)"\)/g)].map((m) => m[1]));

test("every code the CLI raises has a hint, or is listed as needing none", () => {
  assert.ok(Object.keys(hints).length > 10, "HINTS could not be parsed; update this guard with the new shape");
  assert.ok(literalCodes.size > 10, "no error codes found; update this guard with the new shape");
  const missing = [...literalCodes, ...DYNAMIC_CODES].filter((code) => !(code in hints) && !NO_HINT_NEEDED.has(code));
  assert.deepEqual(missing.sort(), [],
    `these codes reach an agent with no hint/next, so it cannot recover on its own: ${missing.join(", ")}`);
});

test("every hint says something, and every next is a command the CLI has", () => {
  for (const [code, hint] of Object.entries(hints)) assert.ok(hint.trim().length > 10, `${code}: hint is empty or too terse`);
  assert.ok(nextCommands.length > 10, "no `next` commands found; update this guard with the new shape");
  for (const next of nextCommands) {
    const command = next.split(/\s+/)[1];
    assert.ok(declaredCommands.has(command), `next "${next}" names an unknown command "${command}"`);
  }
});

test("the dynamic job-state codes keep their hints", () => {
  // follow() throws `job_${state}` for failed and cancelled. A missing entry
  // here is silent for a human and fatal for an agent's recovery loop.
  for (const code of DYNAMIC_CODES) assert.ok(code in hints, `${code} has no hint`);
});
