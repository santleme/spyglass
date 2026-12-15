/** The single source of progress: every command reports here, one renderer draws it. */
import { colorLevel } from "../banner/terminal.js";
import { jsonLine, terminalLines } from "../safe.js";
import { finish, fraction, newState, onEvent, onJob, type JobSnapshot, type StepId } from "./model.js";
import { barGlyphs, compactRenderer, fullRenderer, plainRenderer, type Output, type Renderer } from "./renderers.js";
import type { Mode } from "./select.js";

/** Lines the user must see whatever the mode: they carry an action or a cost. */
const NOTICES = new Set(["login", "results_expired", "interrupted"]);
/** Events that only feed the drawing: the drawn modes say the same thing themselves. */
const DRAWN = new Set(["downloading", "upload_part", "uploaded", "download", "job_state", "job.reconnecting"]);

export function createProgress(mode: Mode, out: Output & { getColorDepth?(): number } = process.stderr, env: NodeJS.ProcessEnv = process.env, machine = false) {
  const started = Date.now();
  let state = newState(), seen = "";
  const level = colorLevel(out.getColorDepth?.() ?? 1, env);
  const glyphs = barGlyphs(env, process.platform);
  const renderer: Renderer | null = mode === "full" ? fullRenderer(out, level, glyphs) : mode === "compact" ? compactRenderer(out, level, glyphs)
    : mode === "plain" ? plainRenderer(out) : null;
  const json = (value: object) => out.write(jsonLine(value));

  return {
    mode,
    /** The steps a command will go through, so the checklist can show what is still to come. */
    plan(steps: StepId[]) {
      state = newState(steps);
    },
    event(event: string, data: Record<string, unknown>, lines: string[]) {
      onEvent(state, event, data);
      if (mode === "json") return void json({ event, ...data });
      if (!renderer) return void (NOTICES.has(event) && (machine ? json({ event, ...data }) : out.write(terminalLines(lines))));
      if (!DRAWN.has(event)) return lines.forEach((line) => renderer.log(terminalLines([line]).slice(0, -1)));
      if (event !== "job_state") renderer.update(state);
    },
    job(job: JobSnapshot) {
      onJob(state, job);
      if (mode === "json") {
        const p = job.progress;
        const key = p && JSON.stringify([job.id, job.state, p]);
        if (!p || key === seen) return;
        seen = key!;
        json({ event: "job.progress", job_id: job.id, status: job.state, stage: p.stage, frames_processed: p.frames_processed,
          frames_total: p.frames_total, frames_labeled: p.frames_labeled, frames_failed: p.frames_failed,
          progress: p.frames_total ? Math.round(fraction(state)! * 1000) / 1000 : null,
          elapsed_seconds: Math.round((Date.now() - started) / 1000) });
      }
      renderer?.update(state);
    },
    /** Gives the terminal back as it is, for a prompt or an interrupt. The next update draws again. */
    release() {
      renderer?.release?.();
    },
    /** Leaves the last picture on screen and releases the terminal. Safe to call twice. */
    close(ok: boolean) {
      finish(state, ok);
      renderer?.close(state);
    },
  };
}
export type Progress = ReturnType<typeof createProgress>;
