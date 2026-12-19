import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

// Anti-drift guard for prices: api/src/pricing.ts is the single source of
// truth (the server returns it from /v1/balance and /v1/estimates), and the
// readable copies must state the same numbers. Presence alone is not enough
// — a page can state the right price in one line and a wrong one in the
// table — so this guard also checks absence: every price-shaped mention on
// a priced surface must equal the server number it refers to. It covers the
// charging formula itself (videoFramesMicro), not just the display
// constants, and LIMITS.discoverFrames in api/src/index.ts, not just the
// PRICING copy of the discovery frame limit. The semantic rules that used
// to diverge between surfaces (empty discovery is free, cancelling costs
// $0, and the one exception: cancelling an --objects auto run while still
// uploading does not refund the discovery hold) are guarded too.
//
// Priced surfaces covered: both pricing pages, llms.txt, skill.md,
// index.md, the docs that state prices, the landing cost estimator and
// landing page copy, and the JSON-LD offers in src/app/page.tsx when
// present (they land with the agent-skills/identity PR; whichever of that
// PR and this one merges second, the guard covers the offers from then on).

const root = path.join(import.meta.dirname, "..");
const read = (relative) => readFileSync(path.join(root, relative), "utf8");
// Docs wrap lines mid-phrase; compare on collapsed whitespace.
const flat = (relative) => read(relative).replace(/\s+/g, " ");

function pricingConstants() {
  const source = read("api/src/pricing.ts");
  const constant = (name) => {
    const match = source.match(new RegExp(`${name}:\\s*([0-9][0-9_.]*)`));
    assert.ok(match, `api/src/pricing.ts no longer defines ${name}`);
    return Number(match[1].replaceAll("_", ""));
  };
  // The formula that actually charges: ceil(frames * N / D) microdollars.
  const formula = source.match(
    /videoFramesMicro\s*=\s*\(frames(?::\s*number)?\)\s*=>\s*Math\.ceil\(\(frames\s*\*\s*([0-9][0-9_]*)\s*\)\s*\/\s*([0-9][0-9_]*)\)/,
  );
  assert.ok(formula, "api/src/pricing.ts no longer defines videoFramesMicro as ceil(frames * N / D); update this guard with the new charging formula");
  // The frame limit the server enforces, which lives outside PRICING.
  const limit = read("api/src/index.ts").match(/discoverFrames:\s*([0-9]+)/);
  assert.ok(limit, "api/src/index.ts no longer defines LIMITS.discoverFrames");
  return {
    perHour: constant("video_usd_per_hour_at_1fps"),
    perMinute: constant("video_usd_per_minute_at_1fps"),
    per1000Images: constant("image_usd_per_1000"),
    imageMicro: constant("image_micro"),
    discoverMicro: constant("discover_standalone_micro"),
    includedFrames: constant("discover_included_max_frames"),
    grantMicro: constant("beta_grant_micro"),
    frameNumerator: Number(formula[1].replaceAll("_", "")),
    frameDenominator: Number(formula[2].replaceAll("_", "")),
    discoverFrameLimit: Number(limit[1]),
  };
}

const dollars = (value) => `$${value.toFixed(2)}`;
const micro = (value) => value.toLocaleString("en-US");

test("the charging formula and frame limit agree with the displayed prices", () => {
  const price = pricingConstants();
  // 60 produced frames are one minute at 1 FPS, 3,600 are one hour: the
  // formula must settle at exactly the displayed per-minute/per-hour price.
  // Mutating the formula (e.g. 5000 -> 6000, +20%) without touching the
  // display constants fails here.
  assert.equal(
    (60 * price.frameNumerator) / price.frameDenominator,
    price.perMinute * 1_000_000,
    `videoFramesMicro settles a minute at ${(60 * price.frameNumerator) / price.frameDenominator} micro, not the displayed ${dollars(price.perMinute)}`,
  );
  assert.equal(
    (3600 * price.frameNumerator) / price.frameDenominator,
    price.perHour * 1_000_000,
    `videoFramesMicro settles an hour at ${(3600 * price.frameNumerator) / price.frameDenominator} micro, not the displayed ${dollars(price.perHour)}`,
  );
  assert.equal(price.imageMicro * 1000, price.per1000Images * 1_000_000, "image_micro disagrees with image_usd_per_1000");
  // LIMITS.discoverFrames is what plan() enforces; PRICING's copy is what
  // the pages state. They must not drift apart (e.g. 20 -> 30 in LIMITS).
  assert.equal(
    price.discoverFrameLimit,
    price.includedFrames,
    `LIMITS.discoverFrames is ${price.discoverFrameLimit} but discover_included_max_frames (what the pages state) is ${price.includedFrames}`,
  );
  // The machine-readable page states the exact formula and limit.
  const text = flat("public/pricing.md");
  assert.ok(
    text.includes(`ceil(frames * ${price.frameNumerator} / ${price.frameDenominator})`),
    "public/pricing.md does not state the exact videoFramesMicro formula",
  );
  assert.ok(text.includes(`up to ${price.discoverFrameLimit} sampled frames`), "public/pricing.md does not state the enforced discovery frame limit");
});

