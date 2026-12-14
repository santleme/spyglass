// Ambient falling blocks for the invite page: a piece that fits a boat's cargo bursts, any other one sinks.
import type { ShoreFrame, ShoreOverlay } from "./shore-draw";

type Cell = readonly [number, number];
type State = "falling" | "collision" | "matched" | "bursting" | "sinking" | "removed";

// Cells are [column, row], rows counted downwards.
const SHAPES: Cell[][] = [
  [[0, 0], [1, 0], [2, 0], [3, 0]], // I
  [[0, 0], [1, 0], [0, 1], [1, 1]], // O
  [[0, 0], [1, 0], [2, 0], [1, 1]], // T
  [[0, 0], [0, 1], [0, 2], [1, 2]], // L
  [[1, 0], [2, 0], [0, 1], [1, 1]], // S
  [[0, 0], [1, 0], [1, 1], [2, 1]], // Z
];

const COLORS = ["#B8B4EA", "#AFA6FC", "#918BE0"];
const SPARKS = ["#F5F4FF", "#D9D1FE", "#AFA6FC"];
const FOAM = "#B8B4EA";

const MAX_FALLING = 3;
const INTERVAL = [2, 4] as const;
const START_SPEED = 12;
const GRAVITY = 9;
const TOP_SPEED = 42;
const HOLD = 0.3;
const GLOW = 0.6;
const TUMBLE = 0.45;
const MAX_PARTICLES = 64;

function rotate(cells: Cell[], turns: number): Cell[] {
  let out = cells;
  for (let i = 0; i < ((turns % 4) + 4) % 4; i++) {
    const turned = out.map(([x, y]) => [-y, x] as const);
    const left = Math.min(...turned.map(([x]) => x));
    const top = Math.min(...turned.map(([, y]) => y));
    out = turned.map(([x, y]) => [x - left, y - top] as const);
  }
  return out;
}

type Boat = ShoreFrame["boats"][number];

/** How many cargo blocks are stacked in a column of the boat's grid. */
const stack = (boat: Boat, column: number) => boat.cargo.reduce((top, [c, row]) => (c === column ? Math.max(top, row + 1) : top), 0);

/** The boat whose deck is under `x`, if any. */
const boatAt = (boats: Boat[], x: number) => boats.findIndex((boat) => Math.abs(x - boat.center) <= boat.hull / 2);

/** The lowest cell of every column the piece covers. */
function feet(cells: Cell[]) {
  const lowest = new Map<number, number>();
  for (const [x, y] of cells) lowest.set(x, Math.max(y, lowest.get(x) ?? 0));
  return [...lowest];
}

type Piece = {
  state: State;
  cells: Cell[];
  shape: number;
  turns: number;
  /** Heights (fraction of the fall) at which the piece still has to turn a quarter. */
  turnAt: number[];
  color: string;
  /** Left edge and top of the piece, in canvas pixels. */
  x: number;
  y: number;
  speed: number;
  size: number;
  /** Which boat it is aimed at; sets the water level and keeps two pieces off one boat. */
  aim: number;
  /** Seconds spent in the current state. */
  time: number;
  drift: number;
  sinkFor: number;
  /** Matched pieces ride with their boat. */
  boat: number;
  lift: number;
};

type Particle = { x: number; y: number; vx: number; vy: number; age: number; life: number; size: number; color: string };
type Ripple = { x: number; y: number; width: number; age: number };
type Glow = { boat: number; age: number };

const between = (from: number, to: number) => from + Math.random() * (to - from);
const pick = <T>(list: T[]) => list[Math.floor(Math.random() * list.length)];

/** Water moves: the same kind of swell the boats ride. */
const waterAt = (frame: ShoreFrame, aim: number, x: number) =>
  frame.boats[aim].deck + Math.round(Math.sin(frame.seconds * 1.3 + x * 0.05) * 2);

