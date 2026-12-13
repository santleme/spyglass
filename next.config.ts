import type { NextConfig } from "next";

// A docs page: /docs/<slug> or /docs/<group>/<slug>, lowercase words separated by hyphens.
const DOC_PAGE = "/docs/:path((?:[a-z-]+/)*[a-z-]+)";

const nextConfig: NextConfig = {
  /* config options here */
  cacheComponents: true,
  partialPrefetching: true,
  // Agents that ask for markdown get the markdown version of the page they asked for.
  async rewrites() {
    const markdown = [{ type: "header" as const, key: "accept", value: ".*text/markdown.*" }];
    return {
      beforeFiles: [
        { source: "/", has: markdown, destination: "/index.md" },
        { source: "/docs", has: markdown, destination: "/docs/quickstart.md" },
        // A page path is lowercase words and slashes, so a page that already ends in .md is never rewritten again.
        { source: DOC_PAGE, has: markdown, destination: "/docs/:path.md" },
      ],
    };
  },
  async headers() {
    const agents = [
      { key: "Link", value: '</llms.txt>; rel="llms-txt", </llms-full.txt>; rel="llms-full-txt", </skill.md>; rel="agent-skills"' },
      { key: "Vary", value: "Accept" },
    ];
    return [
      { source: "/", headers: [{ key: "Link", value: '</llms.txt>; rel="describedby"; type="text/plain", </index.md>; rel="alternate"; type="text/markdown"' }, { key: "Vary", value: "Accept" }] },
      { source: "/docs", headers: agents },
      { source: DOC_PAGE, headers: agents },
      { source: `${DOC_PAGE}.md`, headers: [{ key: "Content-Type", value: "text/markdown; charset=utf-8" }] },
      { source: "/:file(skill|docs|index).md", headers: [{ key: "Content-Type", value: "text/markdown; charset=utf-8" }] },
    ];
  },
  // Pages that moved when the docs were reorganized. Old links keep working.
  async redirects() {
    const moved = [
      ["commands", "cli-reference"],
      ["http-api", "api-reference"],
      ["limits", "limits-and-errors"],
      ["output", "dataset-generation"],
      ["privacy", "concepts"],
    ];
    return moved.flatMap(([from, to]) => [
      { source: `/docs/${from}`, destination: `/docs/${to}`, permanent: true },
      { source: `/docs/${from}.md`, destination: `/docs/${to}.md`, permanent: true },
    ]);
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
