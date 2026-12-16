/**
 * A game of Tetris nobody is playing, around a solid obstacle. Pieces fall, land, clear runs of
 * cells and settle into the holes. Pure state on a grid, in cell units: no DOM, no drawing.
 *
 * The obstacle is the chart. Its roof is a surface to stack on, the gutters beside it run down to a
 * floor level with its lower edge, and no cell ever goes deeper into it than one cell of padding.
 */
export type Layout = {
  cols: number;
  /** The floor, a few rows below the chart so a thin rim can also form underneath it. */
  rows: number;
  /** The chart's columns are [left, right), its roof is at row `top` and its lower edge at row `bottom`. */
  left: number;
  right: number;
  top: number;
  bottom: number;
  /** How many layers may pile on the roof before that spot breaks up. */
  layers: number;
  maxCells: number;
  maxFalling: number;
};

type Cell = readonly [number, number];

const BASES: Record<string, Cell[]> = {
  I: [[0, 0], [1, 0], [2, 0], [3, 0]],
  O: [[0, 0], [1, 0], [0, 1], [1, 1]],
  T: [[0, 0], [1, 0], [2, 0], [1, 1]],
  S: [[1, 0], [2, 0], [0, 1], [1, 1]],
  Z: [[0, 0], [1, 0], [1, 1], [2, 1]],
  J: [[0, 0], [0, 1], [1, 1], [2, 1]],
  L: [[2, 0], [0, 1], [1, 1], [2, 1]],
};

/** A quarter turn clockwise, pushed back to the origin. */
function turn(cells: Cell[]): Cell[] {
  const turned = cells.map(([x, y]) => [-y, x] as const);
  const left = Math.min(...turned.map(([x]) => x));
  const top = Math.min(...turned.map(([, y]) => y));
  return turned.map(([x, y]) => [x - left, y - top] as const);
}

/** Every tetromino in its four rotations, in the order I, O, T, S, Z, J, L. */
export const SHAPES: Cell[][][] = Object.values(BASES).map((base) => {
  const turns = [base];
  while (turns.length < 4) turns.push(turn(turns[turns.length - 1]));
  return turns;
});

export type Falling = {
  id: number;
  shape: number;
  turns: number;
  x: number;
  y: number;
  /** How far it is on the way to the next row, 0 to 1. */
  step: number;
  speed: number;
  tone: number;
  /** Rows at which it turns, or slides one column, on the way down. */
  turnAt: number;
  slideAt: number;
  slide: number;
  /** Columns it may still skid along the floor after landing, towards `skidDir`. */
  skid: number;
  skidDir: number;
};

export type Burst = { x: number; y: number; tone: number };

const RUN = 7;
const CLEAR_S = 0.34;
const SETTLE_S = 0.09;

