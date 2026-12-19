#!/usr/bin/env node
/** stdout carries results only; progress goes to stderr. JSON is automatic when stdout is not a TTY
 *  (agents and scripts never get human text); --no-json forces text. In JSON mode progress is JSON
 *  Lines on stderr and errors are one JSON object on stdout with code, hint and next command.
 *  Exit: 0 ok, 1 failed, 2 usage, 3 auth, 4 cost, 5 not finished. */
import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { createReadStream, createWriteStream, readFileSync, rmSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { Command, InvalidArgumentError, Option } from "commander";
import { banner, startScreen } from "./banner/index.js";
import { CliError as BaseCliError, type ErrorDetail } from "./errors.js";
import { describe, DESCRIPTION, JOIN } from "./help.js";
import { createProgress, type Progress } from "./progress/engine.js";
import type { JobSnapshot } from "./progress/model.js";
import { MODES, selectMode, type Requested } from "./progress/select.js";
import { fetchPublic } from "./remote.js";
import { jsonLine, terminalLines } from "./safe.js";

const CONFIG = join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "spyglass", "config.json");
const PACKAGE_VERSION = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;
const MEDIA = /\.(jpe?g|png|webp|bmp|mp4|mov|mkv|webm|avi)$/i;
const program = new Command();

const HINTS: Record<string, { hint: string; next?: string }> = {
  not_authenticated: { hint: "No valid token for this API.", next: "spyglass join <invite link>" },
  bad_invite: { hint: "The invite link is invalid, expired or already used; ask for a new one." },
  insufficient_balance: { hint: "Balance is below the job maximum. Lower --frames, or top up with spyglass topup --pix or spyglass topup --card (the payer completes the checkout).", next: "spyglass balance" },
  billing_not_configured: { hint: "Payments are not enabled on this deployment, so no checkout was created and nothing was charged; do not retry in a loop. Report it and check the balance instead.", next: "spyglass balance" },
  stripe_unavailable: { hint: "The payment provider could not create the checkout; nothing was charged. Wait and run the same topup command again.", next: "spyglass balance" },
  over_max_cost: { hint: "The job would exceed --max-cost. Re-estimate, then raise the cap only with the user's approval.", next: "spyglass estimate <input> --objects <list>" },
  upgrade_required: { hint: "This CLI speaks the old credit unit. Upgrade: npm install -g @spyglass-ai/cli@latest." },
  limit_reached: { hint: "A daily/monthly or concurrency limit is full; nothing was charged.", next: "spyglass limits" },
  rate_limited: { hint: "Too many requests; wait and retry. Nothing was charged." },
  still_running: { hint: "The job is still running; do not start a duplicate. Re-run the same command to resume it.", next: "spyglass status <job>" },
  expired: { hint: "Results are deleted about 24 hours after a job ends; re-running costs again." },
  bad_discovery_link: { hint: "The discovery_id is unknown, belongs to another account, is unfinished, or is older than 24 hours. Run spyglass discover again.", next: "spyglass discover <input> --max-cost 0.25" },
  discovery_link_used: { hint: "That discovery already backs a live or completed annotate job; one annotate per discovery. Check it before starting another.", next: "spyglass jobs" },
  not_ready: { hint: "The job has not finished yet.", next: "spyglass status <job>" },
  output_not_empty: { hint: "Pick an empty or new --output directory; existing files are never overwritten." },
  bad_input: { hint: "Supported: jpg/png/webp/bmp images, mp4/mov/mkv/webm/avi videos, a folder of them, or a direct file link." },
  bad_objects: { hint: "Give 1 to 10 distinct printable classes (at most 100 chars) with distinct detection prompts (at most 200 chars and 30 model tokens)." },
  unsafe_url: { hint: "Use a direct media link on a public host; links to local/private hosts and insecure redirects are blocked." },
  network: { hint: "Check connectivity and the API address.", next: "spyglass doctor" },
  no_api: { hint: "Pass --api <url>, set SPYGLASS_API, or log in with an invite link.", next: "spyglass join <invite link>" },
  // Codes raised below without an entry here reach an agent as a bare message:
  // the JSON error contract is {code, message, hint, next}, and `next` is what
  // lets it recover without asking a human. test/hints.test.mjs fails when a
  // raised code is neither mapped nor explicitly listed as needing no hint.
  bad_api_url: { hint: "That is not a full URL. Use the scheme too, such as https://api.spyglass.run.", next: "spyglass doctor" },
  insecure_api: { hint: "The API must use https; plain http is accepted only on loopback (local development)." },
  max_cost_required: { hint: "Without a terminal to confirm in, the cap must be explicit. Nothing was charged.", next: "spyglass estimate <input> --objects <list>" },
  files_changed: { hint: "A file changed or was replaced between approval and upload, so nothing was sent and nothing was charged. Re-run the same command to approve the new set." },
  no_concepts: { hint: "Discovery found no object worth annotating, so only the discovery ran; name the classes yourself or try different media.", next: "spyglass annotate <input> --objects <list> --max-cost <cap>" },
  job_failed: { hint: "The job failed and is not charged. The reason above is the server's own; nothing needs cleaning up.", next: "spyglass status <job>" },
  job_cancelled: { hint: "The job was cancelled before it delivered anything, so nothing was charged.", next: "spyglass jobs" },
  cancelled: { hint: "Cancelled before anything was uploaded or charged." },
  unsafe_path: { hint: "The server sent a result path outside the output folder, so the download was refused. Nothing was written." },
  output_restore_failed: { hint: "Your existing files were never deleted; the directory holding them is named in the message above." },
};
class CliError extends BaseCliError {
  constructor(message: string, exit = 1, code = "error", job?: string, detail?: ErrorDetail) {
    super(message, exit, code, job, detail);
    const known = HINTS[code];
    if (known) { this.hint = known.hint; this.next = known.next?.replace("<job>", job ?? "<job>"); }
  }
}

type Saved = { api?: string; token?: string };
const saved = async (): Promise<Saved> => readFile(CONFIG, "utf8").then(JSON.parse, () => ({}));
const save = async (api: string, token: string) => {
  await mkdir(dirname(CONFIG), { recursive: true, mode: 0o700 });
  await writeFile(CONFIG, JSON.stringify({ api, token }), { mode: 0o600 });
  await chmod(CONFIG, 0o600);
};
const apiUrl = async () => {
  const api = program.opts().api ?? process.env.SPYGLASS_API ?? (await saved()).api;
  if (!api) throw new CliError("No API address. Pass --api <url> or set SPYGLASS_API.", 2, "no_api");
  let url: URL | undefined;
  try { url = new URL(api); } catch { /* reported below */ }
  if (!url || !["https:", "http:"].includes(url.protocol)) throw new CliError(`Invalid API address: ${api}. Use a full URL, such as https://host.`, 2, "bad_api_url");
  if (url.protocol !== "https:" && !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) throw new CliError("The API must use https.", 2, "insecure_api");
  return url.origin;
};
const jsonMode = () => program.opts().json ?? !process.stdout.isTTY;
let drawing: Progress | undefined;
/** The job this command is waiting on, so an interrupt can say what happens to it. */
let waiting: string | undefined;
/** Ctrl+C stops this command only: nothing is cancelled. The terminal is given back and the
 *  process still dies of the signal, so its exit status does not change. */
const interrupt = (signal: NodeJS.Signals) => {
  drawing?.release();
  if (waiting) progress("interrupted", { job: waiting, cancelled: false }, `Stopped waiting. Job ${waiting} was not cancelled.`,
    `Run the same command again to resume it, or check it: spyglass status ${waiting}`,
    `To stop it, at no charge: spyglass cancel ${waiting}`);
  process.kill(process.pid, signal);
};
/** Created on first use, when the flags are parsed. */
const requested = (): Requested => {
  const wanted = program.opts().progress ?? process.env.SPYGLASS_PROGRESS;
  return MODES.includes(wanted) ? wanted : "auto";
};
const ui = () => drawing ?? startDrawing();
const startDrawing = () => {
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.once(signal, interrupt);
  return drawing = createProgress(selectMode({
  requested: requested(),
  json: jsonMode(), env: process.env, platform: process.platform,
  terminal: { isTTY: Boolean(process.stderr.isTTY), columns: process.stderr.columns || 80, rows: process.stderr.rows || 24,
    colorDepth: process.stderr.getColorDepth?.() ?? 1 },
}), process.stderr, process.env, jsonMode());
};
/** Progress goes to stderr, drawn or as JSON Lines, depending on who is reading. */
const progress = (event: string, data: Record<string, unknown>, ...lines: string[]) => ui().event(event, data, lines);
const print = (value: unknown, text: string | string[]): void => {
  waiting = undefined;
  drawing?.close(true);
  process.stdout.write(jsonMode() ? jsonLine(value) : terminalLines(typeof text === "string" ? [text] : text));
};

/** Node fetch hides the real failure in error.cause (ENOTFOUND, ECONNREFUSED, ...).
 *  Surface it: "Cannot reach" alone sends agents guessing at DNS vs server vs proxy. */
function networkError(api: string, error: unknown): CliError {
  let cause: { code?: string; message?: string } | undefined;
  for (let e = error as { cause?: unknown } | undefined; e; e = e.cause as { cause?: unknown } | undefined) {
    const c = e as { code?: string; message?: string };
    if (c.code) { cause = c; break; }
    if (e !== error && c.message && c.message !== "fetch failed") cause = c;
  }
  const detail = cause ? ` (${[cause.code, cause.message].filter(Boolean).join(": ")})` : "";
  const failure = new CliError(`Cannot reach ${api}${detail}.`, 1, "network");
  if (cause?.code === "ENOTFOUND" || cause?.code === "EAI_AGAIN")
    failure.hint = `DNS could not resolve ${new URL(api).hostname}. Check DNS/VPN/proxy on this machine; the API itself may be fine.`;
  else if (cause?.code === "ECONNREFUSED")
    failure.hint = "The API host resolved but refused the connection. Check the API address and any local proxy/firewall.";
  else if (cause?.code && /TIMEOUT|ETIMEDOUT/.test(cause.code))
    failure.hint = "The connection timed out. Check connectivity, VPN and proxy settings.";
  else if (cause?.code && /CERT|TLS|SSL/.test(cause.code))
    failure.hint = "TLS verification failed. Check the system clock and any intercepting proxy/antivirus.";
  return failure;
}

/** Seconds to wait before retrying a 429, from the response itself.
 *  Retry-After is the deployed contract (public/docs/limits-and-errors.md);
 *  the header is read, never the body, so the error payload survives for the
 *  caller that gives up on the last attempt. A missing or unusable header
 *  falls back to the old fixed wait, and the result is clamped to one minute
 *  (the API's window) so a malformed or hostile value cannot park a command. */
const retrySeconds = (response: Response) => {
  const header = Number(response.headers.get("retry-after"));
  const seconds = Number.isFinite(header) && header > 0 ? header : 30;
  return Math.min(60, Math.max(1, Math.ceil(seconds)));
};

