import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { DocsPage } from "@/components/docs-page";
import { PAGES, pageBySlug } from "@/lib/docs";

// Every docs page is known at build time, so the route can block on its params instead of streaming them.
export const instant = false;

export function generateStaticParams() {
  return PAGES.map((page) => ({ slug: page.slug.split("/") }));
}

export async function generateMetadata({ params }: PageProps<"/docs/[...slug]">): Promise<Metadata> {
  const key = (await params).slug.join("/");
  const page = pageBySlug(key);
  if (!page) notFound();
  return {
    title: `${page.title}: Spyglass docs`,
    description: page.description,
    alternates: { canonical: `/docs/${key}`, types: { "text/markdown": `/docs/${key}.md` } },
  };
}

export default async function Page({ params }: PageProps<"/docs/[...slug]">) {
  const key = (await params).slug.join("/");
  if (!pageBySlug(key)) notFound();
  return <DocsPage slug={key} />;
}
