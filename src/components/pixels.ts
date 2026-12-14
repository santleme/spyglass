/** Small Canvas 2D helpers for the landing page's pixel scenes. Pieces are four square cells. */

// Violet twilight palette, sampled from the reference mockup. Scenes read it from here; globals.css holds the
// same values as custom properties.
export const BRAND = '#3F3DA1'; // sky top, section indigo
export const ISLAND = '#29217E';
export const HULL = '#221C7A';
export const SEA_MID = '#605ECC';
export const PERIWINKLE = '#736EDD';
export const LILAC = '#AFA6FC';
export const MIST = '#D9D1FE';
export const PIECE = '#ECEAFE';
export const FROST = '#F3F0FF';
export const WHITE = '#FDFDFF';
export const SHORE = '#060606'; // the colour of the section under the hero (.beta in globals.css)
export const CLOUD_RGB = '214,208,253';
export const GLINT_RGB = '243,240,255';
export const MASK_RGB = '236,234,254';
export const GRAIN_RGB = '34,28,122';

export type Stops = readonly (readonly [number, string])[];

export const SKY: Stops = [
  [0, BRAND], [0.2, '#4340A7'], [0.41, '#4744AD'], [0.57, '#4E4CB7'], [0.64, '#5654C0'],
  [0.71, '#6764D3'], [0.78, '#7A76E4'], [0.84, '#918BF2'], [0.91, LILAC], [0.97, '#CFC6FD'], [1, '#D1C8FD'],
];
export const SEA: Stops = [[0, SEA_MID], [0.12, '#5F5DCB'], [0.45, '#5C5AC7'], [0.75, '#5856C3'], [1, '#5453BE']];

function colorAt(stops: Stops, t: number) {
  const next = stops.findIndex(([at]) => at >= t);
  if (next <= 0) return stops[next === 0 ? 0 : stops.length - 1][1];
  const [from, a] = stops[next - 1];
  const [to, b] = stops[next];
  const mix = (t - from) / (to - from);
  const channel = (i: number) =>
    Math.round(parseInt(a.slice(i, i + 2), 16) * (1 - mix) + parseInt(b.slice(i, i + 2), 16) * mix);
  return `rgb(${channel(1)},${channel(3)},${channel(5)})`;
}

const painted = new WeakMap<CanvasRenderingContext2D, Map<Stops, HTMLCanvasElement>>();

/** A vertical pixel gradient with dithered grain. Painted once per size, then copied on every frame. */
export function gradient(ctx: CanvasRenderingContext2D, w: number, top: number, bottom: number, stops: Stops) {
  const height = Math.max(1, Math.round(bottom - top));
  let cache = painted.get(ctx);
  if (!cache) painted.set(ctx, (cache = new Map()));
  let image = cache.get(stops);
  if (!image || image.width !== w || image.height !== height) {
    image = document.createElement('canvas');
    image.width = w;
    image.height = height;
    const paint = image.getContext('2d')!;
    for (let y = 0; y < height; y += 4) {
      paint.fillStyle = colorAt(stops, y / height);
      paint.fillRect(0, y, w, 4);
      // Specks of the colour a few rows further down blend one step into the next.
      paint.fillStyle = colorAt(stops, Math.min(1, (y + 20) / height));
      for (let x = (y % 8) / 2 * 2; x < w; x += 8) if (noise(x * 3 + y * 7) > 0.45) paint.fillRect(x, y, 4, 4);
    }
    cache.set(stops, image);
  }
  ctx.drawImage(image, 0, Math.round(top));
}

export type Shape = readonly (readonly [number, number])[];

export const SHAPES: Record<'T' | 'L' | 'S' | 'I' | 'O', Shape> = {
  T: [
    [0, 0],
    [1, 0],
    [2, 0],
    [1, 1],
  ],
  L: [
    [0, 0],
    [0, 1],
    [0, 2],
    [1, 2],
  ],
  S: [
    [1, 0],
    [2, 0],
    [0, 1],
    [1, 1],
  ],
  I: [
    [0, 0],
    [1, 0],
    [2, 0],
    [3, 0],
  ],
  O: [
    [0, 0],
    [1, 0],
    [0, 1],
    [1, 1],
  ],
};

export function piece(ctx: CanvasRenderingContext2D, shape: Shape, x: number, y: number, size: number, color: string) {
  ctx.fillStyle = color;
  for (const [cx, cy] of shape) ctx.fillRect(Math.round(x + cx * size), Math.round(y + cy * size), size - 1, size - 1);
}

/** Deterministic noise, so every visit draws the same landscape. */
export function noise(n: number) {
  const value = Math.sin(n * 127.1 + 311.7) * 43758.5453;
  return value - Math.floor(value);
}

export const reducedMotion = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;

/**
 * Sizes a canvas to its box and calls `draw` every frame while it is on screen; off screen the loop stops.
 * With reduced motion it draws one settled frame and redraws only on resize.
 */
export function runScene(
  canvas: HTMLCanvasElement,
  draw: (ctx: CanvasRenderingContext2D, w: number, h: number, ms: number) => void,
) {
  const ctx = canvas.getContext('2d');
  if (!ctx) return () => {};
  const still = reducedMotion();
  let frame = 0;
  let start = 0;
  const paint = (ms: number) => {
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (!w || !h) return;
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    draw(ctx, w, h, ms);
  };
  const tick = (now: number) => {
    start ||= now;
    paint(now - start);
    frame = requestAnimationFrame(tick);
  };
  const resized = () => paint(62_580);
  if (still) {
    resized();
    window.addEventListener('resize', resized);
  } else frame = requestAnimationFrame(tick);
  const observer =
    typeof IntersectionObserver === 'undefined'
      ? null
      : new IntersectionObserver(([entry]) => {
          if (still) return;
          cancelAnimationFrame(frame);
          if (entry.isIntersecting) frame = requestAnimationFrame(tick);
        });
  observer?.observe(canvas);
  return () => {
    cancelAnimationFrame(frame);
    window.removeEventListener('resize', resized);
    observer?.disconnect();
  };
}
