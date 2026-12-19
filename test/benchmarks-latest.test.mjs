import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

// benchmarks/latest.json is the index agents and the landing page cite for
// measured numbers. A source that names one local result file must name a
// file that exists, and a measured date must be a date. Composite sources
// (several files joined with + / parentheses) and external ones (a Kaggle
// kernel, a sha256) are provenance prose, not paths, and are not checked
// as paths — only a source that is exactly one results/ path is.

const root = path.join(import.meta.dirname, "..");

test("benchmarks/latest.json sources and dates resolve", () => {
  const latest = JSON.parse(readFileSync(path.join(root, "benchmarks/latest.json"), "utf8"));
  const operations = latest.operations;
  assert.ok(operations && typeof operations === "object" && !Array.isArray(operations),
    "latest.json no longer carries an operations object");
  let checkedPaths = 0;
  for (const [name, operation] of Object.entries(operations)) {
    assert.ok(operation && typeof operation === "object", `${name} is not an object`);
    if (operation.measured !== undefined && operation.measured !== null) {
      assert.match(String(operation.measured), /^\d{4}-\d{2}-\d{2}$/,
        `${name}.measured is not a YYYY-MM-DD date: ${operation.measured}`);
      const parsed = new Date(`${operation.measured}T00:00:00Z`);
      assert.ok(!Number.isNaN(parsed.getTime())
        && parsed.toISOString().slice(0, 10) === operation.measured,
        `${name}.measured is not a real calendar date: ${operation.measured}`);
    }
    const source = operation.source;
    if (typeof source === "string" && /^results\/[A-Za-z0-9._-]+$/.test(source)) {
      checkedPaths += 1;
      assert.ok(existsSync(path.join(root, "benchmarks", source)),
        `${name}.source names ${source}, which does not exist under benchmarks/`);
    }
  }
  assert.ok(checkedPaths >= 10,
    `only ${checkedPaths} simple results/ sources were checked; the guard is no longer seeing the file's shape`);
});