test("pricing pages state the prices from api/src/pricing.ts", () => {
  const price = pricingConstants();
  const expected = [
    `${dollars(price.perMinute)} per minute`,
    `${dollars(price.perHour)} per hour`,
    `${dollars(price.per1000Images)} per 1,000`,
    dollars(price.grantMicro / 1_000_000),
    dollars(price.discoverMicro / 1_000_000),
    `${price.includedFrames} sampled frames`,
    // Standalone discovery is free when it finds nothing.
    "$0 when it finds nothing",
    // Cancelling costs $0 in any state; the reservation is released.
    /[Cc]ancelling a job costs \$0 in any state/,
    // The one exception, stated wherever the hold is described as included.
    /cancelling (the annotation|an `--objects auto` run) while (it is )?still \**uploading\** does \**not\** refund the (\$[0-9.]+ )?(discovery )?hold/i,
    // The $20 balance is the invite default, not a fixed grant.
    /by default/,
    // Included discovery is bounded by a per-account daily cap.
    /per-account daily (cap|limit)/,
  ];
  for (const page of ["public/pricing.md", "public/docs/pricing.md"]) {
    const text = flat(page);
    for (const phrase of expected) {
      const found = phrase instanceof RegExp ? phrase.test(text) : text.includes(phrase);
      assert.ok(found, `${page} is missing ${phrase} (from api/src/pricing.ts)`);
    }
    // No unqualified absolutes: included discovery is not flatly "$0 net",
    // and the hold is not simply "refunded when the annotation completes".
    assert.doesNotMatch(text, /Included \(\$0 net\)/, `${page} calls included discovery "$0 net" without the uploading exception`);
  }
});

// Every price-shaped mention on a priced surface must be the server number
// for that unit. This is the absence half of the guard: changing the table
// to $0.99 while another line still says $0.10 fails here.
const PRICED_SURFACES = [
  "public/pricing.md",
  "public/docs/pricing.md",
  "public/docs/cli-reference.md",
  "public/docs/object-discovery.md",
  "public/docs/concepts.md",
  "public/docs/quickstart.md",
  "public/llms.txt",
  "public/skill.md",
  "public/index.md",
  "src/components/cost-estimator.tsx",
  "src/app/page.tsx",
];

