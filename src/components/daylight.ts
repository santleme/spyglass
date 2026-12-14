/** The hero's day and night. One palette per scene state, blended continuously over a slow loop. */

/** Length of one full loop. */
export const CYCLE_MS = 100_000;

export type Daylight = {
  /** Sky colours, top to horizon, at the positions in SKY_AT. */
  sky: string[];
  /** Sea colours, horizon to shore. */
  sea: string[];
  island: string;
  hull: string;
  piece: string;
  /** The stepped glow on the horizon, and how strong it is. */
  glow: string;
  glowAlpha: number;
  cloud: string;
  cloudAlpha: number;
  streak: string;
  /** Reflections: colour of the sea dashes and of the path under the light, strength and width. */
  glint: string;
  glintAlpha: number;
  path: string;
  pathAlpha: number;
  pathWidth: number;
  /** Sun and moon: height above the horizon in pixels (negative is set) and visibility. */
  sun: string;
  sunHeight: number;
  moonHeight: number;
  moon: number;
  /** Stars and the small lights on the boats. */
  stars: number;
  /** The hero's interface: dark surface for white text, light button and the text on it. */
  uiSurface: string;
  uiPale: string;
  uiInk: string;
};

export const SKY_AT = [0, 0.41, 0.64, 0.78, 0.91, 1];
export const SEA_AT = [0, 0.45, 1];

const DAWN: Daylight = {
  sky: ['#2B2A78', '#403C96', '#5A50AE', '#8270C4', '#C0A2DC', '#F6D5CC'],
  sea: ['#4A468F', '#3B3A85', '#343377'],
  island: '#221D63', hull: '#1C1857', piece: '#DEDAF8',
  glow: '#FFE3D2', glowAlpha: 1, cloud: '#D8C6F2', cloudAlpha: 0.75, streak: '#FBDCD6',
  glint: '#D6CCF6', glintAlpha: 0.55, path: '#FFE0CE', pathAlpha: 0.65, pathWidth: 0.7,
  sun: '#FFE7CC', sunHeight: 22, moonHeight: -40, moon: 0, stars: 0.15,
  uiSurface: '#5E4184', uiPale: '#FBE0EC', uiInk: '#54306F',
};

const DAY: Daylight = {
  sky: ['#2A55A8', '#3462B4', '#4272C0', '#5F93D4', '#A3C9EE', '#DCEDFB'],
  sea: ['#3F74C4', '#3567B8', '#2E5BA8'],
  island: '#27397F', hull: '#1F2D6B', piece: '#F6F7FF',
  glow: '#F4FAFF', glowAlpha: 0.55, cloud: '#EEF5FF', cloudAlpha: 0.9, streak: '#FFFFFF',
  glint: '#DDEEFF', glintAlpha: 1.05, path: '#F4FBFF', pathAlpha: 0.9, pathWidth: 1.25,
  sun: '#FFFBEA', sunHeight: 190, moonHeight: -60, moon: 0, stars: 0,
  uiSurface: '#175391', uiPale: '#E4F3FF', uiInk: '#0F4680',
};

const SUNSET: Daylight = {
  sky: ['#33236F', '#58307F', '#8C3F7C', '#C9546C', '#F58A5C', '#FFD58A'],
  sea: ['#8A4A78', '#553578', '#3B2A6C'],
  island: '#261254', hull: '#1E0E46', piece: '#FFE6DC',
  glow: '#FFD27A', glowAlpha: 1.35, cloud: '#FFAE8E', cloudAlpha: 1, streak: '#FFD9A0',
  glint: '#FFB58A', glintAlpha: 1, path: '#FFD486', pathAlpha: 1.2, pathWidth: 1.15,
  sun: '#FFE09A', sunHeight: 34, moonHeight: -60, moon: 0, stars: 0,
  uiSurface: '#86343A', uiPale: '#FFE2BC', uiInk: '#73261F',
};

/** The page's own violet twilight: the loop starts here, so the opening hands over without a jump. */
const DUSK: Daylight = {
  sky: ['#3F3DA1', '#4744AD', '#5654C0', '#7A76E4', '#AFA6FC', '#D1C8FD'],
  sea: ['#605ECC', '#5A58C5', '#5453BE'],
  island: '#29217E', hull: '#221C7A', piece: '#ECEAFE',
  glow: '#F3F0FF', glowAlpha: 1, cloud: '#D6D0FD', cloudAlpha: 1, streak: '#F3F0FF',
  glint: '#D6D0FD', glintAlpha: 1, path: '#F3F0FF', pathAlpha: 1, pathWidth: 1,
  sun: '#F3D9F0', sunHeight: -40, moonHeight: -30, moon: 0, stars: 0.2,
  uiSurface: '#312B8A', uiPale: '#E9E5FD', uiInk: '#3F3DA1',
};

const NIGHT: Daylight = {
  sky: ['#100F3A', '#17174C', '#1F2160', '#2C2F78', '#464B9A', '#6F76BC'],
  sea: ['#232766', '#1B1E54', '#161845'],
  island: '#0D0B30', hull: '#0A0928', piece: '#B4B6E6',
  glow: '#B9CBFF', glowAlpha: 0.55, cloud: '#8C90D0', cloudAlpha: 0.5, streak: '#AEB6EE',
  glint: '#9AA6E8', glintAlpha: 0.45, path: '#D5E2FF', pathAlpha: 0.75, pathWidth: 0.45,
  sun: '#F3D9F0', sunHeight: -60, moonHeight: 150, moon: 1, stars: 1,
  uiSurface: '#0F2659', uiPale: '#B9CAF2', uiInk: '#0C1C48',
};

const LOOP = [DUSK, NIGHT, DAWN, DAY, SUNSET];

const channel = (hex: string, i: number) => parseInt(hex.slice(i, i + 2), 16);
const mixColor = (a: string, b: string, t: number) =>
  '#' + [1, 3, 5].map((i) => Math.round(channel(a, i) + (channel(b, i) - channel(a, i)) * t).toString(16).padStart(2, '0')).join('');

/** The light at a moment of the loop. */
export function daylight(ms: number): Daylight {
  const at = ((ms % CYCLE_MS) / CYCLE_MS) * LOOP.length;
  const i = Math.floor(at);
  const f = at - i;
  // Half eased: each state lingers a little without the loop ever stopping.
  const t = (f + f * f * (3 - 2 * f)) / 2;
  const a = LOOP[i];
  const b = LOOP[(i + 1) % LOOP.length];
  const mixed = Object.entries(a).map(([key, from]) => {
    const to = b[key as keyof Daylight];
    if (typeof from === 'number') return [key, from + ((to as number) - from) * t];
    if (typeof from === 'string') return [key, mixColor(from, to as string, t)];
    return [key, from.map((color, n) => mixColor(color, (to as string[])[n], t))];
  });
  return Object.fromEntries(mixed) as Daylight;
}

/** The hero's buttons and terminal in the same light. Set on the hero section only; see globals.css. */
export function heroTheme({ uiSurface, uiPale, uiInk }: Daylight) {
  return {
    '--hero-box': uiSurface,
    '--hero-deep': mixColor(uiSurface, '#000000', 0.12),
    '--hero-hover': mixColor(uiSurface, '#ffffff', 0.16),
    '--hero-edge': mixColor(uiSurface, '#000000', 0.45),
    '--hero-pale': uiPale,
    '--hero-ink': uiInk,
  };
}
