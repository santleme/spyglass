"use client";

import { useEffect, useRef, useState } from "react";

/** Mask cgF1 on SA-Co/Gold, from the SAM 3 README (github.com/facebookresearch/sam3), read 2026-12-12. */
type Row = { model: string; score: number | null; shape: Cells };
type Cells = readonly (readonly [number, number])[];

const ROWS: Row[] = [
  { model: "Human", score: 72.8, shape: [[0, 0], [1, 0], [0, 1], [1, 1]] },
  { model: "SAM 3", score: 54.1, shape: [[0, 0], [1, 0], [2, 0], [1, 1]] },
  { model: "OWLv2*", score: 24.6, shape: [[0, 0], [0, 1], [1, 1], [2, 1]] },
  { model: "DINO-X", score: 21.3, shape: [[0, 1], [1, 1], [1, 0], [2, 0]] },
  { model: "Gemini 2.5", score: 13.0, shape: [[0, 0], [1, 0], [2, 0], [3, 0]] },
  { model: "Spyglass", score: null, shape: [[1, 0], [2, 0], [0, 1], [1, 1]] },
];

const TOP = 72.8;
/** Length of the race, in ms, from the first frame in view to the last score. */
const RACE_MS = 3000;

/** A piece in a fixed 28x28 box, turned by quarter steps while it travels. */
function Piece({ cells, turn, ghost }: { cells: Cells; turn: number; ghost?: boolean }) {
  const cols = Math.max(...cells.map(([x]) => x)) + 1;
  const rows = Math.max(...cells.map(([, y]) => y)) + 1;
  return (
    <svg viewBox="0 0 28 28" width="28" height="28" aria-hidden="true" style={{ transform: `rotate(${turn * 90}deg)` }}>
      {cells.map(([x, y]) => (
        <rect
          key={`${x}-${y}`}
          x={14 - (cols * 7) / 2 + x * 7}
          y={14 - (rows * 7) / 2 + y * 7}
          width="6"
          height="6"
          fill={ghost ? "none" : "currentColor"}
          stroke={ghost ? "currentColor" : "none"}
        />
      ))}
    </svg>
  );
}

export function Benchmark() {
  // The race clock is a score. It starts at 0 and runs once, when the board first comes into view.
  const [clock, setClock] = useState(0);
  const board = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!board.current) return;
    const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
    let frame = 0;
    let start: number | null = null;
    const run = (now: number) => {
      start ??= now;
      const t = Math.min(1, (now - start) / RACE_MS);
      setClock((1 - (1 - t) ** 3) * TOP);
      if (t < 1) frame = requestAnimationFrame(run);
    };
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry.isIntersecting) return;
        observer.disconnect();
        if (reduced) setClock(TOP);
        else frame = requestAnimationFrame(run);
      },
      { threshold: 0.4 },
    );
    observer.observe(board.current);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, []);

  return (
    <section className="band race" id="benchmark">
      <div className="wrap bench">
        <div className="bench-side">
          <h2>Segmentation accuracy</h2>
          <p>SA-Co/Gold: find and mask every instance of a concept named in text.</p>
          <dl>
            <div><dt>Metric</dt><dd>mask cgF1</dd></div>
            <div><dt>Published by</dt><dd>Meta, authors of SAM 3</dd></div>
            <div><dt>Spyglass</dt><dd>not yet scored</dd></div>
          </dl>
          <a href="https://github.com/facebookresearch/sam3#sa-co-dataset">SAM 3 results →</a>
          <p className="kicker">Each piece stops at its published score.</p>
        </div>

        <div className="board" ref={board}>
          <div className="board-head">
            <span>Higher score goes further</span>
            <span>cgF1</span>
          </div>
          <ol>
            {ROWS.map((row, index) => {
              const ghost = row.score === null;
              const at = Math.min(clock, row.score ?? 0);
              const arrived = !ghost && clock >= row.score!;
              return (
                <li key={row.model} className={ghost ? "ours" : undefined}>
                  <span className="rank">{ghost ? "–" : index + 1}</span>
                  <span className="name">{row.model}</span>
                  <span className="lane" style={{ "--at": at / TOP } as React.CSSProperties}>
                    <span className="runner">
                      <Piece cells={row.shape} turn={ghost || arrived ? 0 : Math.floor(at / 4) % 4} ghost={ghost} />
                    </span>
                    {arrived && <span className="burst" />}
                  </span>
                  <b>{ghost ? "not yet scored" : at.toFixed(1)}</b>
                </li>
              );
            })}
          </ol>
          <p className="kicker">Human is the reference annotator score. *Marked with an asterisk by the source.</p>
        </div>
      </div>
    </section>
  );
}