/** For every column, how far its foot still is from whatever lies beneath: deck, cargo or water. */
function gaps(frame: ShoreFrame, piece: Piece) {
  return feet(piece.cells).map(([column, row]) => {
    const center = piece.x + (column + 0.5) * piece.size;
    const index = boatAt(frame.boats, center);
    const boat = frame.boats[index];
    const surface = boat ? boat.deck - stack(boat, Math.floor((center - boat.origin) / boat.block)) * boat.block : waterAt(frame, piece.aim, center);
    return { boat: index, gap: surface - (piece.y + (row + 1) * piece.size) };
  });
}

/** A fit: every column over the same boat, and every foot resting on it with no hole underneath. */
function fits(contacts: ReturnType<typeof gaps>) {
  return contacts[0].boat >= 0 && contacts.every((c) => c.boat === contacts[0].boat && Math.abs(c.gap) < 1);
}

/** Picks a shape and a column so that, over the whole run, some pieces fit and some do not. */
function plan(frame: ShoreFrame, taken: Set<number>, wantFit: boolean) {
  const options: { aim: number; shape: number; turns: number; x: number; size: number }[] = [];
  frame.boats.forEach((boat, aim) => {
    if (taken.has(aim)) return;
    SHAPES.forEach((base, shape) => {
      for (let turns = 0; turns < 4; turns++) {
        const cells = rotate(base, turns);
        // From two columns left of the cargo to past the hull, which also covers open water beside the boat.
        for (let column = -5; column <= 5; column++) {
          const probe = { cells, x: boat.origin + column * boat.block, y: 0, size: boat.block, aim } as Piece;
          const contacts = gaps(frame, probe);
          const nearest = Math.min(...contacts.map((c) => c.gap));
          probe.y = nearest;
          const good = fits(gaps(frame, probe));
          if (good === wantFit) options.push({ aim, shape, turns, x: probe.x, size: boat.block });
        }
      }
    });
  });
  if (!options.length) return null;
  // One boat first, so wide-decked boats do not get every piece; then a shape, so all six show up.
  const aim = pick([...new Set(options.map((o) => o.aim))]);
  const onBoat = options.filter((o) => o.aim === aim);
  const shape = pick([...new Set(onBoat.map((o) => o.shape))]);
  return pick(onBoat.filter((o) => o.shape === shape));
}