async function request(path: string, init: RequestInit & { duplex?: "half" } = {}, anonymous = false) {
  const stored = await saved();
  if (!anonymous && !stored.token && !process.env.SPYGLASS_TOKEN) throw new CliError("Not logged in. Run `spyglass join <invite link>`.", 3, "not_authenticated");
  const api = await apiUrl();
  // A saved token is only ever sent to the API that issued it.
  const token = process.env.SPYGLASS_TOKEN ?? (stored.api === api ? stored.token : undefined);
  if (!anonymous && !token) throw new CliError("Not logged in. Run `spyglass login`.", 3, "not_authenticated");
  // One header set for the first attempt and every retry: a retry that rebuilt
  // them would silently drop what the caller sent (x-spyglass-resume-sequence
  // changes which job the API returns) and, on an anonymous call, send
  // "Bearer undefined". The token is only ever attached when there is one.
  const headers = { ...(token && !anonymous ? { authorization: `Bearer ${token}` } : {}), ...init.headers };
  const send = () => fetch(api + path, { ...init, headers }).catch((error) => { throw networkError(api, error); });
  let response = await send();
  // Only reads are repeated: a timed-out POST may already have created (and
  // charged) a job. The wait comes from the response, never from a guess: the
  // API answers 429 with Retry-After (and the same seconds in the body), and
  // skipping it either burns the window retrying too early or stalls for 30 s
  // when 1 s would have done. Clamped so a bad header cannot park a command.
  for (let attempt = 0; response.status === 429 && (init.method ?? "GET") === "GET" && attempt < 3; attempt++) {
    const wait = retrySeconds(response);
    progress("rate_limited", { wait_seconds: wait }, `rate limited, waiting ${wait}s`);
    await new Promise((r) => setTimeout(r, wait * 1000));
    response = await send();
  }
  if (!response.ok) {
    const problem = (await response.json().catch(() => ({}))) as {
      error?: { code?: string; message?: string; reason?: unknown; reasons?: unknown; retry_after_seconds?: unknown };
    };
    const code = problem.error?.code ?? `http_${response.status}`;
    const exit = response.status === 401 ? 3 : response.status === 402 ? 4 : response.status === 400 ? 2 : 1;
    const detail: ErrorDetail = {};
    if (typeof problem.error?.reason === "string" && problem.error.reason) detail.reason = problem.error.reason;
    if (Array.isArray(problem.error?.reasons) && problem.error.reasons.length && problem.error.reasons.every((r) => typeof r === "string"))
      detail.reasons = problem.error.reasons;
    if (typeof problem.error?.retry_after_seconds === "number" && Number.isFinite(problem.error.retry_after_seconds) && problem.error.retry_after_seconds >= 0)
      detail.retry_after_seconds = problem.error.retry_after_seconds;
    throw new CliError(problem.error?.message ?? `Request failed (${response.status}).`, exit, code, undefined, detail);
  }
  return response;
}
const json = async <T>(path: string, data?: unknown, headers: Record<string, string> = {}, anonymous = false) => {
  const response = await request(path, data === undefined ? { headers } : { method: "POST", body: JSON.stringify(data), headers: { "content-type": "application/json", ...headers } }, anonymous);
  // A reply cut off or garbled on the way is a connection problem, not a local one.
  return await (response.json() as Promise<T>).catch(async (error) => { throw networkError(await apiUrl(), error); });
};

type Concept = { name: string; categories: Record<string, number>; frames_seen: number; example_phrases: string[]; verified: boolean | null };
/** Structured discovery candidate from the API view: the concept plus the
 *  evidence and advisory warnings an agent chooses classes from. */
type Candidate = Concept & { aliases: string[]; warnings: string[] };
/** Requested vs effective sampling interval, as the engine's allocator
 *  actually applied it. Older engines omit it; treat as optional. */
type Sampling = { requested_interval_seconds: number | null; effective_interval_seconds: number | null;
  interval_honoured: boolean | null; reason: string | null; budget_frames: number;
  allocated_frames: number; produced_frames: number;
  per_source: { source: string; source_index: number; kind: string; duration_seconds: number | null;
    frames_allocated: number; effective_interval_seconds: number | null;
    interval_honoured?: boolean; reason?: string | null }[] };
type Timings = Record<string, unknown> & { unavailable?: Record<string, string> };
type Job = { progress?: JobSnapshot["progress"]; id: string; state: string; reserved_micro: number; used_micro: number | null;
  timings?: Timings;
  discovery_id?: string; reusable?: boolean; reusable_unavailable_reason?: string | null;
  linked_annotate_job_id?: string | null; expires_at?: number; max_classes?: number;
  candidates?: Candidate[]; suggested?: string[]; experimental_suggestion?: string[];
  experimental_suggestion_note?: string;
  // Compact discovery evidence (transformed span forms, dropped spans,
  // phrases without spans, verifier rejections) beside candidates; the
  // full block is `spyglass evidence <job>`. Shape is the API's contract;
  // the CLI passes it through untouched.
  evidence?: Record<string, unknown>;
  reserved_usd: number; used_usd: number | null; error: string | null;
  config?: { objects?: (string | { class: string; prompt: string })[]; frames?: number } & Record<string, unknown>;
  report: { images: number; objects: number; failures: unknown[]; kind?: string; sampled_frames?: number; caption_failed?: number; near_duplicates_removed?: number; preview?: string | null; concepts?: Concept[]; classes_without_annotations?: string[]; images_without_detections?: string[];
    sampling?: Sampling;
    split?: { status: string; evaluation_ready: boolean; recommended_strategy?: string; group_key?: string; source_count?: number; sources?: { source_index: number; source: string; images: number }[] };
    timings?: Timings } | null };

/** Client-clock stage timings for this command. Upload legs are summed as
 *  actually sent (auto on an older flow sent two; discovery reuse sends
 *  none), download is the dataset fetch, and wall is the command's own
 *  span. These merge over the job's server timings in the final JSON:
 *  stages from different clocks may overlap and are never summed into a
 *  total. A stage this command did not perform is null with a reason in
 *  `unavailable`, never 0. */
const TIMING_FIELDS = ["client_upload_seconds", "queue_seconds", "queued_to_dispatch_seconds",
  "dispatch_to_process_seconds", "process_to_enter_seconds", "enter_to_first_contact_seconds",
  "model_load_seconds",
  "warmup_seconds", "first_inference_seconds", "first_caption_batch_seconds",
  "input_download_seconds", "frame_extraction_seconds", "caption_seconds",
  "verification_seconds", "annotation_seconds", "export_seconds", "output_upload_seconds",
  "client_download_seconds", "wall_seconds"];
const clientClock = { uploadSeconds: 0, uploaded: false, downloadSeconds: 0, downloaded: false };
const round3 = (seconds: number) => Math.round(Math.max(0, seconds) * 1000) / 1000;
function mergedTimings(job: Job, started: number, download: "dataset" | "not_applicable" = "dataset"): Timings {
  const base = job.timings ?? job.report?.timings ?? {};
  const unavailable = { ...(base.unavailable ?? {}) };
  const timings: Timings = { ...base, unavailable };
  // An older server may not report timings at all: every field still
  // appears, null with its reason, instead of vanishing from the JSON.
  for (const field of TIMING_FIELDS)
    if (!(field in timings)) { timings[field] = null; unavailable[field] ??= "not_reported_by_server"; }
  if (clientClock.uploaded) {
    timings.client_upload_seconds = round3(clientClock.uploadSeconds);
    delete unavailable.client_upload_seconds;
  } else {
    timings.client_upload_seconds = null;
    unavailable.client_upload_seconds = "no_upload_this_command";
  }
  if (download === "not_applicable") {
    timings.client_download_seconds = null;
    unavailable.client_download_seconds = "not_applicable";
  } else if (clientClock.downloaded) {
    timings.client_download_seconds = round3(clientClock.downloadSeconds);
    delete unavailable.client_download_seconds;
  } else {
    timings.client_download_seconds = null;
    unavailable.client_download_seconds = "no_download_this_command";
  }
  // The command's wall span. The job's own wall (created -> finished, API
  // clock) stays in report.timings; the two are different measurements.
  timings.wall_seconds = round3((Date.now() - started) / 1000);
  delete unavailable.wall_seconds;
  return timings;
}

const MAX_BYTES = 2 * 1024 ** 3;

/** A direct link to a media file is fetched by this machine, never by spyglass servers. */
async function fetchLink(link: string) {
  const url = new URL(link);
  const name = basename(decodeURIComponent(url.pathname));
  if (!MEDIA.test(name)) throw new CliError("The link must point straight at an image or video file (.mp4, .mov, .jpg ...), not a web page.", 2, "bad_input");
  const response = await fetchPublic(url);
  if (!response.ok || !response.body) throw new CliError(`Could not download ${url.host}.`, 1, "network");
  const folder = await mkdtemp(join(tmpdir(), "spyglass-"));
  process.on("exit", () => rmSync(folder, { recursive: true, force: true }));
  const path = join(folder, name);
  let received = 0;
  progress("downloading", { file: name }, `downloading ${name}`);
  await pipeline(Readable.fromWeb(response.body as import("node:stream/web").ReadableStream), async function* (source) {
    for await (const chunk of source) {
      if ((received += chunk.length) > MAX_BYTES) throw new CliError("The file is larger than 2 GB.", 2, "bad_input");
      yield chunk;
    }
  }, createWriteStream(path));
  // The link, not the temporary copy, identifies the input, so running again resumes the same job.
  return [{ path, name, size: received, mtime: 0, source: link }];
}

async function collect(input: string) {
  if (/^https?:\/\//i.test(input)) return fetchLink(input);
  // A symlink named directly is refused, not followed: what would be
  // uploaded is the target's bytes under the link's name, which is never
  // what the approved file list showed. (Inside a folder, symlinks are
  // already ignored — only regular files are collected.) Pass the real
  // file or folder instead.
  const link = await lstat(input).catch(() => null);
  if (link?.isSymbolicLink())
    throw new CliError(`Input is a symlink, refusing to follow it: ${input}. Pass the real file or folder it points to.`, 2, "bad_input");
  const info = await stat(input).catch(() => { throw new CliError(`No such file or directory: ${input}`, 2, "bad_input"); });
  let paths = [input];
  if (info.isDirectory()) {
    const entries = await readdir(input, { withFileTypes: true });
    const ignored = entries.filter((e) => e.isDirectory() || (e.isFile() && !e.name.startsWith(".") && !MEDIA.test(e.name)));
    if (ignored.length)
      progress("ignored_inputs", { ignored: ignored.map((e) => e.name) },
        `warning: ignoring ${ignored.length} unsupported item(s) in ${input}: ${ignored.map((e) => e.name).join(", ")} (subdirectories are not read)`);
    paths = entries.filter((e) => e.isFile() && !e.name.startsWith(".") && MEDIA.test(e.name)).map((e) => join(input, e.name)).sort();
  }
  if (!paths.length || !paths.every((p) => MEDIA.test(p))) throw new CliError("No supported images or videos (subdirectories are not read).", 2, "bad_input");
  // One stat per file: two reads could straddle a change and hand back a size
  // from one version with an mtime from the other, which --expect-files would
  // then refuse for no visible reason.
  return Promise.all(paths.map(async (path) => {
    const info = await stat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") throw new CliError(`No such file or directory: ${path}`, 2, "bad_input");
      throw error;
    });
    return { path, name: basename(path), size: info.size, mtime: info.mtimeMs, source: resolve(path) };
  }));
}

