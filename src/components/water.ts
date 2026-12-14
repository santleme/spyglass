import type { Daylight } from "./daylight";
import { noise } from "./pixels";

/** Reflections on the water: slow and short near the horizon, quicker and longer close to the viewer. */
export function glints(ctx: CanvasRenderingContext2D, w: number, horizon: number, bottom: number, seconds: number, light: Pick<Daylight, "glint" | "glintAlpha">, count = 130) {
  ctx.fillStyle = light.glint;
  for (let i = 0; i < count; i++) {
    const depth = noise(i + 5);
    const y = Math.round((horizon + 8 + depth * (bottom - horizon - 8)) / 4) * 4;
    const speed = (2 + depth * depth * 16) * (0.8 + noise(i + 3) * 0.4);
    const sway = Math.sin(seconds * (0.5 + noise(i + 2) * 0.6) + i) * (1 + depth * 7);
    const x = ((noise(i + 7) * (w + 200) + seconds * speed + sway) % (w + 200)) - 140;
    const shimmer = 0.65 + 0.35 * Math.sin(seconds * (0.6 + noise(i + 4)) + i * 2.3);
    ctx.globalAlpha = Math.min(1, (0.2 + noise(i + 11) * 0.6) * shimmer * light.glintAlpha);
    // The surface heaves by half a cell, more near the viewer.
    const heave = Math.round(Math.sin(seconds * 0.9 + i * 1.7) * depth) * 2;
    ctx.fillRect(Math.round(x / 2) * 2, y + heave, Math.round(((10 + noise(i) * 60) * (0.5 + depth)) / 4) * 4, 4);
  }
  ctx.globalAlpha = 1;
}
