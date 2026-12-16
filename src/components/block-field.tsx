"use client";

import { useEffect, useRef } from "react";
import { createField, seeded, type Burst, type Layout } from "@/components/tetris-field";

/** Classic Tetris colors, in the order of SHAPES: I, O, T, S, Z, J, L. Only the falling pieces use them. */
const COLORS = ["#00CFE8", "#F4D437", "#A449D5", "#35BE55", "#E74350", "#2454E6", "#FF9426"];
const MAX_PARTICLES = 120;
/** Simulated before the first frame only when motion is off, so the still composition is not empty. */
const WARM_S = 50;

type Particle = { x: number; y: number; vx: number; vy: number; age: number; tone: number };

/** Fits the grid to the room around the chart, without ever reaching past the page's edges. */
function measure(host: HTMLElement) {
  const chart = host.parentElement!;
  const box = chart.getBoundingClientRect();
  const page = document.documentElement.clientWidth;
  const stacked = window.innerWidth <= 960;
  const cell = window.innerWidth <= 600 ? 8 : stacked ? 10 : 12;
  const reach = (room: number, most: number) => Math.max(0, Math.min(most, Math.floor(room / cell)));
  // Side by side, the left gutter is only the gap between the two columns.
  const left = reach(box.left, stacked ? 3 : 4);
  // Stacked, the numbers sit just above the chart; side by side that space is empty.
  const above = stacked ? 40 : Math.min(240, box.top - chart.parentElement!.getBoundingClientRect().top + 72);
  const top = Math.floor(above / cell);
  const span = Math.round(chart.offsetWidth / cell);
  // From where the grid's chart columns end, which rounding can put a few pixels past the chart.
  const right = reach(page - box.left - span * cell, stacked ? 3 : 11);
  const bottom = top + Math.floor(chart.offsetHeight / cell);
  // A thin rim under the chart too, kept short of the rule below it.
  const under = Math.min(3, Math.floor(36 / cell));
  const layout: Layout = {
    cols: left + span + right,
    rows: bottom + under,
    bottom,
    left,
    right: left + span,
    top,
    layers: stacked ? 4 : 5,
    maxCells: stacked ? 110 : 230,
    maxFalling: stacked ? 2 : 3,
  };
  return { layout, cell, x: -left * cell, y: chart.offsetHeight - layout.bottom * cell };
}

/** Tetris around the chart: a decorative canvas behind its content. It takes no space and no clicks. */
export function BlockField() {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = ref.current!;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const still = matchMedia("(prefers-reduced-motion: reduce)");

    let field: ReturnType<typeof createField>;
    let cell = 0;
    let key = "";
    let particles: Particle[] = [];
    let frame = 0;
    let last: number | undefined;
    let visible = false;

    const block = (x: number, y: number, tone: number, alpha: number) => {
      ctx.globalAlpha = 0.95 * alpha;
      ctx.fillStyle = COLORS[tone];
      ctx.fillRect(x * cell, Math.round(y * cell), cell - 1, cell - 1);
    };

    const draw = () => {
      const { cols, rows } = field.layout;
      ctx.clearRect(0, 0, cols * cell, rows * cell);
      field.owner.forEach((id, index) => {
        if (id) block(index % cols, Math.floor(index / cols), field.toneOf(id), field.fade(index));
      });
      for (const piece of field.falling) {
        const offset = field.gliding(piece) ? piece.step : 0;
        for (const [x, y] of field.cellsOf(piece)) {
          // Never drawn over the chart, not even between rows.
          if (!field.chart(x, Math.ceil(y + offset))) block(x, y + offset, piece.tone, Math.min(1, Math.max(0, (y + offset + 1) / 4)));
        }
      }
      for (const p of particles) {
        ctx.globalAlpha = 1 - p.age / 0.55;
        ctx.fillStyle = COLORS[p.tone];
        ctx.fillRect(Math.round(p.x), Math.round(p.y), 3, 3);
      }
      ctx.globalAlpha = 1;
    };

    const scatter = (bursts: Burst[]) => {
      for (const { x, y, tone } of bursts) {
        for (let i = 0; i < 3; i++)
          particles.push({ x: (x + Math.random()) * cell, y: (y + Math.random()) * cell, vx: (Math.random() - 0.5) * 70, vy: -20 - Math.random() * 50, age: 0, tone });
      }
      particles = particles.slice(-MAX_PARTICLES);
    };

    const run = (now: number) => {
      // Capped, so returning to the tab does not fast forward the game.
      const dt = last === undefined ? 0 : Math.min(0.05, (now - last) / 1000);
      last = now;
      scatter(field.tick(dt));
      for (const p of particles) {
        p.age += dt;
        p.vy += 220 * dt;
        p.x += p.vx * dt;
        p.y += p.vy * dt;
      }
      particles = particles.filter((p) => p.age < 0.55);
      draw();
      frame = requestAnimationFrame(run);
    };

    const play = () => {
      cancelAnimationFrame(frame);
      last = undefined;
      if (visible && !still.matches) frame = requestAnimationFrame(run);
    };

    const build = () => {
      const { layout, x, y, cell: size } = measure(canvas);
      const next = `${Object.values(layout).join()} ${size} ${x} ${y} ${devicePixelRatio}`;
      if (next === key) return;
      const previous = key ? field : undefined;
      key = next;
      cell = size;
      const width = layout.cols * cell;
      const height = layout.rows * cell;
      Object.assign(canvas.style, { left: `${x}px`, top: `${y}px`, width: `${width}px`, height: `${height}px` });
      canvas.width = width * devicePixelRatio;
      canvas.height = height * devicePixelRatio;
      ctx.setTransform(devicePixelRatio, 0, 0, devicePixelRatio, 0, 0);
      particles = [];
      // A resize reshapes the pile around the chart instead of wiping it: the previous
      // field's landed cells are carried into the new layout. Only a first build with
      // motion off is warmed up, so the still composition is not empty; with motion the
      // pile is built on screen, from nothing.
      field = createField(layout, seeded(11));
      const carried = previous ? field.adopt(previous) : 0;
      if (still.matches && !carried) for (let t = 0; t < WARM_S; t += 0.05) field.tick(0.05);
      draw();
      play();
    };

    build();
    const resize = new ResizeObserver(build);
    resize.observe(canvas.parentElement!);
    window.addEventListener("resize", build);
    const seen = new IntersectionObserver((entries) => {
      // Several changes can arrive at once: only the last one is current.
      visible = entries[entries.length - 1].isIntersecting;
      play();
    });
    seen.observe(canvas);
    still.addEventListener("change", play);

    return () => {
      cancelAnimationFrame(frame);
      resize.disconnect();
      seen.disconnect();
      window.removeEventListener("resize", build);
      still.removeEventListener("change", play);
    };
  }, []);

  return <canvas ref={ref} className="block-field" aria-hidden="true" />;
}
