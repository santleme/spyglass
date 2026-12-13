"use client";

import Link from "next/link";
import { type ReactNode, useEffect, useRef, useSyncExternalStore } from "react";
import { DocsSearch } from "./docs-search";

const KEY = "spyglass-docs-theme";
const EVENT = "spyglass-docs-theme-change";

type Theme = "system" | "light" | "dark";

// The choice lives in localStorage. useSyncExternalStore keeps the server and the first client render equal.
function subscribe(callback: () => void) {
  window.addEventListener(EVENT, callback);
  window.addEventListener("storage", callback);
  return () => {
    window.removeEventListener(EVENT, callback);
    window.removeEventListener("storage", callback);
  };
}
// Blocked site storage makes even touching localStorage throw; the choice
// then lives in memory for the session and the system theme is the default.
let memoryTheme: Theme | null = null;
const readTheme = (): Theme => {
  if (memoryTheme) return memoryTheme;
  try {
    const saved = window.localStorage.getItem(KEY);
    return saved === "light" || saved === "dark" ? saved : "system";
  } catch {
    return "system";
  }
};
const serverTheme = (): Theme => "system";

/** Header of the docs: brand, search, theme switch. Light and dark follow the system unless the reader picks one. */
export function DocsShell({ children }: { children: ReactNode }) {
  const theme = useSyncExternalStore(subscribe, readTheme, serverTheme);
  const shell = useRef<HTMLDivElement>(null);

  // Anchor offset and search height follow the real header height, which
  // grows when the actions wrap on narrow screens.
  useEffect(() => {
    const header = shell.current?.querySelector(".docs-header");
    if (!header || !shell.current) return;
    const publish = () =>
      shell.current?.style.setProperty("--docs-header-h", `${header.getBoundingClientRect().height}px`);
    publish();
    const observer = new ResizeObserver(publish);
    observer.observe(header);
    return () => observer.disconnect();
  }, []);

  const toggle = () => {
    const next = theme === "dark" ? "light" : "dark";
    memoryTheme = next;
    try {
      window.localStorage.setItem(KEY, next);
    } catch {
      // Persistence is best-effort; the in-memory choice still applies.
    }
    window.dispatchEvent(new Event(EVENT));
  };

  return (
    <div className="docs-shell" data-theme={theme} ref={shell}>
      <header className="docs-header">
        <Link href="/" className="docs-brand">spyglass</Link>
        <DocsSearch />
        <div className="docs-header-actions">
          <Link href="/docs">Docs</Link>
          <button type="button" onClick={toggle} aria-label="Switch between light and dark">
            {theme === "dark" ? "Light mode" : "Dark mode"}
          </button>
          <Link href="/#demo" className="docs-request">Request access</Link>
        </div>
      </header>
      <div className="wrap docs-main">{children}</div>
    </div>
  );
}
