import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

// Guards for the agent-skills discovery index (Cloudflare draft v0.2.0) and
// the home page JSON-LD identity graph. The index digest pins the exact
// skill bytes, so any skill edit must regenerate it: run
// `sha256sum public/skill.md` and paste the hex as `sha256:<hex>` into the
// index `digest` field (keeping cli/SKILL.md byte-identical). The digest
// assert below also prints the expected digest in its failure message, so a
// red run hands you the exact value to paste. The JSON-LD must stay honest
// about the private beta (limited availability, no invented entity details,
// only verified sameAs profiles).

const root = path.join(import.meta.dirname, "..");
const read = (relative) => readFileSync(path.join(root, relative), "utf8");
const readBytes = (relative) => readFileSync(path.join(root, relative));

test("agent-skills index follows the v0.2.0 discovery format", () => {
  const index = JSON.parse(read("public/.well-known/agent-skills/index.json"));
  assert.equal(index.$schema, "https://schemas.agentskills.io/discovery/0.2.0/schema.json");
  assert.equal(index.skills.length, 1);
  const [skill] = index.skills;
  assert.deepEqual(Object.keys(skill).sort(), ["description", "digest", "name", "type", "url"]);
  assert.equal(skill.name, "spyglass");
  assert.match(skill.name, /^[a-z0-9-]{1,64}$/);
  assert.equal(skill.type, "skill-md");
  assert.equal(skill.url, "https://spyglass.run/skill.md");
  assert.ok(skill.description.length <= 1024);
});

test("index digest and description match the published skill bytes", () => {
  const bytes = readBytes("public/skill.md");
  const [skill] = JSON.parse(read("public/.well-known/agent-skills/index.json")).skills;
  assert.equal(skill.digest, `sha256:${createHash("sha256").update(bytes).digest("hex")}`);
  const frontmatter = bytes.toString("utf8").match(/^---\nname: (.+)\ndescription: (.+)\n---\n/);
  assert.ok(frontmatter, "skill frontmatter not found");
  assert.equal(frontmatter[1], skill.name);
  assert.equal(frontmatter[2], skill.description);
});

test("the two skill copies are byte-identical and factually synced", () => {
  assert.ok(readBytes("public/skill.md").equals(readBytes("cli/SKILL.md")));
  const skill = read("public/skill.md");
  // Official package, API base and auth reference are named unambiguously.
  assert.match(skill, /official CLI package[^`]*`npm install -g @spyglass-ai\/cli`/);
  assert.ok(skill.includes("https://api.spyglass.run"));
  assert.ok(skill.includes("https://spyglass.run/docs/authentication.md"));
  // Empty standalone discovery is free; cancelling always charges $0.
  assert.match(skill, /flat \$0\.25 when it finds objects, \$0 when it finds\s+nothing/);
  assert.match(skill, /spyglass cancel <job>` \(cancelling charges \$0 in any state\)/);
});

test("the index is served as JSON with CORS and advertised via Link headers", () => {
  const config = read("next.config.ts");
  // Cross-origin agents fetch the index directly, so CORS "*" is part of
  // the contract, pinned on the index line itself (not just anywhere).
  assert.ok(config.includes(
    '{ source: "/.well-known/agent-skills/index.json", headers: [{ key: "Content-Type", value: "application/json; charset=utf-8" }, { key: "Access-Control-Allow-Origin", value: "*" }] }',
  ));
  // Home and docs both point rel="agent-skills" at the index, not the skill.
  assert.equal(config.split('</.well-known/agent-skills/index.json>; rel="agent-skills"').length - 1, 2);
  assert.ok(!config.includes('</skill.md>; rel="agent-skills"'));
});

function homeJsonLd() {
  const page = read("src/app/page.tsx");
  const match = page.match(/const LD = (\{[\s\S]*?\n\});/);
  assert.ok(match, "LD constant not found in page.tsx");
  // The constant is a plain object literal in our own source; evaluating it
  // proves the emitted JSON-LD parses and lets us assert on its structure.
  return JSON.parse(JSON.stringify(new Function(`return (${match[1]});`)()));
}

test("home JSON-LD is an honest Organization + SoftwareApplication graph", () => {
  const ld = homeJsonLd();
  assert.equal(ld["@context"], "https://schema.org");
  const [org, app] = ld["@graph"];
  assert.equal(ld["@graph"].length, 2);

  assert.equal(org["@type"], "Organization");
  assert.equal(org.name, "spyglass");
  assert.equal(org.url, "https://spyglass.run");
  assert.deepEqual(org.sameAs, [
    "https://github.com/santleme/spyglass",
    "https://www.npmjs.com/package/@spyglass-ai/cli",
  ]);
  // Allowlist, not spot negations: any new Organization field (logo,
  // address, contactPoint, ...) is an entity claim and must be added here
  // deliberately, with a verified value, or this fails.
  assert.deepEqual(org.logo, {
    "@type": "ImageObject",
    url: "https://spyglass.run/logo.png",
    contentUrl: "https://spyglass.run/logo.png",
    width: 512,
    height: 512,
  });
  assert.deepEqual(Object.keys(org).sort(), [
    "@id",
    "@type",
    "description",
    "logo",
    "name",
    "sameAs",
    "url",
  ]);

  assert.equal(app["@type"], "SoftwareApplication");
  assert.equal(app.name, "spyglass");
  assert.equal(app.url, "https://spyglass.run");
  assert.equal(app.applicationCategory, "DeveloperApplication");
  assert.equal(app.operatingSystem, "Linux, macOS, Windows");
  assert.match(app.description, /Private beta/);
  assert.equal(app.image, "https://spyglass.run/og-image-v2.jpg");
  assert.deepEqual(app.publisher, { "@id": org["@id"] });

  const offers = Object.fromEntries(app.offers.map((offer) => [offer.name, offer]));
  assert.deepEqual(Object.keys(offers).sort(), [
    "Image annotation",
    "Standalone object discovery",
    "Video annotation",
  ]);
  const expected = {
    "Video annotation": ["0.10", "per minute of video at 1 FPS"],
    "Image annotation": ["2.00", "per 1,000 images"],
    "Standalone object discovery": ["0.25", "per standalone discovery execution that finds objects"],
  };
  for (const [name, [price, unitText]] of Object.entries(expected)) {
    const offer = offers[name];
    assert.equal(offer["@type"], "Offer", name);
    assert.equal(offer.price, price, name);
    assert.equal(offer.priceCurrency, "USD", name);
    assert.equal(offer.url, "https://spyglass.run/docs/pricing", name);
    assert.equal(offer.availability, "https://schema.org/LimitedAvailability", name);
    assert.match(offer.description, /Private beta, invite only; no public checkout or payments yet/, name);
    assert.equal(offer.priceSpecification["@type"], "UnitPriceSpecification", name);
    assert.equal(offer.priceSpecification.price, price, name);
    assert.equal(offer.priceSpecification.priceCurrency, "USD", name);
    assert.equal(offer.priceSpecification.unitText, unitText, name);
  }
  assert.match(offers["Standalone object discovery"].description, /\$0 when it finds nothing/);
  assert.ok(!JSON.stringify(ld).includes("InStock"));
});

test("both installers point coding agents at the skill", () => {
  for (const installer of ["public/install", "public/install.ps1"])
    assert.ok(
      read(installer).includes(
        "Coding agents: the agent skill is at https://spyglass.run/skill.md",
      ),
      `${installer} is missing the skill pointer`,
    );
});
