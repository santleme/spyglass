import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

// Guards for the public OpenAPI description and the RFC 9727 API catalog.
// The spec is hand-written against api/src/index.ts; these tests keep it
// complete (every operation identified and error-documented), honest
// (private beta, opaque bearer token, microdollar money), scoped to the
// client surface only, and in sync with the human API reference. The
// contract tests at the bottom bind the spec to the API code itself:
// error statuses per operation, the error-code and limit-reason enums,
// the 429 headers, and the Pricing examples against api/src/pricing.ts.

const root = path.join(import.meta.dirname, "..");
const read = (relative) => readFileSync(path.join(root, relative), "utf8");
const specText = read("public/openapi.json");
const spec = JSON.parse(specText);

const METHODS = ["get", "post", "put", "patch", "delete"];
const operations = Object.entries(spec.paths).flatMap(([route, item]) =>
  METHODS.filter((method) => item[method]).map((method) => ({
    route,
    method,
    operation: item[method],
  })),
);

// The whole public client surface. Anything else in the spec is a leak:
// invite/device bootstrap stays out (it is a CLI/human flow), and admin or
// runner-internal routes must never be documented.
const ALLOWLIST = new Set([
  "get /",
  "get /v1/me",
  "post /v1/auth/logout",
  "get /v1/balance",
  "post /v1/billing/checkout",
  "post /v1/estimates",
  "get /v1/discoveries/{job_id}",
  "post /v1/jobs",
  "get /v1/jobs",
  "get /v1/jobs/{id}",
  "delete /v1/jobs/{id}",
  "put /v1/jobs/{id}/files/{name}",
  "post /v1/jobs/{id}/files/{name}",
  "post /v1/jobs/{id}/start",
  "post /v1/jobs/{id}/cancel",
  "get /v1/jobs/{id}/evidence",
  "get /v1/jobs/{id}/result",
  "get /v1/jobs/{id}/result/{path}",
]);

test("the description is OpenAPI 3.1 for the real API, honestly scoped", () => {
  assert.match(spec.openapi, /^3\.1\./);
  assert.deepEqual(spec.servers, [{ url: "https://api.spyglass.run" }]);
  assert.match(spec.info.description, /private beta/i);
  assert.match(spec.info.description, /invite only/i);
  assert.match(spec.info.description, /microdollars/i);
  assert.match(spec.info.description, /bootstrap endpoints are intentionally not part/i);
  const bearer = spec.components.securitySchemes.bearerAuth;
  assert.equal(bearer.type, "http");
  assert.equal(bearer.scheme, "bearer");
  // The token is opaque, not a JWT; claiming a format would mislead clients.
  assert.ok(!("bearerFormat" in bearer));
  assert.deepEqual(spec.security, [{ bearerAuth: [] }]);
  assert.deepEqual(spec.paths["/"].get.security, []);
});

test("paths are exactly the client allowlist, with nothing sensitive named", () => {
  assert.deepEqual(
    new Set(operations.map(({ method, route }) => `${method} ${route}`)),
    ALLOWLIST,
  );
  for (const forbidden of ["/admin", "/internal", "/v1/auth/invite", "/v1/auth/device", "/v1/auth/token"]) {
    assert.ok(!specText.includes(forbidden), `spec must not mention ${forbidden}`);
  }
  const codes = spec.components.schemas.Error.properties.error.properties.code.enum;
  for (const forbidden of ["bad_invite", "not_running", "bad_progress", "invite_revoked"]) {
    assert.ok(!codes.includes(forbidden), `error enum must not include ${forbidden}`);
  }
});

test("every operation is identified, summarized and documents a 4xx", () => {
  const ids = new Set();
  for (const { method, route, operation } of operations) {
    assert.ok(operation.operationId, `${method} ${route} needs an operationId`);
    assert.ok(!ids.has(operation.operationId), `duplicate operationId ${operation.operationId}`);
    ids.add(operation.operationId);
    assert.ok(operation.summary?.length > 0, `${method} ${route} needs a summary`);
    // GET / is public and unauthenticated: the Worker answers 200, and the
    // global catch can only add a 500. It has no honest 4xx to document.
    if (route !== "/") {
      assert.ok(
        Object.keys(operation.responses).some((status) => /^4\d\d$/.test(status)),
        `${method} ${route} needs a documented 4xx response`,
      );
    }
  }
});

test("job creation requires the idempotency key and the cost ceiling", () => {
  const create = spec.paths["/v1/jobs"].post;
  assert.ok(
    create.parameters.some((parameter) => parameter.$ref === "#/components/parameters/IdempotencyKey"),
  );
  const key = spec.components.parameters.IdempotencyKey;
  assert.equal(key.name, "Idempotency-Key");
  assert.equal(key.in, "header");
  assert.equal(key.required, true);
  const ceiling = spec.components.schemas.JobCreateRequest.allOf[1];
  assert.deepEqual(ceiling.required, ["max_cost_micro"]);
  assert.equal(ceiling.properties.max_cost_micro.type, "integer");
});

