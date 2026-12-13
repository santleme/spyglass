"use client";

import { type MouseEvent, type ReactNode, useEffect, useState } from "react";

/** Wraps the logo: hovering or focusing it opens a dictionary entry about the name. */
export function Definition({ id, children }: { id: string; children: ReactNode }) {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const open = (hovered || focused) && !dismissed;

  // On the document, because an entry opened by hover alone has no focus inside it.
  useEffect(() => {
    if (!open) return;
    const close = (event: KeyboardEvent) => event.key === "Escape" && setDismissed(true);
    document.addEventListener("keydown", close);
    return () => document.removeEventListener("keydown", close);
  }, [open]);

  // Without hover, a tap on the logo opens the entry instead of following the link.
  // A click from the keyboard has no pointer count (detail 0) and keeps the link working.
  const tap = (event: MouseEvent<HTMLSpanElement>) => {
    const link = (event.target as HTMLElement).closest<HTMLAnchorElement>("a.logo");
    if (!link || event.detail === 0 || !matchMedia("(hover: none)").matches) return;
    event.preventDefault();
    setDismissed(false);
    link.focus();
  };

  return (
    <span
      className={dismissed ? "define dismissed" : "define"}
      onClick={tap}
      onPointerEnter={() => {
        setHovered(true);
        setDismissed(false);
      }}
      onPointerLeave={() => setHovered(false)}
      onFocus={() => {
        setFocused(true);
        setDismissed(false);
      }}
      onBlur={() => setFocused(false)}
    >
      {children}
      <span className="entry" role="tooltip" id={id}>
        <span className="headword">spyglass</span>
        <span className="sense">A tool that goes through hours of video, samples frames and labels what you name.</span>
      </span>
    </span>
  );
}
