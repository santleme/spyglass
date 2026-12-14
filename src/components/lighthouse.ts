/** The lighthouse of the closing scene: its tower, its turning light and what that light touches. */

import { noise } from "./pixels";

/** One turn of the lamp. */
export const TURN_MS = 15_000;
/** The angle of the resting frame: the beam out over the sea, as in still pictures of the scene. */
export const REST_ANGLE = 0.12;

const DARK = "#1E1957";
const SHADE = "#2A2474";
const PALE = "#A9A4EF";
const PALE_SHADE = "#7570CE";
const LIGHT = "#E5DFFF";

const clamp = (v: number) => Math.max(0, Math.min(1, v));
const smooth = (v: number) => v * v * (3 - 2 * v);

export type Lamp = {
  /** Horizontal direction: 1 to the open sea, -1 to the land side. */
  across: number;
  /** Depth: 1 towards the viewer, -1 away. */
  toward: number;
  /** How much of the light reaches the viewer. It fades out as the lamp turns its back. */
  power: number;
};

export function lampAt(angle: number): Lamp {
  const across = Math.cos(angle);
  const toward = Math.sin(angle);
  return { across, toward, power: smooth(clamp((toward + 0.45) / 0.7)) };
}

/** Draws the tower standing on `base`, centred on `x`, in cells of `u` pixels. Returns the height of the lamp. */
export function tower(ctx: CanvasRenderingContext2D, x: number, base: number, u: number, lamp: Lamp) {
  const rect = (color: string, col: number, row: number, cols: number, rows: number) => {
    ctx.fillStyle = color;
    ctx.fillRect(x + col * u, base - row * u, cols * u, rows * u);
  };
  // Rows are counted up from the ground. Plinth, then the tapering shaft in bands.
  rect(DARK, -7, 4, 14, 4);
  for (let row = 5; row <= 21; row++) {
    const half = row < 10 ? 6 : row < 16 ? 5 : 4;
    const banded = Math.floor((row - 5) / 4) % 2 === 1;
    rect(banded ? SHADE : PALE, -half, row, half * 2, 1);
    rect(banded ? DARK : PALE_SHADE, -half, row, 2, 1);
  }
  for (const [col, row] of [[1, 8], [-1, 15], [1, 19]]) rect(LIGHT, col, row, 1, 2);
  // Gallery, lamp room, stepped roof and finial.
  rect(DARK, -6, 23, 12, 2);
  rect(DARK, -4, 30, 8, 7);
  ctx.globalAlpha = 0.75 + 0.25 * lamp.power;
  rect(LIGHT, -3, 29, 6, 5);
  ctx.globalAlpha = 1;
  rect(DARK, -1, 29, 1, 5);
  rect(DARK, 2, 29, 1, 5);
  rect(DARK, -5, 31, 10, 1);
  rect(DARK, -4, 32, 8, 1);
  rect(DARK, -2, 33, 4, 1);
  rect(DARK, 0, 35, 1, 2);
  return base - 27 * u;
}

/** A square halo around the lamp, brightest when it faces the viewer. */
export function flare(ctx: CanvasRenderingContext2D, x: number, y: number, u: number, lamp: Lamp, crisp = false) {
  const facing = clamp(lamp.toward) * lamp.power;
  ctx.fillStyle = LIGHT;
  // Crisp: one tight halo in place of three spreading ones.
  for (const [r, alpha] of crisp ? [[4, 0.14]] : [[9, 0.05], [6, 0.08], [4, 0.14]]) {
    ctx.globalAlpha = alpha * (0.4 * lamp.power + facing);
    ctx.fillRect(x - r * u, y - (r - 2) * u, r * 2 * u, (r - 2) * 2 * u);
    ctx.fillRect(x - (r - 2) * u, y - r * u, (r - 2) * 2 * u, r * 2 * u);
  }
  ctx.globalAlpha = 1;
}

// Ordered dither: the soft edges break into a fixed pattern of pixels instead of blurring.
const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map((v) => (v + 0.5) / 16);
const LEVELS = 14;