test("every local $ref resolves", () => {
  const refs = [];
  const walk = (value) => {
    if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === "object") {
      for (const [name, child] of Object.entries(value)) {
        if (name === "$ref") refs.push(child);
        else walk(child);
      }
    }
  };
  walk(spec);
  assert.ok(refs.length > 0);
  for (const ref of refs) {
    assert.ok(ref.startsWith("#/"), `unexpected external ref ${ref}`);
    const target = ref
      .slice(2)
      .split("/")
      .reduce((node, part) => node?.[part.replaceAll("~1", "/").replaceAll("~0", "~")], spec);
    assert.ok(target, `unresolvable ref ${ref}`);
  }
});

test("the spec and the human API reference describe the same operations", () => {
  // Anti-drift: parse `METHOD /path` mentions out of the reference, drop the
  // bootstrap endpoints the public spec deliberately omits, and require an
  // exact match in both directions.
  const bootstrap = new Set([
    "post /v1/auth/invite",
    "post /v1/auth/device",
    "post /v1/auth/token",
  ]);
  const documented = new Set();
  for (const match of read("public/docs/api-reference.md").matchAll(
    /`(GET|POST|PUT|PATCH|DELETE) (\/[^`\s?]*)/g,
  )) {
    const route = match[2].replace(/:([a-z_]+)/g, "{$1}");
    const entry = `${match[1].toLowerCase()} ${route}`;
    if (!bootstrap.has(entry)) documented.add(entry);
  }
  assert.deepEqual(documented, ALLOWLIST);
});

test("the API catalog is a valid RFC 9727 linkset without a status link", () => {
  const catalog = JSON.parse(read("public/.well-known/api-catalog"));
  assert.deepEqual(Object.keys(catalog), ["linkset"]);
  assert.equal(catalog.linkset.length, 1);
  const [entry] = catalog.linkset;
  assert.equal(entry.anchor, "https://api.spyglass.run/v1");
  assert.deepEqual(entry["service-desc"], [
    { href: "https://spyglass.run/openapi.json", type: "application/json" },
  ]);
  assert.deepEqual(entry["service-doc"], [
    { href: "https://spyglass.run/docs/api-reference", type: "text/html" },
  ]);
  // There is no public status endpoint; inventing one would point at a 401.
  assert.ok(!("status" in entry));
});

test("headers serve the catalog and spec with discovery links", () => {
  const config = read("next.config.ts");
  assert.match(config, /application\/linkset\+json; profile=\\?"https:\/\/www\.rfc-editor\.org\/info\/rfc9727\\?"/);
  assert.match(config, /rel="api-catalog"/);
  assert.match(config, /rel="service-desc"/);
  assert.match(config, /"\/openapi\.json"/);
  assert.match(config, /"\/\.well-known\/api-catalog"/);
});

// --- Contract anti-drift against the API code -------------------------------
// The route allowlist above only proves the spec names the right paths. The
// tests below prove it describes the right contract: statuses, error codes,
// limit reasons, 429 headers and pricing examples are checked against
// api/src, so editing the spec (or the API) without the other side fails CI.

const apiSource = read("api/src/index.ts") + read("api/src/billing.ts");