export function createField(layout: Layout, random: () => number) {
  const { cols, rows, left, right, top, bottom, layers } = layout;
  const owner = new Int32Array(cols * rows);
  const tones = new Map<number, number>();
  const falling: Falling[] = [];
  let clearing: { index: number; tone: number }[] = [];
  let clearClock = 0;
  let settleClock = 0;
  let unsettled = false;
  let wait = 0;
  let stalled = 0;
  /** Pieces that landed in the current tick; they are never burst in that same frame. */
  const landedThisTick = new Set<number>();
  let focus = 0;
  let focusClock = 0;
  let nextId = 1;
  const stats = { landed: 0, clears: 0, settles: 0 };

  const between = (from: number, to: number) => from + random() * (to - from);
  const below = (n: number) => Math.floor(random() * n);

  // The protected region has a ragged edge on every side, so nothing reads as a straight line.
  // Roof and floor: in some stretches pieces bite one row in, in others they stay clear of it.
  // Sides: a run of rows may sit further out. Never further in than one cell of padding.
  const runsOf = (length: number, pick: () => number, min: number, spread: number) => {
    const out: number[] = [];
    while (out.length < length) out.push(...Array<number>(min + below(spread)).fill(pick()));
    return out;
  };
  const sink = runsOf(cols, () => [-2, -1, -1, 0, 0, 1][below(6)], 2, 5);
  const lap = runsOf(cols, () => (random() < 0.7 ? 0 : 1), 3, 6);
  // The side raggedness may not close its gutter: at least three columns stay open beside the
  // chart (or the whole gutter, where the page leaves less), so pieces can always get down
  // alongside it and in underneath. Uncapped, the protrusion sealed narrow gutters outright.
  const capL = Math.max(0, left + 1 - 3);
  const capR = Math.max(0, cols - right + 1 - 3);
  const inL = runsOf(rows, () => -Math.min(capL, [0, 0, 1, 2, 3][below(5)]), 3, 6);
  const inR = runsOf(rows, () => -Math.min(capR, [0, 0, 1, 2, 3, 4][below(6)]), 3, 6);

  const chart = (x: number, y: number) =>
    x >= 0 && x < cols && y >= 0 && y < rows && x >= left + 1 + inL[y] && x < right - 1 - inR[y] && y >= top + sink[x] && y < bottom - 1 + lap[x];
  const solid = (x: number, y: number) => x < 0 || x >= cols || y >= rows || chart(x, y);
  const taken = (x: number, y: number) => y >= 0 && owner[y * cols + x] !== 0;

  const cellsOf = (p: { shape: number; turns: number; x: number; y: number }) =>
    SHAPES[p.shape][p.turns % 4].map(([x, y]) => [p.x + x, p.y + y] as const);

  /** Free of walls and of everything that has landed. */
  const fits = (shape: number, turns: number, px: number, py: number) =>
    SHAPES[shape][turns % 4].every(([x, y]) => !solid(px + x, py + y) && !taken(px + x, py + y));

  const clear = (shape: number, turns: number, px: number, py: number, self: number) => {
    const cells = cellsOf({ shape, turns, x: px, y: py });
    return falling.every((other) => other.id === self || cellsOf(other).every(([ox, oy]) => cells.every(([x, y]) => x !== ox || y !== oy)));
  };

  const count = () => owner.reduce((n, id) => n + (id ? 1 : 0), 0);

  /** Marks cells to burst. They stay in place, fading, until the clock runs out. */
  const burst = (indices: number[]) => {
    const bursts: Burst[] = [];
    for (const index of indices) {
      if (!owner[index] || clearing.some((c) => c.index === index)) continue;
      const tone = tones.get(owner[index]) ?? 0;
      clearing.push({ index, tone });
      bursts.push({ x: index % cols, y: Math.floor(index / cols), tone });
    }
    if (bursts.length) {
      stats.clears++;
      clearClock = CLEAR_S;
    }
    return bursts;
  };

  /**
   * Unbroken horizontal runs long enough to count. A segment at least RUN wide clears on a run
   * of RUN. A narrower segment — a gutter the ragged edge has pinched to two or three columns,
   * say — clears only when the run fills the width actually open in that row (asking for the
   * gutter's nominal width made those rows impossible to clear) and the pile around it is real:
   * at least three rows' worth of cells in the segment's columns nearby. Full alone is not
   * enough, because one piece can fill a two- or three-wide row by itself, and it used to burst
   * in the very frame it landed, before it ever read as part of the margin. A run made only of
   * the pieces that just landed (`fresh`) never clears in that frame either — a second landing
   * in the same tick must not take the first piece with it — it stays, and a later landing or
   * settle clears it once the occupancy around it is there.
   */
  const runs = (fresh: ReadonlySet<number> = new Set()) => {
    const found: number[] = [];
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < cols; x++) {
        if (!owner[y * cols + x]) continue;
        let end = x;
        while (end < cols && owner[y * cols + end]) end++;
        let lo = x;
        while (lo > 0 && !chart(lo - 1, y)) lo--;
        let hi = end;
        while (hi < cols && !chart(hi, y)) hi++;
        const width = hi - lo;
        let clears = end - x >= RUN;
        if (!clears && width < RUN && x === lo && end === hi) {
          let nearby = 0;
          for (let cy = Math.max(0, y - 4); cy <= Math.min(rows - 1, y + 4); cy++)
            for (let cx = lo; cx < hi; cx++) if (owner[cy * cols + cx]) nearby++;
          const solitary = fresh.size > 0 && [...Array(width).keys()].every((i) => fresh.has(owner[y * cols + lo + i]));
          clears = !solitary && nearby >= 3 * width;
        }
        if (clears) for (let i = x; i < end; i++) found.push(y * cols + i);
        x = end;
      }
    }
    return found;
  };

  /**
   * A pile that has grown too tall, or a field too full, breaks up around one spot. `force`
   * breaks up regardless of the cell count: the roof can fill to the spawn ceiling before the
   * count reaches maxCells, and then nothing can land to trigger this — the field froze for good.
   */
  const overgrowth = (force = false, fresh: ReadonlySet<number> = new Set()) => {
    let spot = owner.findIndex((id, index) => id !== 0 && Math.floor(index / cols) < top - layers);
    if (spot < 0) {
      if (!force && count() <= layout.maxCells) return [];
      const occupied = [...owner.keys()].filter((index) => owner[index]);
      if (!occupied.length) return [];
      spot = occupied[below(occupied.length)];
    }
    const sx = spot % cols;
    const sy = Math.floor(spot / cols);
    // Pieces that landed this frame are spared: the pile around them breaks, and they settle
    // into the gap instead of vanishing in the frame they landed.
    return [...owner.keys()].filter(
      (index) => !fresh.has(owner[index]) && Math.abs((index % cols) - sx) <= 3 && Math.abs(Math.floor(index / cols) - sy) <= 2,
    );
  };

  /** Moves every unsupported fragment down one row. A fragment is what is left of one piece, still joined. */
  const settle = () => {
    const seen = new Set<number>();
    let moved = false;
    for (let start = owner.length - 1; start >= 0; start--) {
      const id = owner[start];
      if (!id || seen.has(start)) continue;
      const fragment = [start];
      seen.add(start);
      for (let i = 0; i < fragment.length; i++) {
        const at = fragment[i];
        const x = at % cols;
        for (const next of [x > 0 ? at - 1 : -1, x < cols - 1 ? at + 1 : -1, at - cols, at + cols]) {
          if (next >= 0 && next < owner.length && owner[next] === id && !seen.has(next)) {
            seen.add(next);
            fragment.push(next);
          }
        }
      }
      const members = new Set(fragment);
      const free = fragment.every((at) => {
        const x = at % cols;
        const y = Math.floor(at / cols) + 1;
        return !solid(x, y) && (!owner[at + cols] || members.has(at + cols)) && !falling.some((p) => cellsOf(p).some(([px, py]) => px === x && py === y));
      });
      if (!free) continue;
      for (const at of fragment) owner[at] = 0;
      for (const at of fragment) {
        owner[at + cols] = id;
        seen.add(at + cols);
      }
      moved = true;
    }
    return moved;
  };

  /** Where a piece dropped from here would come to rest, and how good that is. */
  const judge = (shape: number, turns: number, x: number) => {
    let y = -3;
    if (!fits(shape, turns, x, y)) return null;
    while (fits(shape, turns, x, y + 1)) y++;
    const cells = cellsOf({ shape, turns, x, y });
    const high = Math.min(...cells.map(([, cy]) => cy));
    if (high < Math.max(0, top - layers)) return null;
    let score = 0;
    for (const [cx, cy] of cells) {
      for (const way of [-1, 1]) for (let i = cx + way; i >= 0 && i < cols && taken(i, cy); i += way) score += 0.4;
      // A hole left underneath.
      if (!solid(cx, cy + 1) && !taken(cx, cy + 1) && !cells.some(([ox, oy]) => ox === cx && oy === cy + 1)) score -= 1.5;
    }
    return score;
  };

  const spawn = () => {
    const tries: { shape: number; turns: number; x: number; score: number }[] = [];
    for (let i = 0; i < 24 && tries.length < 6; i++) {
      const shape = below(SHAPES.length);
      const turns = below(4);
      // Most pieces crowd the current hot spot, which wanders, so one side grows while another empties.
      const x = random() < 0.85 ? Math.round(focus + between(-5, 5)) : below(cols);
      const score = judge(shape, turns, x);
      if (score !== null && clear(shape, turns, x, -3, 0)) tries.push({ shape, turns, x, score });
    }
    if (!tries.length) return false;
    // Not every move is a good one.
    const choice = random() < 0.3 ? tries[0] : tries.reduce((a, b) => (b.score > a.score ? b : a));
    const turns = random() < 0.45 ? 1 : 0;
    const slide = random() < 0.35 ? (random() < 0.5 ? -1 : 1) : 0;
    // The pose it appears in differs from the one judged above, so it must be free of the others too.
    const start = (choice.turns + 4 - turns) % 4;
    if (!fits(choice.shape, start, choice.x - slide, -3) || !clear(choice.shape, start, choice.x - slide, -3, 0)) return false;
    falling.push({
      id: nextId++,
      shape: choice.shape,
      turns: start,
      x: choice.x - slide,
      y: -3,
      step: 0,
      speed: between(5, 10),
      // The tone is the piece's own shape, so each of the seven keeps its classic color.
      tone: choice.shape,
      turnAt: turns ? below(Math.max(1, top - 2)) : Infinity,
      slideAt: slide ? below(Math.max(1, top - 1)) : Infinity,
      slide,
      skid: random() < 0.4 ? 2 + below(7) : 0,
      skidDir: random() < 0.5 ? -1 : 1,
    });
    return true;
  };

  const land = (piece: Falling) => {
    falling.splice(falling.indexOf(piece), 1);
    const cells = cellsOf(piece);
    // No room on screen: it just goes.
    if (cells.some(([, y]) => y < 0)) return [];
    for (const [x, y] of cells) owner[y * cols + x] = piece.id;
    tones.set(piece.id, piece.tone);
    stats.landed++;
    landedThisTick.add(piece.id);
    const full = runs(landedThisTick);
    return burst(full.length ? full : overgrowth(false, landedThisTick));
  };

  const drop = (piece: Falling, dt: number) => {
    piece.step += piece.speed * dt;
    while (piece.step >= 1) {
      if (piece.y >= piece.turnAt && fits(piece.shape, piece.turns + 1, piece.x, piece.y) && clear(piece.shape, piece.turns + 1, piece.x, piece.y, piece.id)) {
        piece.turns = (piece.turns + 1) % 4;
        piece.turnAt = Infinity;
      }
      if (piece.y >= piece.slideAt && fits(piece.shape, piece.turns, piece.x + piece.slide, piece.y) && clear(piece.shape, piece.turns, piece.x + piece.slide, piece.y, piece.id)) {
        piece.x += piece.slide;
        piece.slideAt = Infinity;
      }
      // Nothing lands on cells that are about to vanish, or on a piece still in the air: it waits.
      if (!fits(piece.shape, piece.turns, piece.x, piece.y + 1)) {
        if (clearing.length) break;
        // Resting on the floor beside the chart, it can still skid in underneath it.
        if (piece.skid > 0 && cellsOf(piece).some(([, y]) => y >= bottom - 1)) {
          piece.skid--;
          if (fits(piece.shape, piece.turns, piece.x + piece.skidDir, piece.y) && clear(piece.shape, piece.turns, piece.x + piece.skidDir, piece.y, piece.id)) {
            piece.x += piece.skidDir;
            piece.step -= 0.6;
            continue;
          }
        }
        return land(piece);
      }
      if (!clear(piece.shape, piece.turns, piece.x, piece.y + 1, piece.id)) break;
      piece.y++;
      piece.step--;
    }
    piece.step = Math.min(piece.step, 1);
    return [];
  };

  /** Advances the game. Returns the cells that started to burst. */
  const tick = (dt: number): Burst[] => {
    landedThisTick.clear();
    const bursts: Burst[] = [];
    focusClock -= dt;
    if (focusClock <= 0) {
      // Right gutter, roof or left gutter, never evenly.
      const zone = random();
      focus = zone < 0.3 ? between(right - 2, cols - 1) : zone < 0.5 ? between(left, right) : zone < 0.75 ? between(0, left) : random() < 0.5 ? between(0, left + 2) : between(right - 3, cols - 1);
      focusClock = between(5, 11);
    }
    wait -= dt;
    if (wait <= 0) {
      if (falling.length < layout.maxFalling + (count() < 70 ? 2 : 0)) {
        // Nothing falling, clearing or settling and still no piece can spawn: the pile has
        // sealed the field below maxCells, so no landing will ever trigger overgrowth.
        // Break a patch up anyway; each breakup shrinks the pile until a spawn fits again.
        if (!spawn() && !falling.length && !clearing.length && !unsettled) {
          if (++stalled >= 3) {
            bursts.push(...burst(overgrowth(true)));
            stalled = 0;
          }
        } else stalled = 0;
      }
      // Pieces come faster while there is little on screen, so the margin builds up in view.
      wait = between(0.4, 1.3) * (count() < 70 ? 0.5 : 1);
    }
    if (clearing.length) {
      clearClock -= dt;
      if (clearClock <= 0) {
        for (const { index } of clearing) owner[index] = 0;
        clearing = [];
        unsettled = true;
        settleClock = SETTLE_S;
      }
    } else if (unsettled) {
      settleClock -= dt;
      if (settleClock <= 0) {
        settleClock = SETTLE_S;
        if (settle()) stats.settles++;
        else {
          unsettled = false;
          bursts.push(...burst(runs()));
        }
      }
    }
    for (const piece of [...falling]) bursts.push(...drop(piece, dt));
    return bursts;
  };

  /**
   * Carries a previous field's pile into this layout, reshaped around the chart, so a
   * resize reshapes the margin instead of wiping it and rebuilding from nothing. Cells that
   * land inside the new chart or off the field are dropped, cells already bursting are left
   * behind, and falling pieces come along only where they still fit. Returns how many landed
   * cells were carried; the pile then settles into whatever support the new layout gives it.
   */
  const adopt = (previous: {
    layout: Layout;
    owner: Int32Array;
    falling: Falling[];
    stats: typeof stats;
    fade: (index: number) => number;
    toneOf: (id: number) => number;
  }) => {
    // Each part of the pile keeps its place relative to the chart: the roof pile moves with
    // the roof, the gutter piles with the floor and the far edge, so a resize across a
    // breakpoint reshapes the margin instead of dropping its lower half. Same layout is itself.
    const mapX = (x: number) => x + (x >= previous.layout.right - 1 ? cols - previous.layout.cols : left - previous.layout.left);
    const mapY = (y: number) => y + (y < previous.layout.top ? top - previous.layout.top : bottom - previous.layout.bottom);
    let carried = 0;
    previous.owner.forEach((id, index) => {
      if (!id || previous.fade(index) < 1) return;
      const x = mapX(index % previous.layout.cols);
      const y = mapY(Math.floor(index / previous.layout.cols));
      if (x < 0 || x >= cols || y < 0 || y >= rows || chart(x, y) || owner[y * cols + x]) return;
      owner[y * cols + x] = id;
      tones.set(id, previous.toneOf(id));
      carried++;
    });
    for (const piece of previous.falling) {
      const moved = { ...piece, x: mapX(piece.x), y: mapY(piece.y) };
      if (fits(moved.shape, moved.turns, moved.x, moved.y) && clear(moved.shape, moved.turns, moved.x, moved.y, moved.id)) falling.push(moved);
    }
    nextId = Math.max(nextId, ...tones.keys(), ...falling.map((piece) => piece.id)) + 1;
    Object.assign(stats, previous.stats);
    if (carried) {
      unsettled = true;
      settleClock = SETTLE_S;
    }
    return carried;
  };

  return {
    layout,
    tick,
    stats,
    owner,
    falling,
    cellsOf,
    chart,
    adopt,
    toneOf: (id: number) => tones.get(id) ?? 0,
    /** 1 while a cell is whole, falling to 0 as it bursts; 1 for every cell that is not bursting. */
    fade: (index: number) => (clearing.some((c) => c.index === index) ? Math.max(0, clearClock / CLEAR_S) : 1),
    /** A falling piece is drawn between rows only when it really can move on. */
    gliding: (piece: Falling) => fits(piece.shape, piece.turns, piece.x, piece.y + 1) && clear(piece.shape, piece.turns, piece.x, piece.y + 1, piece.id),
  };
}

/** Small seeded generator (mulberry32), so the first and the static compositions are repeatable. */
export function seeded(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
