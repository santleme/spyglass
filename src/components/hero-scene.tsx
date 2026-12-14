"use client";

import { useEffect, useRef } from "react";
import { daylight, heroTheme, SEA_AT, SKY_AT } from "./daylight";
import { ditherField } from "./dither";
import { noise, piece, reducedMotion, runScene, SHAPES, WHITE } from "./pixels";
import { shoreline } from "./tide";
import { glints } from "./water";

const CAPTIONS = [
  "Frames ingested.",
  "Duplicates discarded.",
  "Objects segmented.",
  "Labels reviewed.",
  "Dataset exported.",
];

function streaks(ctx: CanvasRenderingContext2D, w: number, from: number, to: number, ms: number, count: number, color: string) {
  for (let i = 0; i < count; i++) {
    const x = ((noise(i + 7) * (w + 200) + ms * 0.004 * (1 + noise(i + 3))) % (w + 200)) - 140;
    ctx.fillStyle = color;
    ctx.globalAlpha = 0.2 + noise(i + 11) * 0.6;
    ctx.fillRect(Math.round(x), Math.round((from + noise(i + 5) * (to - from)) / 4) * 4, 16 + noise(i) * 90, 4);
  }
  ctx.globalAlpha = 1;
}

/** How often the light is recomputed. The loop is slow enough that each step is a shade or less. */
const LIGHT_STEP_MS = 200;

/** A pixel disc with stepped corners. */
function disc(ctx: CanvasRenderingContext2D, x: number, y: number, r: number) {
  ctx.fillRect(x - r, y - r + 8, r * 2, r * 2 - 16);
  ctx.fillRect(x - r + 4, y - r + 4, r * 2 - 8, r * 2 - 8);
  ctx.fillRect(x - r + 8, y - r, r * 2 - 16, r * 2);
}

