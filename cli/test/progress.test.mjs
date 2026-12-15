/** The progress engine: which renderer is chosen, that the bar never runs ahead of the job, and
 *  what reaches stdout and stderr when the built CLI runs against a simulated API. */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { CLI, mockApi, sandbox } from "../scripts/demo-progress.mjs";
import { fraction, newState, onJob } from "../dist/progress/model.js";
import { createProgress } from "../dist/progress/engine.js";
import { barGlyphs, compactLine, plainRenderer } from "../dist/progress/renderers.js";
import { selectMode } from "../dist/progress/select.js";
import { BAR_ROWS, draw, earned, newBoard, pieces, settled, SKY_ROWS, step } from "../dist/progress/tetris.js";

test("auto picks the drawing only for a person at a capable terminal", () => {
  const base = { requested: "auto", json: false, platform: "linux", env: { TERM: "xterm-256color", LANG: "C.UTF-8" },
    terminal: { isTTY: true, columns: 100, rows: 30, colorDepth: 24 } };
  const pick = ({ env, terminal, ...rest }) => selectMode({ ...base, ...rest, env: { ...base.env, ...env }, terminal: { ...base.terminal, ...terminal } });
  assert.equal(pick({}), "full");
  assert.equal(pick({ json: true }), "json");
  assert.equal(pick({ terminal: { isTTY: false } }), "plain");
  for (const env of [{ CI: "true" }, { TERM: "dumb" }, { TERM: "linux" }, { LANG: "C" }, { CLAUDECODE: "1" }, { CODEX_SANDBOX: "x" }, { CODEX_THREAD_ID: "x" }, { ANTIGRAVITY_AGENT: "1" }, { AI_AGENT: "x" },
    { OPENCODE: "1" }, { GEMINI_CLI: "1" }, { CURSOR_AGENT: "1" }, { COPILOT_CLI: "1" }])
    assert.equal(pick({ env }), "plain", JSON.stringify(env));
  assert.equal(pick({ terminal: { columns: 20 } }), "plain");
  for (const terminal of [{ columns: 32 }, { rows: 10 }, { colorDepth: 1 }]) assert.equal(pick({ terminal }), "compact");
  assert.equal(pick({ env: { NO_COLOR: "" } }), "compact");
  assert.equal(pick({ platform: "win32", env: { LANG: "", WT_SESSION: "1" } }), "full");
  assert.equal(pick({ platform: "win32", env: { LANG: "", TERM: undefined } }), "plain");
  assert.equal(pick({ requested: "full", env: { CLAUDECODE: "1" } }), "full", "an explicit choice wins");
  assert.equal(pick({ requested: "full", terminal: { isTTY: false } }), "plain", "no cursor movement into a pipe");
  assert.equal(pick({ requested: "none", json: true }), "none");
});

test("the tiling is made of real tetrominoes that fill the bar exactly, supported from below", () => {
  const shapes = { I: 1, O: 1, T: 1, S: 1, Z: 1, J: 1, L: 1 };
  const normal = (cells) => {
    const r = Math.min(...cells.map((c) => c[0])), x = Math.min(...cells.map((c) => c[1]));
    return cells.map(([a, b]) => `${a - r},${b - x}`).sort().join(" ");
  };
  const turns = (rows) => {
    let cells = rows.flatMap((line, r) => [...line].flatMap((v, x) => v === "#" ? [[r, x]] : []));
    return Array.from({ length: 4 }, () => normal(cells = cells.map(([r, x]) => [x, -r])));
  };
  const TETROMINOES = { I: ["####"], O: ["##", "##"], T: ["###", ".#."], S: [".##", "##."], Z: ["##.", ".##"], J: ["#..", "###"], L: ["..#", "###"] };
  for (const segments of [1, 2]) {
    const all = pieces(segments);
    const filled = new Set();
    for (const { type, cells } of all) {
      assert.equal(cells.length, 4);
      assert.ok(turns(TETROMINOES[type]).includes(normal(cells)), `${type} has the wrong shape`);
      for (const [row, column] of cells) {
        assert.ok(row >= 0 && row < BAR_ROWS && column >= 0 && column < segments * 12, "outside the bar");
        assert.ok(!filled.has(`${row},${column}`));
        filled.add(`${row},${column}`);
      }
    }
    assert.equal(filled.size, segments * 12 * BAR_ROWS);
    assert.deepEqual(new Set(all.map((p) => p.type)), new Set(Object.keys(shapes)));
  }
});