/** The engine rejects concepts Python's str.isprintable() rejects: control,
 * format, surrogate, private-use, unassigned and separator characters other
 * than the ASCII space (e.g. U+200B, U+202F). Mirror that here and in the API
 * so an unrepresentable class fails before estimate/upload, not in the GPU job. */
const NON_PRINTABLE = /(?:\p{C}|[^\P{Z} ])/u;
function checkObjects(objects: string, prompts: string[] = []) {
  if (objects.trim() === "auto") {
    if (prompts.length)
      throw new CliError("--prompt names a class from --objects, so it cannot combine with --objects auto.", 2, "bad_input");
    return;
  }
  const names = objects.split(",").map((n) => n.trim()).filter(Boolean);
  if (!names.length || names.length > 10 || new Set(names).size !== names.length
    || names.some((n) => n.length > 100 || NON_PRINTABLE.test(n)))
    throw new CliError("Give 1 to 10 distinct printable concepts of at most 100 characters (invisible Unicode such as U+200B or U+202F is not printable).", 2, "bad_input");
  const chosen = parsePrompts(names, prompts);
  const effective = names.map((name) => chosen.get(name) ?? name);
  if (new Set(effective).size !== effective.length)
    throw new CliError("Effective prompts must be distinct: two classes cannot use the same detection prompt.", 2, "bad_input");
}

/** --prompt "pcb=green board with electronic components": one optional
 *  detection prompt per named class. The class stays the dataset label;
 *  only what the model is asked to find changes. No prompt is ever
 *  invented or rewritten here — choosing one is the agent's call. */
function parsePrompts(names: string[], prompts: string[]): Map<string, string> {
  const chosen = new Map<string, string>();
  for (const entry of prompts) {
    const at = entry.indexOf("=");
    const name = at > 0 ? entry.slice(0, at).trim() : "";
    const prompt = at > 0 ? entry.slice(at + 1).trim() : "";
    if (!names.includes(name) || !prompt || prompt.length > 200 || NON_PRINTABLE.test(prompt) || chosen.has(name))
      throw new CliError('--prompt must be "<class>=<detection prompt>" for a class named in --objects, once per class, prompt at most 200 printable characters.', 2, "bad_input");
    chosen.set(name, prompt);
  }
  return chosen;
}

/** Wire shape: plain names stay plain strings (identical requests and
 *  idempotency keys for existing use); only a class with a chosen prompt
 *  travels as {class, prompt}. */
function objectSpecs(o: Options) {
  const names = o.objects.split(",").map((n) => n.trim()).filter(Boolean);
  const chosen = parsePrompts(names, o.prompt ?? []);
  return names.map((name) => {
    const prompt = chosen.get(name);
    return prompt && prompt !== name ? { class: name, prompt } : name;
  });
}

type ApprovedFile = { name: string; size: number; mtime: number };
const approvedFiles = (files: Awaited<ReturnType<typeof collect>>): ApprovedFile[] =>
  files.map(({ name, size, mtime }) => ({ name, size, mtime })).sort((a, b) => a.name.localeCompare(b.name));

/** Collect, and when the agent approved an exact file set (--expect-files, the
 * approved_files manifest from estimate or one the agent recorded while
 * enumerating), refuse to proceed if the input now resolves to anything else:
 * a file added, removed, resized or touched since approval is not sent. */
async function collectApproved(input: string, expectFiles?: string) {
  const files = await collect(input);
  if (!expectFiles) return files;
  let expected: unknown;
  try { expected = JSON.parse(await readFile(expectFiles, "utf8")); }
  catch { throw new CliError(`--expect-files must be a JSON file with the approved file list: ${expectFiles}`, 2, "bad_input"); }
  const list = (Array.isArray(expected) ? expected : (expected as { approved_files?: unknown })?.approved_files) as ApprovedFile[] | undefined;
  if (!Array.isArray(list) || list.some((f) => typeof f?.name !== "string" || typeof f?.size !== "number" || typeof f?.mtime !== "number"))
    throw new CliError("--expect-files must list [{name, size, mtime}] (the approved_files from estimate).", 2, "bad_input");
  const want = [...list].sort((a, b) => a.name.localeCompare(b.name));
  const got = approvedFiles(files);
  if (JSON.stringify(want) !== JSON.stringify(got)) {
    const changed = got.filter((f) => !want.some((w) => w.name === f.name && w.size === f.size && w.mtime === f.mtime)).map((f) => f.name);
    const missing = want.filter((w) => !got.some((f) => f.name === w.name)).map((w) => w.name);
    throw new CliError(`Input changed since approval; nothing was sent. Changed or added: ${changed.join(", ") || "none"}. Missing: ${missing.join(", ") || "none"}. Re-enumerate and get approval for the new set.`, 2, "files_changed");
  }
  return files;
}

const FALLBACK_PART_SIZE = 50 * 1024 ** 2;

async function upload(jobId: string, file: { path: string; name: string; size: number; mtime?: number }) {
  // The bytes must still be the ones collect() approved: a file swapped or
  // touched between listing and upload is refused, never silently sent.
  if (file.mtime) {
    const now = await stat(file.path).catch(() => null);
    if (!now || now.size !== file.size || now.mtimeMs !== file.mtime)
      throw new CliError(`File changed since it was listed, refusing to upload: ${file.name}. Re-run so the new file is part of the approved set.`, 2, "files_changed");
  }
  const target = `/v1/jobs/${jobId}/files/${encodeURIComponent(file.name)}`;
  const send = async (path: string, start: number, end: number) => (await request(path, {
    method: "PUT", duplex: "half", headers: { "content-length": String(end - start + 1) },
    body: Readable.toWeb(createReadStream(file.path, { start, end })) as ReadableStream,
  })).json() as Promise<{ part: number; etag: string }>;
  // The API owns the part size: it returns part_size when multipart begins,
  // and the ranges below follow that value, never a local guess. The
  // fallback only covers an older API that omits part_size (and the first
  // single-PUT attempt); test/contract-consistency.test.mjs pins it to the
  // API's current partBytes so the fallback cannot silently drift.
  const multipart = async () => {
    const started = await json<{ upload_id: string; part_size?: unknown; parts: number }>(target, {});
    const { upload_id, parts } = started;
    const declared = started.part_size;
    const size = typeof declared === "number" && Number.isInteger(declared) && declared > 0
      && Number.isInteger(parts) && parts >= 1 && Math.ceil(file.size / declared) === parts
      ? declared
      : FALLBACK_PART_SIZE;
    // 10,000 is R2's multipart ceiling; a degenerate plan (tiny part_size,
    // millions of parts) is refused before allocating or sending anything.
    if (!Number.isInteger(parts) || parts < 1 || parts > 10_000 || Math.ceil(file.size / size) !== parts)
      throw new CliError("The API returned an inconsistent multipart plan; nothing was uploaded for this file. Re-run the same command to resume.", 1, "network");
    const id = encodeURIComponent(upload_id);
    // Three parts in flight: each one is a separate HTTP request, and waiting for each round
    // trip in turn leaves the link idle for most of a large upload. The parts land out of order
    // and are put together by number, so they may be sent at once; failures still stop the job.
    const done: { part: number; etag: string }[] = new Array(parts);
    let next = 1, failed = false;
    const worker = async () => {
      while (!failed && next <= parts) {
        const part = next++;
        try {
          done[part - 1] = await send(`${target}?upload_id=${id}&part=${part}`, (part - 1) * size, Math.min(part * size, file.size) - 1);
          progress("upload_part", { file: file.name, part, parts }, `${file.name}: part ${part}/${parts}`);
        } catch (error) {
          failed = true;
          throw error;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(3, parts) }, worker));
    await json(`${target}?upload_id=${id}`, { parts: done });
  };
  if (file.size > FALLBACK_PART_SIZE) return multipart();
  try {
    await send(target, 0, file.size - 1);
  } catch (error) {
    // The API shrank its part size below this file: it says use_parts, and
    // multipart then follows the part_size it returns. Any other refusal
    // is the real error and propagates untouched.
    if (!(error instanceof BaseCliError) || error.code !== "use_parts") throw error;
    await multipart();
  }
}

const integer = (value: string) => {
  if (!/^\d+$/.test(value) || Number(value) < 1) throw new InvalidArgumentError("Expected a positive integer.");
  return Number(value);
};
const number = (value: string) => {
  if (!(Number(value) > 0)) throw new InvalidArgumentError("Expected a positive number.");
  return Number(value);
};
/** Dollars to integer microdollars, exactly: "2.00" -> 2,000,000. More than
 *  six decimal places cannot be represented and is refused, never rounded. */
const money = (value: string) => {
  const match = value.match(/^(\d+)(?:\.(\d{1,6}))?$/);
  if (!match) throw new InvalidArgumentError("Expected a dollar amount like 2.00 (at most six decimal places).");
  const micro = Number(match[1]) * 1_000_000 + Number((match[2] ?? "").padEnd(6, "0"));
  if (micro < 1) throw new InvalidArgumentError("Expected a positive dollar amount.");
  return micro;
};
/* Human display only, always in whole cents; JSON output keeps exact *_micro and
 * *_usd. Which way to round depends on what the number promises:
 *   dollars      nearest cent: settled amounts and balances.
 *   dollarsCeil  up: estimates, reservations and "needs X". A printed ceiling
 *                must still cover the job when passed to --max-cost.
 *   dollarsFloor down: money that is short, so it never looks like enough.
 * Same rule as api/src/pricing.ts. */
const CENT = 10_000; // microdollars
/** Whole cents to text, by integer arithmetic. A non-zero amount that lands on
 *  zero cents reads "<$0.01", never "$0.00" (which would look free). */
const centsText = (cents: number, micro: number) => {
  if (cents === 0 && micro > 0) return "<$0.01";
  const abs = Math.abs(cents);
  return `${cents < 0 ? "-" : ""}$${(abs - (abs % 100)) / 100}.${String(abs % 100).padStart(2, "0")}`;
};
/** Cents at or below the amount (also for negative amounts). */
const centsBelow = (micro: number) => (micro - (((micro % CENT) + CENT) % CENT)) / CENT;
const dollars = (micro: number | null | undefined) =>
  centsText(Math.sign(micro ?? 0) * centsBelow(Math.abs(micro ?? 0) + CENT / 2) || 0, micro ?? 0);
const dollarsCeil = (micro: number) => centsText(-centsBelow(-micro) || 0, micro);
const dollarsFloor = (micro: number) => centsText(centsBelow(micro), micro);
/** A balance next to the cost it has to cover: rounded down when it falls short. */
const balanceFor = (balance: number, cost: number) => (balance < cost ? dollarsFloor : dollars)(balance);
/** The user's own --max-cost: exact (2 to 6 decimals), so it is never inflated. */
const authorized = (micro: number) => `$${(micro / 1_000_000).toFixed(6).replace(/(\.\d{2,}?)0+$/, "$1")}`;
type Options = { expectFiles?: string; objects: string; prompt?: string[]; format: string; frames: number; dedup?: number; interval?: number; maxCost?: number; output: string; wait: boolean; discoverFrames: number; discoveryId?: string };
const fileSpecs = (files: Awaited<ReturnType<typeof collect>>) => files.map(({ name, size }) => ({ name, size }));
const settings = (files: Awaited<ReturnType<typeof collect>>, o: Options, objects: ReturnType<typeof objectSpecs> = objectSpecs(o)) => ({
  files: fileSpecs(files), objects,
  format: o.format, frames: o.frames, dedup: o.dedup ?? null, interval: o.interval ?? null,
});
const discoverSettings = (files: Awaited<ReturnType<typeof collect>>, frames: number, included = false) =>
  ({ kind: "discover", files: fileSpecs(files), frames, included });
