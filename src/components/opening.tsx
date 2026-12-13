"use client";

import { useEffect, useRef, useState } from "react";
import { BRAND, GRAIN_RGB, noise, PIECE, piece, SHAPES, LILAC, WHITE } from "./pixels";

const SEEN_KEY = "spyglass-opening";

const clamp = (v: number) => Math.min(1, Math.max(0, v));
const ease = (v: number) => 1 - (1 - v) ** 3;

/**
 * Covers the already-rendered page. A piece falls, completes a row, and the row bursts from the
 * centre outwards; the burst is cut out of the cover, so the page shows through it.
 * Timeline (ms): 0-600 fall, 600-800 lock, 800-1400 horizontal break, 1400-2000 open.
 */
export function Opening() {
  const [open, setOpen] = useState(true);
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    if (!open) return;
    const canvas = ref.current;
    const ctx = canvas?.getContext("2d");
    const root = document.documentElement;
    if (!canvas || !ctx || !root.dataset.intro) {
      const skip = requestAnimationFrame(() => setOpen(false));
      return () => cancelAnimationFrame(skip);
    }
    const finish = () => setOpen(false);
    let frame = 0;
    let start = 0;
    const draw = (now: number) => {
      start ||= now;
      const t = now - start;
      const w = window.innerWidth;
      const h = window.innerHeight;
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      const size = w < 600 ? 20 : 28;
      const cy = Math.round(h / 2);
      const left = Math.round(w / 2 - size * 3);
      const rowTop = cy - size / 2;
      canvas.style.background = 'transparent';
      ctx.fillStyle = BRAND;
      ctx.fillRect(0, 0, w, h);
      // The same dithered grain as the hero.
      ctx.fillStyle = `rgba(${GRAIN_RGB},.35)`;
      for (let i = 0; i < 500; i++)
        ctx.fillRect(Math.floor((noise(i) * w) / 4) * 4, Math.floor((noise(i + 900) * h) / 4) * 4, 4, 4);

      const spread = ease(clamp((t - 800) / 600)) * (w / 2 + size);
      const grow = clamp((t - 1400) / 600) ** 2;
      const half = t < 800 ? 0 : size / 2 + grow * (h / 2 + size);
      // Cut the opening out of the cover: this is what reveals the page.
      ctx.clearRect(w / 2 - spread, cy - half, spread * 2, half * 2);
      if (grow > 0) {
        ctx.fillStyle = PIECE;
        for (let x = w / 2 - spread; x < w / 2 + spread; x += 10) {
          ctx.globalAlpha = (1 - grow) * noise(x);
          ctx.fillRect(x, cy - half - 6, 6, 6);
          ctx.fillRect(x, cy + half, 6, 6);
        }
        ctx.globalAlpha = 1;
      }

      // The row: two cells each side of a two-cell gap that the falling square piece fills.
      const fall = clamp(t / 600);
      const dropY = rowTop - size - (1 - Math.floor(fall * 12) / 12) * (cy + size * 3);
      if (t < 800) {
        for (const i of [0, 1, 4, 5]) piece(ctx, [[0, 0]], left + i * size, rowTop, size, LILAC);
        piece(ctx, SHAPES.O, left + size * 2, dropY, size, t > 600 && t < 700 ? WHITE : PIECE);
      } else {
        // What sits above the completed row drops away with it.
        const age = clamp((t - 800) / 700);
        ctx.globalAlpha = 1 - age;
        piece(
          ctx,
          [
            [0, 0],
            [1, 0],
          ],
          left + size * 2,
          rowTop - size + age * size * 2,
          size,
          PIECE,
        );
        ctx.globalAlpha = 1;
        const bit = size / 4;
        for (let i = 0; i < 24 * 16; i++) {
          // Columns reach to both screen edges so the burst travels the whole line.
          const x = left - size * 9 + (i % 96) * bit;
          const y = rowTop + Math.floor(i / 96) * bit;
          const column = Math.abs(x - w / 2) / (w / 2);
          const inRow = x >= left && x < left + size * 6;
          const x0 = inRow ? x : w / 2 + (i % 2 ? 1 : -1) * column * (w / 2) * noise(i);
          const born = 800 + clamp(Math.abs(x0 - w / 2) / (w / 2)) * 420;
          const life = clamp((t - born) / 550);
          if (t < born) {
            if (inRow) {
              ctx.fillStyle = PIECE;
              ctx.fillRect(x, y, bit - 1, bit - 1);
            }
            continue;
          }
          ctx.globalAlpha = 1 - life;
          ctx.fillStyle = noise(i) > 0.5 ? WHITE : LILAC;
          ctx.fillRect(
            x0 + (noise(i + 1) - 0.5) * 120 * ease(life),
            y + (noise(i + 2) - 0.5) * 160 * ease(life),
            bit - 1,
            bit - 1,
          );
        }
        ctx.globalAlpha = 1;
      }
      if (t >= 2000) finish();
      else frame = requestAnimationFrame(draw);
    };
    frame = requestAnimationFrame(draw);
    try {
      window.sessionStorage.setItem(SEEN_KEY, '1');
    } catch {
      /* The opening then plays again next time. */
    }
    // Never leave the page covered: a stalled frame loop or any input ends the opening.
    const fallback = window.setTimeout(finish, 3500);
    window.addEventListener('keydown', finish);
    window.addEventListener('pointerdown', finish);
    return () => {
      cancelAnimationFrame(frame);
      window.clearTimeout(fallback);
      window.removeEventListener('keydown', finish);
      window.removeEventListener('pointerdown', finish);
    };
  }, [open]);

  return open ? <canvas ref={ref} className="opening" /> : null;
}
