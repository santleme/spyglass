import { fullMarkdown } from "@/lib/docs";

// The index is /llms.txt; this is the full text of the docs behind it.
export function GET() {
  return new Response(fullMarkdown(), { headers: { "content-type": "text/plain; charset=utf-8" } });
}