/** Annotate/estimate body from a discovery: no files — the server injects
 *  the discovery's retained inputs. Used by agent-guided (--discovery-id,
 *  objects chosen by the calling agent) and by the second leg of
 *  --objects auto (objects chosen by the ranking), so in both modes the
 *  media is uploaded exactly once, for discovery. */
const discoverySettings = (o: Options, objects: ReturnType<typeof objectSpecs> = objectSpecs(o)) => ({
  discovery_id: o.discoveryId,
  objects,
  format: o.format, frames: o.frames, dedup: o.dedup ?? null, interval: o.interval ?? null,
});
function checkDiscoveryInput(input: string | undefined, o: Options) {
  if (!o.discoveryId) {
    if (!input) throw new CliError("Give an input, or --discovery-id <job> to reuse a completed discovery.", 2, "bad_input");
    return;
  }
  if (!/^job_\w+$/.test(o.discoveryId))
    throw new CliError(`--discovery-id must be a discovery job id (job_...), got: ${o.discoveryId}`, 2, "bad_input");
  if (input)
    throw new CliError("Give either an input or --discovery-id, not both: with --discovery-id the discovery's media is reused and nothing is uploaded.", 2, "bad_input");
  if (o.objects.trim() === "auto")
    throw new CliError('--objects auto cannot combine with --discovery-id: name the classes you chose from the discovery candidates.', 2, "bad_input");
}

// Operating-system junk a folder collects by being opened (.DS_Store on
// macOS, Thumbs.db/desktop.ini on Windows) does not make it occupied:
// a dataset may land where only these sit, and they are removed at
// publish time. Any other entry, dotfiles included (.git above all),
// still blocks: existing files are never overwritten or mixed into.
const OS_JUNK = new Set([".ds_store", "thumbs.db", "desktop.ini"]);
async function outputEntries(output: string) {
  // Only a missing directory counts as empty. A file, an unreadable
  // directory or any other failure refuses here, before a job is created
  // or charged, instead of surfacing as a raw rename error at the end.
  const info = await lstat(output).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw new CliError(`Output path is not a usable directory: ${output}`, 2, "output_not_empty");
  });
  if (!info) return { exists: false, blockers: [], junk: [] };
  if (!info.isDirectory() || info.isSymbolicLink())
    throw new CliError(`Output path is not a usable directory: ${output}`, 2, "output_not_empty");
  const entries = await readdir(output, { withFileTypes: true }).catch(() => {
    throw new CliError(`Output path is not a usable directory: ${output}`, 2, "output_not_empty");
  });
  const junk = (e: (typeof entries)[number]) => e.isFile() && OS_JUNK.has(e.name.toLowerCase());
  return { exists: true, blockers: entries.filter((e) => !junk(e)), junk: entries.filter(junk).map((e) => e.name) };
}

/** Probe the nearest existing parent before submitting a paid job. The
 *  actual download checks again: permissions can change while a job runs. */
async function checkOutput(output: string) {
  const root = resolve(output);
  if ((await outputEntries(root)).blockers.length)
    throw new CliError(`Output directory is not empty: ${output}`, 2, "output_not_empty");
  let parent = dirname(root);
  while (true) {
    try {
      const link = await lstat(parent);
      const info = link.isSymbolicLink() ? await stat(parent) : link;
      if (!info.isDirectory()) throw new Error("not a directory");
      break;
    } catch (error) {
      // A dangling parent symlink cannot be created as a directory; do not
      // mistake stat's ENOENT for an absent path that mkdir can create.
      if (await lstat(parent).catch(() => null))
        throw new CliError(`Output path is not a usable directory: ${output}`, 2, "output_not_empty");
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === dirname(parent))
        throw new CliError(`Output path is not a usable directory: ${output}`, 2, "output_not_empty");
      parent = dirname(parent);
    }
  }
  let probe: string | undefined;
  try {
    probe = await mkdtemp(join(parent, ".spyglass-output-check-"));
    await rmdir(probe);
  } catch {
    if (probe) await rmdir(probe).catch(() => {});
    throw new CliError(`Output path is not a usable directory: ${output}`, 2, "output_not_empty");
  }
}

async function download(jobId: string, output: string) {
  const downloadStarted = Date.now();
  const root = resolve(output);
  if ((await outputEntries(root)).blockers.length)
    throw new CliError(`Output directory is not empty: ${root}`, 2, "output_not_empty", jobId);
  const { files } = await json<{ files: string[] }>(`/v1/jobs/${jobId}/result`);
  // Use a unique sibling directory: never remove a pre-existing `<output>.partial` belonging to the user.
  const parent = dirname(root);
  await mkdir(parent, { recursive: true });
  const staging = await mkdtemp(join(parent, `.${basename(root)}.partial-`));
  let backup: string | undefined, backupDir: string | undefined;
  try {
    // A dataset is thousands of small files: fetch several at a time.
    let next = 0, finished = 0;
    const worker = async () => {
      while (next < files.length) {
        const name = files[next++];
        const target = resolve(staging, name);
        if (!target.startsWith(staging + sep)) throw new CliError("The server sent an unsafe path.", 1, "unsafe_path", jobId);
        await mkdir(dirname(target), { recursive: true });
        const response = await request(`/v1/jobs/${jobId}/result/${encodeURIComponent(name)}`);
        await writeFile(target, Buffer.from(await response.arrayBuffer()));
        if (++finished % 50 === 0 || finished === files.length) progress("download", { files: finished, total: files.length }, `downloaded ${finished}/${files.length}`);
      }
    };
    const settled = await Promise.allSettled(Array.from({ length: 8 }, worker));
    const failed = settled.find((result) => result.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason;
    // Keep the original directory intact until publishing succeeds. Moving
    // it also gives us a private place to restore it from if rename fails.
    const current = await outputEntries(root);
    if (current.blockers.length) throw new CliError(`Output directory is not empty: ${root}`, 2, "output_not_empty", jobId);
    if (current.exists) {
      backupDir = await mkdtemp(join(parent, `.${basename(root)}.backup-`));
      const original = join(backupDir, "original");
      await rename(root, original);
      backup = original;
      if ((await outputEntries(backup)).blockers.length)
        throw new CliError(`Output directory is not empty: ${root}`, 2, "output_not_empty", jobId);
    }
    // Keep the tree private while downloading, then publish the root with normal mkdir/umask permissions.
    await chmod(staging, 0o777 & ~process.umask());
    await rename(staging, root);
    if (backup && backupDir) {
      // Never recursively remove the original: if new files arrived while
      // publishing, leave the backup for recovery rather than deleting them.
      try {
        const { blockers, junk } = await outputEntries(backup);
        if (blockers.length) throw new Error("original directory changed");
        for (const name of junk) await rm(join(backup, name), { force: true });
        await rmdir(backup);
        await rmdir(backupDir);
      } catch {
        progress("output_backup_retained", { path: backup },
          `Original output directory could not be cleaned up; it remains at ${backup}.`);
      }
    }
    clientClock.downloadSeconds += (Date.now() - downloadStarted) / 1000;
    clientClock.downloaded = true;
    return root;
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() =>
      progress("output_staging_retained", { path: staging },
        `Temporary output could not be removed; it remains at ${staging}.`));
    if (backup && backupDir) {
      try {
        // Do not replace a path another process created while publishing.
        if (await lstat(root).catch(() => null)) throw new Error("output path is occupied");
        await rename(backup, root);
      } catch {
        throw new CliError(`Could not restore the original output directory; it remains at ${backup}.`, 1, "output_restore_failed", jobId);
      }
      await rmdir(backupDir).catch(() => {});
    } else if (backupDir) await rmdir(backupDir).catch(() => {});
    throw error;
  }
}

/** A dropped connection or a server error says nothing about the job: ask again. Only reads
 *  are repeated, so this never starts or charges anything. */
/** Worth asking again: the network or the server failed. Anything else would fail the same way. */
const passing = (error: unknown) => error instanceof CliError && (["network", "internal"].includes(error.code) || /^http_5/.test(error.code));

/** Seconds between job polls. An advanced knob for tests; the default is 2, and anything
 *  that is not a positive number falls back to it. Clamped to [0.05, 30]: below that the
 *  API rate limit kills the wait, and a huge value would sleep past the job's end (and
 *  past setTimeout's 32-bit limit, which turns the pause into a 1 ms busy poll). */
const pollSeconds = (): number => {
  const raw = Number(process.env.SPYGLASS_POLL_SECONDS ?? "");
  return Number.isFinite(raw) && raw > 0 ? Math.min(30, Math.max(0.05, raw)) : 2;
};

/** Local wait budget for one job leg. The server may legitimately keep a job
 *  queued far longer (QUEUE_LIMIT) than a caller wants to block, so giving up
 *  locally is not failure: the job keeps running and re-running the same
 *  command resumes it by idempotency key, with no duplicate charge or upload.
 *  SPYGLASS_WAIT_MINUTES lets an agent with its own timeout set a shorter (or
 *  longer) local budget; it never changes server-side limits. */
const waitMinutes = () => {
  const configured = Number(process.env.SPYGLASS_WAIT_MINUTES);
  return Number.isFinite(configured) && configured > 0 ? configured : 90;
};

/** Wait for a job; `resume` is the exact instruction that continues THIS
 *  operation after a local timeout (for the discovery leg of --objects auto
 *  that is re-running the same annotate command, never downloading the
 *  discovery job, which would break the discover -> annotate chain). */
async function follow(jobId: string, resume: string) {
  const minutes = waitMinutes();
  waiting = jobId;
  let last = "", failures = 0;
  const pause = (seconds: number) => new Promise((r) => setTimeout(r, seconds * 1000));
  for (const end = Date.now() + minutes * 60_000; Date.now() < end; await pause(pollSeconds())) {
    let job: Job;
    try {
      job = await json<Job>(`/v1/jobs/${jobId}`);
      failures = 0;
    } catch (error) {
      if (!passing(error) || ++failures > 5) throw error;
      progress("job.reconnecting", { job_id: jobId, attempt: failures }, "connection lost, retrying");
      await pause(Math.min(30, 2 ** failures) - 2);
      continue;
    }
    if (job.state !== last) progress("job_state", { job: jobId, state: (last = job.state) }, `${jobId}: ${last}`);
    ui().job(job);
    if (job.state === "completed") return job;
    if (job.state === "failed" || job.state === "cancelled") throw new CliError(job.error ?? `Job ${job.state}.`, 1, `job_${job.state}`, jobId);
  }
  throw new CliError(`Still running remotely; local wait timed out after ${minutes} minute(s), the job was not cancelled and nothing was charged twice. Resume: ${resume} Check it any time: spyglass status ${jobId}`, 5, "still_running", jobId);
}