export function tetrisRain(): ShoreOverlay {
  let pieces: Piece[] = [];
  let particles: Particle[] = [];
  let ripples: Ripple[] = [];
  let glows: Glow[] = [];
  let last: number | undefined;
  let wait = 0.8;
  let layout = "";
  let wishes: boolean[] = [];

  const splash = (x: number, y: number, size: number) => {
    ripples.push({ x, y, width: size, age: 0 }, { x, y, width: size, age: -0.25 });
    for (let i = 0; i < 4; i++)
      particles.push({ x: x + between(-size, size), y, vx: between(-14, 14), vy: between(-26, -12), age: 0, life: between(0.35, 0.6), size: 2, color: FOAM });
  };

  const spawn = (frame: ShoreFrame) => {
    // Two fits to every miss, in a shuffled order.
    if (!wishes.length) wishes = [true, true, false].sort(() => Math.random() - 0.5);
    const taken = new Set(pieces.filter((p) => p.state !== "sinking").map((p) => p.aim));
    const wish = wishes.pop()!;
    const choice = plan(frame, taken, wish) ?? plan(frame, taken, !wish);
    if (!choice) return;
    const turnCount = Math.random() < 0.45 ? (Math.random() < 0.7 ? 1 : 2) : 0;
    const turns = choice.turns - turnCount;
    pieces.push({
      state: "falling", shape: choice.shape, turns, cells: rotate(SHAPES[choice.shape], turns),
      turnAt: Array.from({ length: turnCount }, (_, i) => 0.25 + i * 0.25 + Math.random() * 0.15),
      color: pick(COLORS), x: choice.x, y: -choice.size * 2, speed: START_SPEED, size: choice.size, aim: choice.aim,
      time: 0, drift: 0, sinkFor: between(1.4, 2.8), boat: -1, lift: 0,
    });
  };

  const step = (frame: ShoreFrame, piece: Piece, dt: number) => {
    piece.time += dt;
    const enter = (state: State) => {
      piece.state = state;
      piece.time = 0;
    };
    const widest = () => Math.max(...piece.cells.map(([x]) => x)) + 1;
    const tallest = () => Math.max(...piece.cells.map(([, y]) => y)) + 1;

    if (piece.state === "falling") {
      piece.speed = Math.min(TOP_SPEED, piece.speed + GRAVITY * dt);
      piece.y += piece.speed * dt;
      const fallen = (piece.y + piece.size * 2) / (frame.boats[piece.aim].deck + piece.size * 2);
      if (piece.turnAt.length && fallen > piece.turnAt[0]) {
        piece.turnAt.shift();
        piece.cells = rotate(SHAPES[piece.shape], ++piece.turns);
      }
      const contacts = gaps(frame, piece);
      const nearest = Math.min(...contacts.map((c) => c.gap));
      if (nearest > 0) return;
      piece.y += nearest;
      const settled = gaps(frame, piece);
      if (fits(settled)) {
        piece.boat = settled[0].boat;
        piece.lift = frame.boats[piece.boat].deck - piece.y;
        enter("matched");
      } else if (settled.some((c) => c.boat >= 0 && c.gap < 1)) {
        // It caught the boat the wrong way: tip over the nearer side.
        const boat = frame.boats[settled.find((c) => c.boat >= 0 && c.gap < 1)!.boat];
        const middle = piece.x + (widest() * piece.size) / 2;
        const side = middle < boat.center ? -1 : 1;
        piece.drift = (boat.center + side * (boat.hull / 2 + (widest() * piece.size) / 2 + 3) - middle) / TUMBLE;
        piece.speed = -20;
        enter("collision");
      } else {
        splash(piece.x + (widest() * piece.size) / 2, piece.y + tallest() * piece.size, piece.size * widest());
        enter("sinking");
      }
    } else if (piece.state === "collision") {
      piece.speed += 110 * dt;
      piece.x += piece.drift * dt;
      piece.y += piece.speed * dt;
      // It slides over the cargo, never through it.
      const over = Math.min(0, ...gaps(frame, piece).filter((c) => c.boat >= 0).map((c) => c.gap));
      if (over < 0) {
        piece.y += over;
        piece.speed = Math.min(0, piece.speed);
      }
      const bottom = piece.y + tallest() * piece.size;
      const water = waterAt(frame, piece.aim, piece.x);
      const clear = gaps(frame, piece).every((c) => c.boat < 0);
      if (piece.time >= TUMBLE && clear && bottom >= water) {
        piece.y = water - tallest() * piece.size;
        splash(piece.x + (widest() * piece.size) / 2, water, piece.size * widest());
        enter("sinking");
      }
    } else if (piece.state === "sinking") {
      piece.y += ((tallest() + 0.5) * piece.size * dt) / piece.sinkFor;
      if (piece.time >= piece.sinkFor) enter("removed");
    } else if (piece.state === "matched") {
      piece.y = frame.boats[piece.boat].deck - piece.lift;
      if (piece.time < HOLD) return;
      const count = 8 + Math.floor(Math.random() * 9);
      for (let i = 0; i < count; i++) {
        const [cx, cy] = piece.cells[i % piece.cells.length];
        const angle = between(-Math.PI, 0);
        const force = between(14, 36);
        particles.push({
          x: piece.x + (cx + 0.5) * piece.size, y: piece.y + (cy + 0.5) * piece.size,
          vx: Math.cos(angle) * force, vy: Math.sin(angle) * force, age: 0, life: between(0.6, 1.1), size: i % 3 ? 4 : 2, color: pick(SPARKS),
        });
      }
      glows.push({ boat: piece.boat, age: 0 });
      enter("bursting");
    } else if (piece.state === "bursting" && piece.time >= 0.12) enter("removed");
  };

  return (ctx, frame) => {
    const { seconds, u, boats } = frame;
    // A resize moves the boats: start over instead of leaving pieces in the wrong place.
    const shape = `${frame.w}x${frame.h}`;
    if (shape !== layout) {
      layout = shape;
      pieces = [];
      particles = [];
      ripples = [];
      glows = [];
    }
    // Delta time, capped so a paused tab or an off-screen canvas resumes without a jump.
    const dt = last === undefined ? 0 : Math.min(0.05, Math.max(0, seconds - last));
    last = seconds;

    wait -= dt;
    if (wait <= 0) {
      if (pieces.filter((p) => p.state === "falling").length < MAX_FALLING) spawn(frame);
      wait = between(...INTERVAL);
    }
    for (const piece of pieces) step(frame, piece, dt);
    pieces = pieces.filter((p) => p.state !== "removed");

    const rect = (x: number, y: number, width: number, height: number) => ctx.fillRect(Math.round(x), Math.round(y), Math.round(width), Math.round(height));

    // The boat that just took a piece lights up, and so does its reflection.
    for (const glow of glows) {
      glow.age += dt;
      const boat = boats[glow.boat];
      const power = Math.max(0, 1 - glow.age / GLOW);
      ctx.fillStyle = SPARKS[0];
      ctx.globalAlpha = power * 0.7;
      rect(boat.center - boat.hull / 2, boat.deck, boat.hull, u);
      for (const [cx, cy] of boat.cargo) rect(boat.origin + cx * boat.block, boat.deck - (cy + 1) * boat.block, boat.block - 1, boat.block - 1);
      ctx.globalAlpha = power * 0.45;
      for (let row = 0; row < 4; row++) rect(boat.center - boat.hull / 2 + row * u, boat.deck + u * (3 + row * 2), boat.hull - row * u * 2, u);
    }
    glows = glows.filter((g) => g.age < GLOW);

    for (const piece of pieces) {
      if (piece.state === "bursting") {
        ctx.fillStyle = SPARKS[0];
        ctx.globalAlpha = 0.9;
        for (const [cx, cy] of piece.cells) rect(piece.x + cx * piece.size, piece.y + cy * piece.size, piece.size - 1, piece.size - 1);
        continue;
      }
      ctx.fillStyle = piece.state === "matched" && piece.time > HOLD / 2 ? SPARKS[0] : piece.color;
      const water = piece.state === "sinking" ? waterAt(frame, piece.aim, piece.x) : Infinity;
      const left = piece.state === "sinking" ? Math.max(0, 1 - piece.time / piece.sinkFor) : 1;
      for (const [cx, cy] of piece.cells) {
        const x = piece.x + cx * piece.size;
        const y = piece.y + cy * piece.size;
        const dry = Math.max(0, Math.min(piece.size - 1, water - y));
        ctx.globalAlpha = left;
        if (dry > 0) rect(x, y, piece.size - 1, dry);
        // Under the surface: dimmer, and wavering with the water.
        ctx.globalAlpha = left * left * 0.4;
        if (dry < piece.size - 1) rect(x + Math.round(Math.sin(seconds * 3 + (y + dry) * 0.3) * 2), y + dry, piece.size - 1, piece.size - 1 - dry);
      }
    }

    ctx.fillStyle = FOAM;
    for (const ripple of ripples) {
      ripple.age += dt;
      if (ripple.age < 0) continue;
      const reach = ripple.width / 2 + Math.round((ripple.age * 22) / u) * u;
      ctx.globalAlpha = Math.max(0, 1 - ripple.age / 1.1) * 0.75;
      rect(ripple.x - reach - u * 2, ripple.y, u * 2, 2);
      rect(ripple.x + reach, ripple.y, u * 2, 2);
    }
    ripples = ripples.filter((r) => r.age < 1.1);

    particles = particles.slice(-MAX_PARTICLES);
    for (const p of particles) {
      p.age += dt;
      p.vy += 34 * dt;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      ctx.globalAlpha = Math.max(0, 1 - p.age / p.life);
      ctx.fillStyle = p.color;
      rect(Math.round(p.x / 2) * 2, Math.round(p.y / 2) * 2, p.size, p.size);
    }
    particles = particles.filter((p) => p.age < p.life);
    ctx.globalAlpha = 1;
  };
}
