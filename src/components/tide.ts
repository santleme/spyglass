import { MIST, noise, PIECE, SHORE, WHITE } from "./pixels";

/** The pixel grid of the shoreline. */
const CELL = 4;

/** Value noise that changes smoothly along the shore and in time, so nothing pops between frames. */
function drift(x: number, t: number) {
  const smooth = (v: number) => v * v * (3 - 2 * v);
  const xi = Math.floor(x), ti = Math.floor(t);
  const fx = smooth(x - xi), ft = smooth(t - ti);
  const at = (a: number, b: number) => noise(a * 57 + b * 131);
  const near = at(xi, ti) + (at(xi + 1, ti) - at(xi, ti)) * fx;
  const far = at(xi, ti + 1) + (at(xi + 1, ti + 1) - at(xi, ti + 1)) * fx;
  return near + (far - near) * ft - 0.5;
}

/** How far down the water reaches at x after t seconds, as an offset from the resting line. */
function reach(x: number, t: number) {
  // The main swash rushes in and drains back more slowly, and arrives at different times along the shore.
  const phase = t * 0.9 - x * 0.0041 + drift(x * 0.004, t * 0.12) * 2.4;
  const swash = Math.sin(phase + 0.45 * Math.sin(phase)) * 8;
  const ripple = Math.sin(x * 0.019 + t * 1.25) * 2.5 + Math.sin(x * 0.047 - t * 0.8) * 1.5;
  return swash + ripple + drift(x * 0.028, t * 0.55) * 7;
}

/** Bottom edge of the hero: the sea laps over the next section, leaving foam that dissolves as it drains. */
export function shoreline(ctx: CanvasRenderingContext2D, w: number, h: number, seconds: number, foam = { lip: WHITE, near: PIECE, far: MIST }) {
  const rest = h - 20;
  const snap = (v: number) => Math.min(h, Math.round(v / CELL) * CELL);
  const fill = (color: string, alpha: number, x: number, y: number, height: number) => {
    ctx.globalAlpha = alpha;
    ctx.fillStyle = color;
    ctx.fillRect(x, y, CELL, height);
  };

  for (let x = 0; x < w; x += CELL) {
    const edge = snap(rest + reach(x, seconds));
    const column = x / CELL;
    // Water running ahead makes more foam than water draining away.
    const advance = Math.max(0, Math.min(1, (reach(x, seconds) - reach(x, seconds - 0.4)) / 5));

    fill(SHORE, 1, x, edge, h - edge);
    // Thin water over the shore gets paler towards the edge.
    fill(foam.far, 0.14, x, edge - CELL * 5, CELL * 5);
    fill(foam.far, 0.22, x, edge - CELL * 2, CELL * 2);

    // Foam left behind: it stays where the edge was, and each speck fades out at its own age.
    for (let k = 6; k >= 1; k--) {
      const past = snap(rest + reach(x, seconds - k * 0.32));
      if (past <= edge) continue;
      const speck = noise(column * 7.3 + (past / CELL) * 41.9);
      const life = 1 - k / 7;
      if (speck < life * 0.75) fill(k < 3 ? foam.near : foam.far, life * 0.7, x, past - CELL, CELL);
    }

    // The leading lip, and a broken second line just behind it.
    fill(foam.lip, 0.6 + advance * 0.4, x, edge - CELL, CELL);
    if (drift(column * 0.21, seconds * 0.7) + advance * 0.5 > 0.08) fill(foam.near, 0.65, x, edge - CELL * 2, CELL);
    if (drift(column * 0.13 + 40, seconds * 0.5) + advance * 0.35 > 0.2) fill(foam.far, 0.45, x, edge - CELL * 4, CELL);
  }
  ctx.globalAlpha = 1;
}
