import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

// Guards for public/auth.md, the agent-facing authentication summary, and the
// surfaces that point to it. The beta is invite-only and the token is a
// whole-account credential with no scopes; these tests fail if the copy ever
// promises open registration, an OAuth flow, or a narrower token than the one
// the API actually issues. Same commercial-unit rule as
// docs-consistency.test.mjs: dollars, never credits.
//
// Presence alone is not enough: an added contradiction keeps every anchor
// phrase intact. So the guards below also assert consistency — estimate and
// annotate examples as a pair, prices and balance against the server
// constants in api/src/pricing.ts, env-var names against the CLI, and bans on
// affirmative claims (OAuth supported, open/self-serve registration, logout
// revoking more than the presented token, /admin) on every public surface.

const root = path.join(import.meta.dirname, "..");
const read = (relative) => readFileSync(path.join(root, relative), "utf8");

const AUTH_URL = "https://spyglass.run/auth.md";

// Every public surface that states access, auth, or pricing facts.
const SURFACES = [
  "public/auth.md",
  "public/index.md",
  "public/llms.txt",
  "public/docs/agents.md",
  "public/docs/authentication.md",
  "README.md",
];

test("auth.md exists and names the official package and install route", () => {
  assert.ok(existsSync(path.join(root, "public", "auth.md")), "public/auth.md is missing");
  const auth = read("public/auth.md");
  // npm is the only documented install route; pipe-to-shell installers are
  // not offered in the main instructions (2026-12-16 onboarding audit).
  assert.doesNotMatch(auth, /curl[^\n]*\|\s*(sh|bash)|irm[^\n]*\|\s*iex/);
  for (const expected of [
    "@spyglass-ai/cli",
    "npm install -g @spyglass-ai/cli",
    "Node.js 20",
    "spyglass --version",
  ]) {
    assert.ok(auth.includes(expected), `auth.md is missing ${expected}`);
  }
});

test("auth.md is invite-only, with join as the way in", () => {
  const auth = read("public/auth.md");
  assert.match(auth, /private beta/i);
  assert.match(auth, /invitation only|invite-only/i);
  assert.match(auth, /no self-service registration/i);
  assert.doesNotMatch(auth, /sign[ -]?up/i, "auth.md must not promise open sign up");
  // Access requests can be closed; the guide must say so, with no fallback.
  assert.match(auth, /requests may be closed/i);
  assert.match(auth, /no other route and no\s+waitlist/i);
  for (const expected of [
    'spyglass join "<invite link>"',
    "#inv_",
    "https://api.spyglass.run",
    "spyglass login",
    "SPYGLASS_API",
    "--api",
  ]) {
    assert.ok(auth.includes(expected), `auth.md is missing ${expected}`);
  }
});

test("auth.md describes the real token: bearer, whole account, no scopes", () => {
  const auth = read("public/auth.md");
  for (const expected of [
    "Authorization: Bearer <token>",
    "no scopes",
    "whole account",
    "~/.config/spyglass/config.json",
    "0600",
    "SPYGLASS_TOKEN",
    "spyglass whoami",
    "spyglass balance",
    "spyglass logout",
    "revoke",
  ]) {
    assert.ok(auth.includes(expected), `auth.md is missing ${expected}`);
  }
  assert.doesNotMatch(auth, /workos/i, "auth.md must not claim WorkOS conformance");
  // Revocation is honest about its limit: logout revokes only the presented
  // token, and a leaked token whose value is gone cannot be revoked
  // self-service; signing in again does not invalidate it.
  assert.match(auth, /revokes only the token it presents/i);
  assert.match(auth, /no self-service way to list or revoke/i);
  assert.match(auth, /signing in again (only )?adds a new token/i);
});

test("auth.md walks estimate, budget approval, then annotate with a ceiling", () => {
  const auth = read("public/auth.md");
  const estimate = auth.indexOf("spyglass estimate");
  const annotate = auth.indexOf("spyglass annotate");
  assert.ok(estimate >= 0 && annotate > estimate, "estimate must come before annotate");
  assert.match(auth, /--max-cost <approved-max-usd>/);
  for (const expected of [
    "https://spyglass.run/skill.md",
    "https://spyglass.run/docs/authentication.md",
    "https://spyglass.run/docs/api-reference.md",
    "https://spyglass.run/docs/pricing.md",
  ]) {
    assert.ok(auth.includes(expected), `auth.md does not link ${expected}`);
  }
});

test("llms.txt, the agents page and the authentication docs link auth.md", () => {
  for (const surface of ["public/llms.txt", "public/docs/agents.md", "public/docs/authentication.md"]) {
    assert.ok(read(surface).includes(AUTH_URL), `${surface} does not link ${AUTH_URL}`);
  }
});

