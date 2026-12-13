import Link from "next/link";
import { PAGES, readPage } from "@/lib/docs";
import { CopyButton } from "./copy-button";
import { Markdown, parseMarkdown, slugify } from "./markdown";

/** One docs page (the sidebar is in the layout): the page, the contents on the right, and previous and next. */
export function DocsPage({ slug }: { slug: string }) {
  const index = PAGES.findIndex((page) => page.slug === slug);
  const page = PAGES[index];
  const source = readPage(slug);
  const blocks = parseMarkdown(source);
  const headings = blocks.flatMap((block) => (block.kind === "heading" && block.level > 1 ? [block] : []));
  const prev = PAGES[index - 1];
  const next = PAGES[index + 1];

  return (
    <>
      <article className="docs-body">
        <p className="docs-crumb">{page.group}</p>
        <div className="docs-actions">
          <CopyButton text={source} label="Copy page" />
          <a href={`/docs/${slug}.md`}>View as Markdown</a>
        </div>
        <Markdown blocks={blocks} />
        <nav className="docs-pager" aria-label="Previous and next page">
          {prev ? <Link href={`/docs/${prev.slug}`}>← {prev.title}</Link> : <span />}
          {next ? <Link href={`/docs/${next.slug}`}>{next.title} →</Link> : <span />}
        </nav>
      </article>

      {headings.length > 0 && (
        <aside className="docs-toc" aria-label="On this page">
          <p className="docs-toc-title">On this page</p>
          <ul>
            {headings.map((heading) => (
              <li key={heading.text} className={heading.level === 3 ? "docs-toc-sub" : undefined}>
                <a href={`#${slugify(heading.text)}`}>{heading.text}</a>
              </li>
            ))}
          </ul>
        </aside>
      )}
    </>
  );
}
