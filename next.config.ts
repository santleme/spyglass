import type { NextConfig } from "next";
import { MARKDOWN_ACCEPT_PATTERN } from "./src/lib/markdown-404.mjs";

// A docs page: /docs/<slug> or /docs/<group>/<slug>, lowercase words separated by hyphens.
const DOC_PAGE = "/docs/:path((?:[a-z-]+/)*[a-z-]+)";
const ARD_SKILL = "/skill.ard.md";

const nextConfig: NextConfig = {
  /* config options here */
  cacheComponents: true,
  partialPrefetching: true,
  // Agents that ask for markdown get the markdown version of the page they asked for.
  async rewrites() {
    // Explicit text/markdown with q > 0, case-insensitive; q=0 is a refusal
    // and gets the HTML page (see src/lib/markdown-404.mjs).
    const markdown = [{ type: "header" as const, key: "accept", value: MARKDOWN_ACCEPT_PATTERN }];
    return {
      beforeFiles: [
        { source: ARD_SKILL, destination: "/skill.md" },
        { source: "/", has: markdown, destination: "/index.md" },
        { source: "/docs", has: markdown, destination: "/docs/quickstart.md" },
        // A page path is lowercase words and slashes, so a page that already ends in .md is never rewritten again.
        { source: DOC_PAGE, has: markdown, destination: "/docs/:path.md" },
      ],
      // A path that matches no file and no route, asked for as Markdown, gets
      // a Markdown 404 instead of the HTML one. Fallback rewrites run after
      // public files and dynamic routes, so nothing that exists is hijacked.
      // Unknown /docs/<slug> never reaches here (the dynamic docs route
      // matches first); src/proxy.ts answers those.
      fallback: [{ source: "/:path*", has: markdown, destination: "/not-found.md" }],
    };
  },
  async headers() {
    const agents = [
      { key: "Link", value: '</llms.txt>; rel="llms-txt", </llms-full.txt>; rel="llms-full-txt", </.well-known/agent-skills/index.json>; rel="agent-skills", </.well-known/ard.json>; rel="ard"' },
      { key: "Vary", value: "Accept" },
    ];
    // Security headers on every surface, agent-readable ones included.
    // The CSP is fitted to what the site actually loads: Next hydration
    // and the JSON-LD block are inline scripts, styles are inline,
    // fonts are self-hosted by next/font, and Vercel Analytics posts to
    // vitals.vercel-insights.com. Anything else is refused.
    const security = [
      { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" },
      { key: "X-Content-Type-Options", value: "nosniff" },
      { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
      { key: "Content-Security-Policy", value: "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self' https://vitals.vercel-insights.com; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'" },
    ];
    return [
      { source: "/:path*", headers: security },
      { source: "/", headers: [{ key: "Link", value: '</llms.txt>; rel="describedby"; type="text/plain", </index.md>; rel="alternate"; type="text/markdown", </.well-known/ard.json>; rel="ard", </.well-known/api-catalog>; rel="api-catalog", </openapi.json>; rel="service-desc"; type="application/json", </.well-known/agent-skills/index.json>; rel="agent-skills"' }, { key: "Vary", value: "Accept" }] },
      // Public machine-readable API description (OpenAPI) and catalog (RFC 9727):
      // readable cross-origin, no credentials involved.
      { source: "/openapi.json", headers: [{ key: "Content-Type", value: "application/json; charset=utf-8" }, { key: "Access-Control-Allow-Origin", value: "*" }] },
      { source: "/.well-known/api-catalog", headers: [{ key: "Content-Type", value: 'application/linkset+json; profile="https://www.rfc-editor.org/info/rfc9727"' }, { key: "Access-Control-Allow-Origin", value: "*" }, { key: "Link", value: '</.well-known/api-catalog>; rel="api-catalog"' }] },
      { source: "/docs", headers: agents },
      { source: DOC_PAGE, headers: agents },
      { source: `${DOC_PAGE}.md`, headers: [{ key: "Content-Type", value: "text/markdown; charset=utf-8" }] },
      { source: "/:file(skill|docs|index|auth|pricing).md", headers: [{ key: "Content-Type", value: "text/markdown; charset=utf-8" }] },
      // Serve the same skill bytes under the media type advertised by the catalogs.
      { source: ARD_SKILL, headers: [{ key: "Content-Type", value: "application/agent-skills+md" }] },
      { source: "/.well-known/agent-skills/index.json", headers: [{ key: "Content-Type", value: "application/json; charset=utf-8" }, { key: "Access-Control-Allow-Origin", value: "*" }] },
      { source: "/.well-known/ard.json", headers: [{ key: "Content-Type", value: "application/ard+json; charset=utf-8" }, { key: "Access-Control-Allow-Origin", value: "*" }] },
      { source: "/.well-known/ai-catalog.json", headers: [{ key: "Content-Type", value: "application/ai-catalog+json; charset=utf-8" }, { key: "Access-Control-Allow-Origin", value: "*" }] },
    ];
  },
  // Pages that moved when the docs were reorganized. Old links keep working.
  async redirects() {
    const moved = [
      ["commands", "cli-reference"],
      ["http-api", "api-reference"],
      ["limits", "limits-and-errors"],
      ["output", "dataset-generation"],
    ];
    return [
      // The usual guess for the privacy page lands on the real one.
      { source: "/privacy", destination: "/docs/privacy", permanent: false },
      ...moved.flatMap(([from, to]) => [
        { source: `/docs/${from}`, destination: `/docs/${to}`, permanent: true },
        { source: `/docs/${from}.md`, destination: `/docs/${to}.md`, permanent: true },
      ]),
    ];
  },
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