program.name("spyglass").description(DESCRIPTION)
  .version(PACKAGE_VERSION).option("--api <url>", "advanced: API address (or SPYGLASS_API)").option("--json", "machine-readable output (for scripts and agents)").option("--no-json", "human-readable output even when piped")
  .addOption(new Option("--progress <mode>", "how progress is shown on stderr (or SPYGLASS_PROGRESS)").choices(MODES).default(undefined, "auto"))
  .exitOverride();

program.addHelpText("before", banner);

program.command("login").action(async () => {
  const api = await apiUrl().catch((error) => {
    if (error.code !== "no_api") throw error;
    throw new CliError(`No API address. New here? Start with: ${JOIN}`, 2, "no_api");
  });
  const device = await json<{ device_code: string; user_code: string; verification_url: string; interval: number; expires_in: number }>("/v1/auth/device", {}, {}, true);
  progress("login", { verification_url: device.verification_url, user_code: device.user_code }, `Open ${device.verification_url}`, `Code: ${device.user_code}`);
  for (const end = Date.now() + device.expires_in * 1000; Date.now() < end; ) {
    await new Promise((r) => setTimeout(r, device.interval * 1000));
    const reply = await json<{ token?: string }>("/v1/auth/token", { device_code: device.device_code }, {}, true);
    if (!reply.token) continue;
    await save(api, reply.token);
    return print({ ok: true, api }, "Logged in.");
  }
  throw new CliError("Login expired.", 3, "expired");
});

program.command("join").argument("<link>").action(async (link: string) => {
  const url = URL.canParse(link) ? new URL(link) : null;
  if (!url || !url.hash.startsWith("#inv_")) throw new CliError("That is not an invite link.", 2, "bad_input");
  program.setOptionValue("api", url.origin);
  const api = await apiUrl();
  const reply = await json<{ token: string; user_id: string; email: string | null; balance_micro: number; balance_usd: number }>("/v1/auth/invite", { invite: url.hash.slice(1) }, {}, true);
  await save(api, reply.token);
  // Email is the account identity (nullable only on legacy accounts);
  // the join answer carries user_id, email and the exact balance.
  print({ ok: true, user_id: reply.user_id, email: reply.email, balance_micro: reply.balance_micro, balance_usd: reply.balance_usd },
    `Logged in as ${reply.email ?? reply.user_id} with ${dollars(reply.balance_micro)} balance. Try: spyglass balance`);
});

program.command("logout").action(async () => {
  await request("/v1/auth/logout", { method: "POST" });
  await rm(CONFIG, { force: true });
  print({ ok: true }, "Logged out.");
});
program.command("whoami").action(async () => {
  const me = await json<{ user_id: string; email: string | null }>("/v1/me");
  print(me, me.email ?? me.user_id);
});
program.command("balance").action(async () => {
  const data = await json<{ balance_micro: number; balance_usd: number; history: unknown[] }>("/v1/balance");
  print(data, `${dollars(data.balance_micro)} balance (video $0.10/min at 1 FPS, images $2 per 1,000)`);
});

/** One prepaid package, sold through hosted Stripe Checkout. The method is
 *  the payer's choice, never a default: exactly one of --pix / --card, so an
 *  agent cannot pick how the user pays by omission. This command only mints
 *  the checkout URL — paying happens on Stripe's page, by the payer, and the
 *  balance credits when the payment confirms (Pix asynchronously), never
 *  when the URL opens. Prices come from the response, never from constants
 *  here, so a price change is a server change alone. While payments are not
 *  enabled on the deployment the API answers 503 billing_not_configured. */
type Checkout = { payment_id: string; checkout_url: string; package_id: string;
  payment_method: string; amount_minor: number; currency: string;
  credit_micro: number; credit_usd: number; note?: string };
const charged = (amountMinor: number, currency: string) => {
  const amount = (amountMinor / 100).toFixed(2);
  return currency === "brl" ? `R$${amount}` : currency === "usd" ? `$${amount}` : `${amount} ${currency.toUpperCase()}`;
};
program.command("topup")
  .option("--pix", "pay by Pix, charged in BRL (Brazilian payers)")
  .option("--card", "pay by card, charged in USD")
  .action(async (o: { pix?: boolean; card?: boolean }) => {
    if (Boolean(o.pix) === Boolean(o.card))
      throw new CliError("Choose how to pay: spyglass topup --pix (Pix, BRL) or spyglass topup --card (card, USD).", 2, "bad_input");
    const data = await json<Checkout>("/v1/billing/checkout", { payment_method: o.pix ? "pix" : "card" });
    // The URL is handed to a payer, so a reply without a usable checkout
    // is a provider failure, never something to print as success. The
    // host is pinned to Stripe's hosted checkout: https alone would let
    // a compromised or misconfigured API send the payer to any page
    // that asks for their card.
    if (typeof data?.checkout_url !== "string" || !URL.canParse(data.checkout_url)
      || new URL(data.checkout_url).protocol !== "https:"
      || new URL(data.checkout_url).hostname !== "checkout.stripe.com")
      throw new CliError("The payment provider returned no usable checkout URL. No charge was made; try again.", 1, "stripe_unavailable");
    print(data, [
      `Top up ${dollars(data.credit_micro)} of balance for ${charged(data.amount_minor, data.currency)} (${o.pix ? "Pix" : "card"}).`,
      "Open this checkout to pay:",
      data.checkout_url,
      "Nothing is credited yet: the balance lands when the payment confirms" +
        (o.pix ? " (Pix confirms asynchronously, so it may take a little while)." : ".") +
        " Then check: spyglass balance",
    ]);
  });

const INPUT = "image, video, folder (up to 200 files) or direct link to a file; 2 GB at most";
const annotation = (command: Command) => command
  // Input is optional only with --discovery-id (agent-guided: the discovery's
  // retained inputs are reused, nothing is uploaded again); the actions
  // enforce that pairing.
  .argument("[input]", INPUT)
  .requiredOption("--objects <list>", 'objects to find, comma separated (at most 10), or "auto" to discover them')
  .option("--prompt <class=prompt>", 'detection prompt for one named class, e.g. --prompt "pcb=green board with electronic components"; the class stays the dataset label, repeat per class', (value: string, previous: string[]) => [...previous, value], [] as string[])
  .option("--discovery-id <job>", "reuse a completed discovery job (from spyglass discover) instead of an input; no upload, --objects names the classes")
  .addOption(new Option("--format <format>", "coco: one JSON file with boxes and masks; yolo: a text file of boxes per image; yolo-seg: a text file of mask outlines per image").default("coco", "coco"))
  .addOption(new Option("--frames <n>", "most frames to produce from videos; you pay per processed frame ($0.10/min at 1 FPS)").argParser(integer).default(100, "100, max: 2,000"))
  .option("--discover-frames <n>", "Only with --objects auto. Discovery is included, up to 20 sampled frames.", integer, 20)
  .option("--expect-files <path>", "JSON approved file list [{name,size,mtime}] (estimate prints it as approved_files); refuse if the input no longer resolves to exactly that set")
  .option("--interval <seconds>", "time between video frames", number)
  .option("--dedup <difference>", "drop near-identical video frames, e.g. 2", number);

/** Create (or resume) a job, upload, start. The same key always resumes the same
 *  job, so re-running a command never bills twice; a failed attempt is numbered
 *  and the next run moves past it. */
/** A completed discovery whose every sampled frame failed in captioning
 *  (e.g. GPU OOM before the frame-size cap) is a dead attempt, not an
 *  empty scene: resuming it would refuse forever with no_concepts and
 *  never re-run. Caption failures carry a frame index; selection
 *  warnings (skipped files) do not. */
const deadDiscovery = (job: Job) => {
  if (job.state !== "completed" || job.report?.kind !== "discover" || job.report.concepts?.length)
    return false;
  const sampled = job.report.sampled_frames ?? Infinity;
  if (typeof job.report.caption_failed === "number")
    return job.report.caption_failed >= sampled;
  // Historical reports have no caption_failed count, and decode failures
  // also carry a frame index. Only an unambiguous caption-stage signature
  // (GPU OOM) marks a dead attempt; ambiguous paid results are preserved.
  return job.report.failures.filter((f) => typeof f === "object" && f !== null
    && "error" in f && /OutOfMemoryError|CUDA out of memory/.test(String((f as { error: unknown }).error))).length
    >= sampled;
};