// Every Fail(status, "code") the Worker throws, as "status code" pairs.
// Billing throws BillingFail with the same shape; both count.
const failPairs = new Set(
  [...apiSource.matchAll(/new (?:Fail|BillingFail)\((\d+), "([a-z_]+)"/g)].map(
    (match) => `${match[1]} ${match[2]}`,
  ),
);
// Pairs only reachable from surfaces the public spec deliberately omits:
// invite/device bootstrap, the admin pages/API, and runner-internal routes.
// If the API grows a new throw, it lands in clientPairs below and this test
// forces a conscious decision: document it, or exclude it here with a reason.
const NON_CLIENT_PAIRS = new Set([
  "400 bad_invite", // admin invite creation
  "400 bad_progress", // runner-internal progress callback
  "400 expired", // device-login polling (client expiry is 410 expired)
  "401 bad_invite", // invite bootstrap
  "409 invite_legacy", // admin invite reissue
  "409 invite_ref_conflict", // admin invite creation
  "409 invite_revoked", // admin invite reissue
  "409 invite_unreproducible", // admin invite reissue
  "409 not_running", // runner-internal callbacks
  "400 bad_signature", // Stripe webhook, not a client surface
  "400 stripe_mismatch", // Stripe webhook, not a client surface
  "400 livemode_mismatch", // Stripe webhook, not a client surface
  "500 stripe_lookup_failed", // Stripe webhook retry signal, not a client surface
  "500 unknown_payment", // Stripe webhook retry signal, not a client surface
  "500 reversal_conflict", // Stripe webhook retry signal, not a client surface
]);
const clientPairs = new Set([...failPairs].filter((pair) => !NON_CLIENT_PAIRS.has(pair)));
// The global catch in the fetch handler: any unhandled throw is a 500.
assert.match(apiSource, /code: "internal"/);
assert.match(apiSource, /status: 500/);
clientPairs.add("500 internal");

const errorSchema = spec.components.schemas.Error.properties.error;

test("the error-code enum is exactly the codes a client can receive", () => {
  for (const pair of NON_CLIENT_PAIRS) {
    assert.ok(failPairs.has(pair), `excluded pair ${pair} no longer exists in api/src; update the exclusion list`);
  }
  const clientCodes = new Set([...clientPairs].map((pair) => pair.split(" ")[1]));
  assert.deepEqual(new Set(errorSchema.properties.code.enum), clientCodes);
});

test("every client (status, code) pair is documented under that status", () => {
  // Codes named in each shared response description, keyed by the status
  // operations reference it at. Snake-case tokens that are not error codes
  // (e.g. `max_cost_micro`) are prose, not contract, and are ignored.
  const codes = new Set(errorSchema.properties.code.enum);
  const documented = new Map();
  for (const { operation } of operations) {
    for (const [status, response] of Object.entries(operation.responses)) {
      const name = response.$ref?.split("/").at(-1);
      const description = name ? spec.components.responses[name]?.description : response.description;
      if (!description) continue;
      const named = [...description.matchAll(/`([a-z_]+)`/g)]
        .map((match) => match[1])
        .filter((token) => codes.has(token));
      documented.set(status, new Set([...(documented.get(status) ?? []), ...named]));
    }
  }
  for (const pair of clientPairs) {
    const [status, code] = pair.split(" ");
    assert.ok(
      documented.get(status)?.has(code),
      `${code} can be thrown with ${status} but no ${status} response documents it`,
    );
  }
  for (const [status, named] of documented) {
    for (const code of named) {
      assert.ok(
        clientPairs.has(`${status} ${code}`),
        `${code} is documented under ${status} but the API never throws it with that status`,
      );
    }
  }
});

test("each operation documents exactly the error statuses it can return", () => {
  // Read off the handlers in api/src/index.ts: authenticated operations pass
  // user() first (401 not_authenticated, 429 rate_limited), job creation is
  // the only 402/410-credits/limit_reached surface, purged jobs answer 404
  // (410 for result checks), and the global catch adds 500 everywhere.
  // Removing a status here (say the 402) or inventing one fails this test.
  const expected = {
    "get /": ["500"],
    "get /v1/me": ["401", "429", "500"],
    "post /v1/auth/logout": ["401", "429", "500"],
    "get /v1/balance": ["401", "429", "500"],
    "post /v1/billing/checkout": ["400", "401", "429", "500", "502", "503"],
    "post /v1/estimates": ["400", "401", "429", "500"],
    "get /v1/discoveries/{job_id}": ["401", "404", "429", "500"],
    "post /v1/jobs": ["400", "401", "402", "409", "410", "429", "500"],
    "get /v1/jobs": ["401", "429", "500"],
    "get /v1/jobs/{id}": ["401", "404", "429", "500"],
    "delete /v1/jobs/{id}": ["401", "404", "409", "429", "500"],
    "put /v1/jobs/{id}/files/{name}": ["400", "401", "404", "409", "429", "500"],
    "post /v1/jobs/{id}/files/{name}": ["400", "401", "404", "409", "429", "500"],
    "post /v1/jobs/{id}/start": ["401", "404", "409", "429", "500"],
    "post /v1/jobs/{id}/cancel": ["401", "404", "409", "429", "500"],
    "get /v1/jobs/{id}/evidence": ["401", "404", "409", "410", "429", "500"],
    "get /v1/jobs/{id}/result": ["401", "404", "409", "410", "429", "500"],
    // 400: malformed percent-encoding in {path} is Fail(400, "bad_path").
    "get /v1/jobs/{id}/result/{path}": ["400", "401", "404", "409", "410", "429", "500"],
  };
  assert.deepEqual(new Set(Object.keys(expected)), ALLOWLIST);
  for (const { method, route, operation } of operations) {
    const errors = Object.keys(operation.responses)
      .filter((status) => /^[45]\d\d$/.test(status))
      .sort();
    assert.deepEqual(errors, expected[`${method} ${route}`], `${method} ${route} error statuses drifted`);
  }
});

test("the 429 contract distinguishes rate_limited from limit_reached", () => {
  const tooMany = spec.components.responses.TooManyRequests;
  assert.match(tooMany.description, /`rate_limited`/);
  assert.match(tooMany.description, /`limit_reached`/);
  assert.match(tooMany.description, /clients must tolerate their absence/);
  // The four headers are optional: present on rate_limited, absent on
  // limit_reached. Declaring them is what lets generated clients read them.
  const expectedHeaders = new Set(["Retry-After", "RateLimit-Limit", "RateLimit-Remaining", "RateLimit-Reset"]);
  assert.deepEqual(new Set(Object.keys(tooMany.headers)), expectedHeaders);
  for (const [name, header] of Object.entries(tooMany.headers)) {
    assert.equal(header.schema.type, "integer", `${name} must be delta-seconds/count integer`);
    assert.match(header.description, /rate_limited/, `${name} must say when it is present`);
  }
  // Structured detail is additive: only code/message are always present.
  assert.deepEqual(errorSchema.required, ["code", "message"]);
  assert.equal(errorSchema.properties.retry_after_seconds.type, "integer");
  assert.ok(errorSchema.properties.retry_after_seconds.minimum >= 1);
  const expectedReasons = new Set([
    "active_jobs",
    "discovery_quota",
    "daily_cap",
    "monthly_cap",
    "service_budget",
  ]);
  assert.deepEqual(new Set(errorSchema.properties.reason.enum), expectedReasons);
  assert.deepEqual(new Set(errorSchema.properties.reasons.items.enum), expectedReasons);
  assert.match(errorSchema.properties.reasons.description, /whenever\s+`reason` is/);
  assert.match(errorSchema.properties.reason.description, /race/);
  // The spec describes the structured 429 detail (Retry-After/RateLimit-*
  // headers, reason/reasons) that the API change adding it introduces; this
  // PR merges after/with that change. Until the literals exist in api/src,
  // the expected sets above pin the contract; once they do, the code itself
  // is the source and any drift on either side fails here.
  const codeHeaders = new Set(
    [...apiSource.matchAll(/"(retry-after|ratelimit-[a-z]+)":/g)].map((match) => match[1]),
  );
  if (codeHeaders.size) {
    assert.deepEqual(
      new Set([...expectedHeaders].map((name) => name.toLowerCase())),
      codeHeaders,
      "429 headers in the spec drifted from api/src",
    );
  }
  // The API's ranked pairs are the authoritative public reason labels.
  // On the pre-#86 API there is no structured detail yet. Once the
  // implementation is present, failing to find it must fail the guard.
  if (codeHeaders.size) {
    const ranked = apiSource.match(/const ranked[^=]*=\s*\[([\s\S]*?)\];/);
    assert.ok(ranked, "cannot locate structured limit reasons in api/src");
    const codeReasons = new Set([...ranked[1].matchAll(/\["([a-z_]+)",/g)].map((match) => match[1]));
    assert.deepEqual(codeReasons, expectedReasons, "limit reasons in the spec drifted from api/src");
  }
});

test("Pricing examples and fields match the server constants", () => {
  const block = read("api/src/pricing.ts").match(/export const PRICING = \{([\s\S]*?)\} as const;/)[1];
  const constants = {};
  for (const match of block.matchAll(/(\w+):\s*("[^"]*"|[\d_]+(?:\.\d+)?)/g)) {
    constants[match[1]] = match[2].startsWith('"')
      ? JSON.parse(match[2])
      : Number(match[2].replaceAll("_", ""));
  }
  const pricing = spec.components.schemas.Pricing;
  assert.deepEqual(new Set(Object.keys(pricing.properties)), new Set(Object.keys(constants)));
  assert.deepEqual(new Set(pricing.required), new Set(Object.keys(constants)));
  for (const [name, value] of Object.entries(constants)) {
    assert.equal(pricing.properties[name].example, value, `Pricing.${name} example drifted from api/src/pricing.ts`);
  }
});

test("format and kind enums match the API code", () => {
  const formats = apiSource
    .match(/const FORMATS = \[([^\]]+)\]/)[1]
    .match(/"([a-z-]+)"/g)
    .map((quoted) => quoted.slice(1, -1));
  assert.deepEqual(spec.components.schemas.PlanRequest.properties.format.enum, formats);
  assert.deepEqual(spec.components.schemas.JobConfig.properties.format.enum, formats);
  assert.match(apiSource, /kind !== "annotate" && kind !== "discover"/);
  assert.deepEqual(spec.components.schemas.PlanRequest.properties.kind.enum, ["annotate", "discover"]);
  assert.deepEqual(spec.components.schemas.JobConfig.properties.kind.enum, ["annotate", "discover"]);
});
