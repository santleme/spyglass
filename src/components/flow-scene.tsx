"use client";

import { useEffect, useRef } from "react";
import { CLOUD_RGB, gradient, MASK_RGB, HULL, noise, piece, runScene, SEA, SHAPES, SKY, type Shape, WHITE } from "./pixels";

export type Step = "record" | "structure" | "review";

const PIECES: Record<Step, Shape> = { record: SHAPES.L, structure: SHAPES.I, review: SHAPES.T };

/** One step of the product as a small scene: the same water, one piece docking. */
export function FlowScene({ step }: { step: Step }) {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    return runScene(canvas, (ctx, w, h, ms) => {
      const horizon = Math.round(h * 0.62);
      gradient(ctx, w, 0, horizon, SKY);
      gradient(ctx, w, horizon, h, SEA);
      for (let i = 0; i < 28; i++) {
        ctx.fillStyle = `rgba(${CLOUD_RGB},${0.3 + noise(i + 3) * 0.55})`;
        ctx.fillRect((noise(i) * w + ms * 0.006) % w, horizon + 6 + Math.floor(noise(i + 9) * 18) * 4, 12 + noise(i + 5) * 40, 4);
      }

      const size = 20;
      const floor = horizon + 36;
      const cx = Math.round(w / 2);
      const t = (ms % 4200) / 4200;
      const fall = Math.floor(Math.min(1, t / 0.3) * 10) / 10;

      // Pier: the raft every step's piece docks on.
      ctx.fillStyle = HULL;
      ctx.fillRect(cx - size * 4, floor, size * 8, 12);
      const shape = PIECES[step];
      const cols = Math.max(...shape.map(([x]) => x)) + 1;
      const rows = Math.max(...shape.map(([, y]) => y)) + 1;
      const x = cx - (cols * size) / 2;
      piece(ctx, shape, x, floor - rows * size - (1 - fall) * floor, size, WHITE);

      if (t < 0.35) return;
      const reveal = Math.min(1, (t - 0.35) / 0.3);
      if (step === "record") {
        // A film strip arriving.
        for (let i = 0; i < 6 * reveal; i++) {
          ctx.fillStyle = WHITE;
          ctx.fillRect(cx - 118 + i * 40, 24, 36, 26);
          ctx.fillStyle = HULL;
          ctx.fillRect(cx - 112 + i * 40 + Math.floor(noise(i) * 3) * 4, 34, 12, 12);
        }
      } else if (step === "structure") {
        // Every other frame or so is discarded.
        for (let i = 0; i < 6 * reveal; i++) {
          const keep = i === 0 || i === 3 || i === 5;
          ctx.globalAlpha = keep ? 1 : 0.25;
          ctx.fillStyle = WHITE;
          ctx.fillRect(cx - 118 + i * 40, keep ? 20 : 30, 36, 26);
          ctx.globalAlpha = 1;
        }
      } else {
        // A mask proposed over an object, then accepted.
        ctx.fillStyle = `rgba(${MASK_RGB},.45)`;
        ctx.fillRect(cx - 28, 20, 56 * reveal, 36);
        ctx.strokeStyle = WHITE;
        ctx.lineWidth = 2;
        ctx.strokeRect(cx - 32, 16, 64, 44);
        ctx.fillStyle = WHITE;
        if (t > 0.75) for (const [px, py] of [[44, 34], [50, 40], [56, 34], [62, 28], [68, 22]]) ctx.fillRect(cx + px, py, 6, 6);
      }
    });
  }, [step]);

  return <canvas ref={ref} />;
}
