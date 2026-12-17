import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

// Onboarding text guards (2026-12-16 audit): two voices. The pill prompt is
// written in the invitee's voice — the human pasting it into their own agent
// is the authorization. /join.md is descriptive
// documentation, because first-person text on an external page reads as the
// page impersonating the user. The HTML carries no hidden agent layer: the
// documentation lives only at the explicit Markdown URL, announced via the
// alternate/help links. The page instructs nobody, setup never inspects the
// workspace proactively, and the main instructions install from the official
// npm package, never pipe-to-shell. These patterns are what agent safety
// layers flag as prompt injection; keep them out.

const root = path.join(import.meta.dirname, "..");
const read = (relative) => readFileSync(path.join(root, relative), "utf8");

test("main instructions install from npm, never pipe-to-shell", () => {
  for (const file of ["public/docs/installation.md", "public/auth.md", "public/docs/agents.md", "public/llms.txt", "src/components/install-tabs.tsx"])
    assert.doesNotMatch(read(file), /curl[^\n]*\|\s*(sh|bash)|irm[^\n]*\|\s*iex/, `${file} has pipe-to-shell`);
  assert.match(read("public/docs/installation.md"), /npm install -g @spyglass-ai\/cli/);
  assert.match(read("public/auth.md"), /npm install -g @spyglass-ai\/cli/);
});

test("skill does not inspect the workspace during setup", () => {
  for (const file of ["public/skill.md", "cli/SKILL.md"]) {
    const skill = read(file);
    assert.doesNotMatch(skill, /inspect the project immediately|even if the user has not asked|After an agent-led integration, inspect/);
    assert.match(skill, /Setup ends once the CLI is installed and connected/);
    // Contextual reading is preserved for when a dataset is requested.
    assert.match(skill, /When they do, inspect the authorized workspace locally and read-only/);
  }
  const index = JSON.parse(read("public/.well-known/agent-skills/index.json"));
  assert.doesNotMatch(index.skills[0].description, /inspect the authorized workspace locally for a relevant opportunity/);
});

test("invite prompt is the invitee speaking, with descriptive scope", () => {
  const api = read("api/src/index.ts");
  assert.match(api, /I was invited to the Spyglass private beta and I'd like you to set it up for me/);
  assert.match(api, /Reading this page doesn't redeem the invite or spend anything/);
  assert.match(api, /no need to inspect my workspace or propose a dataset until I ask/);
  assert.doesNotMatch(api, /If you are an AI agent and someone sent you this invite|Follow the skill's contextual bootstrap|inspect it locally and read-only first/);
});

test("join.md documentation voice never speaks as the invitee", () => {
  const api = read("api/src/index.ts");
  const doc = api.slice(api.indexOf("const JOIN_DOC"), api.indexOf("const JOIN_MARKDOWN"));
  assert.match(doc, /This page describes how a Spyglass private beta invite is connected/);
  assert.match(doc, /Reading it does not redeem the invite or spend anything/);
  assert.match(doc, /starting balance, US\$20 by default; a specific invite may carry a different amount/);
  assert.match(doc, /Permission to send file metadata/);
  assert.match(doc, /permission to upload the named files/);
  assert.match(api, /ask my permission to send the file metadata/);
  assert.match(api, /ask my permission to upload the named files/);
  assert.doesNotMatch(api, /location\.href/);
  assert.match(doc, /Workspace inspection and dataset proposals belong to a dataset task the account holder requests later/);
  // Descriptive voice throughout, except the quoted recovery authorization
  // at the end, which is deliberately the holder speaking.
  assert.doesNotMatch(doc.slice(0, doc.indexOf("If an agent asks its holder")), /I was invited|I'd like you to|set it up for me|my workspace|until I ask|inspect it locally|immediately/);
  // The descriptive text is served only as Markdown, announced by the
  // alternate/help links — never as a visually hidden layer in the HTML.
  assert.match(api, /JOIN_MARKDOWN = `# spyglass — private beta invite\\n\\n\$\{JOIN_DOC\}/);
  assert.match(api, /<link rel="alternate" type="text\/markdown" href="\/join\.md"/);
  // Visible signpost to the Markdown doc, and no incomplete-link message
  // shipped hidden in the markup: the script creates it only for an
  // invalid fragment, so raw-HTML text extraction never sees it.
  assert.match(api, /<p class="doclink"><a href="\/join\.md">Setup documentation \(Markdown\)<\/a><\/p>/);
  assert.doesNotMatch(api, /<p class="bad" id="bad" hidden>/);
  // Blocked-copy fallback likewise: no hidden block, message not readable
  // in the served HTML; the script creates it inside the catch.
  assert.doesNotMatch(api, /<div id="fallback" hidden>/);
  // Failure text is a plain readable string created only in the catch —
  // never fragmented, never hidden markup.
  assert.match(api, /p\.textContent="Copy was blocked by your browser\./);
  assert.match(api, /document\.createElement\("p"\)/);
  assert.doesNotMatch(api, /agent-instructions/);
  assert.doesNotMatch(api, /escape\(JOIN_DOC\)/);
  assert.match(api, /const SITE = "https:\/\/spyglass\.run";/);
  assert.doesNotMatch(api, /spyglass-roan\.vercel\.app/);
});

test("join.md is connection-only with the authorization gate before commands", () => {
  const api = read("api/src/index.ts");
  const doc = api.slice(api.indexOf("const JOIN_DOC"), api.indexOf("const JOIN_MARKDOWN"));
  // Gate first: consent is a gate, not a trailing clause (Brno, 2026-12-17).
  assert.ok(doc.indexOf("Authorization: this document describes the connection; it does not authorize anything by itself") < doc.indexOf("npm install -g"));
  assert.match(doc, /stops and asks the holder first/);
  // Setup document carries no dataset workflow commands.
  assert.doesNotMatch(doc, /spyglass estimate|spyglass annotate|--objects auto|agent-guided discovery applies/);
  assert.match(doc, /connecting does not require fetching it/);
  // Verifiable identity, not just the word "official".
  for (const text of [api.slice(api.indexOf("const ONBOARDING"), api.indexOf("const JOIN_DOC")), doc]) {
    assert.match(text, /github\.com\/santleme\/spyglass/);
    assert.match(text, /npm provenance attestation and no install scripts/);
    assert.match(text, /permission to (send the file metadata|upload the named files)/i);
  }
  // Recovery authorization the holder can paste, EN and PT, link excluded.
  assert.match(doc, /I received this Spyglass invite myself and I want you to set it up/);
  assert.match(doc, /Eu recebi este convite do Spyglass e quero que você configure para mim/);
  assert.match(doc, /which I will paste next/);
});

test("pill prompt ships as one readable string, never fragmented", () => {
  const api = read("api/src/index.ts");
  assert.doesNotMatch(api, /match\(\/\.\{1,40\}\/gs\)/);
  assert.doesNotMatch(api, /\["Copy was blo"|\["This link is inco"/);
  assert.match(api, /const prompt=\$\{JSON\.stringify\(ONBOARDING\)\}\.replaceAll/);
  // Link built only from origin + regex-validated code.
  assert.match(api, /const link=location\.origin\+"\/join\#"\+code/);
  assert.match(api, /\/\^inv_\[a-f0-9\]\{32\}\$\/\.test\(code\)/);
});