test("no priced surface states a price the server does not charge", () => {
  const price = pricingConstants();
  const discover = price.discoverMicro / 1_000_000;
  const grant = price.grantMicro / 1_000_000;
  // Per-minute mentions may state the 1 FPS price or a density multiple the
  // pages use as examples (0.5 FPS, 2 FPS); anything else is drift.
  const perMinuteAllowed = new Set([0.5, 1, 2].map((fps) => Math.round(price.perMinute * fps * 100) / 100));
  const rules = [
    { pattern: /\$([0-9]+(?:\.[0-9]+)?)\s*(?:per minute|\/min\b)/g, allowed: perMinuteAllowed, unit: "per minute of video" },
    { pattern: /\$([0-9]+(?:\.[0-9]+)?)(?:\.00)?\s*(?:per hour|\/hour\b)/g, allowed: new Set([price.perHour]), unit: "per hour of video" },
    { pattern: /\$([0-9]+(?:\.[0-9]+)?)\s+per 1,000/g, allowed: new Set([price.per1000Images]), unit: "per 1,000 images" },
    { pattern: /flat \$([0-9]+(?:\.[0-9]+)?)/g, allowed: new Set([discover]), unit: "flat standalone discovery" },
    { pattern: /\$([0-9]+(?:\.[0-9]+)?) standalone/g, allowed: new Set([discover]), unit: "standalone discovery" },
    { pattern: /\$([0-9]+(?:\.[0-9]+)?)(?:\.00)? of free processing balance/g, allowed: new Set([grant]), unit: "default invited balance" },
  ];
  for (const page of PRICED_SURFACES) {
    const text = flat(page);
    for (const { pattern, allowed, unit } of rules) {
      for (const match of text.matchAll(pattern)) {
        assert.ok(
          allowed.has(Number(match[1])),
          `${page} states $${match[1]} ${unit}; api/src/pricing.ts charges ${[...allowed].map((v) => `$${v}`).join(" / ")}`,
        );
      }
    }
  }
  // The estimator computes with a hardcoded multiplier; it must be the
  // per-minute price, not a copy that can drift on its own.
  const estimator = read("src/components/cost-estimator.tsx");
  const multiplier = estimator.match(/cost\s*=\s*\(minutes\s*\*\s*([0-9]+(?:\.[0-9]+)?)\)/);
  assert.ok(multiplier, "cost-estimator.tsx no longer computes minutes * <per-minute price>");
  assert.equal(Number(multiplier[1]), price.perMinute, `cost estimator multiplies by ${multiplier[1]}, not the ${dollars(price.perMinute)} per-minute price`);
  // JSON-LD offers, when present, must carry the server prices. (Absent
  // until the agent-skills/identity PR lands; covered from then on.)
  const landing = read("src/app/page.tsx");
  if (/offers\s*:/.test(landing)) {
    const offered = [...landing.matchAll(/price:\s*"([0-9]+(?:\.[0-9]+)?)"/g)].map((m) => Number(m[1]));
    assert.deepEqual(
      [...new Set(offered)].sort((a, b) => a - b),
      [price.perMinute, discover, price.per1000Images].sort((a, b) => a - b),
      `JSON-LD offers state ${offered.join(", ")}; api/src/pricing.ts charges ${price.perMinute}, ${discover}, ${price.per1000Images}`,
    );
  }
  // llms.txt links the machine-readable pricing page.
  assert.ok(read("public/llms.txt").includes("/pricing.md"), "public/llms.txt does not link /pricing.md");
});

test("machine-readable pricing carries the microdollar amounts", () => {
  const price = pricingConstants();
  const text = flat("public/pricing.md");
  for (const amount of [price.imageMicro, price.discoverMicro, price.grantMicro]) {
    assert.ok(text.includes(micro(amount)), `public/pricing.md is missing ${micro(amount)} microdollars`);
  }
  assert.doesNotMatch(text, /credit/i, "public/pricing.md presents credits as the commercial unit");
  // Served as markdown, like the other root .md files.
  assert.match(read("next.config.ts"), /:file\([^)]*\bpricing\b[^)]*\)\.md/, "next.config.ts does not serve /pricing.md as text/markdown");
});

test("no docs surface contradicts empty-discovery or cancel pricing", () => {
  const docsDir = path.join(root, "public", "docs");
  const pages = readdirSync(docsDir, { recursive: true })
    .filter((name) => name.endsWith(".md"))
    .map((name) => `public/docs/${name}`);
  for (const page of [...pages, "public/pricing.md", "public/llms.txt"]) {
    const text = flat(page);
    assert.doesNotMatch(
      text,
      /charged once queued|queued is charged|from here on is charged|free while (it is )?uploading/i,
      `${page} still says cancelling after queueing is charged; cancelling always costs $0`,
    );
    // The hold refund is never stated as an unqualified absolute.
    assert.doesNotMatch(
      text,
      /refunded when the annotation completes(\.|, so)/,
      `${page} says the discovery hold is refunded when the annotation completes without the uploading exception`,
    );
  }
  // The surfaces that state the standalone discovery price must state the
  // empty-is-free exception with it.
  for (const page of ["public/docs/cli-reference.md", "public/docs/object-discovery.md"]) {
    assert.match(flat(page), /\$0 (if|when) it finds nothing/, `${page} states the $0.25 discovery price without the empty-is-free exception`);
  }
});

