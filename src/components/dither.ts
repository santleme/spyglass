/** The hero's sky and sea: the same dithered gradient as the other scenes, with its pixels alive. */

import type { Daylight } from "./daylight";
import { noise } from "./pixels";

const CELL = 4;
/** The currents are slow, so the pixels are recomputed less often than the screen refreshes. */
const STEP_MS = 80;

const LATTICE = Float32Array.from({ length: 256 * 256 }, (_, i) => noise(i + 0.5));
const smooth = (v: number) => v * v * (3 - 2 * v);
const clamp = (v: number) => Math.max(0, Math.min(1, v));

/** Value noise from 0 to 1, continuous in both directions. */
function value(x: number, y: number) {
  const xi = Math.floor(x), yi = Math.floor(y);
  const fx = smooth(x - xi), fy = smooth(y - yi);
  const x0 = xi & 255, x1 = (xi + 1) & 255, y0 = (yi & 255) << 8, y1 = ((yi + 1) & 255) << 8;
  const top = LATTICE[y0 | x0] + (LATTICE[y0 | x1] - LATTICE[y0 | x0]) * fx;
  const low = LATTICE[y1 | x0] + (LATTICE[y1 | x1] - LATTICE[y1 | x0]) * fx;
  return top + (low - top) * fy;
}

type RGB = [number, number, number];
const rgb = (hex: string): RGB => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as RGB;

function ramp(at: number[], colors: RGB[], t: number): RGB {
  const next = Math.max(1, at.findIndex((position) => position >= t));
  const mix = clamp((t - at[next - 1]) / (at[next] - at[next - 1]));
  return colors[next - 1].map((c, i) => c + (colors[next][i] - c) * mix) as RGB;
}

type Area = {
  w: number;
  top: number;
  bottom: number;
  /** Positions and colours of the gradient, top to bottom. */
  at: number[];
  colors: string[];
  light: Pick<Daylight, "glow" | "glint" | "path" | "pathAlpha">;
  ms: number;
  /** Where the sun and moon are, so the water under them answers. */
  sun: number;
};