/** Blocks drawn in the bar's three lines: a half block is half of a column's cell. */
const barBlocks = (lines) => [...lines.slice(SKY_ROWS).join("")].reduce((n, c) => n + (c === "█" ? 1 : c === "▀" || c === "▄" ? 0.5 : 0), 0) / 2;

test("the bar never holds more than the progress paid for, and is full at 100%", () => {
  for (const segments of [1, 2]) {
    const all = pieces(segments), cells = segments * 12 * BAR_ROWS;
    for (const value of [null, 0, 0.02, 0.3, 0.6, 0.99, 1]) {
      let board = newBoard();
      for (let frame = 0; frame < 400; frame++) {
        board = step(board, all, value);
        const picture = draw(board, segments, 0, value);
        assert.ok(picture.every((line) => [...line].length === segments * 24));
        assert.ok(barBlocks(picture) <= (value ?? 0) * cells, `bar ran ahead at ${value}, frame ${frame}`);
      }
      assert.equal(board.landed, earned(value ?? 0, all.length));
    }
    assert.equal(barBlocks(draw(settled(all, 1), segments, 0, 1)), cells);
  }
});

const job = (progress, state = "processing") => ({ id: "job_1", state, config: {}, progress });
const frames = (processed, failed = 0, stage = "labeling", total = 50) =>
  ({ stage, frames_total: total, frames_processed: processed, frames_labeled: processed - failed, frames_failed: failed });