/** The beam in the air and the glitter it raises on the water, on the scene's pixel grid. */
export function beamLayer(crisp = false) {
  const buffer = document.createElement("canvas");
  const paint = buffer.getContext("2d")!;
  let image: ImageData | undefined;

  return (
    ctx: CanvasRenderingContext2D,
    o: { w: number; h: number; u: number; x: number; y: number; horizon: number; reach: number; climb: number; lamp: Lamp; seconds: number },
  ) => {
    const { w, h, u, x, y, horizon, reach, climb, lamp, seconds } = o;
    const cols = Math.ceil(w / u);
    const rows = Math.ceil(h / u);
    if (!image || buffer.width !== cols || buffer.height !== rows) {
      buffer.width = cols;
      buffer.height = rows;
      image = paint.createImageData(cols, rows);
    }
    const data = image.data;
    data.fill(0);
    const side = lamp.across >= 0 ? 1 : -1;
    const length = reach * Math.abs(lamp.across);
    // Seen side on the beam is long and narrow; turned towards the viewer it is short and wide.
    // Crisp beams are narrower, so they stay a cone instead of hitting the ceiling as a slab.
    const spread = crisp ? 0.05 + 0.03 * clamp(lamp.toward) : 0.1 + 0.09 * clamp(lamp.toward);
    const slope = -0.05 + 0.1 * lamp.toward;
    const spotX = x + lamp.across * reach * 0.55;
    const spotY = horizon + (h - horizon) * (0.18 + 0.5 * clamp(lamp.toward));
    for (let row = 0; row < rows; row++) {
      const py = row * u + u / 2;
      for (let col = 0; col < cols; col++) {
        const px = col * u + u / 2;
        let alpha = 0;
        const d = (px - x) * side;
        if (d > 4 * u && d < length) {
          const half = u + d * spread;
          // The upper edge never climbs into the text.
          const edge = 1 - Math.abs(py - (y + slope * d)) / half;
          const ceiling = clamp((py - (y - climb)) / (8 * u));
          if (crisp) {
            // A bright core and a dim rim with hard edges. The strength falls in steps of a tenth, and the
            // ordered pattern mixes one step into the next, so the end thins out into pixels.
            const strength = (edge > 0.45 ? 0.5 : 0.25) * Math.min(1, (1 - d / length) * 1.6);
            if (edge > 0 && py > y - climb) alpha = Math.floor(strength * 10 + BAYER[(row % 4) * 4 + (col % 4)]) / 10;
          } else if (edge > 0) alpha = 0.7 * Math.pow(1 - d / length, 0.7) * smooth(clamp(edge * 2.2)) * ceiling;
        }
        // Short dashes on every other row of water under the beam.
        if (py > horizon && row % 2 === 0) {
          const near = 1 - ((px - spotX) / (w * 0.15)) ** 2 - ((py - spotY) / ((h - horizon) * 0.45)) ** 2;
          if (near > 0 && noise(Math.floor((col + row * 3) / 4) + row * 31) > 0.45)
            alpha = Math.max(alpha, crisp
              ? (Math.sin(seconds * 1.6 + col * 0.35 + row) > 0 ? 0.35 : 0.2)
              : near * 0.55 * (0.6 + 0.4 * Math.sin(seconds * 1.6 + col * 0.35 + row)));
        }
        if (alpha <= 0) continue;
        // Crisp: the lamp dims in flat steps, with no per-pixel grain.
        const stepped = crisp ? Math.round(alpha * lamp.power * 10) / 10 : Math.floor(alpha * lamp.power * LEVELS + BAYER[(row % 4) * 4 + (col % 4)]) / LEVELS;
        if (stepped <= 0) continue;
        data.set([229, 223, 255, stepped * 255], (row * cols + col) * 4);
      }
    }
    paint.putImageData(image, 0, 0);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(buffer, 0, 0, cols * u, rows * u);
  };
}