/** One surface, painted at one buffer pixel per cell and scaled up, so it stays on the pixel grid. */
export function ditherField(kind: "sky" | "sea") {
  const buffer = document.createElement("canvas");
  const paint = buffer.getContext("2d")!;
  let image: ImageData;
  let grain: Float32Array;
  let step = -1;

  return (ctx: CanvasRenderingContext2D, { w, top, bottom, at, colors, light, ms, sun }: Area) => {
    const height = Math.max(1, Math.round(bottom - top));
    const cols = Math.ceil(w / CELL);
    const rows = Math.ceil(height / CELL);
    if (buffer.width !== cols || buffer.height !== rows || !image) {
      buffer.width = cols;
      buffer.height = rows;
      image = paint.createImageData(cols, rows);
      // Which cells carry the dither: every other one, chosen once.
      grain = Float32Array.from({ length: cols * rows }, (_, i) => {
        const x = i % cols, y = Math.floor(i / cols);
        return x % 2 === y % 2 ? noise(x * CELL * 3 + y * CELL * 7) : -1;
      });
      step = -1;
    }
    const now = Math.floor(ms / STEP_MS);
    if (now !== step) {
      step = now;
      const s = (now * STEP_MS) / 1000;
      const stops = colors.map(rgb);
      const tint = rgb(kind === "sky" ? light.glow : light.glint);
      const path = rgb(light.path);
      const data = image.data;
      for (let y = 0; y < rows; y++) {
        const depth = (y * CELL) / height;
        const base = ramp(at, stops, depth);
        const lower = ramp(at, stops, Math.min(1, depth + 20 / height));
        const horizon = smooth(clamp((depth - 0.62) / 0.3));
        for (let x = 0; x < cols; x++) {
          const i = y * cols + x;
          // Two layers drifting against each other: the shapes change without ever jumping.
          // Water is flatter than air: its shapes are longer and thinner.
          const [fx, fy] = kind === "sky" ? [1, 1] : [0.55, 3];
          const breath =
            value(x * 0.045 * fx - s * 0.22, y * 0.09 * fy + s * 0.06) + value(x * 0.11 * fx + s * 0.31, y * 0.17 * fy - s * 0.1) - 1;
          let lift: number;
          let glow = 0;
          let shine = 0;
          if (kind === "sky") {
            lift = breath * (6 + horizon * 3);
            if (horizon > 0) {
              // Long, thin currents along the horizon.
              const current = value(x * 0.025 - s * 0.4, y * 0.55) + value(x * 0.07 - s * 0.75, y * 0.4 + s * 0.12) - 1;
              glow = Math.max(0, current) * horizon * 0.35;
            }
          } else {
            // Swells that come towards the viewer, longer the closer they get.
            const swell = Math.sin(s * (1.1 + depth * 0.7) - y * (1.1 - depth * 0.6) + x * 0.02 * (1.6 - depth) + breath * 1.5);
            const crest = Math.max(0, swell);
            lift = swell * 4 + breath * 3;
            glow = crest * Math.max(0, breath) * 0.14;
            const under = clamp(1 - Math.abs(x * CELL - sun) / (40 + depth * 220));
            shine = under * crest * crest * 0.3 * Math.min(1, light.pathAlpha);
          }
          const speck = grain[i] < 0 ? 0 : smooth(clamp((grain[i] + breath * 0.35 - 0.45) / 0.2 + 0.5));
          const gain = grain[i] < 0 ? 0.5 : 1.3;
          for (let c = 0; c < 3; c++) {
            let color = base[c] + (lower[c] - base[c]) * speck + lift * gain;
            color += (tint[c] - color) * glow;
            color += (path[c] - color) * shine;
            data[i * 4 + c] = color;
          }
          data[i * 4 + 3] = 255;
        }
      }
      paint.putImageData(image, 0, 0);
    }
    const smoothing = ctx.imageSmoothingEnabled;
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(buffer, 0, Math.round(top), cols * CELL, rows * CELL);
    ctx.imageSmoothingEnabled = smoothing;
  };
}

// Ordered thresholds, so a change of colour breaks into a fixed pattern of pixels.
const ORDER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map((v) => (v + 0.5) / 16);
/** Slow enough to read as water breathing, not as noise. */
const BAND_STEP_MS = 250;

/** The crisp surface: flat bands of the gradient's own colours, dithered where one meets the next. No blending. */
export function bandedField() {
  const buffer = document.createElement("canvas");
  const paint = buffer.getContext("2d")!;
  let image: ImageData | undefined;
  let step = -1;

  return (ctx: CanvasRenderingContext2D, { w, top, bottom, at, colors, ms }: Area) => {
    const height = Math.max(1, Math.round(bottom - top));
    const cols = Math.ceil(w / CELL);
    const rows = Math.ceil(height / CELL);
    if (!image || buffer.width !== cols || buffer.height !== rows) {
      buffer.width = cols;
      buffer.height = rows;
      image = paint.createImageData(cols, rows);
      step = -1;
    }
    const now = Math.floor(ms / BAND_STEP_MS);
    if (now !== step) {
      step = now;
      const s = (now * BAND_STEP_MS) / 1000;
      const stops = colors.map(rgb);
      for (let y = 0; y < rows; y++) {
        const depth = (y * CELL) / height;
        const next = Math.max(1, at.findIndex((position) => position >= depth));
        // Each band holds its colour and only dithers in the middle half of the way to the next.
        const mix = clamp(((depth - at[next - 1]) / (at[next] - at[next - 1]) - 0.25) * 2);
        for (let x = 0; x < cols; x++) {
          const sway = Math.sin(s * 0.8 + x * 0.05 + y * 0.9) * 0.08;
          const [r, g, b] = stops[mix + sway > ORDER[(y % 4) * 4 + (x % 4)] ? next : next - 1];
          image.data.set([r, g, b, 255], (y * cols + x) * 4);
        }
      }
      paint.putImageData(image, 0, 0);
    }
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(buffer, 0, Math.round(top), cols * CELL, rows * CELL);
  };
}
