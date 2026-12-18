import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

// Guards for the social card and the structured identity around it. The
// og:image is the static public/og-image.png (1200x630), served from this
// domain (no generated card, which would emit a conflicting tag);
// layout.tsx metadata must point at it with the real dimensions, and the
// Twitter card must be the large-image variant. The JSON-LD logo/image
// URLs must resolve to assets this repo actually serves: the generated
// 512x512 logo PNG (src/app/logo.png/route.tsx — a raster with explicit
// dimensions, because the 32x32-viewBox icon.svg reads as 32x32 to
// rasterizers, below Google's 112x112 organization-logo minimum) and
// the generated card. No invented entity facts:
// contact email stays out of the JSON-LD; the published address is the
// NEXT_PUBLIC_CONTACT_EMAIL default in page.tsx (coimbra@spyglass.run).

const root = path.join(import.meta.dirname, "..");
const read = (relative) => readFileSync(path.join(root, relative), "utf8");

test("layout metadata advertises the generated 1200x630 social card", () => {
  const layout = read("src/app/layout.tsx");
  assert.ok(layout.includes('metadataBase: new URL("https://spyglass.run")'));
  // Open Graph: coherent title/description plus the card with dimensions.
  assert.ok(layout.includes('title: "spyglass: let your agent see more"'));
  assert.ok(layout.includes(
    'images: [{ url: "/og-image.png", width: 1200, height: 630, alt: "spyglass: turn any video into a labeled dataset" }]',
  ));
  // Twitter/X: large card, same image, same title/description as Open Graph.
  assert.ok(layout.includes('card: "summary_large_image"'));
  assert.ok(layout.includes('images: ["/og-image.png"]'));
});

test("the social card is a static 1200x630 PNG served from public/", () => {
  const file = path.join(root, "public/og-image.png");
  assert.ok(existsSync(file), "public/og-image.png missing");
  assert.ok(!existsSync(path.join(root, "src/app/opengraph-image.tsx")), "generated card would emit a conflicting og:image");
  const png = readFileSync(file);
  assert.equal(png.subarray(1, 4).toString(), "PNG");
  assert.equal(png.readUInt32BE(16), 1200);
  assert.equal(png.readUInt32BE(20), 630);
});

test("JSON-LD logo and image point at assets this repo serves", () => {
  assert.ok(existsSync(path.join(root, "src/app/logo.png/route.tsx")), "logo generator missing");
  assert.ok(existsSync(path.join(root, "public/og-image.png")), "social card missing");
  const page = read("src/app/page.tsx");
  assert.ok(page.includes('url: "https://spyglass.run/logo.png"'));
  assert.ok(page.includes('contentUrl: "https://spyglass.run/logo.png"'));
  assert.doesNotMatch(page, /logo[^}]*icon\.svg/, "JSON-LD logo must not point at the 32x32 favicon SVG");
  assert.ok(page.includes('image: "https://spyglass.run/og-image.png"'));
  // Verified profiles only; no invented contact or entity details.
  assert.ok(page.includes('"https://github.com/santleme/spyglass"'));
  assert.ok(page.includes('"https://www.npmjs.com/package/@spyglass-ai/cli"'));
  assert.doesNotMatch(page, /"email":/, "JSON-LD must not hardcode the env-driven contact email");
});

test("the organization logo is a raster at or above Google's 112x112 minimum", () => {
  const logo = read("src/app/logo.png/route.tsx");
  const size = logo.match(/const LOGO_SIZE = \{ width: (\d+), height: (\d+) \};/);
  assert.ok(size, "logo generator must declare explicit dimensions");
  const [width, height] = [Number(size[1]), Number(size[2])];
  assert.ok(width >= 112 && height >= 112, `logo ${width}x${height} is below the 112x112 minimum`);
  // The canvas drawn and the ImageResponse size are the declared size,
  // and the JSON-LD ImageObject advertises the same dimensions.
  assert.ok(logo.includes(`width: ${width},`));
  assert.ok(logo.includes(`height: ${height},`));
  assert.ok(logo.includes("{ ...LOGO_SIZE }"));
  const page = read("src/app/page.tsx");
  assert.ok(page.includes(`width: ${width}, height: ${height},`));
  // Brand identity, legible on white: indigo ground, lilac mark.
  assert.ok(logo.includes('backgroundColor: "#3F3DA1"'));
  assert.ok(logo.includes('backgroundColor: "#AFA6FC"'));
  // Crawlable: robots.txt allows everything, logo included.
  const robots = read("public/robots.txt");
  assert.ok(robots.includes("Allow: /"));
  assert.doesNotMatch(robots, /Disallow:.*logo/);
});

test("landing contact email defaults to coimbra@spyglass.run, never a personal inbox", () => {
  const page = read("src/app/page.tsx");
  assert.ok(page.includes('process.env.NEXT_PUBLIC_CONTACT_EMAIL || "coimbra@spyglass.run"'));
  assert.doesNotMatch(page, /@gmail\.com/, "landing must not publish a personal Gmail");
});