test("zero-object datasets settle at $0 on every surface that states settlement", () => {
  // Same semantic-rule guard as empty discovery: an annotation that finds
  // zero objects in the whole dataset settles at $0 (dataset and report
  // still delivered). This guard pins the surfaces that carry the rule in
  // this change so none of them can silently drop it.
  const rule = /zero objects in the whole dataset[^.]*\$0|zero objects[^.]*settles at \$0|datasets with zero objects are free/;
  for (const page of [
    "public/skill.md",
    "cli/SKILL.md",
    "cli/README.md",
    "public/docs/concepts.md",
    "public/pricing.md",
    "src/components/cost-estimator.tsx",
    "cli/src/help.ts",
    "cli/src/index.ts",
  ]) {
    assert.match(flat(page), rule, `${page} does not state that a zero-object dataset settles at $0`);
  }
  // The machine-readable API description enumerates what settles at 0; the
  // enumeration must include the zero-object annotation, not only failures.
  const openapi = flat("public/openapi.json");
  assert.match(openapi, /zero objects in the whole dataset also settles at 0/);
  assert.match(openapi, /annotations that find zero objects in the whole dataset, settle at 0/);
  // produced counts set the charge only when something was found.
  assert.match(flat("public/docs/dataset-generation.md"), /unless the dataset has zero objects, which settles at \$0/);
});

test("every surface that cites the top-up package states the TOPUP_PACKAGE prices", () => {
  // The package is one prepaid bundle priced per rail in TOPUP_PACKAGE:
  // Pix in BRL, card in USD, crediting a fixed dollar balance. Every
  // surface that mentions topup with a price must state those numbers —
  // presence of both rails, and absence of any other R$ amount or
  // by-card amount on the surface.
  const source = read("api/src/pricing.ts");
  const block = source.match(/export const TOPUP_PACKAGE = \{([^}]*)\}/);
  assert.ok(block, "api/src/pricing.ts no longer declares TOPUP_PACKAGE as one object; update this guard");
  const field = (name) => {
    const match = block[1].match(new RegExp(`${name}:\\s*([0-9][0-9_]*)`));
    assert.ok(match, `TOPUP_PACKAGE.${name} is gone; update this guard`);
    return Number(match[1].replaceAll("_", ""));
  };
  const pixBrl = field("pix_amount_minor") / 100;
  const cardUsd = field("card_amount_minor") / 100;
  const creditUsd = field("credit_micro") / 1_000_000;
  assert.equal(pixBrl, 99, "TOPUP_PACKAGE Pix price moved from the confirmed R$99; update the surfaces with it");
  assert.equal(cardUsd, 20, "TOPUP_PACKAGE card price moved from the confirmed US$20; update the surfaces with it");
  assert.equal(creditUsd, 20, "TOPUP_PACKAGE credit moved from US$20 of balance; update the surfaces with it");

  // Discovered by searching for topup/top-up across the public and CLI
  // surfaces: these are the ones that cite the package price.
  const surfaces = [
    "public/pricing.md",
    "public/docs/pricing.md",
    "public/docs/faq.md",
    "public/docs/cli-reference.md",
    "public/docs/api-reference.md",
    "public/skill.md",
    "cli/SKILL.md",
    "cli/src/help.ts",
    "cli/README.md",
    "public/openapi.json",
    "public/llms.txt",
    "public/index.md",
    "src/app/page.tsx",
    "src/components/cost-estimator.tsx",
    "README.md",
  ];
  for (const page of surfaces) {
    const text = flat(page);
    assert.match(text, /topup|top-up|top up|billing\/checkout|prepaid balance package/i, `${page} no longer cites top-ups; drop it from this guard deliberately`);
    const pixAmounts = [...text.matchAll(/R\$([0-9]+(?:\.[0-9]+)?)/g)].map((m) => Number(m[1]));
    assert.ok(pixAmounts.length > 0, `${page} cites top-ups without the R$${pixBrl} Pix price`);
    for (const amount of pixAmounts)
      assert.equal(amount, pixBrl, `${page} states R$${amount} for Pix; TOPUP_PACKAGE charges R$${pixBrl}`);
    // The card price is stated as "US$20 by card" almost everywhere; the
    // machine-readable pricing page states it as the Card (USD) table cell.
    const cardAmounts = [...text.matchAll(/(?:US\$|\$)([0-9]+(?:\.[0-9]+)?) by card/g)].map((m) => Number(m[1]));
    if (page === "public/pricing.md")
      cardAmounts.push(...[...text.matchAll(/\| \$([0-9]+\.[0-9]+) of balance \| R\$[0-9.]+ \| \$([0-9]+\.[0-9]+) \|/g)]
        .map((m) => Number(m[2])));
    assert.ok(cardAmounts.length > 0, `${page} cites top-ups without the US$${cardUsd} card price`);
    for (const amount of cardAmounts)
      assert.equal(amount, cardUsd, `${page} states US$${amount} by card; TOPUP_PACKAGE charges US$${cardUsd}`);
  }
});