test("plain lines: ASCII, one per tenth and one a minute when nothing moves", () => {
  let text = "", time = 0;
  const renderer = plainRenderer({ write: (s) => { text += s; } }, () => time);
  const state = newState(["upload", "label", "export"]);
  const see = (snapshot) => { onJob(state, snapshot); renderer.update(state); };
  see(job(undefined, "queued"));
  for (let done = 0; done <= 50; done++) see(job(frames(done, done > 40 ? 1 : 0)));
  assert.match(text, /^\[spyglass\] Files uploaded\n\[spyglass\] Queued, waiting for a GPU\n\[spyglass\] \[----------\] 0\/50 \(0%\)\n/);
  assert.equal(text.match(/\] \[/g).length, 11);
  assert.match(text, /\[##########\] 50\/50 \(100%\), 1 failed/);
  assert.match(text, /^[\x20-\x7e\n]+$/);
  const before = text;
  time += 59_000; see(job(frames(50, 1)));
  assert.equal(text, before);
  time += 2_000; see(job(frames(50, 1)));
  assert.equal(text.slice(before.length), "[spyglass] [##########] 50/50 (100%), 1 failed\n");
});

test("the compact line fits any width, with no percentage while the total is unknown", () => {
  const state = newState(["label"]);
  onJob(state, job(undefined, "queued"));
  assert.doesNotMatch(compactLine(state, 80, 0, 0), /%/);
  onJob(state, job(frames(30)));
  assert.equal(compactLine(state, 80, 0, 0), "Labeling frames  ▰▰▰▰▰▰▰▰▰▰▰▰▱▱▱▱▱▱▱▱  30/50 · 60%");
  for (let columns = 10; columns < 90; columns++) assert.ok([...compactLine(state, columns, 0, 0)].length < columns, `${columns}`);
});

test("completed without frame counts still fills the bar; a failure keeps it where it stopped", () => {
  const old = newState(["label"]);
  onJob(old, { id: "job_1", state: "completed", report: { images: 7 } });
  assert.deepEqual([fraction(old), old.total, old.steps[0].text], [1, null, "Labeled frames"]);
  const failed = newState(["label"]);
  onJob(failed, job(frames(30)));
  onJob(failed, job(frames(30), "failed"));
  assert.deepEqual([failed.processed, failed.total, failed.steps[0].status], [30, 50, "failed"]);
});

test("discovery wrapping up does not start the dataset export", () => {
  const state = newState(["upload", "discover", "label", "export"]);
  onJob(state, { id: "job_1", state: "processing", config: { kind: "discover" }, progress: frames(20, 0, "exporting", 20) });
  assert.deepEqual(state.steps.map((s) => s.status), ["done", "done", "pending", "pending"]);
});

test("a resumed auto run does not leave discovery pending", () => {
  const state = newState(["upload", "discover", "label", "export"]);
  onJob(state, job(frames(10)));
  assert.equal(state.steps.find((s) => s.id === "discover").status, "done");
});

test("an unknown SPYGLASS_PROGRESS falls back to auto", async () => {
  const { code, stderr } = await run([], { env: { SPYGLASS_PROGRESS: "fancy" } });
  assert.equal(code, 0, stderr);
  assert.match(stderr, /job_reserved/);
});

test("the classic Windows console gets bar glyphs its fonts have", () => {
  assert.deepEqual(barGlyphs({}, "win32"), ["■", "□"]);
  assert.deepEqual(barGlyphs({ WT_SESSION: "1" }, "win32"), ["▰", "▱"]);
  assert.deepEqual(barGlyphs({}, "linux"), ["▰", "▱"]);
  assert.deepEqual(barGlyphs({ WSL_DISTRO_NAME: "Ubuntu" }, "linux"), ["■", "□"], "WSL draws in the same console");
});

/** The built CLI against the simulated API, paced at test speed: polling is 50ms instead of the
 *  two-second production interval, so a whole job finishes in a couple of seconds. */
const TEST_ENV = { SPYGLASS_POLL_SECONDS: "0.05" };

/** Runs the built CLI against the simulated API with stdout and stderr piped. */
async function run(flags, { scenario = "success", speed = 6, env = {} } = {}) {
  const { server, url } = await mockApi({ scenario, speed, blipAt: 2 });
  const { home, remove } = await sandbox();
  try {
    return await new Promise((resolve) => {
      const child = spawn(process.execPath, [CLI, "--api", url, "annotate", home, "--objects", "hand", "--max-cost", "1", "--output", join(home, "out"), ...flags],
        { env: { HOME: home, XDG_CONFIG_HOME: home, SPYGLASS_TOKEN: "t", ...TEST_ENV, ...env } });
      let stdout = "", stderr = "";
      child.stdout.on("data", (c) => (stdout += c));
      child.stderr.on("data", (c) => (stderr += c));
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    });
  } finally {
    server.closeAllConnections();
    server.close();
    await remove();
  }
}

test("piped: JSON Lines on stderr with job.progress, one JSON result on stdout", async () => {
  const { code, stdout, stderr } = await run([]); // fast pacing: many polls over a couple of seconds
  assert.equal(code, 0, stdout + stderr);
  assert.equal(JSON.parse(stdout).state, "completed");
  assert.doesNotMatch(stdout + stderr, /\x1b|[▀▄█▰▱]/);
  const events = stderr.trim().split("\n").map(JSON.parse);
  const progress = events.filter((e) => e.event === "job.progress");
  assert.ok(progress.length > 3);
  assert.equal(progress.at(-1).progress, 1);
  assert.equal(progress.at(-1).frames_failed, 1);
  assert.deepEqual(Object.keys(progress[0]), ["event", "job_id", "status", "stage", "frames_processed", "frames_total", "frames_labeled", "frames_failed", "progress", "elapsed_seconds"]);
  // Which stages a poll catches depends on timing; the ratio must hold for every one of them.
  for (const e of progress) assert.equal(e.progress, e.frames_total ? Math.round(e.frames_processed / e.frames_total * 1000) / 1000 : null);
  assert.ok(events.some((e) => e.event === "job_state" && e.state === "queued"), "the old events are still there");
});

test("piped with --no-json: plain lines; --progress none: silence on stderr", async () => {
  const plain = await run(["--no-json"]);
  assert.equal(plain.code, 0, plain.stderr);
  assert.match(plain.stderr, /\[spyglass\] Uploaded 3 files\n/);
  assert.match(plain.stderr, /\[spyglass\] \[##########\] 50\/50 \(100%\), 1 failed\n/);
  assert.match(plain.stderr, /\[spyglass\] Dataset ready\n/);
  assert.doesNotMatch(plain.stderr, /\x1b/);
  const none = await run(["--progress", "none"]);
  assert.equal(none.code, 0);
  assert.equal(none.stderr, "");
  assert.equal(JSON.parse(none.stdout).state, "completed");
});

test("a failed job exits 1 and stops at the real count", async () => {
  const { code, stdout, stderr } = await run(["--no-json"], { scenario: "fail" });
  assert.equal(code, 1, stdout + stderr);
  assert.match(stderr, /30\/50 \(60%\)/);
  assert.match(stderr, /\[spyglass\] Job failed/);
  assert.doesNotMatch(stderr, /100%|Dataset ready/);
});

test("server errors while waiting are retried on the same job", async () => {
  const { code, stdout, stderr } = await run([], { scenario: "blip" });
  assert.equal(code, 0, stdout + stderr);
  assert.match(stderr, /job\.reconnecting/);
  assert.equal(stderr.match(/job_reserved/g).length, 1);
});

test("against an API without frame counts: states only, no percentage until done", async () => {
  const json = await run([], { scenario: "old" });
  assert.equal(json.code, 0, json.stderr);
  assert.doesNotMatch(json.stderr, /job\.progress/);
  const plain = await run(["--no-json"], { scenario: "old" });
  assert.equal(plain.code, 0, plain.stderr);
  assert.match(plain.stderr, /Queued, waiting for a GPU\n\[spyglass\] Processing\n\[spyglass\] Labeled frames\n/);
  assert.doesNotMatch(plain.stderr, /%|\d+\/\d+ frames/);
});

test("silent mode still shows the interrupt notice, as text or JSON", () => {
  // --progress none silences progress, but the interrupted notice carries an
  // action and a cost (the job was NOT cancelled and keeps running), so it
  // must survive the silence in both human and machine output.
  const lines = ["Stopped waiting. Job job_1 was not cancelled.",
    "Run the same command again to resume it, or check it: spyglass status job_1"];
  let human = "";
  createProgress("none", { write: (s) => { human += s; } }, {}, false)
    .event("interrupted", { job: "job_1", cancelled: false }, lines);
  assert.match(human, /Stopped waiting\. Job job_1 was not cancelled\./);
  assert.match(human, /spyglass status job_1/);
  let machine = "";
  createProgress("none", { write: (s) => { machine += s; } }, {}, true)
    .event("interrupted", { job: "job_1", cancelled: false }, lines);
  assert.deepEqual(JSON.parse(machine), { event: "interrupted", job: "job_1", cancelled: false });
  // Ordinary progress stays silent in none mode.
  let quiet = "";
  createProgress("none", { write: (s) => { quiet += s; } }, {}, false)
    .event("job_state", { job: "job_1", state: "queued" }, ["job_1: queued"]);
  assert.equal(quiet, "");
});

test("Ctrl+C while waiting detaches: it says so and cancels nothing", { skip: process.platform === "win32" }, async () => {
  const { server, requests, url } = await mockApi();
  const { home, remove } = await sandbox();
  try {
    const child = spawn(process.execPath, [CLI, "--api", url, "annotate", home, "--objects", "hand", "--max-cost", "1", "--output", join(home, "out")],
      { env: { HOME: home, XDG_CONFIG_HOME: home, SPYGLASS_TOKEN: "t", ...TEST_ENV } });
    let stderr = "", sent = false;
    child.stderr.on("data", (c) => {
      stderr += c;
      if (!sent && stderr.includes('"queued"')) sent = child.kill("SIGINT");
    });
    const signal = await new Promise((resolve) => child.on("close", (_, name) => resolve(name)));
    assert.equal(signal, "SIGINT");
    assert.deepEqual(JSON.parse(stderr.trim().split("\n").at(-1)), { event: "interrupted", job: "job_1", cancelled: false });
    assert.ok(!requests.some((r) => r.includes("/cancel")), requests.join());
  } finally {
    server.closeAllConnections();
    server.close();
    await remove();
  }
});

test("an absurd SPYGLASS_POLL_SECONDS is clamped, not a 1 ms busy poll", { skip: process.platform === "win32" }, async () => {
  const { server, requests, url } = await mockApi();
  const { home, remove } = await sandbox();
  let child;
  try {
    child = spawn(process.execPath, [CLI, "--api", url, "annotate", home, "--objects", "hand", "--max-cost", "1", "--output", join(home, "out")],
      { env: { HOME: home, XDG_CONFIG_HOME: home, SPYGLASS_TOKEN: "t", SPYGLASS_POLL_SECONDS: "1000000000000" } });
    let stderr = "", exited = false;
    child.stderr.on("data", (c) => { stderr += c; });
    child.on("close", () => { exited = true; });
    const polls = () => requests.filter((r) => r === "GET /v1/jobs/job_1").length;
    // Synchronise on the first poll actually reaching the API, not on a guess
    // at how long the CLI takes to get there.
    const deadline = Date.now() + 10_000;
    while (polls() === 0) {
      assert.ok(!exited, `CLI exited before its first poll: ${stderr}`);
      assert.ok(Date.now() < deadline, `no poll reached the API in 10 s: ${stderr}`);
      await new Promise((r) => setTimeout(r, 10));
    }
    // Clamped to 30 s, so the count stays at exactly one poll through this
    // window; unclamped, the setTimeout overflow would spin at 1 ms and the
    // count would be in the hundreds, with the warning on stderr.
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(polls(), 1, `expected exactly one poll, saw ${polls()}: ${stderr}`);
    assert.doesNotMatch(stderr, /TimeoutOverflowWarning/, stderr);
    child.kill("SIGINT");
    const signal = await new Promise((resolve) => child.on("close", (_, name) => resolve(name)));
    assert.equal(signal, "SIGINT");
    assert.equal(polls(), 1, `polling continued after detach: ${requests.join(", ")}`);
    assert.doesNotMatch(stderr, /TimeoutOverflowWarning/, stderr);
  } finally {
    child?.kill("SIGKILL"); // a failed assert must not leave a spinning CLI behind
    server.closeAllConnections();
    server.close();
    await remove();
  }
});

// A real pseudo-terminal, from util-linux `script`; elsewhere the drawn modes are checked by hand.
const pty = process.platform === "linux" && spawnSync("script", ["--version"]).status === 0;

/** Runs under a pty; `interruptOn` sends Ctrl+C the first time the output matches. */
async function drawn({ cols = 100, rows = 30, flags = "", interruptOn } = {}) {
  const { server, url } = await mockApi({ speed: interruptOn ? 1 : 6 });
  const { home, remove } = await sandbox();
  try {
    const command = `stty cols ${cols} rows ${rows}; exec ${process.execPath} ${CLI} --api ${url} annotate ${home} --objects hand --max-cost 1 --output ${home}/out ${flags}`;
    return await new Promise((resolve) => {
      const child = spawn("script", ["-qfec", command, "/dev/null"],
        { env: { HOME: home, XDG_CONFIG_HOME: home, SPYGLASS_TOKEN: "t", ...TEST_ENV, TERM: "xterm-256color", COLORTERM: "truecolor", LANG: "C.UTF-8", PATH: process.env.PATH, SHELL: "/bin/sh" } });
      let output = "", sent = false;
      child.stdout.on("data", (c) => {
        output += c;
        if (interruptOn && !sent && interruptOn.test(output)) { sent = true; child.stdin.write("\x03"); }
      });
      child.on("close", (code) => resolve({ code, output }));
    });
  } finally {
    server.closeAllConnections();
    server.close();
    await remove();
  }
}

test("at a terminal: the drawing, the cursor given back, and a clean ending", { skip: !pty }, async () => {
  const { code, output } = await drawn({ flags: "--no-json" });
  assert.equal(code, 0, output);
  assert.match(output, /\x1b\[\?25l/);
  assert.ok(output.lastIndexOf("\x1b[?25h") > output.lastIndexOf("\x1b[?25l"));
  assert.match(output, /38;2;129;140;248/);
  const text = stripVTControlCharacters(output);
  assert.match(text, /✓ Uploaded 3 files/);
  assert.match(text, /✓ Labeled 49\/50 frames, 1 failed/);
  assert.match(text, /✓ Dataset ready/);
});

test("at a narrow terminal: one line, never wider than the screen", { skip: !pty }, async () => {
  const { code, output } = await drawn({ cols: 34, flags: "--no-json" });
  assert.equal(code, 0, output);
  assert.doesNotMatch(output, /\x1b\[\?25l/);
  for (const frame of output.split(/\r\x1b\[J/).slice(0, -1)) assert.ok([...stripVTControlCharacters(frame.split("\n").at(-1))].length < 34, frame);
});

test("Ctrl+C gives the cursor back and keeps the signal's exit status", { skip: !pty }, async () => {
  const { code, output } = await drawn({ flags: "--no-json", interruptOn: /Queued/ });
  assert.equal(code, 130, output);
  assert.ok(output.lastIndexOf("\x1b[?25h") > output.lastIndexOf("\x1b[?25l"));
});

test("a mistake on this machine is reported at once, never retried as a lost connection", async () => {
  const { home, remove } = await sandbox();
  try {
    for (const api of ["example.com", "ftp://localhost"]) {
      const started = Date.now();
      const child = spawn(process.execPath, [CLI, "--api", api, "download", "job_1"], { env: { HOME: home, XDG_CONFIG_HOME: home, SPYGLASS_TOKEN: "t" } });
      let out = "", stderr = "";
      child.stdout.on("data", (c) => (out += c));
      child.stderr.on("data", (c) => (stderr += c));
      const code = await new Promise((resolve) => child.on("close", resolve));
      assert.equal(code, 2, out + stderr);
      assert.equal(JSON.parse(out).error.code, "bad_api_url");
      assert.doesNotMatch(stderr, /job\.reconnecting/);
      assert.ok(Date.now() - started < 10_000);
      const doctor = spawn(process.execPath, [CLI, "--api", api, "doctor"], { env: { HOME: home, XDG_CONFIG_HOME: home } });
      doctor.stdout.resume();
      assert.equal(await new Promise((resolve) => doctor.on("close", resolve)), 2, "doctor keeps the usage status");
    }
  } finally {
    await remove();
  }
});