test("auth surfaces price in dollars and expose no admin route", () => {
  for (const surface of SURFACES) {
    const text = read(surface);
    assert.doesNotMatch(text, /credit/i, `${surface} still presents credits as the commercial unit`);
    assert.doesNotMatch(text, /\/admin\b/, `${surface} exposes an admin route`);
  }
});

// --- Consistency guards -----------------------------------------------------

// Parse one example command line into its positional input and flag values,
// honouring double quotes so --objects "person,bicycle" stays one value.
function parseExample(line) {
  const tokens = [...line.matchAll(/"([^"]*)"|(\S+)/g)].map((match) => match[1] ?? match[2]);
  const flags = {};
  let input;
  for (let i = 2; i < tokens.length; i += 1) {
    if (tokens[i].startsWith("--")) {
      const next = tokens[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[tokens[i]] = next;
        i += 1;
      } else {
        flags[tokens[i]] = true;
      }
    } else if (input === undefined) {
      input = tokens[i];
    }
  }
  return { input, flags };
}

function examplePair(surface) {
  const lines = read(surface).split("\n").map((line) => line.trim());
  const estimate = lines.filter((line) => line.startsWith("spyglass estimate "));
  const annotate = lines.filter((line) => line.startsWith("spyglass annotate "));
  assert.equal(estimate.length, 1, `${surface} must have exactly one estimate example`);
  assert.equal(annotate.length, 1, `${surface} must have exactly one annotate example`);
  return { estimate: parseExample(estimate[0]), annotate: parseExample(annotate[0]) };
}

test("estimate and annotate examples agree as a pair, format included", () => {
  // SKILL.md: repeat input, objects, format and frame count exactly in the
  // annotate command; an estimate without the format does not validate it.
  for (const surface of ["public/auth.md", "public/index.md"]) {
    const { estimate, annotate } = examplePair(surface);
    assert.equal(annotate.input, estimate.input, `${surface}: estimate/annotate inputs diverge`);
    for (const flag of ["--objects", "--format", "--frames"]) {
      assert.ok(flag in estimate.flags, `${surface}: estimate example is missing ${flag}`);
      assert.equal(
        annotate.flags[flag],
        estimate.flags[flag],
        `${surface}: estimate/annotate ${flag} diverge (${estimate.flags[flag]} vs ${annotate.flags[flag]})`,
      );
    }
    assert.ok("--max-cost" in annotate.flags, `${surface}: annotate example is missing --max-cost`);
    assert.ok(!("--max-cost" in estimate.flags), `${surface}: estimate example must not carry --max-cost`);
  }
});

// The server is the price authority; parse its constants instead of restating
// numbers here, so a price change that skips the surfaces fails.
function pricingConstant(name) {
  const match = read("api/src/pricing.ts").match(new RegExp(`${name}:\\s*([0-9][0-9_]*(?:\\.[0-9]+)?)`));
  assert.ok(match, `api/src/pricing.ts is missing ${name}`);
  return Number(match[1].replaceAll("_", ""));
}

const money = (usd) => (Number.isInteger(usd) ? `$${usd}` : `$${usd.toFixed(2)}`);

test("prices and balance on the surfaces match api/src/pricing.ts", () => {
  const videoPerMinute = pricingConstant("video_usd_per_minute_at_1fps");
  const imagesPer1000 = pricingConstant("image_usd_per_1000");
  const discover = pricingConstant("discover_standalone_micro") / 1_000_000;
  const grant = pricingConstant("beta_grant_micro") / 1_000_000;
  const topupCredit = pricingConstant("credit_micro") / 1_000_000;
  const topupCard = pricingConstant("card_amount_minor") / 100;
  const topupPix = pricingConstant("pix_amount_minor") / 100;

  const index = read("public/index.md");
  for (const expected of [
    `${money(grant)} of free processing balance`,
    `${money(videoPerMinute)}/min at 1 FPS`,
    `images ${money(imagesPer1000)} per 1,000`,
    `R$${topupPix} by Pix`,
    `US$${topupCard} by card`,
  ]) {
    assert.ok(index.includes(expected), `index.md is missing ${expected}`);
  }

  const llms = read("public/llms.txt");
  for (const expected of [
    `${money(discover)} standalone when it finds objects, $0 when it finds nothing`,
    `refunded ${money(discover)} hold`,
    `${money(videoPerMinute)}/min at 1 FPS`,
    `images ${money(imagesPer1000)} per 1,000`,
  ]) {
    assert.ok(llms.includes(expected), `llms.txt is missing ${expected}`);
  }

  // No other dollar amount may appear on any guarded surface: an edited
  // price or balance anywhere is a number the server does not charge/grant.
  const allowed = new Set([0, videoPerMinute, imagesPer1000, discover, grant, topupCredit, topupCard, topupPix]);
  for (const surface of SURFACES) {
    for (const match of read(surface).matchAll(/\$(\d+(?:\.\d+)?)/g)) {
      assert.ok(
        allowed.has(Number(match[1])),
        `${surface} states $${match[1]}, which is not a server price or the invite balance`,
      );
    }
  }
});

