"use client";

import { useEffect, useRef, useState } from "react";
import { CASE, DATA } from "./evidence";
import { PixelIcon } from "./pixel-icon";

const ITEMS = [...DATA, ...CASE];

// The lookout: Spyglass's own character, not a real person.
const LOOKOUT = [
  "......####......",
  "....########....",
  "...##########...",
  "..############..",
  "....++++++++....",
  "....+#++++#+....",
  "....++++########",
  "....++++########",
  "....++++++++....",
  ".....++##++.....",
  "......++++......",
  "...####++####...",
  "..############..",
  ".##############.",
  "################",
  "################",
];

// Simple pixel marks drawn for this page, not the companies' logos.
const LINKS = [
  { name: "SAM 3", url: "https://github.com/facebookresearch/sam3", rows: ["###.##.##.##", "#..........#", "#...++++...#", "...++++++...", "#..++++++..#", "#.++++++++.#", "..++++++++..", "#.++++++++.#", "#..++++++..#", "...++..++...", "#..........#", "##.##.##.###"] },
  { name: "Modal", url: "https://modal.com", rows: [".....##.....", "...######...", ".##########.", "#+########++", "###+####++++", "#####++++++#", "######++++##", "######++++##", "######++++##", ".#####+++##.", "...###++#...", ".....#+....."] },
  { name: "Cloudflare", url: "https://www.cloudflare.com", rows: ["............", "............", ".....###....", "...#######..", "..#########.", "..########++", ".#########++", "############", "############", ".##########.", "............", "............"] },
  { name: "Vercel", url: "https://vercel.com", rows: ["............", ".....##.....", ".....##.....", "....####....", "....####....", "...######...", "...######...", "..########..", "..########..", ".##########.", "############", "............"] },
  { name: "Next.js", url: "https://nextjs.org", rows: ["...######...", ".##......##.", ".#.#.....##.", "#..##...#..#", "#..#+#..#..#", "#..#.+#.#..#", "#..#..+##..#", "#..#...+#..#", "#..#....+#.#", ".#.......+#.", ".##......##.", "...######..."] },
];

export function Why() {
  const [index, setIndex] = useState(0);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [picked, setPicked] = useState(false);
  const held = hovered || focused || picked;
  const [seen, setSeen] = useState(false);
  const section = useRef<HTMLElement>(null);

  useEffect(() => {
    const element = section.current;
    if (!element) return;
    const observer = new IntersectionObserver(([entry]) => setSeen(entry.isIntersecting), { threshold: 0.2 });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // Moves on by itself only while on screen, not being read, and with motion allowed.
  useEffect(() => {
    if (!seen || held || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const timer = window.setTimeout(() => setIndex((index + 1) % ITEMS.length), 5000);
    return () => window.clearTimeout(timer);
  }, [seen, held, index]);

  return (
    <section className={seen ? "why seen" : "why"} id="evidence" ref={section}>
      <div className="wrap why-grid">
        <div onPointerEnter={() => setHovered(true)} onPointerLeave={() => setHovered(false)} onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}>
          <h2>Why it matters</h2>
          {/* All findings share one cell, so the tallest sets the height and nothing below moves. */}
          <div className="findings">
            {ITEMS.map((item, i) => (
              <figure key={item.figure} className={i === index ? "current" : undefined}>
                <blockquote>
                  <strong>{item.figure}</strong> {item.text}
                </blockquote>
                <figcaption>
                  <PixelIcon rows={LOOKOUT} size={96} />
                  <span>
                    {item.about}
                    <a href={item.url}>{item.source}</a>
                  </span>
                </figcaption>
              </figure>
            ))}
          </div>
          <div className="picker">
            {ITEMS.map((entry, i) => (
              <button key={entry.figure} type="button" aria-pressed={i === index} aria-label={`Show ${entry.figure}`} onClick={() => {
              setIndex(i);
              setPicked(true);
            }} />
            ))}
          </div>
        </div>
        <div>
          <ul className="marks">
            {LINKS.map((link) => (
              <li key={link.name}>
                <a href={link.url}>
                  <PixelIcon rows={link.rows} />
                  <span>{link.name}</span>
                </a>
              </li>
            ))}
          </ul>
          <p className="marks-note">Tools we build with.</p>
        </div>
      </div>
    </section>
  );
}