/** The hero landscape. Where the reference floats boats, Spyglass floats falling pieces. */
export function HeroScene() {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    // With reduced motion the scene rests in the page's own twilight.
    const still = reducedMotion();
    let step = -1;
    const section = canvas.closest<HTMLElement>(".hero");
    let light = daylight(0);
    const sky = ditherField("sky");
    const sea = ditherField("sea");
    return runScene(canvas, (ctx, w, h, ms) => {
      const horizon = h - 250;
      const now = still ? 0 : Math.floor(ms / LIGHT_STEP_MS);
      if (now !== step) {
        step = now;
        light = daylight(now * LIGHT_STEP_MS);
        for (const [name, color] of Object.entries(heroTheme(light))) section?.style.setProperty(name, color);
      }
      const sun = w * 0.76;
      sky(ctx, { w, top: 0, bottom: horizon, at: SKY_AT, colors: light.sky, light, ms, sun });

      // Stars, twinkling one by one.
      ctx.fillStyle = WHITE;
      for (let i = 0; i < 70 && light.stars > 0.01; i++) {
        ctx.globalAlpha = light.stars * (0.25 + 0.45 * Math.max(0, Math.sin(ms / (1100 + noise(i) * 900) + i * 3)));
        const size = noise(i + 21) > 0.85 ? 4 : 2;
        ctx.fillRect(Math.round((noise(i + 13) * w) / 4) * 4, Math.round((noise(i + 31) * horizon * 0.8) / 4) * 4, size, size);
      }
      // Low sun and long clouds, on the bright side of the sky.
      // On narrow screens the text reaches the sun's side, so it and the moon stay low.
      const lift = w < 900 ? 0.3 : 1;
      const orb = (height: number, r: number) => disc(ctx, Math.round(sun / 4) * 4, Math.round((horizon - height * lift) / 4) * 4, r);
      ctx.fillStyle = light.sun;
      ctx.globalAlpha = 0.18;
      if (light.sunHeight > -30) orb(light.sunHeight, 28);
      ctx.globalAlpha = 1;
      if (light.sunHeight > -30) orb(light.sunHeight, 16);
      if (light.moon > 0.01) {
        ctx.fillStyle = "#E8EEFF";
        ctx.globalAlpha = light.moon * 0.14;
        orb(light.moonHeight, 24);
        ctx.globalAlpha = light.moon;
        orb(light.moonHeight, 12);
      }
      ctx.fillStyle = light.glow;
      for (let row = 0; row < 7; row++) {
        const half = 16 + row * 9;
        ctx.globalAlpha = Math.min(1, (0.1 + row * 0.07) * light.glowAlpha);
        ctx.fillRect(Math.round((sun - half) / 4) * 4, horizon - 56 + row * 8, half * 2, 8);
      }
      ctx.globalAlpha = 1;
      for (let i = 0; i < 16; i++) {
        const x = ((noise(i + 40) * (w + 300) + ms * 0.006) % (w + 300)) - 200;
        const y = Math.round((horizon * (0.45 + noise(i + 60) * 0.42)) / 4) * 4;
        if (x < w * 0.45 && y < horizon * 0.7) continue;
        ctx.fillStyle = light.cloud;
        ctx.globalAlpha = Math.min(1, (0.35 + noise(i + 80) * 0.5) * light.cloudAlpha);
        ctx.fillRect(x, y, 70 + noise(i) * 120, 4);
        ctx.fillRect(x + 20, y + 4, 40 + noise(i + 1) * 80, 4);
      }
      ctx.globalAlpha = 1;
      streaks(ctx, w, horizon * 0.72, horizon - 12, ms, 40, light.streak);
      sea(ctx, { w, top: horizon, bottom: h, at: SEA_AT, colors: light.sea, light, ms, sun });

      // Tree-like banks and small islands, each mirrored in the water.
      for (let x = 0; x < w; x += 8) {
        const edge = Math.max(0, 1 - Math.min(x, w - x) / Math.min(190, w * 0.22));
        const island = Math.max(0, 1 - Math.abs(x - w * 0.4) / 76, 1 - Math.abs(x - w * 0.72) / 44);
        const tree = edge * (60 + 56 * Math.abs(((x % 40) - 20) / 20)) + island * 24 + (edge || island ? noise(x) * 12 : 0);
        const height = Math.round(tree / 8) * 8;
        ctx.fillStyle = light.island;
        ctx.fillRect(x, horizon - height + 8, 8, height);
        ctx.globalAlpha = 0.65;
        for (let y = 0; y < height; y += 8) ctx.fillRect(x + Math.round(Math.sin(y + ms / 700)) * 4, horizon + 8 + y, 8, 4);
        ctx.globalAlpha = 1;
      }
      glints(ctx, w, horizon, h - 44, ms / 1000, light);
      // The sun's broken reflection.
      ctx.fillStyle = light.path;
      for (let y = horizon + 8; y < h - 44; y += 8) {
        const depth = (y - horizon) / (h - horizon);
        for (let i = 0; i < 3; i++) {
          const wave = Math.sin(ms / (900 - depth * 350) + y * 0.19 + i * 2.1) * 0.6 + Math.sin(ms / 1700 + y * 0.07 + i * 4) * 0.4;
          const jitter = wave * (20 + depth * 75) * light.pathWidth;
          ctx.globalAlpha = Math.min(1, (0.75 - depth * 0.55) * (0.8 + 0.2 * Math.sin(ms / 700 + y * 0.31 + i)) * light.pathAlpha);
          ctx.fillRect(Math.round((sun + jitter) / 4) * 4, y, Math.round((8 + noise(y + i) * 20) / 4) * 4, 4);
        }
      }
      ctx.globalAlpha = 1;

      const float = (shape: (typeof SHAPES)[keyof typeof SHAPES], x: number, base: number, size: number) => {
        const rows = Math.max(...shape.map(([, y]) => y)) + 1;
        const cols = Math.max(...shape.map(([cx]) => cx)) + 1;
        piece(ctx, shape, x, base - rows * size, size, light.piece);
        ctx.fillStyle = light.hull;
        ctx.fillRect(x - size / 2, base, (cols + 1) * size, Math.max(4, size / 2));
        ctx.globalAlpha = 0.28;
        // The reflection sways with the water, row by row.
        for (const [cx, cy] of shape) {
          const row = rows - 1 - cy;
          const sway = Math.round(Math.sin(ms / 700 + row * 1.4 + x)) * 2;
          piece(ctx, [[cx, row]], x + sway, base + size / 2 + 2, size, light.piece);
        }
        // A lantern on the hull after dark.
        ctx.globalAlpha = light.stars;
        ctx.fillStyle = "#FFD9A0";
        ctx.fillRect(Math.round(x - size / 2), base - 4, 4, 4);
        ctx.fillRect(Math.round(x - size / 2), base + Math.max(4, size / 2) + 4, 4, 4);
        ctx.globalAlpha = 1;
      };
      const bob = (i: number) => Math.round(Math.sin(ms / 900 + i * 2)) * 3;
      // Sizes follow the reference's boats: one large, a few mid, small ones far away.
      if (w >= 600) {
        float(SHAPES.L, w * 0.24, horizon + 150 + bob(1), 18);
        float(SHAPES.S, w * 0.405, horizon + 112 + bob(2), 11);
        float(SHAPES.O, w * 0.9, horizon + 146 + bob(3), 15);
      }
      float(SHAPES.I, w * 0.31, horizon + 48 + bob(4), 7);

      const size = 26;
      const x = Math.min(w * 0.6, w - size * 4);
      const floor = horizon + 160;
      const t = (ms % 3600) / 3600;
      ctx.fillStyle = light.hull;
      ctx.fillRect(x - size * 0.75, floor, size * 4.5, 12);
      if (t < 0.85) {
        piece(ctx, [[0, 0], [2, 0]], x, floor - size, size, light.piece);
        const fall = Math.floor(Math.min(1, t / 0.4) * 10) / 10;
        const turned = t < 0.22;
        piece(ctx, turned ? [[0, 0], [0, 1], [1, 1]] : SHAPES.T, x, floor - size * 2 - (1 - fall) * 200, size, light.stars > 0.5 ? light.piece : WHITE);
      } else {
        const out = (t - 0.85) / 0.15;
        ctx.fillStyle = light.path;
        ctx.globalAlpha = 1 - out;
        for (let i = 0; i < 48; i++) {
          const dx = noise(i) * size * 3;
          ctx.fillRect(x + dx + (dx - size * 1.5) * out * 3, floor - noise(i + 4) * size * 2 - out * 20, 6, 6);
        }
        ctx.globalAlpha = 1;
      }
      if (t > 0.45) {
        ctx.fillStyle = WHITE;
        ctx.font = `15px ${getComputedStyle(canvas).fontFamily}`;
        ctx.textAlign = "center";
        const caption = CAPTIONS[Math.floor(ms / 3600) % CAPTIONS.length];
        ctx.fillText(caption, Math.min(x + size * 1.5, w - 130), floor + 36);
      }

      shoreline(ctx, w, h, ms / 1000, { lip: light.piece, near: light.piece, far: light.cloud });
    });
  }, []);

  return <canvas ref={ref} className="hero-scene" />;
}
