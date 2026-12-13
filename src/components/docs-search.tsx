"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";

type Entry = { slug: string; title: string; group: string; headings: string[]; text: string };

/** Search over every docs page. The index loads the first time the box gets focus. */
export function DocsSearch() {
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState<Entry[] | null>(null);
  const input = useRef<HTMLInputElement>(null);

  // "/" or Ctrl/Cmd+K focuses the box, as in most documentation sites.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const typing = event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement;
      if ((event.key === "/" && !typing) || ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k")) {
        event.preventDefault();
        input.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const load = () => {
    if (index) return;
    fetch("/docs-search.json")
      .then((response) => response.json())
      .then((data: Entry[]) => setIndex(data))
      .catch(() => setIndex([]));
  };

  const q = query.trim().toLowerCase();
  const results = q && index
    ? index
        .map((entry) => {
          const title = entry.title.toLowerCase().includes(q);
          const heading = entry.headings.some((h) => h.toLowerCase().includes(q));
          const body = entry.text.toLowerCase().includes(q);
          return { entry, rank: title ? 0 : heading ? 1 : body ? 2 : 3 };
        })
        .filter((item) => item.rank < 3)
        .sort((a, b) => a.rank - b.rank)
        .slice(0, 8)
        .map((item) => item.entry)
    : [];

  return (
    <div className="docs-search" role="search">
      <input
        ref={input}
        type="search"
        placeholder="Search the docs"
        aria-label="Search the docs"
        value={query}
        onFocus={load}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape") setQuery("");
        }}
      />
      {q && (
        <ul className="docs-search-results">
          {results.length === 0 && index && <li className="docs-search-empty">No results for “{query}”.</li>}
          {results.map((entry) => (
            <li key={entry.slug}>
              <Link href={`/docs/${entry.slug}`} onClick={() => setQuery("")}>
                <strong>{entry.title}</strong>
                <span>{entry.group}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
