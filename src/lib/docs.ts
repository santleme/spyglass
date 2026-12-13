import { readFileSync } from "node:fs";
import path from "node:path";

// Sidebar order. Each page is public/docs/<slug>.md, served as-is at /docs/<slug>.md.
const LIST: { slug: string; group: string }[] = [
  { slug: "quickstart", group: "Get started" },
  { slug: "installation", group: "Get started" },
  { slug: "concepts", group: "Get started" },
  { slug: "authentication", group: "Get started" },
  { slug: "pricing", group: "Get started" },
  { slug: "object-extraction", group: "Core features" },
  { slug: "image-segmentation", group: "Core features" },
  { slug: "automatic-labeling", group: "Core features" },
  { slug: "object-discovery", group: "Core features" },
  { slug: "dataset-generation", group: "Core features" },
  { slug: "batch-processing", group: "Core features" },
  { slug: "export-formats", group: "Core features" },
  { slug: "use-cases/computer-vision-datasets", group: "Use cases" },
  { slug: "use-cases/ai-agents", group: "Use cases" },
  { slug: "use-cases/data-annotation", group: "Use cases" },
  { slug: "use-cases/ml-pipelines", group: "Use cases" },
  { slug: "cli-reference", group: "Developers" },
  { slug: "api-reference", group: "Developers" },
  { slug: "integration-guides", group: "Developers" },
  { slug: "configuration", group: "Developers" },
  { slug: "limits-and-errors", group: "Developers" },
  { slug: "benchmarks", group: "Performance" },
  { slug: "methodology", group: "Performance" },
  { slug: "known-limitations", group: "Performance" },
  { slug: "agents", group: "Resources" },
  { slug: "faq", group: "Resources" },
  { slug: "troubleshooting", group: "Resources" },
];

export type Page = { slug: string; group: string; title: string; description: string };

export function readPage(slug: string): string {
  return readFileSync(path.join(process.cwd(), "public", "docs", `${slug}.md`), "utf8");
}

export function titleOf(markdown: string): string {
  return markdown.match(/^# (.+)$/m)?.[1] ?? "";
}

/** The first plain sentence under the title, used for cards and search results. */
export function descriptionOf(markdown: string): string {
  for (const line of markdown.split("\n").slice(1)) {
    const text = line.trim();
    if (text && !/^(#|```|\||- |\d+\. |>|:::|::)/.test(text)) return text;
  }
  return "";
}

const SOURCES = LIST.map((item) => {
  const markdown = readPage(item.slug);
  return { ...item, title: titleOf(markdown), description: descriptionOf(markdown), markdown };
});

export const PAGES: Page[] = SOURCES.map(({ slug, group, title, description }) => ({ slug, group, title, description }));

export const GROUPS = [...new Set(PAGES.map((page) => page.group))];

export function pageBySlug(slug: string): Page | undefined {
  return PAGES.find((page) => page.slug === slug);
}

/** Every page in one Markdown file, grouped like the sidebar. Headings move down under the group and the top title. */
export function fullMarkdown(): string {
  const parts = GROUPS.map((group) => {
    const pages = SOURCES.filter((item) => item.group === group).map((item) =>
      item.markdown.replace(/^(#{1,3}) /gm, (_, hashes: string) => `##${hashes} `),
    );
    return `## ${group}\n\n${pages.join("\n\n")}`;
  });
  return `# Spyglass documentation\n\n${parts.join("\n\n")}\n`;
}

export type SearchEntry = { slug: string; title: string; group: string; headings: string[]; text: string };

/** Plain text of every page, for the search box. Code is kept, so command names and flags can be found. */
export function searchIndex(): SearchEntry[] {
  return SOURCES.map((item) => ({
    slug: item.slug,
    title: item.title,
    group: item.group,
    headings: [...item.markdown.matchAll(/^#{2,3} (.+)$/gm)].map((match) => match[1]),
    text: item.markdown
      .replace(/^#+ /gm, "")
      .replace(/[`*|>]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 4000),
  }));
}