test("env var names on the surfaces are exactly the ones the CLI reads", () => {
  const cliEnvs = new Set(
    [...read("cli/src/index.ts").matchAll(/process\.env\.(SPYGLASS_[A-Z_]+)/g)].map((match) => match[1]),
  );
  assert.ok(cliEnvs.has("SPYGLASS_API") && cliEnvs.has("SPYGLASS_TOKEN"), "CLI env names not found");
  for (const surface of SURFACES) {
    for (const match of read(surface).matchAll(/\bSPYGLASS_[A-Z0-9_]+\b/g)) {
      assert.ok(cliEnvs.has(match[0]), `${surface} names ${match[0]}, which the CLI does not read`);
    }
  }
  // The CI example itself, verbatim: a typo there breaks CI sign-in while
  // the prose mentions elsewhere still satisfy a presence check.
  const auth = read("public/auth.md");
  assert.ok(
    auth.includes('export SPYGLASS_API="https://api.spyglass.run"'),
    "auth.md CI example must export SPYGLASS_API verbatim",
  );
  assert.ok(
    auth.includes('export SPYGLASS_TOKEN="<token>"'),
    "auth.md CI example must export SPYGLASS_TOKEN verbatim",
  );
});

// Split copy into sentences for contradiction checks. URLs are blanked first
// so their dots do not fake sentence boundaries.
function sentences(text) {
  return text
    .replace(/https?:\/\/\S+/g, "URL")
    .split(/(?<=[.!?])\s+|\n+/)
    .map((sentence) => sentence.trim())
    .filter(Boolean);
}

test("no surface affirmatively claims OAuth or open registration", () => {
  // A trigger word is allowed only inside a sentence that negates it or
  // ties it to invitation; adding "OAuth is supported" or "anyone can sign
  // up" next to the existing anchors fails here.
  const triggers = [
    { pattern: /\boauth\b/i, allowed: /\b(no|not|never|without|does not|isn't|aren't)\b/i, claim: "OAuth support" },
    {
      pattern: /\b(sign[ -]?up|register|registration|self[ -]?serve|self[ -]?service|open access|create an account)\b/i,
      allowed: /\b(no|not|never|without|does not|isn't|aren't|only|invitation|invite|closed)\b/i,
      claim: "open registration",
    },
  ];
  for (const surface of SURFACES) {
    for (const sentence of sentences(read(surface))) {
      for (const { pattern, allowed, claim } of triggers) {
        if (pattern.test(sentence)) {
          assert.match(sentence, allowed, `${surface} appears to claim ${claim}: "${sentence}"`);
        }
      }
    }
  }
});

test("logout is never claimed to revoke more than the presented token", () => {
  for (const surface of SURFACES) {
    const text = read(surface);
    for (const sentence of sentences(text)) {
      if (/revokes?\s+(all|every|any|both|the leaked|your tokens|all tokens)/i.test(sentence)) {
        assert.match(
          sentence,
          /\b(no|not|never|does not|isn't)\b/i,
          `${surface} claims logout revokes tokens it does not present: "${sentence}"`,
        );
      }
      if (/\blogout\b/i.test(sentence) && /\brevokes?\b/i.test(sentence)) {
        assert.match(
          sentence,
          /\b(only|presented|it presents|this device|does not|never|no)\b/i,
          `${surface} states logout revocation without the presented-token limit: "${sentence}"`,
        );
      }
    }
  }
});

test("auth.md is served as markdown and listed in the sitemap", () => {
  const config = read("next.config.ts");
  const fileRule = config.match(/\/:file\(([^)]+)\)\.md/);
  assert.ok(fileRule, "next.config.ts markdown file rule not found");
  assert.ok(
    fileRule[1].split("|").includes("auth"),
    "next.config.ts must force text/markdown for /auth.md",
  );
  assert.ok(
    read("public/sitemap.xml").includes("<loc>https://spyglass.run/auth.md</loc>"),
    "sitemap.xml must list /auth.md",
  );
});
