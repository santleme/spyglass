"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

type Item = { slug: string; group: string; title: string };

/** The list of every page. */
export function DocsNavList({ pages, current }: { pages: Item[]; current?: string }) {
  return (
    <nav className="docs-nav" aria-label="Documentation">
      {[...new Set(pages.map((page) => page.group))].map((group) => (
        <div key={group} className="docs-group">
          <p className="docs-group-title">{group}</p>
          <ul>
            {pages.filter((page) => page.group === group).map((page) => (
              <li key={page.slug}>
                <Link href={`/docs/${page.slug}`} aria-current={page.slug === current ? "page" : undefined}>
                  {page.title}
                </Link>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </nav>
  );
}

/** The sidebar lives in the layout, so it keeps its scroll position between pages. */
export function DocsNav({ pages }: { pages: Item[] }) {
  const pathname = usePathname();
  // /docs shows the first page.
  return <DocsNavList pages={pages} current={pathname === "/docs" ? pages[0].slug : pathname.replace(/^\/docs\//, "")} />;
}
