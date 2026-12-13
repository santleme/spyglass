"use client";

import { useEffect, useRef, useState } from "react";
import { BRAND, MASK_RGB, SEA_MID, PIECE, ISLAND, noise, reducedMotion, runScene, WHITE } from "./pixels";

type Verdict = "keep" | "duplicate";

/** A hand-written sequence. No model runs: it shows what curating frames means. */
const FRAMES: { verdict: Verdict; at: number }[] = [
  { verdict: "keep", at: 0 }, { verdict: "duplicate", at: 0 }, { verdict: "duplicate", at: 0 },
  { verdict: "keep", at: 1 }, { verdict: "duplicate", at: 1 }, { verdict: "keep", at: 3 },
  { verdict: "duplicate", at: 3 }, { verdict: "duplicate", at: 3 }, { verdict: "keep", at: 4 },
  { verdict: "duplicate", at: 4 }, { verdict: "keep", at: 6 }, { verdict: "duplicate", at: 6 },
];

function frame(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, index: number, seen: boolean) {
  const { verdict, at } = FRAMES[index];
  const dropped = seen && verdict !== "keep";
  ctx.globalAlpha = dropped ? 0.28 : 1;
  ctx.fillStyle = SEA_MID;
  ctx.fillRect(x, y, w, h);
  ctx.fillStyle = ISLAND;
  ctx.fillRect(x, y + h * 0.7, w, h * 0.3);
  const unit = Math.max(4, Math.round(w / 14));
  const ox = x + unit + at * unit * 1.4;
  const oy = y + h * 0.7 - unit * 3;
  const cells = [[0, 1], [1, 1], [2, 1], [1, 0], [0, 2], [2, 2]];
  ctx.fillStyle = PIECE;
  for (const [cx, cy] of cells) ctx.fillRect(ox + cx * unit, oy + cy * unit, unit - 1, unit - 1);
  ctx.globalAlpha = 1;
  if (seen && verdict === "keep") {
    // Kept frames get a mask over the object, as a segmentation model would propose.
    ctx.fillStyle = `rgba(${MASK_RGB},.35)`;
    for (const [cx, cy] of cells) ctx.fillRect(ox + cx * unit - 2, oy + cy * unit - 2, unit + 3, unit + 3);
    ctx.strokeStyle = WHITE;
    ctx.lineWidth = 2;
    ctx.strokeRect(ox - 4, oy - 4, unit * 3 + 7, unit * 3 + 7);
  }
  if (dropped) {
    ctx.fillStyle = BRAND;
    for (let i = 0; i < 12; i++) ctx.fillRect(x + noise(index * 20 + i) * (w - 6), y + noise(index * 40 + i) * (h - 6), 5, 5);
  }
}

export function FrameDemo() {
  const ref = useRef<HTMLCanvasElement>(null);
  const done = useRef(0);
  const [count, setCount] = useState(0);
  const [run, setRun] = useState(0);

  useEffect(() => {
    if (!ref.current) return;
    return runScene(ref.current, (ctx, w, h) => {
      ctx.clearRect(0, 0, w, h);
      const cols = w < 520 ? 3 : 4;
      const rows = FRAMES.length / cols;
      const gap = 8;
      const fw = Math.floor((w - gap * (cols + 1)) / cols);
      const fh = Math.floor((h - gap * (rows + 1)) / rows);
      FRAMES.forEach((_, i) =>
        frame(ctx, gap + (i % cols) * (fw + gap), gap + Math.floor(i / cols) * (fh + gap), fw, fh, i, i < done.current),
      );
    });
  }, []);

  useEffect(() => {
    if (!run) return;
    const step = () => {
      done.current = reducedMotion() ? FRAMES.length : done.current + 1;
      setCount(done.current);
      // With reduced motion the canvas only redraws on resize.
      window.dispatchEvent(new Event("resize"));
      if (done.current >= FRAMES.length) window.clearInterval(timer);
    };
    done.current = 0;
    const timer = window.setInterval(step, 260);
    return () => window.clearInterval(timer);
  }, [run]);

  const seen = FRAMES.slice(0, count);
  const total = (verdict: Verdict) => seen.filter((item) => item.verdict === verdict).length;

  return (
    <div className="curation">
      <div className="curation-side">
        <p className="kicker">Illustration · no model runs here</p>
        <h3>Curate a clip</h3>
        <dl aria-live="polite">
          <div><dt>Frames read</dt><dd>{count} / {FRAMES.length}</dd></div>
          <div><dt>Kept and masked</dt><dd>{total("keep")}</dd></div>
          <div><dt>Near duplicates</dt><dd>{total("duplicate")}</dd></div>
        </dl>
        <button type="button" onClick={() => setRun((n) => n + 1)}>
          ▷ Run selection
        </button>
      </div>
      <canvas ref={ref} role="img" aria-label="A grid of video frames. Selection keeps five and discards seven." />
    </div>
  );
}
