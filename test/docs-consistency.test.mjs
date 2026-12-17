import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

// Drift guards for the hand-synced documentation surfaces. The sidebar list in
// src/lib/docs.ts, the Markdown files under public/docs/, the sitemap, the
// redirect table in next.config.ts and the two copies of the agent skill are
// maintained separately; these tests fail when one of them moves without the
// others. They assert consistency only — page content and rendering are
// covered elsewhere (or deliberately not at all).

const root = path.join(import.meta.dirname, "..");
const read = (relative) => readFileSync(path.join(root, relative), "utf8");

function sidebarSlugs() {
  const source = read("src/lib/docs.ts");
  return [...source.matchAll(/\{ slug: "([^"]+)", group: "[^"]+" \}/g)].map((match) => match[1]);
}

function docsFiles(dir = path.join(root, "public", "docs"), prefix = "") {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isDirectory()) return docsFiles(path.join(dir, entry.name), `${prefix}${entry.name}/`);
    return entry.name.endsWith(".md") ? [`${prefix}${entry.name.slice(0, -3)}`] : [];
  });
}

test("sidebar list and public/docs files are the same set", () => {
  assert.deepEqual([...sidebarSlugs()].sort(), docsFiles().sort());
});

test("sitemap lists every docs page and no stale ones", () => {
  const sitemap = read("public/sitemap.xml");
  const listed = [...sitemap.matchAll(/<loc>https:\/\/[^/]+\/docs\/([^<]+)<\/loc>/g)].map((match) => match[1]);
  assert.deepEqual(listed.sort(), [...sidebarSlugs()].sort());
});

test("llms.txt lists every docs page and no stale ones", () => {
  const listed = [...read("public/llms.txt").matchAll(/\]\(https:\/\/[^/\s)]+\/docs\/([^\s)#?]+)\.md\)/g)].map((match) => match[1]);
  assert.deepEqual(listed.sort(), [...sidebarSlugs()].sort());
});

test("every redirect destination is a real docs page", () => {
  const config = read("next.config.ts");
  const moved = [...config.matchAll(/\["([^"]+)", "([^"]+)"\]/g)];
  assert.ok(moved.length > 0, "redirect table not found in next.config.ts");
  const slugs = new Set(sidebarSlugs());
  for (const [, from, to] of moved) {
    assert.ok(slugs.has(to), `/docs/${from} redirects to /docs/${to}, which is not a docs page`);
    assert.ok(!slugs.has(from), `/docs/${from} is both a page and a redirect source`);
  }
});

test("public skill copy matches the CLI skill", () => {
  assert.equal(read("public/skill.md"), read("cli/SKILL.md"));
});

test("public surfaces price in dollars, never credits", () => {
  const surfaces = [
    ...docsFiles().map((slug) => `public/docs/${slug}.md`),
    "public/llms.txt",
    "public/index.md",
    "src/app/page.tsx",
    "src/components/cost-estimator.tsx",
    "src/components/site-footer.tsx",
  ];
  for (const surface of surfaces) {
    assert.doesNotMatch(read(surface), /credit/i, `${surface} still presents credits as the commercial unit`);
  }
  const pricing = read("public/docs/pricing.md");
  for (const expected of ["$0.10 per minute", "$6.00 per hour", "$2.00 per 1,000", "$20.00", "$0.25", "pay only for processed frames"]) {
    assert.ok(pricing.includes(expected), `pricing page is missing ${expected}`);
  }
});

test("the curl example authorizes enough for the frames it asks for", () => {
  const [, frames, max] = read("public/docs/integration-guides.md").match(/"frames":(\d+),"max_cost_micro":(\d+)/);
  assert.ok(Number(max) >= Math.ceil((Number(frames) * 5000) / 3), `${max} microdollars cannot cover ${frames} frames`);
});

test("the estimator command samples at the 1 FPS it prices", () => {
  assert.match(read("src/components/cost-estimator.tsx"), /--interval 1 --frames/);
});

test("every next.config.ts link, header and rewrite target resolves", () => {
  // The Link headers and rewrites in next.config.ts point agents at these
  // paths; renaming or deleting one would silently advertise a 404. Most
  // are public files, three are generated routes under src/app/. Link and
  // rewrite targets are read out of the config itself, so a new one is
  // guarded the day it is added; the fixed list covers header sources,
  // which name paths without pointing at them.
  const config = read("next.config.ts");
  const pointed = [
    ...[...config.matchAll(/<(\/[^>]+)>/g)].map((match) => match[1]),
    ...[...config.matchAll(/destination: "(\/[^":]+)"/g)].map((match) => match[1]),
  ];
  assert.ok(pointed.length >= 8, "next.config.ts targets not found");
  for (const target of new Set(pointed))
    assert.ok(
      existsSync(path.join(root, "public", target))
        || existsSync(path.join(root, "public", `${target}.md`)) // a docs page: /docs/privacy -> public/docs/privacy.md
        || existsSync(path.join(root, "src/app", target, "route.ts")),
      `next.config.ts points at ${target}, which resolves to no public file or route`,
    );
  const targets = [
    "public/llms.txt",
    "src/app/llms-full.txt/route.ts",
    "public/.well-known/agent-skills/index.json",
    "public/.well-known/ard.json",
    "public/.well-known/ai-catalog.json",
    "public/.well-known/api-catalog",
    "public/openapi.json",
    "public/index.md",
    "public/skill.md", // also the /skill.ard.md rewrite destination
    "public/auth.md",
    "public/pricing.md",
    "public/docs/quickstart.md", // the /docs markdown rewrite destination
    "src/app/docs.md/route.ts",
    "src/app/not-found.md/route.ts", // the fallback rewrite destination
  ];
  for (const target of targets)
    assert.ok(existsSync(path.join(root, target)), `next.config.ts points at ${target}, which does not exist`);
});

test("rate-limit docs describe the Retry-After wait, not a fixed 30 seconds", () => {
  // The CLI honours Retry-After clamped to 1-60s, falling back to 30 only
  // when the header is missing or unusable (cli/src/index.ts retrySeconds).
  // Docs once promised wait_seconds was always 30; keep them honest.
  for (const page of ["public/docs/cli-reference.md", "public/docs/troubleshooting.md"]) {
    const text = read(page);
    assert.match(text, /Retry-After/, `${page} must name the Retry-After header`);
    // (?!\d) so a drifted "1–600" cannot satisfy the clamp by prefix, and
    // the fallback clause is part of the contract, not decoration.
    assert.match(text, /1–60(?!\d) seconds[ ;(]+30 when the header is missing or unusable/,
      `${page} must state the 1-60 second clamp and the 30 second fallback`);
    assert.doesNotMatch(text,
      /always (?:30|thirty)|waits 30 ?s(?:econds)?\b|fixed (?:wait|at)|"wait_seconds": ?30\b/,
      `${page} still promises a fixed 30 second wait`);
  }
});
