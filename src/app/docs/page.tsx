import type { Metadata } from "next";
import { DocsPage } from "@/components/docs-page";

// /docs opens the first page. Its Markdown is /docs/quickstart.md.
export const metadata: Metadata = {
  title: "Documentation: Spyglass",
  alternates: { canonical: "/docs/quickstart", types: { "text/markdown": "/docs/quickstart.md" } },
};

export default function Docs() {
  return <DocsPage slug="quickstart" />;
}
