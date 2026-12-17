import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("the site sends security headers on every surface", () => {
  // The Worker's pages already send a strict CSP; the landing — the
  // public face Vercel serves to humans and agents — sent none.
  const config = read("next.config.ts");
  assert.match(config, /source: "\/:path\*", headers: security/,
    "security headers must apply to all paths, not only the home page");
  for (const header of ["Strict-Transport-Security", "X-Content-Type-Options",
    "Referrer-Policy", "Content-Security-Policy"])
    assert.ok(config.includes(`key: "${header}"`), `${header} missing`);
  // The CSP must keep admitting what the site really loads, or the
  // landing breaks silently: inline hydration/JSON-LD scripts, inline
  // styles, self-hosted fonts, Vercel Analytics' vitals endpoint.
  for (const directive of ["default-src 'self'", "script-src 'self' 'unsafe-inline'",
    "style-src 'self' 'unsafe-inline'", "font-src 'self'",
    "connect-src 'self' https://vitals.vercel-insights.com",
    "object-src 'none'", "frame-ancestors 'none'"])
    assert.ok(config.includes(directive), `CSP missing ${directive}`);
});

test("local API dev cannot silently miss a required secret", () => {
  const example = read("api/.dev.vars.example");
  for (const name of ["ADMIN_SECRET", "RUNNER_SECRET", "RUNNER_URL"])
    assert.match(example, new RegExp(`^${name}=`, "m"), `${name} not in .dev.vars.example`);
  const local = read("api/scripts/db-local.mjs");
  assert.match(local, /WARNING: api\/\.dev\.vars is missing required/,
    "db-local (predev) must warn loudly instead of letting /admin fail silently");
  assert.ok(read("api/README.md").includes("cp .dev.vars.example .dev.vars"),
    "README must point at the example file");
});

test("admin.mjs fetch cannot hang forever", () => {
  assert.match(read("api/admin.mjs"), /signal: AbortSignal\.timeout\(30_000\)/);
});
