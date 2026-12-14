// The closing scene as plain drawing code, so the landing page and the invite page draw the same shore.
import { bandedField, ditherField } from "./dither";
import { beamLayer, flare, lampAt, REST_ANGLE, tower, TURN_MS } from "./lighthouse";
import { noise, reducedMotion, runScene } from "./pixels";
import { glints } from "./water";

export type ShoreTheme = {
  /** Sky gradient, top to horizon, and where each colour sits (0 to 1). */
  sky: string[];
  skyAt: number[];
  /** Sea gradient, horizon to viewer. */
  sea: string[];
  seaAt: number[];
  light: { glow: string; glint: string; glintAlpha: number; path: string; pathAlpha: number };
  silhouette: string;
  moon: string;
  /** Colour of the cargo blocks on the boats. */
  piece: string;
  clouds: boolean;
  /** Flat dithered bands, hard-edged light and tight halos instead of soft gradients. */
  crisp?: boolean;
};

/** The landing page's closing section. */
export const LANDING: ShoreTheme = {
  sky: ["#3F3DA1", "#2F2885", "#342C97", "#4845B4", "#665CD4", "#9690E8"],
  skyAt: [0, 0.16, 0.42, 0.68, 0.86, 1],
  sea: ["#4F47B4", "#3F37A4", "#352E94"],
  seaAt: [0, 0.4, 1],
  light: { glow: "#C9C2FF", glint: "#A9A4EF", glintAlpha: 0.7, path: "#E5DFFF", pathAlpha: 0.7 },
  silhouette: "#211D59",
  moon: "#F5F4FF",
  piece: "#F5F4FF",
  clouds: true,
};

/** The invite page: a permanent night, starting from the page background so the sky blends into it. */
export const NIGHT: ShoreTheme = {
  sky: ["#1C194D", "#1F1B55", "#25216F", "#2E2A7C", "#35317F", "#3F3B8F"],
  skyAt: [0, 0.16, 0.42, 0.68, 0.86, 1],
  sea: ["#35317F", "#2E2A72", "#27235F"],
  seaAt: [0, 0.4, 1],
  light: { glow: "#B8B4EA", glint: "#7771C5", glintAlpha: 0.8, path: "#B8B4EA", pathAlpha: 0.6 },
  silhouette: "#211D59",
  moon: "#F5F4FF",
  piece: "#B8B4EA",
  clouds: false,
  crisp: true,
};

/** What an overlay needs to know about one frame: the sizes, and where each boat's cargo grid is right now. */
export type ShoreFrame = {
  w: number;
  h: number;
  u: number;
  seconds: number;
  boats: {
    center: number;
    deck: number;
    hull: number;
    /** Left edge of cargo column 0, and the size of one block. */
    origin: number;
    block: number;
    cargo: (readonly [number, number])[];
  }[];
};
/** Draws on top of the boats and behind the lighthouse. */
export type ShoreOverlay = (ctx: CanvasRenderingContext2D, frame: ShoreFrame) => void;

// Positions and sizes below are measured on a 2172 x 724 drawing.
type Profile = readonly (readonly [number, number])[];

/** Island outlines: x along the drawing, height above the horizon. */
const ISLANDS: Profile[] = [
  [[0, 66], [30, 76], [60, 66], [85, 88], [100, 62], [130, 54], [160, 36], [190, 30], [220, 14], [250, 0]],
  [[858, 0], [870, 14], [900, 22], [925, 29], [945, 20], [965, 16], [995, 0]],
  [[1675, 0], [1690, 12], [1715, 21], [1735, 14], [1752, 0]],
  [[2022, 0], [2050, 18], [2090, 24], [2130, 49], [2150, 38], [2172, 30]],
];
/** The rock under the lighthouse: x, and height above the bottom of the scene. */
const ROCK: Profile = [[0, 70], [40, 104], [90, 84], [140, 70], [200, 99], [245, 118], [335, 120], [385, 104], [430, 74], [500, 46], [560, 26], [625, 0]];

const CLOUDS = [[60, -154, 150], [540, -129, 160], [1580, -141, 100], [1760, -195, 145], [1935, -112, 115], [2080, -152, 70]] as const;