async function submit(config: object, files: Awaited<ReturnType<typeof collect>>, key: string, maxCostMicro: number) {
  let job!: Job;
  for (let attempt = 0; attempt < 50; attempt++) {
    job = await json<Job>("/v1/jobs", { ...config, max_cost_micro: maxCostMicro }, { "idempotency-key": attempt ? `${key}-${attempt}` : key, "x-spyglass-resume-sequence": "1" });
    if (job.state === "failed" || job.state === "cancelled" || deadDiscovery(job)) continue;
    if (job.state !== "completed") break;
    const gone = await request(`/v1/jobs/${job.id}/result`).then(() => false, (error) => { if (error.code === "expired") return true; throw error; });
    if (!gone) break;
    progress("results_expired", { job: job.id }, `${job.id}: its results were deleted; starting a new job, which costs again`);
  }
  if (job.state === "failed" || job.state === "cancelled") throw new CliError(job.error ?? `Job ${job.state}.`, 1, `job_${job.state}`, job.id);
  waiting = job.id;
  progress("job_reserved", { job: job.id, max_cost_micro: job.reserved_micro, max_cost_usd: job.reserved_usd }, `job ${job.id}: up to ${dollarsCeil(job.reserved_micro)} reserved`);
  if (job.state === "uploading") {
    if (files.length) {
      const uploadStarted = Date.now();
      for (const [i, file] of files.entries()) {
        await upload(job.id, file);
        progress("uploaded", { files: i + 1, total: files.length }, `uploaded ${i + 1}/${files.length}`);
      }
      clientClock.uploadSeconds += (Date.now() - uploadStarted) / 1000;
      clientClock.uploaded = true;
    }
    job = await json<Job>(`/v1/jobs/${job.id}/start`, {});
  }
  if (job.state === "failed") throw new CliError(job.error ?? "Job failed.", 1, "job_failed", job.id);
  return job;
}
const jobKey = (parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
/** Four different numbers in the discover-then-annotate flow: what is
 *  taken upfront, what balance is temporarily required, what is refunded
 *  conditionally, and the final cost. --max-cost caps the upfront amount
 *  for one command; the full flow's upfront legs sum before any refund. */
type Budget = { upfront_micro: number; upfront_usd: number;
  conditional_refund_micro: number; conditional_refund_usd: number; refund_condition: string;
  final_cost_micro: number | null; final_cost_usd?: number;
  final_cost_if_annotated_micro?: number; final_cost_if_abandoned_micro?: number;
  temporarily_required_balance_micro: number; temporarily_required_balance_usd: number;
  total_temporarily_required_balance_micro?: number; total_temporarily_required_balance_usd?: number;
  note?: string };
type Estimate = { max_cost_micro: number; max_cost_usd: number; balance_micro: number; balance_usd: number;
  affordable: boolean; budget?: Budget;
  breakdown: { video_frames: number; images: number; sampled_frames: number; discovery_micro: number } };
const estimate = (config: object) => json<Estimate>("/v1/estimates", config);

/** The discovery job a re-run would resume, if it already exists and is not a
 *  dead attempt. Probing by idempotency key creates and charges nothing, so
 *  the balance check for a fresh discovery never blocks resuming a paid one. */
async function resumableJob(key: string): Promise<Job | null> {
  for (let attempt = 0; attempt < 50; attempt++) {
    const { job } = await json<{ job: Job | null }>(
      `/v1/jobs?request_key=${encodeURIComponent(attempt ? `${key}-${attempt}` : key)}`, undefined,
      { "x-spyglass-resume-sequence": "1" });
    if (!job) return null;
    if (job.state === "failed" || job.state === "cancelled" || deadDiscovery(job)) continue;
    if (job.state === "completed") {
      const gone = await request(`/v1/jobs/${job.id}/result`)
        .then(() => false, (error) => { if (error.code === "expired") return true; throw error; });
      if (gone) continue; // submit would start (and charge) a new attempt
    }
    return job;
  }
  return null;
}

annotation(program.command("estimate")).action(async (input, o: Options) => {
  checkObjects(o.objects, o.prompt);
  checkDiscoveryInput(input, o);
  if (o.discoveryId) {
    const data = await estimate(discoverySettings(o));
    const parts = [data.breakdown.video_frames ? `${data.breakdown.video_frames} video frames` : "",
      data.breakdown.images ? `${data.breakdown.images} images` : ""].filter(Boolean).join(" + ");
    const b = data.budget;
    const money = b && b.conditional_refund_micro
      ? ` Final cost up to ${dollarsCeil(b.final_cost_micro ?? data.max_cost_micro)}: ${dollarsCeil(b.upfront_micro)} upfront for this annotate leg, ${dollars(b.conditional_refund_micro)} discovery fee refunded when it settles; across both legs ${dollarsCeil(b.total_temporarily_required_balance_micro ?? b.upfront_micro)} of balance was temporarily required.`
      : b ? ` Final cost up to ${dollarsCeil(b.final_cost_micro ?? data.max_cost_micro)}, all upfront, no refund.` : "";
    return print(data, `Up to ${dollarsCeil(data.max_cost_micro)}${parts ? ` (${parts})` : ""} reusing discovery ${o.discoveryId}, no upload.${money} Balance: ${balanceFor(data.balance_micro, data.max_cost_micro)}. You pay only for processed frames; an annotation that finds zero objects in the whole dataset settles at $0.`);
  }
  const files = await collectApproved(input, o.expectFiles);
  if (o.objects.trim() === "auto") {
    const [discover, annotate] = await Promise.all([
      estimate(discoverSettings(files, o.discoverFrames, true)),
      estimate({ ...settings(files, o), objects: ["object"] }), // price does not depend on the names
    ]);
    const total = discover.max_cost_micro + annotate.max_cost_micro;
    // Same four numbers the agent-guided flow has: this estimate prices
    // both legs before anything starts, whichever modality follows.
    const budget: Budget = {
      upfront_micro: total, upfront_usd: total / 1_000_000,
      conditional_refund_micro: discover.max_cost_micro,
      conditional_refund_usd: discover.max_cost_micro / 1_000_000,
      refund_condition: "Discovery fee refunded when the linked annotate job settles (completes, fails, or is cancelled after starting); not refunded if discovery is abandoned or the annotate is cancelled while uploading. An empty discovery settles at $0.",
      final_cost_micro: annotate.max_cost_micro, final_cost_usd: annotate.max_cost_micro / 1_000_000,
      temporarily_required_balance_micro: total, temporarily_required_balance_usd: total / 1_000_000,
    };
    return print(
      { discover_max_cost_micro: discover.max_cost_micro, annotate_max_cost_micro: annotate.max_cost_micro,
        max_cost_micro: total, max_cost_usd: total / 1_000_000,
        net_max_cost_micro: annotate.max_cost_micro, net_max_cost_usd: annotate.max_cost_micro / 1_000_000,
        budget,
        balance_micro: discover.balance_micro, balance_usd: discover.balance_usd,
        affordable: discover.balance_micro >= total, breakdown: annotate.breakdown, approved_files: approvedFiles(files) },
      `Final cost up to ${dollarsCeil(annotate.max_cost_micro)} (discovery included). Upfront ${dollarsCeil(total)} is temporarily required from balance: ${dollarsCeil(discover.max_cost_micro)} discovery, refunded when the linked annotate settles, plus ${dollarsCeil(annotate.max_cost_micro)} annotation. Balance: ${balanceFor(discover.balance_micro, total)}. You pay only for processed frames; an annotation that finds zero objects in the whole dataset settles at $0.`);
  }
  const data = await estimate(settings(files, o));
  const parts = [data.breakdown.video_frames ? `${data.breakdown.video_frames} video frames` : "",
    data.breakdown.images ? `${data.breakdown.images} images` : ""].filter(Boolean).join(" + ");
  print({ ...data, approved_files: approvedFiles(files) }, `Up to ${dollarsCeil(data.max_cost_micro)}${parts ? ` (${parts})` : ""}. Balance: ${balanceFor(data.balance_micro, data.max_cost_micro)}. You pay only for processed frames; an annotation that finds zero objects in the whole dataset settles at $0.`);
});


/** Authorize a real cap: explicit --max-cost, or interactive confirmation
 *  of the estimated maximum. JSON/non-interactive always requires the flag,
 *  even on a pseudoterminal. Returns the cap in microdollars. */
function requireCapWhenNonInteractive(maxCostUsd: number | undefined) {
  if (maxCostUsd === undefined && (jsonMode() || !process.stdin.isTTY || !process.stdout.isTTY))
    throw new CliError("--max-cost is required in JSON and non-interactive mode. Estimate first, then pass the authorized cap.", 2, "max_cost_required");
}

async function authorize(maxCostUsd: number | undefined, estimateMicro: () => Promise<{ total: number; balance: number }>): Promise<number> {
  if (maxCostUsd !== undefined) return maxCostUsd; // money() already parses to microdollars
  requireCapWhenNonInteractive(maxCostUsd);
  const { total, balance } = await estimateMicro();
  drawing?.release(); // nothing may redraw over the question
  const { createInterface } = await import("node:readline/promises");
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await Promise.race([
      rl.question(`Maximum charge: ${dollarsCeil(total)}\nAvailable balance: ${balanceFor(balance, total)}\nContinue? [y/N] `),
      new Promise<string>((resolve) => rl.once("close", () => resolve(""))),
    ]);
    if (!/^y(es)?$/i.test(answer.trim()))
      throw new CliError("Cancelled. Nothing was charged.", 1, "cancelled");
  } finally { rl.close(); }
  // Authorize exactly the displayed (cent-rounded) maximum, so repeating
  // the run with --max-cost <displayed> resumes the same job instead of
  // creating and charging a second one.
  return -centsBelow(-total) * CENT;
}

program.command("discover")
  .argument("<input>", INPUT)
  .option("--frames <n>", "frames to look at, 1 to 20; discovery is a flat $0.25, refunded when the linked annotate job settles (completes, fails, or is cancelled after starting; not if cancelled while uploading)", integer, 20)
  .option("--standalone", "pay the flat $0.25 with no refund: by default discovery is included, so annotating from its discovery_id refunds the fee (an abandoned discovery still pays it)")
  .option("--max-cost <usd>", "cap on the upfront amount this command may take (the $0.25 discovery fee, refunded later only if annotated); required in JSON/non-interactive mode, confirmed interactively otherwise", money)
  .option("--no-wait", "submit the job and return at once: the job ID in human mode, the full job object in JSON mode")
  .option("--expect-files <path>", "JSON approved file list [{name,size,mtime}]; refuse if the input no longer resolves to exactly that set")
  .action(async (input, o: { frames: number; maxCost?: number; wait: boolean; standalone?: boolean; expectFiles?: string }) => {
    const started = Date.now();
    requireCapWhenNonInteractive(o.maxCost); // before any download
    ui().plan(["upload", "discover"]);
    const files = await collectApproved(input, o.expectFiles);
    // Included by default: the agent-guided flow (discover, choose classes,
    // annotate --discovery-id) earns the refund; --standalone opts out.
    const config = discoverSettings(files, o.frames, !o.standalone);
    const cap = await authorize(o.maxCost, async () => {
      const est = await estimate(config);
      return { total: est.max_cost_micro, balance: est.balance_micro };
    });
    let key = jobKey([config, files.map((f) => [f.source, f.mtime]), cap]);
    let submitConfig = config;
    if (!o.standalone) {
      // Upgrade compatibility: before included-by-default, a plain
      // `discover` sent included:false, so its idempotency key hashed a
      // different config. Repeating that command now must resume the
      // already-paid standalone discovery, never silently re-run and
      // re-charge it. The legacy job keeps its standalone terms (no
      // refund); its config in the output says so.
      const legacyConfig = discoverSettings(files, o.frames, false);
      const legacyKey = jobKey([legacyConfig, files.map((f) => [f.source, f.mtime]), cap]);
      if (await resumableJob(legacyKey)) { submitConfig = legacyConfig; key = legacyKey; }
    }
    const job = await submit(submitConfig, files, key, cap);
    if (!o.wait) return print({ ...job, timings: mergedTimings(job, started, "not_applicable") }, job.id);
    const done = await follow(job.id, "re-run the same discover command (same --max-cost) to resume this discovery.");
    const concepts = done.report?.concepts ?? [];
    // Candidate fields come from the API view when present; an older API
    // simply omits them and the summary keeps its previous shape.
    const summary = { ...done, concepts, discovery_id: done.discovery_id ?? done.id,
      ...(done.candidates ? { candidates: done.candidates } : {}),
      ...(done.suggested ? { suggested: done.suggested } : {}),
      ...(done.experimental_suggestion ? { experimental_suggestion: done.experimental_suggestion } : {}),
      ...(done.reusable !== undefined ? { reusable: done.reusable } : {}),
      ...(done.reusable_unavailable_reason !== undefined ? { reusable_unavailable_reason: done.reusable_unavailable_reason } : {}),
      ...(done.linked_annotate_job_id !== undefined ? { linked_annotate_job_id: done.linked_annotate_job_id } : {}),
      ...(done.experimental_suggestion_note ? { experimental_suggestion_note: done.experimental_suggestion_note } : {}),
      ...(done.evidence ? { evidence: done.evidence } : {}),
      ...(done.expires_at ? { expires_at: done.expires_at } : {}),
      ...(done.max_classes ? { max_classes: done.max_classes } : {}),
      cost_used_micro: done.used_micro, cost_used_usd: done.used_usd,
      timings: mergedTimings(done, started, "not_applicable") };
    const expiry = done.expires_at ? ` Reusable until ${new Date(done.expires_at * 1000).toISOString()}.` : "";
    const next = done.suggested?.length
      ? `Next: spyglass annotate --discovery-id ${summary.discovery_id} --objects "${done.suggested.join(",")}" --max-cost <cap> (choose up to ${done.max_classes ?? 10} classes; no re-upload).${expiry}`
      : `Discovery: ${summary.discovery_id}.${expiry}`;
    print(summary, concepts.length
      ? [...concepts.map((c) => `${c.name}  (${Object.keys(c.categories).map((group) => `${group}, `).join("")}seen in ${c.frames_seen} frame(s)${c.verified ? ", verified" : ""})`),
        `Used ${dollars(done.used_micro)}.`, next]
      : [`No objects discovered. Used ${dollars(done.used_micro)}.`, next]);
  });

