import { fullMarkdown } from "@/lib/docs";

// Every docs page in one Markdown file. Agents that already read /docs.md keep working.
export function GET() {
  return new Response(fullMarkdown(), { headers: { "content-type": "text/markdown; charset=utf-8" } });
}