type Boat = { x: number; y: number; hull: number; block: number; cargo: (readonly [number, number])[] };
const PAIR: Boat["cargo"] = [[0, 0], [1, 0]];
const BOATS: Boat[] = [
  { x: 720, y: 62, hull: 76, block: 18, cargo: PAIR },
  { x: 1112, y: 73, hull: 84, block: 20, cargo: PAIR },
  { x: 1383, y: -9, hull: 122, block: 28, cargo: [[0, 0], [1, 0], [1, 1]] },
  { x: 1655, y: 103, hull: 102, block: 25, cargo: PAIR },
  { x: 2030, y: 54, hull: 70, block: 17, cargo: PAIR },
];
/** On narrow screens there is room for fewer boats, clear of the lighthouse and the moon. */
const NARROW: Boat[] = [
  { ...BOATS[2], x: 1180 },
  { ...BOATS[3], x: 1520 },
  { ...BOATS[1], x: 2040 },
];

function heightAt(profile: Profile, x: number) {
  const next = profile.findIndex(([at]) => at >= x);
  if (next <= 0) return next === 0 && x >= profile[0][0] ? profile[0][1] : 0;
  const [from, a] = profile[next - 1];
  const [to, b] = profile[next];
  return a + ((b - a) * (x - from)) / (to - from);
}