/** The widened-interval warning, from the engine's own sampling account in
 *  the completed job's report. Emitted before the dataset download starts
 *  (and repeated in the final summary), so nobody learns the effective
 *  spacing only after downloading. It cannot be known before the job runs:
 *  durations live in the media, which only the engine probes, and the CLI
 *  does not duplicate the allocator to guess. */
function warnIntervalNotHonoured(done: Job) {
  const s = done.report?.sampling;
  if (!s || s.interval_honoured !== false) return;
  progress("interval_not_honoured",
    { job: done.id, requested_interval_seconds: s.requested_interval_seconds,
      effective_interval_seconds: s.effective_interval_seconds, reason: s.reason,
      budget_frames: s.budget_frames, allocated_frames: s.allocated_frames },
    `Warning: requested interval ${s.requested_interval_seconds}s was not honoured; ` +
    `effective spacing is ${s.effective_interval_seconds}s (${s.reason}). ` +
    `Raise --frames or accept the wider spacing.`);
}

async function datasetSummary(done: Job, output: string, o: Options, started: number, extra: object = {}) {
  const balance = await json<{ balance_micro: number; balance_usd: number }>("/v1/balance").catch(() => null);
  const elapsed = Math.round((Date.now() - started) / 1000);
  const delivered = done.report!.images;
  const removed = done.report!.near_duplicates_removed ?? 0;
  // Planned total is the job config: for photos the API plans one output
  // per photo regardless of the video --frames cap.
  const requested = done.config?.frames ?? o.frames;
  const summary = { ...done, output, format: o.format, requested_frames: requested,
    delivered_frames: delivered, similar_frames_removed: removed,
    preview: done.report!.preview ? `${output}/${done.report!.preview}` : null,
    ...(done.report!.sampling ? { sampling: done.report!.sampling } : {}),
    cost_used_micro: done.used_micro, cost_used_usd: done.used_usd,
    balance_micro: balance?.balance_micro ?? null, balance_usd: balance?.balance_usd ?? null,
    elapsed_seconds: elapsed, timings: mergedTimings(done, started), ...extra };
  const duration = elapsed >= 60 ? `${Math.floor(elapsed / 60)}m ${elapsed % 60}s` : `${elapsed}s`;
  const human = [
    "Dataset ready",
    `Frames: ${delivered} delivered of ${requested} requested${removed ? ` (${removed} similar removed)` : ""}`,
    `Format: ${o.format}  Objects: ${done.report!.objects}  Time: ${duration}`,
    `Cost: ${dollars(done.used_micro)}${balance ? `  Balance: ${dollars(balance.balance_micro)}` : ""}`,
    ...(summary.preview ? [`Preview: ${summary.preview}`] : []),
    ...(done.report!.split?.evaluation_ready === false
      ? ["Unsplit dataset. Split by source before evaluation."] : []),
    ...((done.report!.classes_without_annotations?.length)
      ? [`Warning: no annotations for: ${done.report!.classes_without_annotations.join(", ")}`] : []),
    ...((done.report!.images_without_detections?.length)
      ? [`Warning: ${done.report!.images_without_detections.length} image(s) without detections (kept as negatives).`] : []),
    ...(done.report!.sampling?.interval_honoured === false
      ? [`Warning: requested interval ${done.report!.sampling.requested_interval_seconds}s was not honoured; ` +
         `effective spacing ${done.report!.sampling.effective_interval_seconds}s (${done.report!.sampling.reason}).`] : []),
    `Report: ${output}/report.json`,
    "Annotations are model-generated, not human reviewed.",
  ];
  return { summary, human };
}

annotation(program.command("annotate"))
  .option("--max-cost <usd>", "cap on the upfront amount this command may take; with --objects auto it covers discovery plus annotation before the discovery refund, with --discovery-id only the annotate leg (refund on top); required in JSON/non-interactive mode, confirmed interactively otherwise", money)
  .option("--output <dir>", "where to put the dataset", "./dataset")
  .option("--no-wait", "submit the job and return at once: the job ID in human mode, the full job object in JSON mode (with --objects auto, discovery runs first and the object also has discovered_objects)")
  .action(async (input, o: Options) => {
    const started = Date.now();
    requireCapWhenNonInteractive(o.maxCost); // before any download
    checkObjects(o.objects, o.prompt);
    checkDiscoveryInput(input, o);
    await checkOutput(o.output);
    if (o.discoveryId) {
      // Agent-guided: classes chosen from the discovery candidates, media
      // reused server-side. No collect, no upload — POST the job with the
      // discovery_id and start it. The cap covers the annotate leg; an
      // included discovery's fee is refunded on top when this settles
      // (completes, fails, or is cancelled after starting).
      ui().plan(["label", "export"]);
      const config = discoverySettings(o);
      const budget = await authorize(o.maxCost, async () => {
        const est = await estimate(config);
        return { total: est.max_cost_micro, balance: est.balance_micro };
      });
      o.maxCost = budget;
      const key = jobKey([config, resolve(o.output), o.maxCost]);
      const job = await submit(config, [], key, budget);
      if (!o.wait) return print({ ...job, discovery_id: o.discoveryId, timings: mergedTimings(job, started) }, job.id);
      const done = await follow(job.id, "re-run the same annotate --discovery-id command (same --max-cost and --output) to resume this annotation, or download it when done.");
      warnIntervalNotHonoured(done);
      const output = await download(done.id, o.output);
      const partial = done.report!.failures.length;
      const { summary, human } = await datasetSummary(done, output, o, started,
        { discovery_id: o.discoveryId });
      if (partial) human.push(`${partial} inputs failed; see report.json.`);
      print(summary, human);
      if (partial) process.exitCode = 1;
      return;
    }
    ui().plan(o.objects.trim() === "auto" ? ["upload", "discover", "label", "export"] : ["upload", "label", "export"]);
    const files = await collectApproved(input, o.expectFiles);
    let objects = o.objects;
    let budget = await authorize(o.maxCost, async () => {
      if (o.objects.trim() === "auto") {
        const [d, a] = await Promise.all([
          estimate(discoverSettings(files, o.discoverFrames, true)),
          estimate({ ...settings(files, o), objects: ["object"] })]);
        return { total: d.max_cost_micro + a.max_cost_micro, balance: d.balance_micro };
      }
      const est = await estimate(settings(files, o));
      return { total: est.max_cost_micro, balance: est.balance_micro };
    });
    o.maxCost = budget;
    let discovered: Concept[] | undefined;
    let discoveryJobId: string | undefined;
    let discoveryTimings: Timings | undefined;
    // An auto run's annotate key depends only on files and options, never on
    // the discovered objects: a repeat finds the existing annotation before
    // any discovery is redone, so an expired discovery can never re-charge
    // the hold or spawn a second annotation with different objects.
    const autoKey = o.objects.trim() === "auto"
      ? jobKey([{ format: o.format, frames: o.frames, dedup: o.dedup ?? null, interval: o.interval ?? null,
          discoverFrames: o.discoverFrames }, files.map((f) => [f.source, f.mtime, f.size]), resolve(o.output), o.maxCost, "auto-annotate"])
      : null;
    const existing = autoKey ? await resumableJob(autoKey) : null;
    if (existing) {
      // An asset-linked annotate (created from a discovery_id) reads the
      // discovery's retained inputs: resuming it uploads nothing, even in
      // uploading. A legacy classic annotate (pre-single-upload CLI, no
      // asset_job) still expects its own copy, so it gets the files.
      const assetLinked = Boolean(existing.config?.asset_job ?? existing.config?.discovery_id);
      const job = await submit(existing.config ?? settings(files, o), assetLinked ? [] : files,
        autoKey!, existing.reserved_micro);
      if (!o.wait) return print({ ...job, discovered_objects: job.config?.objects ?? existing.config?.objects ?? [], timings: mergedTimings(job, started) }, job.id);
      const done = await follow(job.id, "re-run the same annotate --objects auto command (same --max-cost and --output) to resume this annotation, or download it when done.");
      warnIntervalNotHonoured(done);
      const output = await download(done.id, o.output);
      const partial = done.report!.failures.length;
      const { summary, human } = await datasetSummary(done, output, o, started,
        { discovered_objects: done.config?.objects ?? [] });
      if (partial) human.push(`${partial} inputs failed; see report.json.`);
      print(summary, human);
      if (partial) process.exitCode = 1;
      return;
    }
    if (o.objects.trim() === "auto") {
      const [discoverEst, annotateEst] = await Promise.all([
        estimate(discoverSettings(files, o.discoverFrames, true)),
        estimate({ ...settings(files, o), objects: ["object"] }),
      ]);
      if (discoverEst.max_cost_micro + annotateEst.max_cost_micro > budget)
        throw new CliError(
          `This run needs up to ${dollarsCeil(discoverEst.max_cost_micro + annotateEst.max_cost_micro)} authorized (${dollarsCeil(annotateEst.max_cost_micro)} net), above --max-cost ${authorized(budget)}. Nothing was charged.`,
          4, "over_max_cost");
      const config = discoverSettings(files, o.discoverFrames, true);
      const key = jobKey([config, files.map((f) => [f.source, f.mtime]), "auto", budget]);
      // The balance must cover the discovery hold plus the annotation leg
      // upfront, or the user gets concepts and no dataset.
      if (!(await resumableJob(key))
          && discoverEst.balance_micro < discoverEst.max_cost_micro + annotateEst.max_cost_micro)
        throw new CliError(
          `This run needs up to ${dollarsCeil(discoverEst.max_cost_micro + annotateEst.max_cost_micro)} authorized but the balance is ${dollarsFloor(discoverEst.balance_micro)}. Nothing was charged.`,
          4, "insufficient_balance");
      const discoverJob = await submit(config, files, key, discoverEst.max_cost_micro);
      const done = await follow(discoverJob.id, "re-run the same annotate --objects auto command (same --max-cost and --output): it resumes this discovery and continues to annotation. Do not download the discovery job.");
      // The discovery job keeps its own timings (its wall is the API
      // clock's, not this command's); the upload snapshot is what this
      // command had sent up to here, before any annotate leg.
      discoveryTimings = { ...(done.timings ?? done.report?.timings ?? {}),
        client_upload_seconds: clientClock.uploaded ? round3(clientClock.uploadSeconds) : null,
        client_download_seconds: null,
        unavailable: { ...(done.timings?.unavailable ?? done.report?.timings?.unavailable ?? {}),
          client_download_seconds: "not_applicable",
          ...(clientClock.uploaded ? {} : { client_upload_seconds: "no_upload_this_command" }) } };
      if (clientClock.uploaded) delete discoveryTimings.unavailable!.client_upload_seconds;
      discovered = (done.report?.concepts ?? [])
        .filter((c) => c.verified !== false)
        .sort((a, b) => b.frames_seen - a.frames_seen
        || Number(b.verified === true) - Number(a.verified === true)
        || Object.values(b.categories).reduce((x, y) => x + y, 0) - Object.values(a.categories).reduce((x, y) => x + y, 0)
        || a.name.localeCompare(b.name))
        .slice(0, 10);
      if (!discovered.length)
        throw new CliError(`Discovery found no ${jsonMode() ? "concepts" : "objects"} to annotate. ${done.used_micro ? `Discovery cost ${dollars(done.used_micro)}; no annotation was charged.` : "Nothing was charged."}`, 1, "no_concepts", done.id);
      objects = discovered.map((c) => c.name).join(",");
      discoveryJobId = done.id;
      budget -= done.used_micro ?? discoverEst.max_cost_micro;
      progress("discovered", { job: done.id, objects: discovered.map((c) => c.name), cost_used_micro: done.used_micro },
        `discovered: ${objects}`);
      if (annotateEst.max_cost_micro > budget)
        throw new CliError(
          `Annotation can cost ${dollarsCeil(annotateEst.max_cost_micro)} but only ${dollarsFloor(budget)} remains of --max-cost ${authorized(o.maxCost!)}. Stopping before annotation.`,
          4, "over_max_cost", done.id);
    }
    // Auto's second leg reuses the discovery's retained inputs through
    // discovery_id, exactly like agent-guided: the files were uploaded
    // once, for discovery, and are never sent again. The server sets
    // included_discovery_job and asset_job from it, so the included-fee
    // refund, the one-annotate-per-discovery link and input retention
    // behave as before. Explicit objects upload their files as always.
    const specs = discovered ? discovered.map((c) => c.name) : undefined;
    const annotate = settings(files, o, specs);
    const config = discoveryJobId
      ? discoverySettings({ ...o, discoveryId: discoveryJobId }, specs)
      : annotate;
    // The same command on the same files resumes the same job; it is never billed twice. --output marks a new run.
    // Auto runs key on files+options only (autoKey, looked up before any
    // discovery); explicit objects key on the full config minus the link.
    const key = autoKey ?? jobKey([annotate, files.map((f) => [f.source, f.mtime]), resolve(o.output), o.maxCost]);
    const job = await submit(config, discoveryJobId ? [] : files, key, budget);
    if (!o.wait) return print({ ...job, timings: mergedTimings(job, started),
      ...(discovered ? { discovered_objects: discovered.map((c) => c.name) } : {}),
      ...(discoveryTimings ? { discovery_timings: discoveryTimings } : {}) }, job.id);
    const done = await follow(job.id, "re-run the same annotate command (same --max-cost and --output) to resume this annotation, or download it when done.");
    warnIntervalNotHonoured(done);
    const output = await download(done.id, o.output);
    const partial = done.report!.failures.length;
    const { summary, human } = await datasetSummary(done, output, o, started,
      { ...(discovered ? { discovered_objects: discovered.map((c) => c.name) } : {}),
        ...(discoveryTimings ? { discovery_timings: discoveryTimings } : {}) });
    if (partial) human.push(`${partial} inputs failed; see report.json.`);
    print(summary, human);
    if (partial) process.exitCode = 1;
  });