/** Draws the shore into `canvas` with `theme` and keeps it alive. Returns the function that stops it. */
export function drawShore(canvas: HTMLCanvasElement, theme: ShoreTheme, overlay?: ShoreOverlay) {
  const still = reducedMotion();
  const sky = theme.crisp ? bandedField() : ditherField("sky");
  const sea = theme.crisp ? bandedField() : ditherField("sea");
  const beam = beamLayer(theme.crisp);
  const { light, silhouette, moon, piece } = theme;

  return runScene(canvas, (ctx, w, h, ms) => {
    const seconds = ms / 1000;
    // Sizes follow the width, within what stays readable as pixel art.
    const k = Math.max(0.5, Math.min(1, w / 2172));
    const u = Math.max(3, Math.round(6 * k));
    const horizon = Math.round(h - 217 * k);
    const across = w / 2172;
    // The lighthouse and its rock keep some width on narrow screens.
    const land = Math.max(across, 0.3);
    const rect = (color: string, x: number, y: number, width: number, height: number) => {
      ctx.fillStyle = color;
      ctx.fillRect(Math.round(x), Math.round(y), Math.round(width), Math.round(height));
    };
    const snap = (v: number) => Math.round(v / u) * u;
    const lamp = lampAt(still ? REST_ANGLE : REST_ANGLE + (ms / TURN_MS) * Math.PI * 2);
    const house = snap(283 * land);
    const ground = snap(h - 116 * k);
    const moonX = snap(1822 * across);

    sky(ctx, { w, top: 0, bottom: horizon, at: theme.skyAt, colors: theme.sky, light, ms, sun: moonX });

    if (theme.clouds) {
      for (const [x, y, width] of CLOUDS) {
        const span = w + 400;
        const left = ((((x * across + seconds * 2.5) % span) + span) % span) - 100;
        ctx.globalAlpha = 0.6;
        rect(light.glint, snap(left), snap(horizon + y * k), snap(width * k * 0.75), u);
        rect(light.glint, snap(left + width * k * 0.35), snap(horizon + y * k) - u, snap(width * k * 0.6), u);
        ctx.globalAlpha = 1;
      }
    }

    // The moon: a square with a stepped halo that breathes.
    const moonY = snap(horizon - 96 * k);
    const breathe = 1 + 0.08 * Math.sin(seconds * 0.7);
    for (const [r, alpha] of theme.crisp ? [[4, 0.16]] : [[11, 0.05], [8, 0.09], [5, 0.18]]) {
      ctx.globalAlpha = alpha * breathe;
      rect(moon, moonX - r * u, moonY - (r - 2) * u, r * 2 * u, (r - 2) * 2 * u);
      rect(moon, moonX - (r - 2) * u, moonY - r * u, (r - 2) * 2 * u, r * 2 * u);
    }
    ctx.globalAlpha = 1;
    const disc = snap(30 * k);
    rect(moon, moonX - disc / 2, moonY - disc / 2, disc, disc);

    sea(ctx, { w, top: horizon, bottom: h, at: theme.seaAt, colors: theme.sea, light, ms, sun: moonX });
    glints(ctx, w, horizon, h - 8, seconds, light, 60);

    // Islands and their faint mirror.
    for (let x = 0; x < w; x += u) {
      const height = snap(Math.max(...ISLANDS.map((island) => heightAt(island, (x + u / 2) / across))) * k);
      if (height <= 0) continue;
      rect(silhouette, x, horizon - height, u, height);
      ctx.globalAlpha = 0.35;
      for (let y = 0; y < height / 2; y += u * 2)
        rect(silhouette, x + Math.round(Math.sin(y * 0.7 + seconds * 1.4)) * u, horizon + y, u, u);
      ctx.globalAlpha = 1;
    }

    // Broken columns of light under the moon.
    for (let y = horizon + u, row = 0; y < h - u; y += u * 2, row++) {
      const sway = Math.sin(seconds * 1.1 + row * 1.9) * (4 + row) * k;
      const width = (26 + noise(row + 5) * 50) * k * (0.85 + 0.15 * Math.sin(seconds * 1.7 + row));
      ctx.globalAlpha = 0.85 - (y - horizon) / (h - horizon) / 2;
      rect(moon, snap(moonX - width / 2 + sway), y, snap(width), u);
    }
    ctx.globalAlpha = 1;

    // Specks on the water that come and go.
    for (let i = 0; i < 60; i++) {
      const glow = Math.sin(seconds * (0.35 + noise(i + 2) * 0.5) + i * 2.4);
      if (glow <= 0) continue;
      ctx.globalAlpha = glow * glow * 0.6;
      rect(light.path, snap(noise(i + 71) * w), snap(horizon + 8 + noise(i + 93) * (h - horizon - 16)), u, u);
    }
    ctx.globalAlpha = 1;

    const lampY = ground - 27 * u;
    beam(ctx, { w, h, u, x: house, y: lampY, horizon, reach: w * 0.62, climb: 135 * k, lamp, seconds });

    const spot = house + lamp.across * w * 0.62 * 0.55;
    const afloat: ShoreFrame["boats"] = [];
    (w < 700 ? NARROW : BOATS).forEach((boat, i) => {
      const lit = lamp.power * Math.max(0, 1 - Math.abs(boat.x * across - spot) / (w * 0.18));
      const x = snap(boat.x * across);
      const bob = Math.round(Math.sin(seconds * 1.1 + i * 2)) * 2;
      const deck = snap(horizon + boat.y * k) + bob;
      const hull = snap(boat.hull * k);
      const block = Math.max(u * 2, snap(boat.block * k));
      const cargo = (dx: number) => x - block + dx * block;
      afloat.push({ center: x, deck, hull, origin: x - block, block, cargo: boat.cargo });
      rect(silhouette, x - hull / 2, deck, hull, u);
      rect(silhouette, x - hull / 2 + u, deck + u, hull - u * 2, u);
      for (const [cx, cy] of boat.cargo) {
        rect(piece, cargo(cx), deck - (cy + 1) * block, block - 1, block - 1);
        ctx.globalAlpha = 0.25 * (1 - lit);
        rect(light.glint, cargo(cx), deck - (cy + 1) * block, block - 1, block - 1);
        ctx.globalAlpha = 1;
      }
      // The beam catches the hull.
      ctx.globalAlpha = lit * 0.5;
      rect(light.path, x - hull / 2, deck, hull, u);
      // Reflection: dashes that sway with the water and fade with depth.
      for (let row = 0; row < 5; row++) {
        const sway = Math.round(Math.sin(seconds * 1.5 + row * 1.6 + i)) * u;
        const width = snap(block * (row % 2 ? 1.2 : 1.9));
        ctx.globalAlpha = (0.6 - row * 0.09) * (1 + 0.5 * lit);
        rect(light.glint, snap(x - width / 2) + sway, deck + u * (3 + row * 2), width, u);
      }
      ctx.globalAlpha = 1;
    });

    overlay?.(ctx, { w, h, u, seconds, boats: afloat });

    // The rock, its grass and the tower.
    for (let x = 0; x < 625 * land; x += u) {
      const height = snap(heightAt(ROCK, (x + u / 2) / land) * k);
      rect(silhouette, x, h - height, u, height);
      const tuft = noise(x * 0.37);
      if (tuft > 0.62) rect(silhouette, x, h - height - snap(tuft * 3 * u), u / 2, snap(tuft * 3 * u));
    }
    // Behind the tower, so the halo does not wash out its outline.
    flare(ctx, house, lampY, u, lamp, theme.crisp);
    tower(ctx, house, ground, u, lamp);
  });
}