program.command("limits").action(async () => {
  const [me, balance, jobs] = await Promise.all([
    json<{ user_id: string; email: string | null }>("/v1/me"),
    json<{ balance_micro: number; balance_usd: number; unit: string }>("/v1/balance"),
    json<{ jobs: Job[] }>("/v1/jobs?active=1"),
  ]);
  const active = jobs.jobs.filter((j) => ["uploading", "queued", "processing"].includes(j.state));
  const data = { user_id: me.user_id, email: me.email, balance_micro: balance.balance_micro, balance_usd: balance.balance_usd, unit: balance.unit, active_jobs: active.length, active_job_ids: active.map((j) => j.id) };
  print(data, `${me.email ?? me.user_id}: ${dollars(balance.balance_micro)} balance, ${active.length} active job(s)${active.length ? " (" + data.active_job_ids.join(", ") + ")" : ""}.`);
});
program.command("doctor").action(async () => {
  const checks: Record<string, unknown> = { version: program.version(), node: process.version, json_mode: jsonMode(), reachable: false, authenticated: false };
  let dnsFailure: { hostname: string; code: string } | undefined;
  try {
    checks.api = await apiUrl();
    // URL.hostname keeps IPv6 brackets ("[::1]"); lookup would treat them as part of the name.
    const hostname = new URL(checks.api as string).hostname.replace(/^\[(.*)\]$/, "$1");
    // Local DNS is diagnostic only, never the verdict: fetch may resolve through an env
    // proxy while local lookup fails, so the HTTP probe below decides reachability.
    if (isIP(hostname)) {
      checks.dns = { hostname, addresses: [hostname] };
    } else {
      try {
        const addresses = await lookup(hostname, { all: true });
        checks.dns = { hostname, addresses: addresses.map((a) => a.address) };
      } catch (error) {
        const code = (error as { code?: string }).code ?? "unknown";
        checks.dns = { hostname, error: code };
        dnsFailure = { hostname, code };
      }
    }
    await json("/", undefined, {}, true);
    checks.reachable = true;
    if (dnsFailure)
      checks.hint = `Local DNS could not resolve ${dnsFailure.hostname} (${dnsFailure.code}), but the API answered over HTTP — resolution is likely handled by a proxy. No action needed.`;
  } catch (error) {
    checks.problem = error instanceof Error ? error.message : String(error);
    if (dnsFailure)
      checks.problem += ` Local DNS lookup also failed (${dnsFailure.code} for ${dnsFailure.hostname}); check DNS/VPN/proxy on this machine.`;
    print(checks, `spyglass ${checks.version}: ${checks.problem}`);
    process.exitCode = error instanceof CliError && ["no_api", "bad_api_url", "insecure_api"].includes(error.code) ? error.exit : 1;
    return;
  }
  try {
    const me = await json<{ user_id: string; email: string | null }>("/v1/me");
    checks.authenticated = true; checks.user_id = me.user_id; checks.email = me.email;
  } catch (error) {
    checks.problem = error instanceof Error ? error.message : String(error);
    print(checks, `spyglass ${checks.version}: ${checks.api} reachable, but ${checks.problem}${checks.hint ? " " + checks.hint : ""}`);
    process.exitCode = error instanceof CliError ? error.exit : 1;
    return;
  }
  print(checks, `spyglass ${checks.version} on node ${process.version}: ${checks.api} reachable, logged in as ${checks.email ?? checks.user_id}.${checks.hint ? " " + checks.hint : ""}`);
});
program.command("jobs").action(async () => {
  const data = await json<{ jobs: Job[] }>("/v1/jobs");
  const lines = data.jobs.map((j) => `${j.id}  ${j.state}  ${j.used_micro == null ? dollarsCeil(j.reserved_micro) : dollars(j.used_micro)}`);
  print(data, lines.length ? lines : "No jobs.");
});
program.command("status").argument("<job>", "job id, listed by spyglass jobs").action(async (id) => {
  const job = await json<Job>(`/v1/jobs/${encodeURIComponent(id)}`);
  const at = job.progress && job.state === "processing"
    ? `  ${job.progress.stage}${job.progress.frames_total ? ` ${job.progress.frames_processed}/${job.progress.frames_total}` : ""}` : "";
  print(job, `${job.id}  ${job.state}${at}${job.error ? "  " + job.error : ""}`);
});
program.command("evidence").argument("<job>", "discovery job id, listed by spyglass jobs").action(async (id) => {
  // Detailed discovery evidence on demand: the full stored block (every
  // caption phrase and span), owner-only and inside the same 24-hour
  // retention as the job. Costs nothing. Pipe it through jq instead of
  // reading it whole: the compact summary already rides in discover and
  // status output as `evidence`.
  const data = await json<{ id: string; evidence: { counts?: Record<string, number> } }>(
    `/v1/jobs/${encodeURIComponent(id)}/evidence`);
  const counts = data.evidence?.counts;
  print(data, counts
    ? `${data.id}  evidence: ${counts.parsed_phrases ?? counts.phrases ?? 0} parsed phrases, ${counts.spans ?? 0} spans, ${counts.dropped_spans ?? 0} dropped, ${counts.parsed_phrases_without_spans ?? counts.phrases_without_spans ?? 0} parsed phrases without spans. Use --json for the full block.`
    : `${data.id}  evidence recorded. Use --json for the full block.`);
});
program.command("download").argument("<job>", "job id, listed by spyglass jobs").option("--output <dir>", "folder for the dataset; must be empty or new", "./dataset").action(async (id, o) => {
  await checkOutput(o.output);
  ui().plan(["label", "export"]);
  await follow(encodeURIComponent(id), `re-run spyglass download ${id} to keep waiting for the same job.`);
  const output = await download(encodeURIComponent(id), o.output);
  print({ id, output }, `Saved to ${output}`);
});
program.command("cancel").argument("<job>", "job id, listed by spyglass jobs").action(async (id) => {
  const job = await json<Job>(`/v1/jobs/${encodeURIComponent(id)}/cancel`, {});
  print(job, `${job.id} cancelled. Used ${dollars(job.used_micro)}.`);
});

describe(program);

const wantsJson = () => !process.argv.includes("--no-json") && (process.argv.includes("--json") || !process.stdout.isTTY);
for (const command of [program, ...program.commands]) {
  command.configureOutput({ outputError: (str, write) => { if (!wantsJson()) write(terminalLines([str.replace(/\n$/, "")])); } });
}
// A bare `spyglass` welcomes a person with a short start screen; everyone else still gets the usage error.
const greeting = process.argv.length === 2 ? startScreen() : "";
if (greeting) {
  process.stdout.write(greeting);
} else program.parseAsync().catch((error) => {
  if (error.code?.startsWith?.("commander.")) {
    if (error.exitCode === 0) process.exit(0);
    if (wantsJson()) {
      const message = String(error.message).replace(/^error: /, "");
      process.stdout.write(jsonLine({ error: { code: "usage", message, hint: "Run spyglass --help for usage." } }));
    }
    process.exit(2);
  }
  drawing?.close(false);
  const exit = error instanceof BaseCliError ? error.exit : 1;
  const hint = error instanceof BaseCliError ? error.hint ?? HINTS[error.code]?.hint : undefined;
  const next = error instanceof BaseCliError ? error.next : undefined;
  const detail = {
    error: {
      code: error.code ?? "error",
      message: error.message,
      hint,
      next,
      ...(error instanceof BaseCliError && error.reason !== undefined ? { reason: error.reason } : {}),
      ...(error instanceof BaseCliError && error.reasons !== undefined ? { reasons: error.reasons } : {}),
      ...(error instanceof BaseCliError && error.retry_after_seconds !== undefined ? { retry_after_seconds: error.retry_after_seconds } : {}),
    },
    job: error.job,
  };
  if (jsonMode()) process.stdout.write(jsonLine(detail));
  else {
    const lines = [`error: ${error.message}`];
    if (hint) lines.push(hint);
    if (next) lines.push(`Next: ${next}`);
    process.stderr.write(terminalLines(lines));
  }
  process.exit(exit);
});
