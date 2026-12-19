/** spyglass API v1: auth, balance, jobs, temporary files. The GPU is only reached from here. */

import { verifyConcepts } from "./verify.js";
import { BillingFail, createCheckout, handleStripeWebhook, reconcilePayments } from "./billing.js";
import { PRICING, dollars, dollarsCeil, dollarsFloor, imagesMicro, usd, videoFramesMicro } from "./pricing.js";
import favicon from "../../src/app/favicon.ico";
import iconSvg from "../../src/app/icon.svg";
import radii from "../../src/app/tokens.css";
import logo from "./assets/spyglass-logo.svg";
import antigravityIcon from "./assets/antigravity.svg";
import claudeCodeIcon from "./assets/claude-code.svg";
import codexIcon from "./assets/codex.svg";
import shoreScene from "./generated/shore-scene";

export interface Env {
  DB: D1Database;
  FILES: R2Bucket;
  ADMIN_SECRET: string;
  INVITE_SECRET?: string;
  RUNNER_SECRET: string;
  RUNNER_URL: string;
  DISCOVER_URL?: string; // Modal discover submit URL; discover jobs fail cleanly (nothing charged) when unset
  AI?: { run: (model: string, input: unknown) => Promise<unknown> }; // Workers AI binding, Clef-2 verification
  DAILY_UNIT_CAP: string; // per account
  GLOBAL_DAILY_UNIT_CAP?: string; // infrastructure protection, all accounts
  GLOBAL_MONTHLY_UNIT_CAP?: string;
  MONTHLY_UNIT_CAP: string;
  RESEND_API_KEY?: string;
  MAIL_FROM?: string; // needs a domain verified in Resend
  RESULT_FILE_RATE_LIMIT?: string;
  DEVICE_POLL_RATE_LIMIT?: string;
  INCLUDED_DISCOVER_PER_DAY?: string; // anti-abuse cap, default LIMITS.includedDiscoverPerDay
  STRIPE_SECRET_KEY?: string; // top-up checkout; unset = billing_not_configured, rest of the API unaffected
  STRIPE_WEBHOOK_SECRET?: string; // signing secret of the Stripe webhook endpoint
  STRIPE_API_BASE_URL?: string; // test seam only; production leaves unset
  BILLING_SUCCESS_URL?: string; // where Checkout returns after payment
  BILLING_CANCEL_URL?: string;
}

// The one canonical API host. Invite links are always minted here, never on
// the host that happened to receive the issuance: the workers.dev hostname
// reaches this same Worker (and stays enabled, so links and tokens already
// issued there keep working), but a new link must not be born on it just
// because the admin page was opened there.
const API_ORIGIN = "https://api.spyglass.run";
// A hosted job may produce at most this many frames; the engine bound it with a
// hard runner timeout (60 minutes annotate, 20 discover) and no retries, so a bigger
// job could not finish and would be billed for work thrown away. The local
// engine accepts more (engine/spyglass_engine/pipeline.py MAX_FRAMES = 5000)
// because a local run has no wall clock and no one else's capacity to respect.
// The numbers differ on purpose: this one governs what the API promises and
// prices, that one only rejects absurd local input. Do not "reconcile" them.
const LIMITS = { files: 200, fileBytes: 2 * 1024 ** 3, jobBytes: 2 * 1024 ** 3, partBytes: 50 * 1024 ** 2, frames: 2000, concepts: 10, activeJobs: 4, perMinute: 600, resultFilesPerMinute: 5000, discoverFrames: 20, includedDiscoverPerDay: 10 };
const FORMATS = ["coco", "yolo", "yolo-seg"];
/** Included-discovery executions per account per day; server-configurable. */
const includedDiscoverPerDay = (env: Env) => {
  // Blank is not zero (Number("") === 0 would silently disable included
  // discovery); zero itself stays a deliberate operator choice.
  const configured = env.INCLUDED_DISCOVER_PER_DAY?.trim() ? Number(env.INCLUDED_DISCOVER_PER_DAY) : NaN;
  return Number.isSafeInteger(configured) && configured >= 0 ? configured : LIMITS.includedDiscoverPerDay;
};
/** Unit caps, in produced frames/images, from [vars].
 *
 *  A missing or malformed value used to reach the reservation as NaN, and
 *  NaN compares as NULL in SQLite: every `WHERE` in the atomic reservation
 *  became false, so job creation failed closed with the generic
 *  limit_reached message and nothing anywhere said why. An empty string was
 *  worse — Number("") is 0, a cap of zero. Both now fall back to the
 *  documented wrangler.toml value and say so once per isolate, which is the
 *  same treatment INCLUDED_DISCOVER_PER_DAY above already gets. */
const UNIT_CAPS = {
  daily: { env: "DAILY_UNIT_CAP", fallback: 10_000 },
  monthly: { env: "MONTHLY_UNIT_CAP", fallback: 20_000 },
  globalDaily: { env: "GLOBAL_DAILY_UNIT_CAP", fallback: 50_000 },
  globalMonthly: { env: "GLOBAL_MONTHLY_UNIT_CAP", fallback: 500_000 },
} as const;
const warnedCaps = new Set<string>();
const unitCap = (name: keyof typeof UNIT_CAPS, value: string | undefined) => {
  // Zero is a deliberate kill switch and stays honoured; empty is not zero,
  // it is a var someone blanked, and Number("") === 0 would hide that.
  const configured = value?.trim() ? Number(value) : NaN;
  if (Number.isSafeInteger(configured) && configured >= 0) return configured;
  const { env: variable, fallback } = UNIT_CAPS[name];
  if (!warnedCaps.has(variable)) {
    warnedCaps.add(variable);
    console.error(`Invalid ${variable} (${JSON.stringify(value)}): using ${fallback}. Check the [vars] in wrangler.toml.`);
  }
  return fallback;
};
const VIDEO = /\.(mp4|mov|mkv|webm|avi)$/i;
const MEDIA = /\.(jpe?g|png|webp|bmp|mp4|mov|mkv|webm|avi)$/i;
const RETENTION = 24 * 3600;
const STUCK = 45 * 60; // uploading with no progress
const PROCESSING_LIMIT = 75 * 60; // runner timeout is 60 minutes; allow result delivery after it
// Initial per-kind queue limits, to be revised from production telemetry;
// they are not measured optima. A discover job is short and blocks the
// annotate that follows it, so it gives up sooner than an annotate job.
const DISCOVER_QUEUE_LIMIT = 30 * 60;
const ANNOTATE_QUEUE_LIMIT = 75 * 60;

type FileSpec = { name: string; size: number };
/** One class to label: a plain name, or a class with the single detection
 *  prompt the calling agent chose for it. The class is what the dataset
 *  carries; the prompt is only what the model is asked to find. */
type ObjectSpec = string | { class: string; prompt: string };
type Config = { kind: "annotate" | "discover"; objects: ObjectSpec[]; format: string; frames: number; dedup: number | null; interval: number | null; included?: boolean; images?: number; included_discovery_job?: string; discovery_refund_micro?: number; asset_job?: string };
type Job = { id: string; user_id: string; state: string; config: string; files: string; reserved: number; used: number | null; unit: string; error: string | null; report: string | null; progress: string | null; callback_hash: string | null; created_at: number; updated_at: number; purged_at: number | null; queued_at_ms: number | null; dispatched_at_ms: number | null; processing_at_ms: number | null; finished_at_ms: number | null };

/** Optional structured recovery detail on an error. Additive only: the
 *  {error:{code,message}} shape clients already parse never changes. */
type FailDetail = {
  /** Why a limit refused the request, when the server knows (see limit_reached). */
  reason?: string;
  /** Every limit found exhausted, when more than one applies. */
  reasons?: string[];
  /** Seconds until a retry can succeed, only when the window is known. */
  retry_after_seconds?: number;
  /** Response headers to send with the error (Retry-After, RateLimit-*). */
  headers?: Record<string, string>;
};

class Fail extends Error {
  constructor(public status: number, public code: string, message: string, public detail: FailDetail = {}) { super(message); }
}

const now = () => Math.floor(Date.now() / 1000);

/** Per-job stage timings, measured by three clocks and never summed:
 *  client fields are measured by the CLI, queue/verification/wall here,
 *  the rest by the runner/container (monotonic). Fields may overlap —
 *  queue_seconds (queued -> runner's first contact) includes dispatch,
 *  Modal queue, container start and model load, so model_load_seconds is
 *  a subset of it; first_inference_seconds / first_caption_batch_seconds
 *  (the whole first model call, ordinary work included) are subsets of
 *  annotation/caption and do not isolate warmup, so warmup_seconds stays
 *  null (not_isolated_from_first_call).
 *  wall_seconds is a measured clock span (created -> finished), not a
 *  sum of stages. An unmeasured field is null with its reason in
 *  `unavailable`, never 0. The engine's copy of this contract is
 *  spyglass_engine/timings.py; keep the field list in sync. */
const TIMING_FIELDS = ["client_upload_seconds", "queue_seconds", "queued_to_dispatch_seconds",
  "dispatch_to_process_seconds", "process_to_enter_seconds", "enter_to_first_contact_seconds",
  "model_load_seconds",
  "warmup_seconds", "first_inference_seconds", "first_caption_batch_seconds",
  "input_download_seconds", "frame_extraction_seconds", "caption_seconds",
  "verification_seconds", "annotation_seconds", "export_seconds", "output_upload_seconds",
  "client_download_seconds", "wall_seconds"] as const;
type Timings = Record<string, unknown> & { unavailable: Record<string, string> };
const round3 = (seconds: number) => Math.round(Math.max(0, seconds) * 1000) / 1000;

/** The canonical timings for a job: the runner's report values where they
 *  exist, queue/wall derived from the persisted transition instants, and
 *  explicit nulls with reasons for everything else (a running or failed
 *  job, a pre-instrumentation row, a stage that does not apply). Extra
 *  measured keys from the report (verification_calls, preview_seconds,
 *  legacy discover arrays) ride along untouched. */
function jobTimings(job: Job, report: Record<string, unknown> | null): Timings {
  const fromReport = (report?.timings && typeof report.timings === "object" && !Array.isArray(report.timings))
    ? report.timings as Record<string, unknown> : {};
  const reasons = (fromReport.unavailable && typeof fromReport.unavailable === "object" && !Array.isArray(fromReport.unavailable))
    ? { ...(fromReport.unavailable as Record<string, string>) } : {};
  const timings: Timings = { unavailable: reasons };
  for (const [key, value] of Object.entries(fromReport))
    if (key !== "unavailable" && !(TIMING_FIELDS as readonly string[]).includes(key)) timings[key] = value;
  for (const field of TIMING_FIELDS) {
    const value = fromReport[field];
    timings[field] = typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
    if (timings[field] !== null) delete reasons[field];
    // A failed/cancelled job's stored report may be container
    // telemetry only; its unmeasured stages are job_not_completed,
    // never not_measured merely because that telemetry exists.
    else reasons[field] ??= field.startsWith("client_") ? "measured_by_client"
      : ["failed", "cancelled"].includes(job.state) ? "job_not_completed"
      : report ? "not_measured" : "job_not_completed";
  }
  if (job.queued_at_ms !== null && job.processing_at_ms !== null) {
    timings.queue_seconds = round3((job.processing_at_ms - job.queued_at_ms) / 1000);
    delete reasons.queue_seconds;
  } else {
    timings.queue_seconds = null;
    reasons.queue_seconds = job.queued_at_ms === null
      ? (job.state === "uploading" ? "not_queued_yet" : "transition_not_recorded")
      : "runner_not_started";
  }
  deriveQueueDecomposition(job, timings, reasons);
  if (job.finished_at_ms !== null) {
    // created_at is whole seconds, so the creation edge carries up to a
    // second of resolution; the finish edge is exact.
    timings.wall_seconds = round3(job.finished_at_ms / 1000 - job.created_at);
    delete reasons.wall_seconds;
  } else {
    timings.wall_seconds = null;
    reasons.wall_seconds = ["completed", "failed", "cancelled"].includes(job.state)
      ? "transition_not_recorded" : "job_not_finished";
  }
  return timings;
}

/** Queue decomposition: where queue_seconds actually went.
 *  queued_to_dispatch_seconds is API-clock only. dispatch_to_process_seconds
 *  (dispatch -> container process start; Modal capacity wait and container
 *  start combined, the split Modal never exposes per job) and
 *  enter_to_first_contact_seconds (enter finished -> runner's first contact)
 *  subtract a Modal-container instant from a Cloudflare instant: both clocks
 *  are NTP-synced, but a negative result is clock skew, not a duration, so
 *  it becomes null with reason clock_skew, never a clamped or invented
 *  number. A container process that predates the job was already warm: its
 *  start explains nothing about this job's wait, so both cross-clock fields
 *  are null with reason warm_container. process_to_enter_seconds is measured
 *  by the runner on its own clock and only validated here. Raw instants
 *  (dispatched_at_ms here, container_*_at_ms from the runner report) ride
 *  beside the durations so the derivation stays auditable. */
function deriveQueueDecomposition(job: Job, timings: Timings, reasons: Record<string, string>) {
  const stamp = (value: unknown) =>
    typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
  const processAt = stamp(timings.container_process_started_at_ms);
  const enterStartedAt = stamp(timings.container_enter_started_at_ms);
  const enterFinishedAt = stamp(timings.container_enter_finished_at_ms);
  timings.container_process_started_at_ms = processAt;
  timings.container_enter_started_at_ms = enterStartedAt;
  timings.container_enter_finished_at_ms = enterFinishedAt;
  timings.dispatched_at_ms = job.dispatched_at_ms;
  const set = (field: string, seconds: number | null, reason?: string) => {
    timings[field] = seconds;
    if (seconds !== null) delete reasons[field];
    else reasons[field] = reason ?? "not_measured";
  };
  const notYet = job.state === "uploading" ? "not_queued_yet" : "transition_not_recorded";
  if (job.queued_at_ms !== null && job.dispatched_at_ms !== null) {
    const delta = job.dispatched_at_ms - job.queued_at_ms;
    if (delta >= 0) set("queued_to_dispatch_seconds", round3(delta / 1000));
    else set("queued_to_dispatch_seconds", null, "clock_skew");
  } else set("queued_to_dispatch_seconds", null, notYet);
  const warm = processAt !== null && job.queued_at_ms !== null && processAt < job.queued_at_ms;
  if (processAt === null)
    set("dispatch_to_process_seconds", null,
      ["completed", "failed", "cancelled"].includes(job.state) ? "not_reported_by_runner" : "job_not_completed");
  else if (warm) set("dispatch_to_process_seconds", null, "warm_container");
  else if (job.dispatched_at_ms === null) set("dispatch_to_process_seconds", null, notYet);
  else if (processAt < job.dispatched_at_ms) set("dispatch_to_process_seconds", null, "clock_skew");
  else set("dispatch_to_process_seconds", round3((processAt - job.dispatched_at_ms) / 1000));
  if (processAt !== null && enterStartedAt !== null && enterStartedAt < processAt)
    set("process_to_enter_seconds", null, "clock_skew");
  // A runner-measured process_to_enter_seconds otherwise stands as reported.
  if (enterFinishedAt === null)
    set("enter_to_first_contact_seconds", null,
      ["completed", "failed", "cancelled"].includes(job.state) ? "not_reported_by_runner" : "job_not_completed");
  else if (warm) set("enter_to_first_contact_seconds", null, "warm_container");
  else if (job.processing_at_ms === null) set("enter_to_first_contact_seconds", null, "runner_not_started");
  else if (job.processing_at_ms < enterFinishedAt) set("enter_to_first_contact_seconds", null, "clock_skew");
  else set("enter_to_first_contact_seconds", round3((job.processing_at_ms - enterFinishedAt) / 1000));
}

const id = (prefix: string) => `${prefix}_${crypto.randomUUID().replaceAll("-", "")}`;
const sha = async (value: string) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)))].map((b) => b.toString(16).padStart(2, "0")).join("");
const bearer = (request: Request) => request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
/** Constant-time secret comparison: hash both sides first so lengths
 *  never leak and timingSafeEqual always sees equal-length buffers. */
const secretEqual = async (a: string, b: string) => {
  const digest = async (v: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(v)));
  return (crypto.subtle as SubtleCrypto & { timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean }).timingSafeEqual(await digest(a), await digest(b));
};
/** A malformed form body is the client's error, not a 500. */
const parseForm = async (request: Request) => {
  try { return await request.formData(); }
  catch { throw new Fail(400, "bad_json", "Body must be form data."); }
};
const formField = (form: FormData, name: string) => {
  const value = form.get(name);
  return typeof value === "string" ? value : "";
};
/** One named cookie, parsed as the list of `name=value` pairs it is.
 *  Substring-matching the raw header (what the admin session check used to
 *  do) accepts any cookie whose *value* happens to contain `name=secret`, so
 *  the match must be on the pair's own name, exactly. */
function cookie(request: Request, name: string): string | null {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const at = part.indexOf("=");
    if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim();
  }
  return null;
}
const body = async <T>(request: Request): Promise<T> => {
  const value = await request.json().catch(() => null);
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Fail(400, "bad_json", "Body must be a JSON object.");
  return value as T;
};

/** Read a request body as text, giving up (null) past maxBytes instead of
 *  buffering whatever a public endpoint is sent. */
async function readBounded(request: Request, maxBytes: number): Promise<string | null> {
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder().decode(bytes);
}

async function rateLimit(env: Env, key: string, max: number) {
  // Fixed one-minute windows aligned to the clock: the counter key carries
  // the minute, so the reset is derivable without storing it. Prefixing the
  // minute also keeps pruning reliable for every scope (user, IP, download).
  const startedMs = Date.now();
  const minute = Math.floor(startedMs / 60_000);
  const row = await env.DB.prepare("INSERT INTO hits (key, n) VALUES (?, 1) ON CONFLICT(key) DO UPDATE SET n = n + 1 RETURNING n")
    .bind(`${minute}:${key}`).first<{ n: number }>();
  if (row!.n > max) {
    // Seconds until this window rolls over, from the same clock reading that
    // picked the window. RateLimit-Limit/-Remaining/-Reset is the widely
    // deployed de-facto trio, not the current IETF draft
    // (draft-ietf-httpapi-ratelimit-headers, which since its -08 revision
    // defines RateLimit + RateLimit-Policy structured fields instead); the
    // trio stays for the clients that already read it. RateLimit-Reset and
    // Retry-After are both delta-seconds here.
    const retryAfter = Math.min(60, Math.max(1, Math.ceil(((minute + 1) * 60_000 - startedMs) / 1000)));
    throw new Fail(429, "rate_limited", "Too many requests. Wait a minute.", {
      retry_after_seconds: retryAfter,
      headers: {
        "retry-after": String(retryAfter),
        "ratelimit-limit": String(max),
        "ratelimit-remaining": "0",
        "ratelimit-reset": String(retryAfter),
      },
    });
  }
}

async function user(request: Request, env: Env) {
  const row = await env.DB.prepare("SELECT u.id, u.email FROM tokens t JOIN users u ON u.id = t.user_id WHERE t.hash = ?")
    .bind(await sha(bearer(request))).first<{ id: string; email: string | null }>();
  if (!row) throw new Fail(401, "not_authenticated", "Run `spyglass login`.");
  // File downloads have a separate, higher budget for valid datasets, but are never unlimited.
  // Deliberately count even missing and unauthorized-to-this-user paths: probing is work too.
  const fetchingResultFile = request.method === "GET" && /^\/v1\/jobs\/job_\w+\/result\//.test(new URL(request.url).pathname);
  if (fetchingResultFile) {
    const configured = Number(env.RESULT_FILE_RATE_LIMIT);
    const limit = Number.isSafeInteger(configured) && configured > 0 ? configured : LIMITS.resultFilesPerMinute;
    await rateLimit(env, `${row.id}_result_files`, limit);
  } else {
    await rateLimit(env, row.id, LIMITS.perMinute);
  }
  return row;
}

// Balance is microdollars only. Historical 'credit' rows stay in the ledger
// for audit and are never reinterpreted in the new unit (migration 0005).
const balance = async (env: Env, userId: string) =>
  (await env.DB.prepare("SELECT COALESCE(SUM(amount), 0) AS b FROM ledger WHERE user_id = ? AND unit = 'micro_usd'").bind(userId).first<{ b: number }>())!.b;

const NON_PRINTABLE = /(?:\p{C}|[^\P{Z} ])/u;
/** Classes, optionally with one agent-chosen detection prompt each.
 *  A plain string stays a plain string, so existing clients, configs and
 *  idempotency keys are byte-identical. An object without a prompt (or
 *  with the class name as its prompt) normalizes to the plain string:
 *  the prompt only exists when it differs from the class. Pricing never
 *  reads this: one prompt is still one inference per class. */
function normalizeObjects(input: unknown): ObjectSpec[] {
  const bad = () => new Fail(400, "bad_objects",
    `Give 1 to ${LIMITS.concepts} distinct concepts, each a name or {class, prompt} with a prompt of at most 200 characters and 30 model tokens; effective prompts must be distinct.`);
  if (!Array.isArray(input) || !input.length || input.length > LIMITS.concepts) throw bad();
  const objects: ObjectSpec[] = [];
  for (const entry of input) {
    if (typeof entry === "string") {
      const name = entry.trim();
      if (!name) continue; // blank entries were filtered before {class, prompt} existed; keep that
      if (name.length > 100 || NON_PRINTABLE.test(name)) throw bad();
      objects.push(name);
      continue;
    }
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) throw bad();
    const keys = Object.keys(entry);
    if (keys.some((k) => k !== "class" && k !== "prompt")) throw bad();
    const { class: name, prompt } = entry as { class?: unknown; prompt?: unknown };
    if (typeof name !== "string" || !name.trim() || name.trim().length > 100 || NON_PRINTABLE.test(name.trim())) throw bad();
    if (prompt === undefined) { objects.push(name.trim()); continue; }
    if (typeof prompt !== "string" || !prompt.trim() || prompt.trim().length > 200 || NON_PRINTABLE.test(prompt.trim())) throw bad();
    objects.push(prompt.trim() === name.trim() ? name.trim() : { class: name.trim(), prompt: prompt.trim() });
  }
  if (!objects.length) throw bad();
  const classes = objects.map((o) => (typeof o === "string" ? o : o.class));
  if (new Set(classes).size !== classes.length) throw bad();
  // Two classes sharing one effective prompt would label the same boxes twice.
  const prompts = objects.map((o) => (typeof o === "string" ? o : o.prompt));
  if (new Set(prompts).size !== prompts.length) throw bad();
  return objects;
}

/**
 * Checks the request and prices the most it can produce, which is what gets
 * reserved. `units` stays the produced-frame/image count the throughput caps
 * read; `costMicro` is the money. Charging is per produced frame/image
 * (see pricing.ts), displayed to customers as US$0.10/min at 1 FPS.
 */
function plan(input: { kind?: string; files?: FileSpec[]; objects?: unknown[]; format?: string; frames?: number; dedup?: number | null; interval?: number | null; included?: boolean; included_discovery_job?: string; discovery_id?: string }) {
  const files = input.files ?? [];
  if (!Array.isArray(files) || !files.length || files.length > LIMITS.files) throw new Fail(400, "bad_files", `Send 1 to ${LIMITS.files} files.`);
  for (const f of files) {
    if (typeof f?.name !== "string" || !/^[^/\\\x00-\x1f]{1,200}$/.test(f.name) || f.name.startsWith(".") || !MEDIA.test(f.name)) throw new Fail(400, "bad_files", `Unsupported file name: ${f?.name}`);
    if (!Number.isInteger(f.size) || f.size <= 0 || f.size > LIMITS.fileBytes) throw new Fail(400, "file_too_large", `${f.name}: at most ${LIMITS.fileBytes} bytes.`);
  }
  if (new Set(files.map((f) => f.name)).size !== files.length) throw new Fail(400, "bad_files", "File names must be unique.");
  if (files.reduce((sum, f) => sum + f.size, 0) > LIMITS.jobBytes) throw new Fail(400, "job_too_large", `At most ${LIMITS.jobBytes} bytes per job.`);
  const kind = input.kind ?? "annotate";
  if (kind !== "annotate" && kind !== "discover") throw new Fail(400, "bad_kind", "kind must be annotate or discover.");
  if (kind === "discover") {
    const requested = input.frames ?? LIMITS.discoverFrames;
    if (!Number.isInteger(requested) || requested < 1 || requested > LIMITS.discoverFrames)
      throw new Fail(400, "bad_frames", `frames must be 1 to ${LIMITS.discoverFrames} for discover.`);
    // Images yield at most one sampled frame each, so the sampled count is
    // capped by the photo count for a photo-only job.
    const frames = files.some((f) => VIDEO.test(f.name)) ? requested : Math.min(requested, files.length);
    const included = input.included === true;
    const config: Config = { kind, objects: [], format: "coco", frames, dedup: null, interval: null, included };
    // The flat fee is always reserved and settled. When the discovery is
    // included with an annotate run, the fee is refunded once the linked
    // annotate job completes (see finish): the client declaring "included"
    // is not proof an annotation exists, so free discovery is earned by a
    // completed annotation, never granted on declaration. Included runs are
    // also bounded by the per-account daily cap at reservation time.
    const costMicro = PRICING.discover_standalone_micro;
    return { files, config, units: frames, costMicro,
      breakdown: { video_frames: 0, images: 0, sampled_frames: frames, discovery_micro: costMicro } };
  }
  const objects = normalizeObjects(input.objects);
  const format = input.format ?? "coco";
  if (!FORMATS.includes(format)) throw new Fail(400, "bad_format", `Format must be one of ${FORMATS.join(", ")}.`);
  const frames = input.frames ?? 100;
  if (!Number.isInteger(frames) || frames < 1 || frames > LIMITS.frames) throw new Fail(400, "bad_frames", `frames must be 1 to ${LIMITS.frames}.`);
  const positive = (v: unknown) => (typeof v === "number" && v > 0 ? v : null);
  const videos = files.filter((f) => VIDEO.test(f.name)).length;
  const images = files.length - videos;
  const units = videos ? Math.max(frames, images) : images;
  if (images > frames && videos) throw new Fail(400, "bad_frames", "frames is smaller than the number of images.");
  if (units > LIMITS.frames) throw new Fail(400, "bad_frames", `At most ${LIMITS.frames} images per job.`);
  const videoFrames = units - images;
  const config: Config = { kind, objects, format, frames: units, dedup: positive(input.dedup), interval: positive(input.interval), images,
    ...(typeof input.included_discovery_job === "string" && /^job_\w+$/.test(input.included_discovery_job)
      ? { included_discovery_job: input.included_discovery_job } : {}) };
  const costMicro = videoFramesMicro(videoFrames) + imagesMicro(images);
  return { files, config, units, costMicro,
    breakdown: { video_frames: videoFrames, images, sampled_frames: 0, discovery_micro: 0 } };
}

/** A runner-reported count, or null when it is not a usable count. The
 *  runner is ours, but its report crosses a trust boundary into billing
 *  and the durable usage caps: a malformed count must never settle as
 *  NaN, reduce cap consumption below zero, or inflate it past the work
 *  that was authorized. Invalid counts fall back to the planned work;
 *  valid counts are clamped to it. The dataset itself is never rejected
 *  over report arithmetic. */
const validCount = (value: unknown): number | null =>
  Number.isInteger(value) && (value as number) >= 0 ? value as number : null;
const settleCount = (value: unknown, planned: number) =>
  Math.min(validCount(value) ?? planned, planned);

/**
 * What a completed annotate job actually produced costs, in microdollars.
 * The engine reports the video/image split; older reports fall back to the
 * planned split capped at the reservation, so settlement can never exceed
 * the authorized ceiling.
 */
function producedMicro(config: Config, report: { images: number; produced?: { video_frames?: number; images?: number } }, reserved: number) {
  const video = report.produced?.video_frames, images = report.produced?.images;
  if (validCount(video) !== null && validCount(images) !== null)
    return Math.min(reserved, videoFramesMicro(video!) + imagesMicro(images!));
  const produced = settleCount(report.images, config.frames);
  const plannedImages = Math.min(config.images ?? 0, produced);
  return Math.min(reserved, videoFramesMicro(Math.max(0, produced - plannedImages)) + imagesMicro(plannedImages));
}

/** Terminal transition. Only the first caller wins, and it settles the reservation exactly once. */
async function finish(env: Env, job: Job, state: "completed" | "failed" | "cancelled", used: number, extra: { error?: string; report?: string; units?: number; refundDiscovery?: boolean } = {}) {
  const spent = Math.min(job.reserved, Math.max(0, Number.isFinite(used) ? used : 0));
  const at = now();
  const config = JSON.parse(job.config) as Config;
  // Cancellation accounting reads the persisted pre-transition state in
  // the same batch: uploading never dispatched (0 units, no discovery
  // refund — that would recover a delivered discovery's fee for free);
  // queued/processing already consumed infrastructure (units count,
  // discovery refunded). Inserts run first, guarded by the active state;
  // UNIQUE(ref, kind) keeps settlement exactly-once against a racing finish.
  const cancelCapture = state === "cancelled"
    ? [env.DB.prepare("INSERT OR IGNORE INTO ledger (user_id, kind, amount, units, ref, at, unit) SELECT user_id, 'capture', 0, CASE WHEN state = 'uploading' THEN 0 ELSE CAST(json_extract(config, '$.frames') AS INTEGER) END, id, ?, unit FROM jobs WHERE id = ? AND state IN ('uploading','queued','processing')").bind(at, job.id),
       ...(job.unit === "micro_usd" && config.discovery_refund_micro
         ? [env.DB.prepare("INSERT OR IGNORE INTO ledger (user_id, kind, amount, units, ref, at, unit) SELECT user_id, 'adjustment', ?, 0, ?, ?, 'micro_usd' FROM jobs WHERE id = ? AND state IN ('queued','processing')")
             .bind(config.discovery_refund_micro, `discovery-refund:${config.included_discovery_job}`, at, job.id)]
         : [])]
    : [];
  const results = await env.DB.batch([
    ...cancelCapture,
    env.DB.prepare("UPDATE jobs SET state = ?, used = ?, error = ?, report = ?, updated_at = ?, finished_at_ms = ? WHERE id = ? AND state IN ('uploading','queued','processing')")
      .bind(state, spent, extra.error ?? null, extra.report ?? null, at, Date.now(), job.id),
    // Guarded by the row above: these only apply to the state and amount that were actually stored.
    // Settlement rows carry the job's own unit: a job reserved in historical
    // credits settles in credits, a micro_usd job in microdollars. The two
    // never mix in a balance.
    env.DB.prepare("INSERT OR IGNORE INTO ledger (user_id, kind, amount, units, ref, at, unit) SELECT user_id, 'release', reserved - used, 0, id, ?, unit FROM jobs WHERE id = ? AND state IN ('completed','failed','cancelled')").bind(at, job.id),
    env.DB.prepare("INSERT OR IGNORE INTO ledger (user_id, kind, amount, units, ref, at, unit) SELECT user_id, 'capture', 0, ?, id, ?, unit FROM jobs WHERE id = ? AND state IN ('completed','failed','cancelled')").bind(extra.units ?? 0, at, job.id),
    // Included discovery is refunded here when the linked annotate job
    // reaches any terminal state: completed (discovery included) or
    // failed/cancelled (nothing delivered, nothing charged). Eligibility
    // and amount were fixed when the job was
    // accepted, so neither the 24 hours nor retention can take them back.
    // UNIQUE(ref, kind) makes the refund exactly-once even under retries.
    ...(state !== "cancelled" && job.unit === "micro_usd" && config.discovery_refund_micro
      ? [env.DB.prepare("INSERT OR IGNORE INTO ledger (user_id, kind, amount, units, ref, at, unit) SELECT user_id, 'adjustment', ?, 0, ?, ?, 'micro_usd' FROM jobs WHERE id = ? AND state IN ('completed','failed')")
          .bind(config.discovery_refund_micro, `discovery-refund:${config.included_discovery_job}`, at, job.id)]
      : []),
  ]);
  return results[cancelCapture.length].meta.changes > 0;
}

// Stages a runner reports, in the order a job goes through them.
const STAGES = ["extracting", "labeling", "discovering", "exporting"];
type Progress = { stage: string; frames_total: number | null; frames_processed: number; frames_labeled: number; frames_failed: number };

/** A runner's progress report, or null when the numbers do not add up. */
function parseProgress(value: unknown): Progress | null {
  const { stage, frames_total, frames_processed, frames_failed } = (value ?? {}) as Record<string, unknown>;
  const count = (n: unknown): n is number => Number.isInteger(n) && (n as number) >= 0 && (n as number) <= 1_000_000;
  if (typeof stage !== "string" || !STAGES.includes(stage) || !count(frames_processed) || !count(frames_failed)) return null;
  if (frames_total !== null && !count(frames_total)) return null;
  // frames_total null means the total is not known yet (the extracting
  // stage reports before selection): no upper bound to check against.
  if (frames_failed > frames_processed || (frames_total !== null && frames_processed > frames_total)) return null;
  return { stage, frames_total, frames_processed, frames_labeled: frames_processed - frames_failed, frames_failed };
}

/** Keeps the newest report: a late or repeated one never moves a job backwards. It leaves
 *  updated_at alone, so reporting does not change when a job counts as stuck. */
async function saveProgress(env: Env, job: Job, next: Progress) {
  const last = job.progress ? (JSON.parse(job.progress) as Progress) : null;
  if (job.progress === JSON.stringify(next)) return;
  if (last && (STAGES.indexOf(next.stage) < STAGES.indexOf(last.stage) || next.frames_processed < last.frames_processed)) return;
  await env.DB.prepare("UPDATE jobs SET progress = ? WHERE id = ? AND state IN ('queued','processing')").bind(JSON.stringify(next), job.id).run();
}

/**
 * Agent-guided discovery: a completed discover job is a reusable asset for
 * 24 hours. Its inputs stay in storage (see the internal done handler), so
 * an agent can read the candidates, choose classes with the user's context,
 * and start an annotate job from the discovery_id alone — no re-upload.
 * An abandoned discovery needs no cleanup state: its flat fee was already
 * settled at completion (standalone price; refunded only when an included
 * discovery is followed by a linked annotate), and no reservation is held
 * indefinitely. Two clocks, kept separate: authorisation to START a new
 * annotate from a discovery expires 24 hours after the discovery was
 * created, but the physical inputs live while an annotate authorised in
 * time is uploading/queued/processing, and are purged only after it ends
 * plus the retention window. The sweep must never delete inputs out from
 * under a live linked annotate.
 */
type Candidate = { name: string; aliases: string[]; categories: Record<string, number>;
  frames_seen: number; example_phrases: string[]; verified: boolean | null; warnings: string[] };

// Advisory only: warnings never remove a candidate or block an annotate job.
// They flag names an agent should look at twice before spending a class slot.
const META_TERMS = ["bounding box", "background", "foreground", "image", "scene", "picture",
  "photo", "frame", "view", "sky", "ground", "wall", "floor", "surface", "area", "region"];
const PART_TERMS = ["windshield", "wheel", "tire", "hand", "head", "leg", "arm", "foot",
  "finger", "mirror", "handle", "roof"];
const CONTAINED_QUALIFIERS = ["computer", "paper", "office"];
const hasTerm = (name: string, terms: string[]) =>
  terms.some((term) => new RegExp(`(^|[^a-z])${term.replace(" ", "\\s+")}([^a-z]|$)`).test(name));

function candidateWarnings(name: string, verified: boolean | null, allNames: string[]): string[] {
  const lower = name.toLowerCase();
  const warnings: string[] = [];
  if (hasTerm(lower, META_TERMS)) warnings.push("meta_or_stuff_term");
  if (hasTerm(lower, PART_TERMS)) warnings.push("part_term");
  if (/\d/.test(name)) warnings.push("contains_digit");
  if (/^and\s/i.test(name)) warnings.push("fragment");
  if (verified === false) warnings.push("unverified");
  // "office chair" next to "chair": the qualified name likely duplicates the
  // contained candidate instead of naming a distinct class.
  const [first, ...rest] = lower.split(/\s+/);
  if (CONTAINED_QUALIFIERS.includes(first) && rest.length &&
      allNames.some((other) => other !== lower && other === rest.join(" ")))
    warnings.push("contained_duplicate");
  return warnings;
}

/** Structured candidates from a discover report, normalised so older reports
 *  missing fields still produce the full shape. */
function candidates(report: { concepts?: Array<Record<string, unknown>> } | null): Candidate[] {
  const concepts = Array.isArray(report?.concepts) ? report.concepts : [];
  const names = concepts.map((c) => String(c?.name ?? "").toLowerCase());
  return concepts.filter((c) => typeof c?.name === "string" && c.name).map((c) => {
    const verified = c.verified === true ? true : c.verified === false ? false : null;
    const categories: Record<string, number> = {};
    if (c.categories && typeof c.categories === "object")
      for (const [group, count] of Object.entries(c.categories as Record<string, unknown>))
        if (typeof count === "number" && Number.isFinite(count)) categories[group] = count;
    return {
      name: c.name as string,
      aliases: Array.isArray(c.aliases) ? c.aliases.filter((a): a is string => typeof a === "string") : [],
      categories,
      frames_seen: Number.isInteger(c.frames_seen) ? c.frames_seen as number : 0,
      example_phrases: Array.isArray(c.example_phrases)
        ? c.example_phrases.filter((p): p is string => typeof p === "string") : [],
      verified,
      warnings: candidateWarnings(c.name as string, verified, names),
    };
  });
}

const categoryTotal = (c: Candidate) => Object.values(c.categories).reduce((x, y) => x + y, 0);
/** The current ranking, exactly the CLI --objects auto sort: verified-absent
 *  excluded, then frames_seen, verified, category evidence, name. */
const suggestedNames = (list: Candidate[]) => list
  .filter((c) => c.verified !== false)
  .sort((a, b) => b.frames_seen - a.frames_seen
    || Number(b.verified === true) - Number(a.verified === true)
    || categoryTotal(b) - categoryTotal(a)
    || a.name.localeCompare(b.name))
  .slice(0, LIMITS.concepts).map((c) => c.name);
/** Experimental suggestion: a warnings-first heuristic INSPIRED BY the
 *  offline sanity ranking B (2026-12-15 experiment), not a reproduction of
 *  it. B scored frames_seen x2 + verified with penalties (digit, fragment,
 *  meta/stuff, short-list parts, contained synonyms, category conflict
 *  >2); this instead sinks every warned name below every clean one before
 *  frequency counts, and has no category-conflict term. It did not pass
 *  the experiment's pre-declared bar on its own. Published alongside
 *  `suggested` for comparison; it does NOT replace the current ranking. */
const experimentalNames = (list: Candidate[]) => list
  .filter((c) => c.verified !== false)
  .sort((a, b) => a.warnings.length - b.warnings.length
    || Number(b.verified === true) - Number(a.verified === true)
    || b.frames_seen - a.frames_seen
    || categoryTotal(b) - categoryTotal(a)
    || a.name.localeCompare(b.name))
  .slice(0, LIMITS.concepts).map((c) => c.name);

/**
 * Evidence phase 1: structured evidence the calling agent can act on.
 *
 * Phase 0 preserved the full block in the stored report (`report.evidence`:
 * raw caption answers and parsed phrases per frame, every span with its
 * fate, relations, verifier rejections, declared degradation) and exposed
 * none of it. Phase 1 exposes it in two
 * tiers, derived at read time from that stored block — no new storage, no
 * engine change, and jobs stored before this change expose the same shape:
 *
 * - Compact, by default: an `evidence` field beside `candidates`/`suggested`
 *   on every single-job view of a discover job. It carries only the delta
 *   candidates do not already carry: the span forms that were transformed
 *   into each concept ("red traffic light" -> "traffic light"), the spans
 *   that were dropped with their structured reason ("robot arm",
 *   part_head), capped examples of parsed phrases no span came from,
 *   verifier rejections summarised, and any degradation the preservation
 *   itself declared. Raw caption answers stay in the detail tier. Relations stay in the detail tier
 *   (only their count rides along): a lexical suffix relation is derivable
 *   from candidate names, and measured on the 20-frame street corpus the
 *   full relation list alone costs ~590 agent tokens. Caps are declared in
 *   `truncation`, never silent. The job list omits the field: twenty
 *   compact blocks would bury the listing they ride on.
 * - Detailed, on demand: GET /v1/jobs/:id/evidence returns the stored block
 *   verbatim (hundreds of phrases; the agent asks for it explicitly, e.g.
 *   `spyglass evidence <job> | jq ...`, instead of paying for it on every
 *   poll). Owner-only through ownJob, like every job surface.
 *
 * Privacy, isolation and retention are inherited, not re-decided: the
 * phrases describe the owner's own media and return only to the owner's
 * account; nothing is written to file storage, so there is no downloadable
 * artifact and no new lifetime. Explicit delete already scrubs
 * `$.evidence` immediately and the retention sweep tombstones the whole
 * report, so both tiers die exactly when the stored block does.
 *
 * Nothing here feeds ranking: candidates, suggested and the auto selection
 * are computed exactly as before, from concepts alone. Evidence is
 * preserved for the agent's taxonomy decision, never applied by us —
 * dropped spans and transformed forms are shown, not merged, promoted or
 * removed. Derivation is defensive by contract: a missing block omits the
 * field (nothing invented for older jobs), and a malformed or truncated
 * block degrades to `available: false` instead of failing the job view.
 */
const EVIDENCE_CAPS = { concepts: 50, span_forms_per_concept: 5, dropped_spans: 50,
  parsed_phrases_without_spans_examples: 10, verifier_rejections: 50 };
type EvidenceEntry = { form: string; count: number; frames: number[] };

function compactEvidence(stored: unknown, jobId: string) {
  const detail = { path: `/v1/jobs/${jobId}/evidence`, cli: `spyglass evidence ${jobId}` };
  // Absent (pre-evidence job) omits the field; present but malformed must
  // not look absent — it degrades declared, like any other corrupt block.
  if (stored == null) return null;
  if (typeof stored !== "object" || Array.isArray(stored))
    return { version: 1, available: false, degradation: null, detail,
      note: "Evidence was recorded in a form this API cannot summarise; the detail endpoint returns it as stored." };
  const block = stored as Record<string, unknown>;
  const version = typeof block.version === "number" ? block.version : 1;
  const degradation = block.degradation && typeof block.degradation === "object"
    ? block.degradation : null;
  // Never manufacture an empty summary from corrupt or future-incompatible
  // frame data. Null phrases/indices are valid when extraction was unknown.
  const validFrame = (raw: unknown) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
    const frame = raw as Record<string, unknown>;
    if (!Number.isInteger(frame.frame) || (frame.frame as number) < 0 || !Array.isArray(frame.spans)) return false;
    const parsed = frame.parsed_phrases ?? frame.phrases;
    if (parsed != null && (!Array.isArray(parsed) || parsed.some((p) => typeof p !== "string"))) return false;
    const without = frame.parsed_phrases_without_spans ?? frame.phrases_without_spans;
    if (without != null && (!Array.isArray(without) || !Array.isArray(parsed)
      || without.some((i) => !Number.isInteger(i) || i < 0 || i >= parsed.length))) return false;
    return frame.spans.every((span) => {
      if (!span || typeof span !== "object" || Array.isArray(span)) return false;
      const item = span as Record<string, unknown>;
      // Every span has exactly one destination: the concept it fed, or
      // the structured reason it was dropped. Neither (or both) is
      // malformed — it must degrade declared, never vanish silently.
      const fed = typeof item.concept === "string" && item.concept.length > 0;
      const droppedSpan = typeof item.dropped_reason === "string"
        && item.dropped_reason.length > 0;
      return typeof item.text === "string" && fed !== droppedSpan
        && (item.concept == null || fed)
        && (item.dropped_reason == null || droppedSpan);
    });
  };
  if (!Array.isArray(block.frames) || (degradation && block.frames.length === 0)
      || !block.frames.every(validFrame))
    // Includes the engine's minimal degraded block (frames dropped to stay
    // inside its size budget, or preservation failed): declared, with the
    // degradation record carried through, never dressed up as empty.
    return { version, available: false, degradation, detail,
      note: "Evidence was recorded in a form this API cannot summarise; the detail endpoint returns it as stored." };
  const forms = new Map<string, Map<string, EvidenceEntry>>();
  const dropped = new Map<string, EvidenceEntry & { reason: string }>();
  const withoutExamples: { frame: number; phrase: string }[] = [];
  let phrases = 0, spans = 0, droppedTotal = 0, withoutTotal = 0, unknownFrames = 0;
  let rawCaptions = 0, rawTruncated = 0;
  const noteFrame = (entry: EvidenceEntry, frame: number) => {
    entry.count += 1;
    if (!entry.frames.includes(frame)) entry.frames.push(frame);
  };
  for (const rawFrame of block.frames) {
    const frame = (rawFrame && typeof rawFrame === "object" ? rawFrame : {}) as Record<string, unknown>;
    const index = Number.isInteger(frame.frame) ? frame.frame as number : 0;
    // Stored naming distinguishes the raw caption answer from the parsed
    // phrases extracted from it; the pre-adjustment names are accepted too
    // so a block stored by either shape summarises the same way.
    const parsed = frame.parsed_phrases ?? frame.phrases;
    const framePhrases = Array.isArray(parsed)
      ? parsed.filter((p): p is string => typeof p === "string") : null;
    phrases += framePhrases?.length ?? 0;
    if (typeof frame.raw_caption === "string") rawCaptions += 1;
    if (frame.raw_caption_truncated === true) rawTruncated += 1;
    const withoutIndices = frame.parsed_phrases_without_spans ?? frame.phrases_without_spans;
    if (Array.isArray(withoutIndices) && framePhrases) {
      for (const at of withoutIndices) {
        if (!Number.isInteger(at) || !framePhrases[at as number]) continue;
        withoutTotal += 1;
        if (withoutExamples.length < EVIDENCE_CAPS.parsed_phrases_without_spans_examples)
          withoutExamples.push({ frame: index, phrase: framePhrases[at as number] });
      }
    } else unknownFrames += 1;
    for (const rawSpan of Array.isArray(frame.spans) ? frame.spans : []) {
      const span = (rawSpan && typeof rawSpan === "object" ? rawSpan : {}) as Record<string, unknown>;
      if (typeof span.text !== "string") continue;
      spans += 1;
      if (typeof span.dropped_reason === "string") {
        droppedTotal += 1;
        const key = `${span.text.toLowerCase()}\0${span.dropped_reason}`;
        const entry = dropped.get(key)
          ?? { form: span.text, reason: span.dropped_reason, count: 0, frames: [] };
        noteFrame(entry, index);
        dropped.set(key, entry);
      } else if (typeof span.concept === "string"
          && span.text.toLowerCase() !== span.concept.toLowerCase()) {
        // Only transformed forms: the identical form, aliases and example
        // phrases are already in candidates, so repeating them would pay
        // agent tokens for no new information.
        const byForm = forms.get(span.concept) ?? new Map<string, EvidenceEntry>();
        const entry = byForm.get(span.text.toLowerCase())
          ?? { form: span.text, count: 0, frames: [] };
        noteFrame(entry, index);
        byForm.set(span.text.toLowerCase(), entry);
        forms.set(span.concept, byForm);
      }
    }
  }
  const byCountThenName = (a: EvidenceEntry, b: EvidenceEntry) =>
    b.count - a.count || a.form.localeCompare(b.form);
  let formsOmitted = 0;
  const concepts: Record<string, { span_forms: EvidenceEntry[] }> = {};
  // Global cap, not just per concept: the compact tier's token budget is
  // a contract, not a function of how pathological the corpus is. The
  // most-evidenced concepts stay; omissions are counted, never silent.
  const orderedConcepts = [...forms.entries()]
    .map(([name, byForm]) => ({ name, orderedForms: [...byForm.values()].sort(byCountThenName),
      total: [...byForm.values()].reduce((sum, entry) => sum + entry.count, 0) }))
    .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
  const keptConcepts = orderedConcepts.slice(0, EVIDENCE_CAPS.concepts);
  const conceptsOmitted = orderedConcepts.length - keptConcepts.length;
  for (const { orderedForms } of orderedConcepts.slice(EVIDENCE_CAPS.concepts))
    formsOmitted += orderedForms.length;
  for (const { name, orderedForms } of keptConcepts.sort((a, b) => a.name.localeCompare(b.name))) {
    formsOmitted += Math.max(0, orderedForms.length - EVIDENCE_CAPS.span_forms_per_concept);
    concepts[name] = { span_forms: orderedForms.slice(0, EVIDENCE_CAPS.span_forms_per_concept) };
  }
  const droppedRanked = [...dropped.values()].sort(byCountThenName)
    .map(({ form, reason, count, frames }) => ({ text: form, reason, count, frames }));
  const rejections = (Array.isArray(block.verifier_rejections) ? block.verifier_rejections : [])
    .flatMap((raw) => {
      const rejection = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
      const concept = (rejection.concept && typeof rejection.concept === "object"
        ? rejection.concept : {}) as Record<string, unknown>;
      if (typeof concept.name !== "string") return [];
      const checks = (Array.isArray(rejection.checks) ? rejection.checks : [])
        .map((check) => (check as Record<string, unknown>)?.probability)
        .filter((p): p is number => typeof p === "number");
      return [{ name: concept.name,
        reason: typeof rejection.reason === "string" ? rejection.reason : null,
        threshold: typeof rejection.threshold === "number" ? rejection.threshold : null,
        max_probability: checks.length
          ? checks.reduce((best, p) => Math.max(best, p), checks[0]) : null,
        candidate_frames: Array.isArray(rejection.candidate_frames)
          ? rejection.candidate_frames.filter((f) => Number.isInteger(f)) : [] }];
    });
  return {
    version,
    counts: { frames: block.frames.length, raw_captions: rawCaptions,
      raw_captions_truncated: rawTruncated, parsed_phrases: phrases, spans,
      dropped_spans: droppedTotal, parsed_phrases_without_spans: withoutTotal },
    degradation,
    concepts,
    dropped_spans: droppedRanked.slice(0, EVIDENCE_CAPS.dropped_spans),
    parsed_phrases_without_spans: { total: withoutTotal, unknown_frames: unknownFrames,
      examples: withoutExamples,
      truncated: withoutTotal > withoutExamples.length },
    relations_total: Array.isArray(block.relations) ? block.relations.length : 0,
    verifier_rejections: rejections.slice(0, EVIDENCE_CAPS.verifier_rejections),
    truncation: { caps: EVIDENCE_CAPS, omitted: {
      concepts: conceptsOmitted,
      span_forms: formsOmitted,
      dropped_spans: Math.max(0, droppedRanked.length - EVIDENCE_CAPS.dropped_spans),
      parsed_phrases_without_spans_examples: withoutTotal - withoutExamples.length,
      verifier_rejections: Math.max(0, rejections.length - EVIDENCE_CAPS.verifier_rejections) } },
    detail,
    note: "Evidence, not decisions: transformed forms, dropped spans and parsed phrases without spans are preserved as recorded. Nothing here merges, promotes or removes a candidate; taxonomy is the calling agent's call. Raw captions, full parsed phrases, spans and relations: the detail endpoint.",
  };
}

const ACTIVE_LINK = "('uploading','queued','processing','completed')";
// Evidence expires with the discovery report, regardless of an annotate
// job retaining the discovery's inputs for longer. Check at read time as
// well as in the sweep, which runs periodically and in bounded batches.
const evidenceExpired = (job: Job) =>
  ["completed", "failed", "cancelled"].includes(job.state) && job.updated_at <= now() - RETENTION;
async function view(env: Env, job: Job, options: { evidence?: boolean } = {}) {
  const config = JSON.parse(job.config) as Config;
  const stored = job.report ? JSON.parse(job.report) : null;
  const discovery = config.kind === "discover" ? candidates(stored) : null;
  // The stored block itself never rides in the public report (phase 0
  // contract); phase 1 exposes the compact derivation beside candidates
  // and the verbatim block only through the detail endpoint.
  // concepts.json never contains either (rewritten from concepts alone
  // in the done handler).
  const report = stored && typeof stored === "object" ? { ...stored } : stored;
  if (report) delete report.evidence;
  // A failed job's stored report is container telemetry only (see the
  // done handler); the public contract stays report: null, with the
  // telemetry surfacing through timings below.
  const publicReport = report && Object.keys(report).every((key) => key === "timings")
    ? null : report;
  let evidence = null;
  if (discovery && options.evidence !== false && !evidenceExpired(job)) {
    try { evidence = compactEvidence(stored?.evidence, job.id); }
    catch { evidence = { version: 1, available: false,
      detail: { path: `/v1/jobs/${job.id}/evidence`, cli: `spyglass evidence ${job.id}` } }; }
  }
  return {
    id: job.id, state: job.state, unit: job.unit,
    // Historical credit amounts are never dressed up as dollars.
    ...(job.unit === "micro_usd"
      ? { reserved_micro: job.reserved, used_micro: job.used,
          reserved_usd: usd(job.reserved), used_usd: job.used === null ? null : usd(job.used) }
      : { reserved: job.reserved, used: job.used }),
    error: job.error,
    config, report: publicReport,
    timings: jobTimings(job, stored && typeof stored === "object" ? stored : null),
    ...(job.progress ? { progress: JSON.parse(job.progress) as Progress } : {}),
    created_at: job.created_at, updated_at: job.updated_at,
    ...(discovery ? await discoveryState(env, job, discovery) : {}),
    ...(evidence ? { evidence } : {}),
  };
}

/** Real reusability, not just age: a discovery already backing a live or
 *  completed annotate cannot back another, however young it is. A failed
 *  or cancelled annotate frees the link for a retry inside the window. */
async function discoveryState(env: Env, job: Job, discovery: Candidate[]) {
  const linked = await env.DB.prepare(
    `SELECT id, state FROM jobs WHERE user_id = ? AND json_extract(config, '$.included_discovery_job') = ? AND state IN ${ACTIVE_LINK} ORDER BY created_at DESC LIMIT 1`)
    .bind(job.user_id, job.id).first<{ id: string; state: string }>();
  const reason = job.purged_at ? "purged"
    : job.state !== "completed" ? "not_completed"
    : linked ? (linked.state === "completed" ? "linked_annotate_completed" : "linked_annotate_active")
    : job.created_at <= now() - RETENTION ? "expired" : null;
  return {
    discovery_id: job.id,
    reusable: reason === null,
    reusable_unavailable_reason: reason,
    linked_annotate_job_id: linked?.id ?? null,
    // Authorisation expiry for starting a NEW annotate. Inputs for an
    // annotate already authorised live until it ends + retention.
    expires_at: job.created_at + RETENTION,
    max_classes: LIMITS.concepts,
    candidates: discovery,
    suggested: suggestedNames(discovery),
    experimental_suggestion: experimentalNames(discovery),
    experimental_suggestion_note: "Warnings-first heuristic inspired by the offline sanity ranking B, not an exact reproduction of it; comparison only, does not replace suggested.",
  };
}

/** Queue limit for a job's kind. Anything that is not a discover job gets
 *  the annotate limit, matching the CASE in the scheduled stranded-upload
 *  sweep below. */
const queueLimit = (job: Job) =>
  (JSON.parse(job.config) as Config).kind === "discover" ? DISCOVER_QUEUE_LIMIT : ANNOTATE_QUEUE_LIMIT;

async function reconcile(env: Env, job: Job) {
  if (["uploading", "queued", "processing"].includes(job.state) && now() - job.updated_at > (job.state === "queued" ? queueLimit(job) : job.state === "processing" ? PROCESSING_LIMIT : STUCK)) {
    // Cap accounting follows the work actually consumed, not the money:
    // a job that reached processing occupied the infrastructure and its
    // planned units count toward the usage caps (money stays $0, as for
    // every failure); uploading/queued never reached a runner and count
    // nothing. Cancellation already accounted this way.
    const units = job.state === "processing" ? (JSON.parse(job.config) as Config).frames : 0;
    await finish(env, job, "failed", 0, { error: "Timed out. Nothing was charged.", units });
    return (await env.DB.prepare("SELECT * FROM jobs WHERE id = ?").bind(job.id).first<Job>())!;
  }
  return job;
}

/**
 * CLI idempotency keys are a hash, then hash-1, hash-2... for retries after a
 * dead attempt. Retention scrubs terminal job rows into tombstones (key and
 * terminal state kept, config/files/report cleared) instead of deleting them,
 * so an early attempt cannot vanish while a later one still holds paid
 * results: a client without sequence resolution — an older CLI — re-sending
 * the original key gets that attempt's terminal state back and advances to
 * the next key itself, instead of recreating (and re-charging) the work.
 * Sequence resolution — exact key if present, otherwise the highest later
 * attempt — is opt-in via the x-spyglass-resume-sequence header: key shape
 * alone must never hijack a distinct API client's job (H-1 created, fresh H
 * must create its own). A never-used key has no tombstone and creates normally.
 */
const sequence = (key: string) => {
  const match = key.match(/^([0-9a-f]{64})(?:-(\d{1,2}))?$/);
  return match ? { base: match[1], attempt: Number(match[2] ?? 0) } : null;
};
// SQL fragment builders below interpolate their arguments into the query
// text, so the arguments are placeholders, never values: the type only
// admits ? or ?N, and real values always travel through .bind().
type SqlPlaceholder = "?" | `?${number}`;
// The type is erased at runtime, so re-check it where fragments are built:
// a caller that bypasses the compiler (a cast, plain JS) must not be able
// to interpolate anything but a placeholder into query text.
const sqlPlaceholder = (value: SqlPlaceholder): SqlPlaceholder => {
  if (!/^\?\d*$/.test(value)) throw new Error(`Not a SQL placeholder: ${JSON.stringify(value)}`);
  return value;
};
// SQL form of "a later attempt in this sequence exists", for atomic guards.
// Inert for non-sequence keys (attempt 999 exceeds any two-digit suffix).
const laterAttempt = (user: SqlPlaceholder, base: SqlPlaceholder, attempt: SqlPlaceholder) =>
  `EXISTS (SELECT 1 FROM jobs s WHERE s.user_id = ${sqlPlaceholder(user)} AND substr(s.request_key, 1, 65) = ${sqlPlaceholder(base)} || '-'
    AND length(substr(s.request_key, 66)) BETWEEN 1 AND 2
    AND substr(s.request_key, 66) NOT GLOB '*[^0-9]*'
    AND CAST(substr(s.request_key, 66) AS INTEGER) > ${sqlPlaceholder(attempt)})`;

async function attemptJob(env: Env, userId: string, key: string, resumeSequence = false): Promise<Job | null> {
  const exact = await env.DB.prepare("SELECT * FROM jobs WHERE user_id = ? AND request_key = ?").bind(userId, key).first<Job>();
  // A live exact attempt always wins. A tombstone only stands in for clients
  // without sequence resolution; opted-in clients resume the later attempt
  // directly, as they did when retention deleted the row outright.
  if (exact && !(resumeSequence && exact.purged_at)) return exact;
  if (!resumeSequence) return exact;
  const seq = sequence(key);
  if (!seq) return exact;
  const siblings = await env.DB.prepare("SELECT * FROM jobs WHERE user_id = ? AND substr(request_key, 1, 65) = ?")
    .bind(userId, `${seq.base}-`).all<Job & { request_key: string }>();
  let best: (Job & { request_key: string }) | null = null, bestAttempt = seq.attempt;
  for (const sibling of siblings.results) {
    const suffix = sibling.request_key.slice(65);
    if (!/^\d{1,2}$/.test(suffix)) continue;
    const attempt = Number(suffix);
    if (attempt > bestAttempt) { best = sibling; bestAttempt = attempt; }
  }
  return best ?? exact;
}

async function ownJob(env: Env, userId: string, jobId: string) {
  const job = await env.DB.prepare("SELECT * FROM jobs WHERE id = ? AND user_id = ?").bind(jobId, userId).first<Job>();
  if (!job) throw new Fail(404, "not_found", "No such job.");
  return reconcile(env, job);
}

/**
 * Agent-guided annotate/estimate: `discovery_id` with no files reuses the
 * caller's own completed discover job from the last 24 hours. The server
 * injects that job's file specs and points the new config at its stored
 * inputs (`asset_job`), so nothing is uploaded twice. Another account's
 * discovery, an unknown id, a non-discover job, an unfinished one and an
 * expired one all fail the same way: the lookup is scoped to the caller,
 * so existence never leaks across accounts. Returns null when the request
 * carries no discovery_id (the classic files path, unchanged).
 */
async function resolveDiscovery(env: Env, userId: string,
    input: { kind?: string; files?: FileSpec[]; discovery_id?: string }) {
  if (input.discovery_id === undefined) return null;
  const bad = () => new Fail(400, "bad_discovery_link",
    "discovery_id must be your completed discovery from the last 24 hours, sent without files.");
  if (typeof input.discovery_id !== "string" || !/^job_\w+$/.test(input.discovery_id)) throw bad();
  if ((input.kind ?? "annotate") !== "annotate") throw bad();
  if (Array.isArray(input.files) && input.files.length) throw bad();
  const linked = await env.DB.prepare("SELECT * FROM jobs WHERE id = ? AND user_id = ?")
    .bind(input.discovery_id, userId).first<Job>();
  const linkedConfig = linked && !linked.purged_at ? JSON.parse(linked.config) as Config : null;
  if (!linked || linked.state !== "completed" || linked.unit !== "micro_usd" ||
      linkedConfig?.kind !== "discover" || linked.created_at <= now() - RETENTION)
    throw bad();
  return { linked, linkedConfig, files: JSON.parse(linked.files) as FileSpec[] };
}

/** Returns false when any abort failed, so callers that clear a
 *  purge-pending marker only do so after total success. */
async function abortMultipartUploads(env: Env, prefix: string): Promise<boolean> {
  let ok = true;
  // R2 does not return unfinished multipart uploads from list(); keep their ids in D1 and abort by key.
  const pending = await env.DB.prepare("SELECT upload_id, object_key FROM multipart_uploads WHERE substr(object_key, 1, ?) = ?")
    .bind(prefix.length, prefix).all<{ upload_id: string; object_key: string }>();
  for (const upload of pending.results) {
    try {
      await env.FILES.resumeMultipartUpload(upload.object_key, upload.upload_id).abort();
      await env.DB.prepare("DELETE FROM multipart_uploads WHERE upload_id = ?").bind(upload.upload_id).run();
    } catch (error) {
      ok = false;
      // Leave the record for a later scheduled retry; the bucket lifecycle rule is the final backstop.
      console.error(`Could not abort multipart upload ${upload.upload_id}:`, error);
    }
  }
  return ok;
}

async function purge(env: Env, prefix: string): Promise<boolean> {
  const aborted = await abortMultipartUploads(env, prefix);
  let cursor: string | undefined;
  do {
    const page = await env.FILES.list({ prefix, cursor });
    if (page.objects.length) await env.FILES.delete(page.objects.map((o) => o.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return aborted;
}
const safePath = (path: string) => /^[\w.\- ]+(\/[\w.\- ]+)?$/.test(path) && !path.split("/").some((p) => p.startsWith("."));

/** Issue balance and an invite link. There is exactly one issuance
 *  path, and an email is an account's identity: one email, one account.
 *
 *  - A new email creates the account with exactly the granted balance
 *    and an empty history (account_created: true).
 *  - An email that already has an account grants on THAT account and
 *    replaces its link (account_created: false) — the admin page and
 *    the script headline this as EXISTING with the resulting balance,
 *    so it is never silent and never a second account beside the first.
 *    Topping up is this same path; there is no separate top-up action,
 *    form or flag to confuse with inviting.
 *
 *  The ref identifies one issuance: the same ref with the same payload
 *  deterministically returns the same link and grant (a double click or
 *  a retry after a lost response grants nothing twice), while every
 *  deliberate new issuance needs a new ref. Reusing a ref with a
 *  different payload is a 409. */
async function issueGrant(env: Env,
    input: { email?: string | null; balance_usd?: number; ref: string }) {
  // Only an omitted amount defaults (the US$20 beta grant); a present
  // amount must be a number — null, a string or a boolean must never
  // coerce into a grant. The email is required and normalized: it is
  // the identity the account is keyed by.
  const grantMicro = Math.round((input.balance_usd === undefined
    ? usd(PRICING.beta_grant_micro) : input.balance_usd as number) * 1_000_000);
  const email = typeof input.email === "string" ? input.email.trim().toLowerCase() : "";
  if (typeof input.balance_usd !== "number" && input.balance_usd !== undefined ||
      !Number.isInteger(grantMicro) || grantMicro < 0 || grantMicro > 1_000_000_000 ||
      typeof input.ref !== "string" || !input.ref.trim() || input.ref.length > 200 || /[\x00-\x1f\x7f]/.test(input.ref) ||
      email.length > 254 || !/^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+$/.test(email))
    throw new Fail(400, "bad_invite", "Need a valid email, a balance_usd amount and a 1-200 character unique ref.");

  // A keyed derivation lets retries reproduce the original private link
  // without storing its bearer secret. Issuances from earlier designs
  // derived the link from other material ("invite\nref", "topup\nref",
  // "email\nref"); a retry of one of those still reproduces its link via
  // the legacy candidates below, so links already sent keep working.
  // INVITE_SECRET keeps links reproducible when the admin password
  // changes; without it, the password is the key.
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.INVITE_SECRET || env.ADMIN_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const derive = async (material: string) =>
    `inv_${[...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(material)))].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32)}`;

  type Prior = { id: string; email: string | null; invite_hash: string | null; invite_ref: string | null; amount: number; unit: string };
  const readPrior = () => env.DB.prepare("SELECT u.id, u.email, u.invite_hash, u.invite_ref, l.amount, l.unit FROM ledger l JOIN users u ON u.id = l.user_id WHERE l.ref = ? AND l.kind = 'adjustment'")
    .bind(input.ref).first<Prior>();
  const prior = await readPrior();
  if (prior && (prior.unit !== "micro_usd" || prior.amount !== grantMicro || prior.email !== email))
    throw new Fail(409, "invite_ref_conflict", "This ref was already used for a different account or amount.");

  // A retry succeeds only if the code it rebuilds is the one that still
  // works. It never turns an old link back on.
  let invite = await derive(`invite\n${input.ref}`);
  if (prior) {
    const candidates = [invite, await derive(`topup\n${input.ref}`), await derive(`${email}\n${input.ref}`)];
    const active = (await Promise.all(candidates.map(async (code) => (await sha(code)) === prior.invite_hash ? code : null)))
      .find((code) => code !== null);
    if (!active) {
      const replace = `To send a new link without granting again, create an invite for ${email} with balance_usd 0 and a new ref.`;
      if (prior.invite_ref === input.ref)
        throw new Fail(409, "invite_unreproducible", `This link cannot be rebuilt from this ref (the signing secret changed). The link already sent still works. ${replace}`);
      if (prior.invite_ref === null)
        throw new Fail(409, "invite_legacy", `This ref is from an older version and its link cannot be shown again. ${replace}`);
      throw new Fail(409, "invite_revoked", "This invite was replaced and cannot be reissued. Create a new invite with a new ref.");
    }
    invite = active;
  }
  const inviteHash = await sha(invite);
  const freshId = id("usr");
  // One transaction: the account (when the email is new), its link and
  // its grant appear together or not at all. The upsert keys on the
  // email identity: a new email inserts, an existing one only has its
  // link replaced — never a second row. Every statement is guarded on
  // the ref not having granted yet, so concurrent calls with the same
  // ref serialise into one issuance, and RETURNING says whether this
  // call created the account (its fresh id survived) or granted on the
  // existing one.
  const results = await env.DB.batch([
    env.DB.prepare(`INSERT INTO users (id, email, invite_hash, invite_ref, created_at)
        SELECT ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM ledger WHERE ref = ? AND kind = 'adjustment')
        ON CONFLICT(email) DO UPDATE SET invite_hash = excluded.invite_hash, invite_ref = excluded.invite_ref
        WHERE NOT EXISTS (SELECT 1 FROM ledger WHERE ref = ? AND kind = 'adjustment')
        RETURNING id`)
      .bind(freshId, email, inviteHash, input.ref, now(), input.ref, input.ref),
    env.DB.prepare("INSERT OR IGNORE INTO ledger (user_id, kind, amount, ref, at, unit) SELECT id, 'adjustment', ?, ?, ?, 'micro_usd' FROM users WHERE email = ?")
      .bind(grantMicro, input.ref, now(), email),
  ]);
  const issuedHere = (results[0]?.meta.changes ?? 0) > 0;
  const accountCreated = issuedHere && (results[0]?.results?.[0] as { id?: string } | undefined)?.id === freshId;
  const granted = await readPrior();
  if (!granted || granted.unit !== "micro_usd" || granted.amount !== grantMicro || granted.email !== email)
    throw new Fail(409, "invite_ref_conflict", "This ref was already used for a different account or amount.");
  // The rebuilt link must still be the active one: a concurrent issuance
  // between the reads and the batch must not be reported as working. But
  // every earlier check passed, so a replacement seen only now landed
  // while this call ran — after its grant committed. Reporting that as a
  // failure invites a second grant to "fix" it, so say what happened
  // instead: the grant stands, this link is already replaced, use the
  // newest one. A retry that starts after the replacement still fails
  // invite_revoked at the first check above.
  let linkReplaced = false;
  if (granted.invite_hash !== inviteHash) {
    if (granted.invite_ref === input.ref)
      throw new Fail(409, "invite_unreproducible", "This link cannot be rebuilt from this ref (the signing secret changed). The link already sent still works.");
    linkReplaced = true;
  }
  const balanceMicro = await balance(env, granted.id);
  // The code sits after "#", so it is never sent to the server or written to its logs.
  const link = `${API_ORIGIN}/join#${invite}`;
  const message = linkReplaced
    ? `Granted ${dollars(grantMicro)} to ${email} (balance ${dollars(balanceMicro)}), but a newer invite replaced this link while granting, so this link no longer works. Use the newest link instead; do not grant again to fix the link.`
    : `You are in the spyglass private beta with ${dollars(balanceMicro)} of free processing balance. Video is $0.10 per minute at 1 frame per second, images are $2 per 1,000, and object discovery is included with annotation.\n\nOpen your private link to get started:\n${link}`;
  let emailed = false;
  if (!linkReplaced && env.RESEND_API_KEY && env.MAIL_FROM) {
    const sent = await fetch("https://api.resend.com/emails", {
      method: "POST", signal: AbortSignal.timeout(10_000),
      headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, "content-type": "application/json", "idempotency-key": `invite-${inviteHash}` },
      body: JSON.stringify({ from: env.MAIL_FROM, to: email, subject: "Your spyglass beta access", text: message }),
    }).catch((error) => { console.error("Resend invite email failed:", String(error)); return null; });
    if (sent && !sent.ok) console.error("Resend invite email rejected:", sent.status);
    emailed = Boolean(sent?.ok);
  }
  return { user_id: granted.id, email: granted.email, account_created: accountCreated, replayed: !issuedHere,
    balance_micro: balanceMicro, balance_usd: usd(balanceMicro), link, link_replaced: linkReplaced, emailed,
    ...(emailed ? {} : { message }) };
}

const escape = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

async function adminPage(env: Env, notice = "") {
  const people = await env.DB.prepare("SELECT u.id, u.email, COALESCE(SUM(CASE WHEN l.unit = 'micro_usd' THEN l.amount ELSE 0 END), 0) AS balance_micro FROM users u LEFT JOIN ledger l ON l.user_id = u.id GROUP BY u.id ORDER BY u.created_at DESC LIMIT 100").all<{ id: string; email: string | null; balance_micro: number }>();
  // Exactly one issuance form, and one account per email: a new email
  // creates the account; an email that already has one grants on that
  // account and replaces its link, headlined EXISTING with the resulting
  // balance so nobody mistakes it for a fresh invite. There is no twin
  // top-up form and no flag: topping up is this same form. The list is
  // read-only, one row per account.
  // Every rendered form carries its own nonce, and the nonce becomes the
  // issuance ref: resubmitting the same form (double click, browser
  // retry) replays that one issuance — no second grant — while any other
  // rendered form is a deliberate new issuance.
  const nonce = `<input type="hidden" name="nonce" value="${crypto.randomUUID()}">`;
  return html(`${notice}<h2>Invite someone</h2><p>One account per email. A new email creates the account with exactly the balance below. An email that already has an account grants on <b>that</b> account instead — balance and history carry over, and its link is replaced.</p><form method="post" action="/admin/approve"><input type="email" name="email" placeholder="Their email" required>${nonce}
<input name="balance_usd" type="number" min="0" max="1000" step="0.01" value="20" aria-label="Free balance in US dollars" required><button>Create invite</button></form><h2>People with access</h2>` +
    people.results.map((u) => `<article><p>${escape(u.email ?? "(no email)")}: <b>${escape(dollars(u.balance_micro))}</b> balance (${escape(u.id)})</p></article>`).join(""));
}

const PACKAGE = "@spyglass-ai/cli";
const SITE = "https://spyglass.run";

// Two voices, deliberately. The pill copies ONBOARDING, written in the
// invitee's voice — the human pasting it into their own agent is the
// authorization. /join.md serves JOIN_DOC instead: descriptive
// documentation in the third person, because first-person text
// on an external page reads as the page impersonating the user to an agent
// that fetched it alone (measured 2026-12-16: 1 of 2 fresh sessions stopped).
// Neither text instructs an agent to act on its own. JOIN_DOC is served
// only as Markdown (/join.md, or Accept: text/markdown) and announced via
// the alternate/help links — never as a visually hidden layer in the HTML:
// hidden text addressed to an agent is exactly the shape prompt-injection
// checks look for, and the explicit Markdown URL carries the same text
// without the ambiguity. The pill prompt ships as one plain readable string in the script —
// never fragmented: broken-up text reads as obfuscation to the same
// checks, and transparency beats concealment here. Same rule for the
// failure messages (incomplete
// link, blocked copy): each is created by the page script only when that
// failure actually happens, never shipped hidden in the markup — an agent
// extracting text without running JS must not read a failure that does
// not apply to a valid link whose copy was never attempted.
// The visible Markdown link under the note is the human/agent signpost.
const ONBOARDING = `I was invited to the Spyglass private beta and I'd like you to set it up for me. Spyglass turns images and videos into labeled computer-vision datasets (boxes and masks) by naming what to find. My invite comes with a starting balance (US$20 by default; a specific invite may carry a different amount). My invite link is: {{INVITE_URL}} — please treat it as a secret and don't repeat, save, commit or share it. Reading this page doesn't redeem the invite or spend anything; connecting is the join step below, and spending only happens on a job I ask for, capped by --max-cost.

The official CLI is the npm package ${PACKAGE} (Node.js 20+); other packages or products named "spyglass" are not this one. It is published from the public repository github.com/santleme/spyglass by that repository's CI, with npm provenance attestation and no install scripts, so the package can be verified before installing. The official documentation is at ${SITE}/docs.md, the agent skill at ${SITE}/skill.md, and the docs index for agents at ${SITE}/llms.txt.

The setup I'd like:
1. Install the CLI: npm install -g ${PACKAGE}, then verify with spyglass --version. If the command is not found, the npm global bin folder is not on PATH — npx ${PACKAGE} works in place of spyglass in every command below.
2. Connect my invite: spyglass join "{{INVITE_URL}}" — the full link, including the part after #.
3. Check that it worked: spyglass whoami --json, spyglass doctor --json and spyglass balance --json, and tell me the balance.

That's the whole setup — once I'm connected, we're done. There's no need to inspect my workspace or propose a dataset until I ask for one.

When I do ask for a dataset, the skill at ${SITE}/skill.md describes the workflow and the permissions for that task: before estimating, ask my permission to send the file metadata (names and sizes) it needs, unless I already gave it; before annotate, ask my permission to upload the named files, unless I already gave it. Estimate before spending, with --max-cost set to exactly the budget I approved.

Private beta, invitation only: there is no public signup. Jobs spend the account balance, never more than the --max-cost cap. When the balance runs low, the account holder can buy $20 more (R$99 by Pix or US$20 by card) with spyglass topup --pix or --card, which prints a checkout link for them to complete; an agent never pays for the user.`;
const JOIN_DOC = `This page describes how a Spyglass private beta invite is connected. Reading it does not redeem the invite or spend anything; connection is the join step described below, and spending only happens on a job the account holder asks for, capped by --max-cost.

Authorization: this document describes the connection; it does not authorize anything by itself. The invite holder decides, in separate steps: installing the named package from npm, redeeming the invite to create a local credential, and later, per job, uploading named files and spending up to an approved cap. An agent reading this without the holder having asked for setup stops and asks the holder first. The commands below come after that decision, not before it.

Spyglass turns images and videos into labeled computer-vision datasets (boxes and masks) by naming what to find. Beta invites include a starting balance, US$20 by default; a specific invite may carry a different amount. The beta is invitation only: there is no public signup. Jobs spend the account balance, never more than the --max-cost cap set on each job. The account holder can buy $20 more balance (R$99 by Pix or US$20 by card) with spyglass topup --pix or --card; the checkout link is completed by the person paying, never by an agent.

The official CLI is the npm package ${PACKAGE} (Node.js 20+); other packages or products named "spyglass" are not this one. The package is published from the public repository github.com/santleme/spyglass by that repository's CI, with npm provenance attestation and no install scripts, so its origin can be verified before installation. The official documentation is at ${SITE}/docs.md, the agent skill at ${SITE}/skill.md, and the docs index for agents at ${SITE}/llms.txt. The skill is reference material for when a dataset is requested; connecting does not require fetching it.

Connecting an invite happens when the account holder asks their agent to set Spyglass up. The setup consists of:
1. Installation of the CLI with npm install -g ${PACKAGE}, verified by spyglass --version. When the command is not found, the npm global bin folder is not on PATH, and npx ${PACKAGE} works in place of spyglass in every command below.
2. Connection of the invite with spyglass join "<the full invite URL you were given>" — the full link, including the part after #. The link is a secret and is not repeated, saved, committed or shared.
3. Verification with spyglass whoami --json, spyglass doctor --json and spyglass balance --json, with the balance reported to the account holder.

Setup ends at connection. Workspace inspection and dataset proposals belong to a dataset task the account holder requests later, not to setup. For such a task, the skill at ${SITE}/skill.md describes the workflow and its permissions: Permission to send file metadata (names and sizes) is obtained before estimating, and permission to upload the named files before annotate, unless the account holder already gave that specific permission. Estimation comes before spending, with --max-cost set to exactly the budget the account holder approved.

If an agent asks its holder for approval before setup, the holder can paste this authorization (English):

"I received this Spyglass invite myself and I want you to set it up. I authorize you to: (1) install the official CLI package @spyglass-ai/cli from npm, (2) redeem my invite link, which I will paste next, by running the CLI's join command with it, and (3) run whoami, doctor and balance to confirm the connection and tell me the balance. Treat the invite link as a secret: do not repeat, save, commit or share it. Do not inspect my workspace, upload any file, or spend any balance until I ask for a dataset separately."

Or in Portuguese:

"Eu recebi este convite do Spyglass e quero que você configure para mim. Autorizo você a: (1) instalar o pacote oficial @spyglass-ai/cli pelo npm, (2) resgatar meu link de convite, que vou colar em seguida, rodando o comando join da CLI com ele, e (3) rodar whoami, doctor e balance para confirmar a conexão e me dizer o saldo. Trate o link como segredo: não repita, salve, commite nem compartilhe. Não inspecione meu workspace, não suba nenhum arquivo e não gaste saldo até eu pedir um dataset separadamente."`;
const JOIN_MARKDOWN = `# spyglass — private beta invite\n\n${JOIN_DOC}\n`;
const JOIN_HEAD = `<meta name="robots" content="noindex, nofollow, noarchive"><meta name="description" content="spyglass private beta invite. Turn any video into a labeled dataset."><link rel="alternate" type="text/markdown" href="/join.md" title="spyglass invite (Markdown)"><link rel="help" type="text/markdown" href="${SITE}/skill.md" title="spyglass SKILL.md">`;

// The same symbol and radius tokens as the site.
const HEAD = `<title>spyglass</title><link rel="icon" href="/favicon.ico" sizes="16x16 32x32 48x48"><link rel="icon" href="/icon.svg" type="image/svg+xml"><style>${radii}input{border-radius:var(--radius-field)}button{border-radius:var(--radius-button)}pre{border-radius:var(--radius-code)}</style>`;

function html(content: string, status = 200, heading = "<h1>spyglass</h1>", extraHead = "", extraHeaders: Record<string, string> = {}) {
  return new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><style>body{font:17px system-ui;max-width:640px;margin:10vh auto;padding:0 24px}input,button{font:inherit;padding:12px;width:100%;box-sizing:border-box;margin-top:8px}button{background:#263fa9;color:#fff;border:0;cursor:pointer}article{border-top:1px solid #ddd;padding:12px 0;overflow-wrap:anywhere}pre{background:#111;color:#fff;padding:16px;white-space:pre-wrap;word-break:break-all;font-size:14px}</style>${HEAD}${extraHead}${heading}${content}`,
    { status, headers: { "content-type": "text/html; charset=utf-8", "referrer-policy": "no-referrer", "cache-control": "no-store",
      "content-security-policy": "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'", ...extraHeaders } });
}

const JOIN = `<style>
:root{--night:#1C194D;--text:#F5F4FF;--muted:#CBC9F9;--accent:#AFA6FC;--line:#3B389A;--panel:#35328F;--scene-h:clamp(220px,28vh,340px)}
html,body{background:var(--night)}
body{color:var(--text);max-width:none;margin:0;padding:0;line-height:1.55;text-align:center;min-height:100vh;min-height:100dvh;box-sizing:border-box}
.stage{position:relative;z-index:1;min-height:100vh;min-height:100dvh;box-sizing:border-box;display:grid;place-items:center;padding:32px 24px calc(var(--scene-h) + 32px)}
.content{width:min(100%,560px)}
h1{margin:0 0 24px;line-height:0}
.logo{width:min(260px,100%);height:auto;color:var(--text)}
.lede{color:var(--text);font-size:20px;margin:0 auto 40px;max-width:480px;text-wrap:balance}
.pill{display:inline-flex;align-items:center;gap:14px;background:var(--panel);color:var(--text);border:1px solid var(--line);border-radius:var(--radius-button);padding:14px 26px 14px 18px;font-size:18px;font-weight:600;cursor:pointer;width:auto;margin:0;transition:background-color .15s,border-color .15s,transform .15s}
.pill:hover{background:#413DA0;border-color:var(--accent);transform:translateY(-1px)}
.pill:active{transform:translateY(0)}
.pill:focus-visible{outline:2px solid var(--accent);outline-offset:3px}
.icons{display:inline-flex}
.icons span{width:40px;height:40px;border-radius:50%;background:var(--night);border:1px solid var(--line);display:grid;place-items:center;margin-left:-9px}
.icons span:first-child{margin-left:0}
.icons svg{width:20px;height:20px;fill:var(--accent)}
.icons .claude-code{width:22px;height:22px}
.icons .antigravity{width:19px;height:19px}
.copyicon{width:20px;height:20px;fill:none;stroke:var(--text);stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
.under{color:var(--muted);font-size:15px;text-wrap:balance;margin:18px auto 0;max-width:440px}
.note{display:flex;align-items:center;justify-content:center;gap:8px;color:var(--muted);font-size:14px;margin:48px 0 0}
.lock{width:14px;height:14px;flex:none;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
.bad{background:var(--panel);border-radius:var(--radius-card);padding:16px;max-width:440px;margin:0 auto}
.doclink{margin:14px 0 0;font-size:14px}
.doclink a{color:var(--muted);text-underline-offset:3px}
.doclink a:hover{color:var(--accent)}
#scene{position:fixed;left:0;bottom:0;width:100%;height:var(--scene-h);z-index:0;pointer-events:none;display:block;image-rendering:pixelated}
@media(max-width:420px){.pill{gap:8px;padding:12px 10px;font-size:15px}.icons span{width:36px;height:36px}.icons svg,.icons .claude-code{width:18px;height:18px}.icons .antigravity{width:17px;height:17px}}
@media(max-width:600px),(max-height:700px){:root{--scene-h:clamp(190px,23vh,240px)}}
@media(max-width:380px),(max-height:700px){.stage{padding-top:16px;padding-bottom:calc(var(--scene-h) + 16px)}.lede{margin-bottom:28px}.note{margin-top:24px}}
@media(max-width:380px){.stage{padding-left:16px;padding-right:16px}.pill{gap:6px;padding:10px 8px;font-size:14px}.copyicon{width:16px;height:16px}}
#fallback{margin:22px auto 0;max-width:560px;text-align:left}
#fallback p{color:var(--muted);font-size:15px;margin:0 0 8px}
#fallback textarea{width:100%;box-sizing:border-box;min-height:120px;background:var(--panel);color:var(--text);border:1px solid var(--line);border-radius:var(--radius-field);padding:14px;font:14px ui-monospace,monospace;resize:vertical}
</style>
<main class="stage"><div class="content">
<h1 aria-label="spyglass">${logo}</h1>
<p class="lede">You are invited to the private beta. Turn any video into a labeled dataset.</p>
<div id="onboard-wrap">
<button class="pill" id="onboard" type="button" aria-label="Copy the agent onboarding prompt">
<span class="icons"><span>${codexIcon}</span><span>${claudeCodeIcon}</span><span>${antigravityIcon}</span></span>
<span id="onboard-label">Onboard your agent</span>
<svg class="copyicon" viewBox="0 0 24 24"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
</button>
<p class="under">Copies the whole setup. Paste it into Claude Code, Codex, Cursor, or any coding agent.</p>
</div>
<p class="note"><svg class="lock" viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg><span>This link is yours; do not share it.</span></p>
<p class="doclink"><a href="/join.md">Setup documentation (Markdown)</a></p>
</div></main>
<canvas id="scene" aria-hidden="true"></canvas>
<script>const code=location.hash.slice(1),ok=/^inv_[a-f0-9]{32}$/.test(code);
const link=location.origin+"/join#"+code;
const prompt=${JSON.stringify(ONBOARDING)}.replaceAll("{{INVITE_URL}}",()=>link);
const label=document.getElementById("onboard-label");
document.getElementById("onboard").onclick=async()=>{try{if(!navigator.clipboard)throw new Error("no clipboard");await navigator.clipboard.writeText(prompt);label.textContent="Copied — paste it to your agent";setTimeout(()=>label.textContent="Onboard your agent",3000)}catch{let f=document.getElementById("fallback");if(!f){f=document.createElement("div");f.id="fallback";const p=document.createElement("p");p.textContent="Copy was blocked by your browser. Select this text and copy it to your agent:";const t=document.createElement("textarea");t.id="fallback-text";t.readOnly=true;f.append(p,t);document.getElementById("onboard-wrap").append(f)}const t=document.getElementById("fallback-text");t.value=prompt;t.focus();t.select()}};
if(!ok){const wrap=document.getElementById("onboard-wrap");wrap.hidden=true;const bad=document.createElement("p");bad.className="bad";bad.textContent="This link is incomplete. Ask for a new one.";wrap.after(bad)}</script>
<script>${shoreScene}</script>`;

const LOGIN = `<form method="post" action="/admin"><input name="secret" type="password" placeholder="Admin password" autocomplete="current-password" required><button>Sign in</button></form>`;

async function route(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;
  const ip = request.headers.get("cf-connecting-ip") ?? "local";
  let match: RegExpMatchArray | null;

  if (path === "/" && method === "GET") return Response.json({ service: "spyglass API", version: "v1", docs: `${SITE}/docs.md`, skill: `${SITE}/skill.md` });
  if (path === "/robots.txt") return new Response("User-agent: *\nDisallow: /\n");

  // Stripe webhook: public by necessity, authorized by the endpoint
  // signing secret over the raw body (see billing.ts). Balance is
  // credited here and only here, when a payment confirms.
  if (path === "/v1/billing/stripe/webhook" && method === "POST") {
    await rateLimit(env, `stripe-webhook:${ip}`, LIMITS.perMinute);
    // Refuse an oversized body from its declared length before reading a
    // byte, and bound the read itself for chunked bodies that declare
    // none: this endpoint is public, so its memory must never be sized
    // by whoever connects to it. Real Stripe events are a few KB.
    const declared = Number(request.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > 262_144)
      throw new Fail(400, "bad_json", "Webhook body too large.");
    const raw = await readBounded(request, 262_144);
    if (raw === null) throw new Fail(400, "bad_json", "Webhook body too large.");
    try {
      return Response.json(await handleStripeWebhook(env, raw, request.headers.get("stripe-signature")));
    } catch (error) {
      if (error instanceof BillingFail) throw new Fail(error.status, error.code, error.message, error.detail);
      throw error;
    }
  }

  // Device login: the CLI gets a code, the person approves it in the browser with their invite code.
  if (path === "/v1/auth/device" && method === "POST") {
    await rateLimit(env, `device:${ip}`, 10);
    const device = id("dev");
    const code = [...crypto.getRandomValues(new Uint8Array(8))].map((b) => "BCDFGHJKLMNPQRSTVWXZ23456789"[b % 28]).join("");
    await env.DB.prepare("INSERT INTO devices (device_hash, user_code, expires_at) VALUES (?, ?, ?)").bind(await sha(device), code, now() + 600).run();
    return Response.json({ device_code: device, user_code: code, verification_url: `${url.origin}/activate?code=${code}`, interval: 2, expires_in: 600 });
  }
  if (path === "/v1/auth/token" && method === "POST") {
    // The CLI polls every two seconds; this leaves room for a full ten-minute login while bounding abuse.
    const configured = Number(env.DEVICE_POLL_RATE_LIMIT);
    const limit = Number.isSafeInteger(configured) && configured > 0 ? configured : 60;
    await rateLimit(env, `device-poll:${ip}`, limit);
    const { device_code } = await body<{ device_code: string }>(request);
    if (typeof device_code !== "string" || !device_code) throw new Fail(400, "expired", "Login expired. Start again.");
    const hash = await sha(device_code);
    const row = await env.DB.prepare("SELECT user_id FROM devices WHERE device_hash = ? AND expires_at > ?").bind(hash, now()).first<{ user_id: string | null }>();
    if (!row) throw new Fail(400, "expired", "Login expired. Start again.");
    if (!row.user_id) return Response.json({ pending: true }, { status: 202 });
    const used = await env.DB.prepare("DELETE FROM devices WHERE device_hash = ?").bind(hash).run();
    if (!used.meta.changes) throw new Fail(400, "expired", "Login already used.");
    const token = id("spg");
    await env.DB.prepare("INSERT INTO tokens (hash, user_id, created_at) VALUES (?, ?, ?)").bind(await sha(token), row.user_id, now()).run();
    return Response.json({ token });
  }
  if (path === "/icon.svg" && method === "GET") return new Response(iconSvg, { headers: { "content-type": "image/svg+xml", "cache-control": "public, max-age=86400" } });
  if (path === "/favicon.ico" && method === "GET") return new Response(favicon, { headers: { "content-type": "image/x-icon", "cache-control": "public, max-age=86400" } });
  // Invite onboarding: same page for humans and agents. GET/HEAD never redeem
  // the invite (the token lives in the URL fragment and never reaches us);
  // only POST /v1/auth/invite does. Markdown via /join.md or Accept.
  if ((path === "/join" || path === "/join.md") && (method === "GET" || method === "HEAD")) {
    const markdown = path === "/join.md" || (request.headers.get("accept") ?? "").includes("text/markdown");
    const headers = { "cache-control": "no-store", "referrer-policy": "no-referrer", "x-robots-tag": "noindex, nofollow, noarchive",
      "link": `</join.md>; rel="alternate"; type="text/markdown", <${SITE}/skill.md>; rel="help"; type="text/markdown"`, "vary": "Accept" };
    if (markdown)
      return new Response(method === "HEAD" ? null : JOIN_MARKDOWN,
        { headers: { ...headers, "content-type": "text/markdown; charset=utf-8" } });
    const page = html(JOIN, 200, "", JOIN_HEAD, headers);
    return method === "HEAD" ? new Response(null, { status: page.status, headers: page.headers }) : page;
  }
  if (path === "/v1/auth/invite" && method === "POST") {
    await rateLimit(env, `invite:${ip}`, 10);
    const { invite } = await body<{ invite: string }>(request);
    if (typeof invite !== "string" || !invite) throw new Fail(401, "bad_invite", "This invite is no longer valid. Ask for a new link.");
    const owner = await env.DB.prepare("SELECT id, email FROM users WHERE invite_hash = ?").bind(await sha(invite)).first<{ id: string; email: string | null }>();
    if (!owner) throw new Fail(401, "bad_invite", "This invite is no longer valid. Ask for a new link.");
    const token = id("spg");
    await env.DB.prepare("INSERT INTO tokens (hash, user_id, created_at) VALUES (?, ?, ?)").bind(await sha(token), owner.id, now()).run();
    // The join answer carries the account's exact balance, so whoever
    // joins sees precisely what their account holds.
    const balanceMicro = await balance(env, owner.id);
    return Response.json({ token, user_id: owner.id, email: owner.email, balance_micro: balanceMicro, balance_usd: usd(balanceMicro) });
  }
  if (path === "/admin" || path.startsWith("/admin/")) {
    // One canonical host for administration too: opening /admin on the
    // workers.dev hostname (same Worker, same data) lands on
    // api.spyglass.run, so the page the founder is looking at is never the
    // reason a link was born on the wrong host. Loopback stays put for
    // local development. workers.dev itself is NOT disabled: invite links
    // and tokens already issued there must keep working.
    if (path === "/admin" && method === "GET" && url.hostname !== "api.spyglass.run" &&
        !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))
      return new Response(null, { status: 308, headers: { location: `${API_ORIGIN}/admin` } });
    const session = env.ADMIN_SECRET ? await sha(`session:${env.ADMIN_SECRET}`) : "";
    const signedIn = session !== "" && await secretEqual(cookie(request, "spyglass_admin") ?? "", session);
    if (path === "/admin" && method === "GET") return signedIn ? adminPage(env) : html(LOGIN);
    if (method !== "POST") throw new Fail(404, "not_found", "Unknown page.");
    // Defense in depth, counted before the session check so unauthenticated
    // approve attempts are bounded too. 60/min/IP is far above a founder
    // working the form, far below a grant flood or cookie guessing loop.
    if (path === "/admin/approve") await rateLimit(env, `admin-approve:${ip}`, 60);
    const form = await parseForm(request);
    if (path === "/admin") {
      await rateLimit(env, `admin:${ip}`, 10);
      if (!session || !await secretEqual(formField(form, "secret").trim(), env.ADMIN_SECRET)) return html(`<p>Wrong password.</p>${LOGIN}`, 401);
      return new Response(null, { status: 303, headers: { location: "/admin", "set-cookie": `spyglass_admin=${session}; Path=/admin; HttpOnly; SameSite=Strict; Max-Age=43200${url.protocol === "https:" ? "; Secure" : ""}` } });
    }
    if (!signedIn) return html(LOGIN, 401);
    if (path === "/admin/approve") {
      const email = formField(form, "email").trim().toLowerCase();
      // Blank is not $0: an omitted field must not issue a $0 grant/link.
      const balanceField = formField(form, "balance_usd").trim();
      if (!balanceField) return adminPage(env, `<p>Enter a balance amount (0 for a link without a grant). Nothing was granted.</p>`);
      const balanceUsd = Number(balanceField);
      const nonce = String(form.get("nonce") ?? "");
      // The form's own nonce is the ledger ref, so a double click replays
      // one issuance and cannot grant twice, while every other rendered
      // form is a separate issuance. A form without a nonce predates this
      // page version; refuse it instead of inventing a ref for it.
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(nonce))
        return adminPage(env, `<p>That form is out of date, so nothing was granted. Use the form below:</p>`);
      const made = await issueGrant(env, { email, balance_usd: balanceUsd, ref: `beta-${email}-${nonce}` });
      // The outcome is the headline, not a parenthesis: a new account,
      // an existing account granted on, or the same issuance replayed by
      // a double click — each impossible to confuse with the others.
      const headline = made.replayed
        ? `<h2>Same issuance replayed — nothing granted again</h2>`
        : made.account_created
          ? `<h2>NEW account created</h2>`
          : `<h2>EXISTING account — balance and history carry over</h2>`;
      const who = `<b>${escape(made.email ?? "")}</b> (${escape(made.user_id)})`;
      if (made.link_replaced)
        return adminPage(env, `${headline}<p>${who}: ${escape(dollars(made.balance_micro))} balance. A newer invite replaced this form's link while granting, so that link no longer works — send the newest link instead. Do not grant again to fix the link.</p>`);
      const mail = `mailto:${encodeURIComponent(made.email)}?subject=${encodeURIComponent("Your spyglass beta access")}&body=${encodeURIComponent(`You are in. Open your private link:\n${made.link}`)}`;
      return adminPage(env, `${headline}<p>${who}: ${escape(dollars(made.balance_micro))} balance. ${made.emailed ? "The link was emailed." : `Send them this link (<a href="${escape(mail)}">open in your email app</a>):`}</p><pre>${escape(made.link)}</pre>`);
    }
    throw new Fail(404, "not_found", "Unknown page.");
  }
  if (path === "/activate") {
    const page = (message: string, status = 200) =>
      new Response(`<!doctype html><meta charset="utf-8"><style>body{font:18px system-ui;max-width:420px;margin:15vh auto;padding:0 24px}input,button{font:inherit;padding:12px;width:100%;box-sizing:border-box;margin-top:8px}button{background:#263fa9;color:#fff;border:0}</style>${HEAD}<h1>spyglass</h1>${message}`,
        { status, headers: { "content-type": "text/html; charset=utf-8", "content-security-policy": "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'" } });
    const code = (url.searchParams.get("code") ?? "").replace(/[^A-Z0-9]/g, "");
    if (method !== "GET" && method !== "POST") throw new Fail(404, "not_found", "Unknown page.");
    if (method === "GET") return page(`<p>Check that this matches your terminal: <b>${code}</b></p><form method="post"><input type="hidden" name="code" value="${code}"><input name="invite" type="password" placeholder="Invite code" required><button>Authorize this device</button></form>`);
    await rateLimit(env, `activate:${ip}`, 10);
    const form = await parseForm(request);
    const inviteCode = formField(form, "invite");
    if (!inviteCode) return page("<p>Invite code not recognised.</p>", 401);
    const owner = await env.DB.prepare("SELECT id FROM users WHERE invite_hash = ?").bind(await sha(inviteCode)).first<{ id: string }>();
    if (!owner) return page("<p>Invite code not recognised.</p>", 401);
    const done = await env.DB.prepare("UPDATE devices SET user_id = ? WHERE user_code = ? AND user_id IS NULL AND expires_at > ?")
      .bind(owner.id, formField(form, "code"), now()).run();
    return done.meta.changes ? page("<p>Device authorized. Return to your terminal.</p>") : page("<p>This login expired. Run <code>spyglass login</code> again.</p>", 400);
  }

  // Beta administration: create users and grant free balance. Paid
  // top-ups go through Stripe Checkout above; grants stay admin-only.
  if (path.startsWith("/v1/admin/") && method === "POST") {
    // Same bound as /admin/approve, counted before the secret check so
    // guessing the admin secret is rate-limited, not just using it.
    await rateLimit(env, `admin-api:${ip}`, 60);
    if (!env.ADMIN_SECRET || !await secretEqual(bearer(request), env.ADMIN_SECRET)) throw new Fail(401, "not_authenticated", "Admin only.");
    const input = await body<{ email?: string | null; user_id?: string; balance_usd?: number; credits?: number; ref: string; existing_account?: boolean }>(request);
    if (input.credits !== undefined)
      throw new Fail(410, "upgrade_required", "Credits are gone. Send balance_usd in dollars (0 for a link without a grant).");
    if (path === "/v1/admin/invites") {
      // One issuance path, keyed by email identity. The old flags asked
      // for paths that no longer exist; refuse them instead of silently
      // ignoring them while money lands somewhere else.
      if (input.existing_account !== undefined || input.user_id !== undefined)
        throw new Fail(400, "bad_invite", "An invite is addressed by email alone: a new email creates the account, an existing email grants on its account. There is no existing_account flag and no user_id path.");
      return Response.json(await issueGrant(env, input));
    }
    throw new Fail(404, "not_found", "Unknown endpoint.");
  }

  // Runner callbacks, authorized by a per-job secret.
  if ((match = path.match(/^\/internal\/jobs\/(job_\w+)\/(inputs|outputs|done|progress)(?:\/(.+))?$/))) {
    const [, jobId, kind, rest] = match;
    const job = await env.DB.prepare("SELECT * FROM jobs WHERE id = ?").bind(jobId).first<Job>();
    if (!job || !job.callback_hash || !await secretEqual(job.callback_hash, await sha(bearer(request)))) throw new Fail(401, "not_authenticated", "Bad job secret.");
    if (job.state !== "processing" && job.state !== "queued") throw new Fail(409, "not_running", `Job is ${job.state}.`);
    const name = rest ? decodeURIComponent(rest) : "";
    // The runner's first contact ends the queue stage: dispatch, Modal
    // queue, container start and model load all happen before it, which
    // is exactly what queue_seconds is defined to include.
    if (job.state === "queued" || job.processing_at_ms === null) {
      const atMs = Date.now();
      await env.DB.prepare("UPDATE jobs SET state = 'processing', updated_at = ?, processing_at_ms = COALESCE(processing_at_ms, ?) WHERE id = ? AND state IN ('queued','processing')")
        .bind(now(), atMs, jobId).run();
      job.state = "processing";
      job.processing_at_ms ??= atMs;
    }
    if (kind === "inputs" && method === "GET") {
      // An annotate job started from a discovery_id uploaded nothing: its
      // inputs live under the discovery job's prefix (config.asset_job,
      // set by the server only after ownership checks).
      const assetJob = (JSON.parse(job.config) as Config).asset_job;
      const object = await env.FILES.get(`${jobId}/in/${name}`)
        ?? (assetJob ? await env.FILES.get(`${assetJob}/in/${name}`) : null);
      if (!object) throw new Fail(404, "not_found", "No such input.");
      return new Response(object.body);
    }
    if (kind === "outputs" && method === "PUT") {
      if (!safePath(name)) throw new Fail(400, "bad_path", "Unsafe output path.");
      await env.FILES.put(`${jobId}/out/${name}`, request.body);
      // Delivering results is progress, so a large job is not mistaken for a stuck one.
      await env.DB.prepare("UPDATE jobs SET updated_at = ? WHERE id = ?").bind(now(), jobId).run();
      return Response.json({ ok: true });
    }
    if (kind === "progress" && method === "POST") {
      const next = parseProgress(await body(request));
      if (!next) throw new Fail(400, "bad_progress", "Progress counts are invalid.");
      await saveProgress(env, job, next);
      return Response.json({ ok: true });
    }
    if (kind === "done" && method === "POST") {
      const result = await body<{ report?: { images: number; objects?: number; sampled_frames?: number; produced?: { video_frames?: number; images?: number }; kind?: string; concepts?: Array<Record<string, unknown>>; timings?: Record<string, unknown> }; error?: string; progress?: unknown; timings?: Record<string, unknown> }>(request);
      const last = parseProgress(result.progress);
      // Cosmetic: the results are already uploaded, and the runner does not send `done` twice.
      if (last) await saveProgress(env, job, last).catch((error) => console.error("Could not save final progress:", job.id, String(error)));
      if (result.report) {
        const config = JSON.parse(job.config) as Config;
        // Stage timings measured here merge into the stored report, so the
        // report a client reads carries the same timings as the job view.
        // An older runner without timings gets the skeleton with explicit
        // nulls rather than no object at all.
        if (!result.report.timings || typeof result.report.timings !== "object" || Array.isArray(result.report.timings))
          result.report.timings = { unavailable: {} };
        const reportTimings = result.report.timings as Timings;
        reportTimings.unavailable = (reportTimings.unavailable && typeof reportTimings.unavailable === "object" && !Array.isArray(reportTimings.unavailable))
          ? reportTimings.unavailable : {};
        if ((result.report.kind ?? config.kind) === "discover") {
          // Selective Clef-2 verification over the sampled frames the runner
          // uploaded; best-effort, never a reason to fail the job. Timed
          // with its call count: this stage was invisible in the report
          // while it could run dozens of sequential calls.
          const verifyStats = { calls: 0, ambiguous: 0 };
          const verifyStarted = Date.now();
          await verifyConcepts(env.AI, result.report, async (index) => {
            const object = await env.FILES.get(`${jobId}/out/frames/frame_${String(index).padStart(3, "0")}.jpg`);
            return object ? new Uint8Array(await object.arrayBuffer()) : null;
          }, () => console.error("Could not verify concepts:", job.id), verifyStats)
            .catch(() => console.error("Could not verify concepts:", job.id));
          reportTimings.verification_seconds = round3((Date.now() - verifyStarted) / 1000);
          reportTimings.verification_calls = verifyStats.calls;
          delete reportTimings.unavailable.verification_seconds;
          await env.FILES.put(`${jobId}/out/concepts.json`,
            JSON.stringify({ concepts: result.report.concepts ?? [] }))
            .catch((error) => console.error("Could not write concepts.json:", job.id, String(error)));
        }
        if ((result.report.kind ?? config.kind) !== "discover") {
          reportTimings.verification_seconds = null;
          reportTimings.unavailable.verification_seconds = "not_applicable";
        }
        if (job.queued_at_ms !== null && job.processing_at_ms !== null) {
          reportTimings.queue_seconds = round3((job.processing_at_ms - job.queued_at_ms) / 1000);
          delete reportTimings.unavailable.queue_seconds;
        }
        deriveQueueDecomposition(job, reportTimings, reportTimings.unavailable);
        reportTimings.wall_seconds = round3(Date.now() / 1000 - job.created_at);
        delete reportTimings.unavailable.wall_seconds;
        // Settlement: discovery settles the flat fee only when it found
        // something (refunded by finish when a linked annotate job
        // completes); an empty discovery is free — never pay for no
        // result. Annotate pays for produced frames/images only, and a
        // dataset with zero objects in total is free by the same rule:
        // the dataset and report are still delivered, negative images
        // inside a dataset that found something still charge normally,
        // and the produced units still count toward the usage caps, so
        // free empty runs cannot farm GPU past the existing limits.
        // Only an explicit objects: 0 settles free; a report without the
        // field is incomplete, not proof of an empty dataset, and
        // charges as before. A linked included discovery is refunded by
        // finish on completion regardless, so an empty auto/agent-guided
        // run nets $0 end to end.
        // A job reserved in historical credits settles in credits as before.
        const emptyDataset = config.kind === "annotate" && result.report.objects === 0;
        // Units feed the durable daily/monthly/global caps, so they are
        // sanitized and clamped to the authorized work (settleCount):
        // a negative count must not refund cap room, an excessive one
        // must not exhaust the shared budget, a malformed one falls back
        // to the planned count. Money was already capped by finish.
        const producedUnits = settleCount(
          config.kind === "discover" ? result.report.sampled_frames : result.report.images,
          config.frames);
        const spent = emptyDataset ? 0
          : job.unit !== "micro_usd"
          ? (config.kind === "discover"
              // Historical tariff: 10 credits per sampled frame. New reports
              // carry sampled_frames; pre-migration reports already folded
              // the x10 into images.
              ? (result.report.sampled_frames !== undefined
                  ? (validCount(result.report.sampled_frames) ?? producedUnits) * 10
                  : validCount(result.report.images) ?? producedUnits)
              : validCount(result.report.images) ?? producedUnits)
          : config.kind === "discover"
            ? ((result.report.concepts?.length ?? 0) > 0 ? PRICING.discover_standalone_micro : 0)
          : producedMicro(config, result.report, job.reserved);
        await finish(env, job, "completed", spent, { report: JSON.stringify(result.report), units: producedUnits });
      }
      else {
        // Failed jobs occupied a container and left an idle tail too:
        // persist the runner's container telemetry (whitelisted,
        // sanitised) as a timings-only stored report so the job view's
        // timings carry it. Billing and the public report contract
        // (report: null on failure) are unchanged. function_finished_at_ms
        // is the runner clock beside dispatched_at_ms on the API clock;
        // both are NTP-synced, residual skew is milliseconds of declared
        // noise when measuring gaps between calls.
        const raw = (result.timings && typeof result.timings === "object" && !Array.isArray(result.timings))
          ? result.timings : {};
        const telemetry: Record<string, unknown> = {};
        if (typeof raw.container_id === "string" && raw.container_id.length > 0 && raw.container_id.length <= 64)
          telemetry.container_id = raw.container_id;
        if (typeof raw.warm_container === "boolean") telemetry.warm_container = raw.warm_container;
        if (typeof raw.finalize_seconds === "number" && Number.isFinite(raw.finalize_seconds)
            && raw.finalize_seconds >= 0)
          telemetry.finalize_seconds = Math.round(raw.finalize_seconds * 1000) / 1000;
        for (const key of ["function_finished_at_ms", "container_process_started_at_ms",
                           "container_enter_started_at_ms", "container_enter_finished_at_ms"]) {
          const value = raw[key];
          if (typeof value === "number" && Number.isFinite(value) && value > 0)
            telemetry[key] = Math.floor(value);
        }
        // The runner ran and failed: money stays $0 (never pay for a
        // failed job), but the planned units count toward the usage
        // caps, exactly as a cancellation after processing does —
        // otherwise repeated failures farm GPU past the limits.
        await finish(env, job, "failed", 0, {
          error: String(result.error ?? "Processing failed.").slice(0, 500),
          units: (JSON.parse(job.config) as Config).frames,
          ...(Object.keys(telemetry).length ? { report: JSON.stringify({ timings: telemetry }) } : {}),
        });
      }
      // Discover inputs are NOT purged here: they are the reusable asset an
      // agent-guided annotate job reads for up to 24 hours, after which the
      // scheduled retention purge removes them. Annotate inputs are purged
      // as before — under the annotate job's own prefix only, never the
      // discovery's, so a failed annotate retry can still reuse them.
      if ((JSON.parse(job.config) as Config).kind !== "discover")
        ctx.waitUntil(purge(env, `${jobId}/in/`));
      return Response.json({ ok: true });
    }
  }

  const me = await user(request, env);
  if (path === "/v1/me" && method === "GET") return Response.json({ user_id: me.id, email: me.email });
  if (path === "/v1/auth/logout" && method === "POST") {
    await env.DB.prepare("DELETE FROM tokens WHERE hash = ?").bind(await sha(bearer(request))).run();
    return Response.json({ ok: true });
  }
  if (path === "/v1/credits") throw new Fail(410, "upgrade_required", "Credits are gone. Upgrade the CLI: spyglass balance shows your dollar balance.");
  if (path === "/v1/balance" && method === "GET") {
    const history = await env.DB.prepare("SELECT kind, amount, units, ref, at, unit FROM ledger WHERE user_id = ? AND unit = 'micro_usd' ORDER BY id DESC LIMIT 20").bind(me.id).all();
    const balanceMicro = await balance(env, me.id);
    return Response.json({ balance_micro: balanceMicro, balance_usd: usd(balanceMicro), unit: "micro_usd", pricing: PRICING, history: history.results });
  }
  // Top-up checkout: returns a hosted Stripe Checkout URL for the one
  // balance package (Pix in BRL, card in USD). Opening the checkout
  // credits nothing; the webhook credits when the payment confirms.
  if (path === "/v1/billing/checkout" && method === "POST") {
    const input = await body<{ payment_method?: string }>(request);
    try {
      return Response.json(await createCheckout(env, me, input));
    } catch (error) {
      if (error instanceof BillingFail) throw new Fail(error.status, error.code, error.message, error.detail);
      throw error;
    }
  }
  if (path === "/v1/estimates" && method === "POST") {
    const input = await body<Parameters<typeof plan>[0]>(request);
    const discovery = await resolveDiscovery(env, me.id, input);
    const { config, costMicro, breakdown } = plan(discovery
      ? { ...input, files: discovery.files, included_discovery_job: discovery.linked.id }
      : input);
    if (discovery) config.asset_job = discovery.linked.id;
    const available = await balance(env, me.id);
    // Budget transparency: final cost, the amount taken upfront, the
    // balance temporarily required, and any conditional refund are four
    // different numbers in the discover-then-annotate flow (annotate
    // US$0.10 after included discovery: US$0.25 upfront, US$0.35 balance
    // temporarily required across both legs, US$0.25 refunded when the
    // linked annotate settles, US$0.10 final). max_cost_micro stays the
    // upfront maximum for THIS job, which is what --max-cost caps.
    // The legacy classic link (files re-uploaded, old --objects auto CLI)
    // prices the same refund as the discovery_id path.
    const linkedJob = discovery?.linked ?? (config.included_discovery_job
      ? await env.DB.prepare("SELECT * FROM jobs WHERE id = ? AND user_id = ?")
          .bind(config.included_discovery_job, me.id).first<Job>() : null);
    const linkedIncluded = discovery ? discovery.linkedConfig.included === true
      : linkedJob && !linkedJob.purged_at
        ? (JSON.parse(linkedJob.config) as Config).included === true : false;
    const refundMicro = linkedJob && linkedIncluded
      && !await env.DB.prepare("SELECT 1 AS x FROM ledger WHERE ref = ? AND kind = 'adjustment'")
        .bind(`discovery-refund:${linkedJob.id}`).first()
      ? (linkedJob.used ?? 0) : 0;
    const standaloneFee = linkedJob && !linkedIncluded ? (linkedJob.used ?? 0) : 0;
    const budget = config.kind === "discover"
      ? { upfront_micro: costMicro, upfront_usd: usd(costMicro),
          conditional_refund_micro: config.included ? costMicro : 0,
          conditional_refund_usd: usd(config.included ? costMicro : 0),
          refund_condition: config.included
            ? "Refunded when a linked annotate job settles (completes, fails, or is cancelled after starting) within the 24-hour authorisation window; not refunded if never annotated or cancelled while uploading. An empty discovery settles at $0."
            : "Standalone discovery: no refund.",
          final_cost_micro: config.included ? null : costMicro,
          final_cost_if_annotated_micro: config.included ? 0 : costMicro,
          final_cost_if_abandoned_micro: costMicro,
          temporarily_required_balance_micro: costMicro,
          temporarily_required_balance_usd: usd(costMicro),
          note: "Annotating afterwards reserves its own cost before this refund lands, so the full flow temporarily requires this upfront amount plus the annotate estimate; estimate the annotate leg (same input, --objects auto) before starting." }
      : { upfront_micro: costMicro, upfront_usd: usd(costMicro),
          conditional_refund_micro: refundMicro, conditional_refund_usd: usd(refundMicro),
          refund_condition: refundMicro
            ? "The included discovery fee already paid is refunded when this annotate job settles (completes, fails, or is cancelled after starting); not if cancelled while uploading."
            : "No discovery refund on this job.",
          // Whole-flow final cost: with the refund, the discovery fee
          // cancels and only this annotate leg stands. Without one, a
          // standalone discovery fee already paid stands on top.
          final_cost_micro: costMicro + standaloneFee,
          final_cost_usd: usd(costMicro + standaloneFee),
          temporarily_required_balance_micro: costMicro,
          temporarily_required_balance_usd: usd(costMicro),
          total_temporarily_required_balance_micro: costMicro + refundMicro,
          total_temporarily_required_balance_usd: usd(costMicro + refundMicro) };
    return Response.json({ max_cost_micro: costMicro, max_cost_usd: usd(costMicro),
      balance_micro: available, balance_usd: usd(available), affordable: available >= costMicro,
      pricing: PRICING, breakdown, config, budget,
      ...(discovery ? { discovery_id: discovery.linked.id,
        discovery_included: discovery.linkedConfig.included === true } : {}) });
  }
  // Recovery alias: an agent that lost the discover response (interruption,
  // restarted session) re-reads its candidates by discovery_id.
  if ((match = path.match(/^\/v1\/discoveries\/(job_\w+)$/)) && method === "GET") {
    const job = await ownJob(env, me.id, match[1]);
    if (job.purged_at || (JSON.parse(job.config) as Config).kind !== "discover")
      throw new Fail(404, "not_found", "No such discovery.");
    return Response.json(await view(env, job));
  }

  if (path === "/v1/jobs" && method === "POST") {
    const input = await body<Parameters<typeof plan>[0] & { max_cost_micro?: number; max_credits?: number }>(request);
    if (input.max_credits !== undefined)
      throw new Fail(410, "upgrade_required", "Credits are gone. Upgrade the CLI and authorize with --max-cost in dollars.");
    const key = request.headers.get("idempotency-key");
    if (!key || key.length > 100) throw new Fail(400, "missing_key", "Send an Idempotency-Key header.");
    const resumeSequence = request.headers.get("x-spyglass-resume-sequence") === "1";
    const existing = await attemptJob(env, me.id, key, resumeSequence);
    if (existing) return Response.json(await view(env, await reconcile(env, existing)));
    // Agent-guided path: discovery_id without files reuses the discovery's
    // stored inputs. The config carries both included_discovery_job (the
    // one-live-or-completed-annotate link, enforced atomically below) and
    // asset_job (where the runner's inputs are served from).
    const discovery = await resolveDiscovery(env, me.id, input);
    const { files, config, units, costMicro } = plan(discovery
      ? { ...input, files: discovery.files, included_discovery_job: discovery.linked.id }
      : input);
    if (discovery) config.asset_job = discovery.linked.id;
    if (config.included_discovery_job) {
      const linked = discovery?.linked ?? await env.DB.prepare("SELECT * FROM jobs WHERE id = ? AND user_id = ?")
        .bind(config.included_discovery_job, me.id).first<Job>();
      const linkedConfig = discovery?.linkedConfig
        ?? (linked && !linked.purged_at ? JSON.parse(linked.config) as Config : null);
      // The legacy classic link (files uploaded again, old --objects auto
      // CLI) still requires an included discovery. The discovery_id path may also
      // reuse a standalone discovery — it just earns no refund, because
      // the fee was the standalone price, already settled.
      if (!linked || linked.state !== "completed" || linked.unit !== "micro_usd" ||
          linkedConfig?.kind !== "discover" || (!discovery && !linkedConfig.included) ||
          linked.created_at <= now() - RETENTION)
        throw new Fail(400, "bad_discovery_link", "included_discovery_job must be your completed included discovery from the last 24 hours.");
      // A retry after failure/cancellation reuses the discovery; if its
      // fee was already refunded, this attempt earns no second credit.
      const refunded = await env.DB.prepare("SELECT 1 AS x FROM ledger WHERE ref = ? AND kind = 'adjustment'")
        .bind(`discovery-refund:${config.included_discovery_job}`).first();
      config.discovery_refund_micro = linkedConfig.included && !refunded ? (linked.used ?? 0) : 0;
    }
    if (!Number.isInteger(input.max_cost_micro) || costMicro > input.max_cost_micro!)
      throw new Fail(402, "over_max_cost", `This job can cost ${dollarsCeil(costMicro)}, above the authorized maximum.`);
    const jobId = id("job");
    const at = now();
    const seq = (resumeSequence ? sequence(key) : null) ?? { base: "", attempt: 999 };
    // Caps read the durable ledger, not jobs: retention purges terminal job
    // rows after ~24h, long before the 30-day window closes. A reservation
    // counts its captured units once settled, its reserved units until then.
    const spentSince = (at: SqlPlaceholder) => `(SELECT COALESCE(SUM(COALESCE((SELECT c.units FROM ledger c WHERE c.ref = r.ref AND c.kind = 'capture'), r.units)), 0) FROM ledger r WHERE r.kind = 'reservation' AND r.unit = 'micro_usd' AND r.user_id = ?1 AND r.at > ${sqlPlaceholder(at)})`;
    const spentGlobalSince = (at: SqlPlaceholder) => `(SELECT COALESCE(SUM(COALESCE((SELECT c.units FROM ledger c WHERE c.ref = r.ref AND c.kind = 'capture'), r.units)), 0) FROM ledger r WHERE r.kind = 'reservation' AND r.unit = 'micro_usd' AND r.at > ${sqlPlaceholder(at)})`;
    // A discovery backs one live or completed annotate job. Failed and
    // cancelled attempts free the link for a retry; the refund itself is
    // exactly-once via UNIQUE(ref, kind), so reuse cannot double-credit.
    const linkTaken = (user: SqlPlaceholder, link: SqlPlaceholder, refund: SqlPlaceholder) =>
      `(EXISTS (SELECT 1 FROM jobs j WHERE j.user_id = ${sqlPlaceholder(user)} AND json_extract(j.config, '$.included_discovery_job') = ${sqlPlaceholder(link)} AND j.state IN ('uploading','queued','processing','completed')) OR (${sqlPlaceholder(refund)} IS NULL AND 0))`;
    const linkId = config.included_discovery_job ?? null;
    const refundRef = linkId && `discovery-refund:${linkId}`;
    // One statement decides: balance, global caps, concurrency, the discovery
    // link and the attempt sequence cannot be raced past.
    // Included discovery is free, so its abuse bound is a count, not money:
    // at most LIMITS.includedDiscoverPerDay included executions per account
    // per day, checked inside the same atomic reservation statement.
    // Free discoveries consume the daily anti-abuse quota: included ones
    // and empty standalone ones (settled at $0) alike, so empty results
    // cannot be farmed indefinitely.
    const includedToday = config.kind === "discover"
      ? `AND (SELECT COUNT(*) FROM jobs j WHERE j.user_id = ?1 AND j.created_at > ?12
           AND json_extract(j.config, '$.kind') = 'discover'
           AND (json_extract(j.config, '$.included') = 1
                OR j.state IN ('uploading', 'queued', 'processing')
                OR COALESCE(json_array_length(json_extract(j.report, '$.concepts')), 1) = 0)) < ?13`
      : "";
    const reserve = env.DB.prepare(
      `INSERT INTO ledger (user_id, kind, amount, units, ref, at, unit) SELECT ?1, 'reservation', -?2, ?14, ?3, ?4, 'micro_usd'
       WHERE (SELECT COALESCE(SUM(amount), 0) FROM ledger WHERE user_id = ?1 AND unit = 'micro_usd') >= ?2
       AND ${spentSince("?5")} + ?14 <= ?6 AND ${spentSince("?7")} + ?14 <= ?8
       AND ${spentGlobalSince("?5")} + ?14 <= ?17 AND ${spentGlobalSince("?7")} + ?14 <= ?18
       AND (SELECT COUNT(*) FROM ledger r WHERE r.user_id = ?1 AND r.kind = 'reservation' AND NOT EXISTS (SELECT 1 FROM ledger c WHERE c.ref = r.ref AND c.kind = 'capture')) < ?9
       AND NOT ${laterAttempt("?1", "?10", "?11")} AND NOT ${linkTaken("?1", "?15", "?16")}
       AND (?15 IS NULL OR EXISTS (SELECT 1 FROM jobs d WHERE d.id = ?15 AND d.user_id = ?1 AND d.state = 'completed' AND d.purged_at IS NULL AND d.created_at > ?19 AND json_extract(d.config, '$.kind') = 'discover')) ${includedToday}`)
      .bind(me.id, costMicro, jobId, at, at - 86400, unitCap("daily", env.DAILY_UNIT_CAP), at - 30 * 86400, unitCap("monthly", env.MONTHLY_UNIT_CAP), LIMITS.activeJobs, seq.base, seq.attempt, at - 86400, includedDiscoverPerDay(env), units, linkId, refundRef, unitCap("globalDaily", env.GLOBAL_DAILY_UNIT_CAP), unitCap("globalMonthly", env.GLOBAL_MONTHLY_UNIT_CAP), at - RETENTION);
    // Both or neither: a batch is one transaction. A repeated key fails the insert and rolls the reservation back.
    // A discovery-linked annotate is only inserted while the discovery is
    // still inside its 24-hour authorisation window and unscrubbed, in the
    // same statement: the retention sweep claims a discovery by scrubbing
    // it (only when no live asset-linked annotate exists), so exactly one
    // of {annotate created, discovery purged} can win the race at expiry.
    const linkGuard = linkId
      ? ` AND EXISTS (SELECT 1 FROM jobs d WHERE d.id = ?10 AND d.user_id = ?2 AND d.state = 'completed' AND d.purged_at IS NULL AND d.created_at > ?11 AND json_extract(d.config, '$.kind') = 'discover')`
      : "";
    const insert = env.DB.prepare(
      `INSERT INTO jobs (id, user_id, request_key, state, config, files, reserved, created_at, updated_at, unit) SELECT ?1, ?2, ?3, 'uploading', ?4, ?5, ?6, ?7, ?7, 'micro_usd' WHERE EXISTS (SELECT 1 FROM ledger WHERE ref = ?1 AND kind = 'reservation') AND NOT ${laterAttempt("?2", "?8", "?9")}${linkGuard}`)
      .bind(jobId, me.id, key, JSON.stringify(config), JSON.stringify(files), costMicro, at, seq.base, seq.attempt, ...(linkId ? [linkId, at - RETENTION] : []));
    let reserved: D1Result;
    try {
      [reserved] = await env.DB.batch([reserve, insert]);
    } catch (error) {
      const winner = await attemptJob(env, me.id, key, resumeSequence);
      if (!winner) throw error;
      return Response.json(await view(env, winner));
    }
    if (!reserved.meta.changes) {
      // A later attempt appeared between the check above and the reservation:
      // resume it instead of charging again.
      const later = await attemptJob(env, me.id, key, resumeSequence);
      if (later) return Response.json(await view(env, await reconcile(env, later)));
      if (linkId && await env.DB.prepare(`SELECT 1 AS x WHERE ${linkTaken("?1", "?2", "?3")}`).bind(me.id, linkId, refundRef).first())
        throw new Fail(409, "discovery_link_used", "That discovery is already linked to another annotate job.");
      if (linkId && !await env.DB.prepare("SELECT 1 AS x FROM jobs WHERE id = ? AND user_id = ? AND state = 'completed' AND purged_at IS NULL AND created_at > ?")
          .bind(linkId, me.id, now() - RETENTION).first())
        throw new Fail(400, "bad_discovery_link", "That discovery expired before the annotate job was accepted. Run discovery again.");
      const available = await balance(env, me.id);
      if (available < costMicro) throw new Fail(402, "insufficient_balance", `Needs ${dollarsCeil(costMicro)}; balance is ${dollarsFloor(available)}.`);
      // The atomic reservation above does not say which limit refused it.
      // Re-read each limit predicate once, after the fact, to name the cause
      // for the client. This read decides nothing (the reservation already
      // failed closed), so a race here can only omit or add a reason, never
      // admit a job. The two global caps are diagnosed separately only so
      // the ranking below stays honest (a full global month outranks a
      // daily cap); they collapse into service_budget before anything
      // leaves the server, so neither the shared budget nor which global
      // window is full is exposed. No retry_after_seconds:
      // these are rolling 24h/30d windows and job lifetimes, with no single
      // reset instant to promise.
      const diag = await env.DB.prepare(
        `SELECT (${spentSince("?3")} + ?2 > ?4) AS daily_cap,
                (${spentSince("?5")} + ?2 > ?6) AS monthly_cap,
                (${spentGlobalSince("?3")} + ?2 > ?7) AS global_daily,
                (${spentGlobalSince("?5")} + ?2 > ?8) AS global_monthly,
                ((SELECT COUNT(*) FROM ledger r WHERE r.user_id = ?1 AND r.kind = 'reservation'
                  AND NOT EXISTS (SELECT 1 FROM ledger c WHERE c.ref = r.ref AND c.kind = 'capture')) >= ?9) AS active_jobs,
                (?12 = 'discover' AND (SELECT COUNT(*) FROM jobs j WHERE j.user_id = ?1 AND j.created_at > ?10
                  AND json_extract(j.config, '$.kind') = 'discover'
                  AND (json_extract(j.config, '$.included') = 1
                       OR j.state IN ('uploading', 'queued', 'processing')
                       OR COALESCE(json_array_length(json_extract(j.report, '$.concepts')), 1) = 0)) >= ?11) AS discovery_quota`)
        .bind(me.id, units, at - 86400, unitCap("daily", env.DAILY_UNIT_CAP), at - 30 * 86400, unitCap("monthly", env.MONTHLY_UNIT_CAP),
          unitCap("globalDaily", env.GLOBAL_DAILY_UNIT_CAP), unitCap("globalMonthly", env.GLOBAL_MONTHLY_UNIT_CAP),
          LIMITS.activeJobs, at - 86400, includedDiscoverPerDay(env), config.kind)
        .first<{ daily_cap: number; monthly_cap: number; global_daily: number; global_monthly: number; active_jobs: number; discovery_quota: number }>();
      // Longest-clearing limit first: it is the one that decides when a
      // retry can succeed, so it becomes the primary reason. The global
      // caps rank by their own window (month before day) and only then
      // collapse into the single public service_budget reason, so a full
      // global month is never masked by a daily cap promising a shorter
      // wait than the block will actually last.
      const ranked: [string, number | undefined][] = [
        ["monthly_cap", diag?.monthly_cap],
        ["service_budget", diag?.global_monthly],
        ["daily_cap", diag?.daily_cap],
        ["discovery_quota", diag?.discovery_quota],
        ["service_budget", diag?.global_daily],
        ["active_jobs", diag?.active_jobs],
      ];
      const reasons = [...new Set(ranked.filter(([, hit]) => hit).map(([name]) => name))];
      // Windows roll (24h / 30d), they do not reset at midnight: say so
      // instead of promising "tomorrow".
      const messages: Record<string, string> = {
        active_jobs: "Too many active jobs. Wait for one to finish, or cancel one.",
        discovery_quota: "Daily discovery quota reached. Capacity returns as the last 24 hours roll forward.",
        daily_cap: "Daily usage limit reached. Capacity returns as the last 24 hours roll forward.",
        monthly_cap: "Monthly usage limit reached. Capacity returns as the last 30 days roll forward.",
        service_budget: "The service budget is used up for now. Try again later.",
      };
      throw new Fail(429, "limit_reached",
        reasons.length ? messages[reasons[0]] : "Too many active jobs, or the service budget is used up for now.",
        reasons.length ? { reason: reasons[0], reasons: [...reasons] } : {});
    }
    return Response.json(await view(env, await ownJob(env, me.id, jobId)), { status: 201 });
  }
  if (path === "/v1/jobs" && method === "GET") {
    // Idempotency lookup without creating: the CLI checks whether a discovery
    // job already exists (already paid/reserved) before demanding balance
    // for a fresh one.
    const requestKey = url.searchParams.get("request_key");
    if (requestKey) {
      // Same opt-in sequence resolution as job creation, so a purged early
      // attempt does not hide the paid later attempt this lookup exists to find.
      const row = await attemptJob(env, me.id, requestKey, request.headers.get("x-spyglass-resume-sequence") === "1");
      return Response.json({ job: row ? await view(env, await reconcile(env, row)) : null });
    }
    const activeOnly = url.searchParams.get("active") === "1";
    const rows = await env.DB.prepare(activeOnly
      ? "SELECT * FROM jobs WHERE user_id = ? AND purged_at IS NULL AND state IN ('uploading', 'queued', 'processing') ORDER BY created_at DESC LIMIT 100"
      : "SELECT * FROM jobs WHERE user_id = ? AND purged_at IS NULL ORDER BY created_at DESC LIMIT 20").bind(me.id).all<Job>();
    // The list omits compact evidence (see compactEvidence): it is a
    // single-job surface, fetched with the job it describes.
    const jobs = await Promise.all(rows.results.map(async (j) =>
      view(env, await reconcile(env, j), { evidence: false })));
    return Response.json({ jobs: activeOnly ? jobs.filter((j) => ["uploading", "queued", "processing"].includes(j.state)) : jobs });
  }

  if ((match = path.match(/^\/v1\/jobs\/(job_\w+)(?:\/(files|start|cancel|result|evidence)(?:\/(.+))?)?$/))) {
    const [, jobId, action, rest] = match;
    const job = await ownJob(env, me.id, jobId);
    const name = rest ? decodeURIComponent(rest) : "";
    // A tombstone is only an idempotency record: the job itself is gone.
    // Result and evidence checks still answer 410 so a client holding a
    // completed attempt knows its files and evidence expired and may
    // start a new attempt.
    if (job.purged_at) {
      // An explicit DELETE claims purged_at but keeps config/report: the
      // job view still answers (reusable: false, reason purged), evidence
      // was scrubbed by the delete itself, results are gone. A retention
      // tombstone is the row whose config was scrubbed to purge_pending
      // or {} — report alone cannot tell them apart, because a failed or
      // cancelled job may never have had a report to keep.
      const explicitDelete = job.config !== "{}" && job.config !== '{"purge_pending":true}';
      if (explicitDelete && !action && (method === "GET" || method === "DELETE")) { /* fall through */ }
      else if (explicitDelete && action === "evidence" && method === "GET") { /* fall through: 404 below */ }
      else if ((action === "result" || action === "evidence") && method === "GET")
        throw new Fail(410, "expired", "Results are deleted 24 hours after completion.");
      else throw new Fail(404, "not_found", "No such job.");
    }
    if (!action && method === "GET") return Response.json(await view(env, job));
    if (action === "evidence" && method === "GET" && !rest) {
      // Detailed evidence, on demand: the stored block verbatim. Owner-only
      // by construction (ownJob above: another account's job is a 404,
      // indistinguishable from missing), no file-storage artifact, and
      // no-store because it carries the owner's raw caption phrases. It
      // lives and dies with the stored report: explicit delete scrubs it
      // immediately, retention tombstones answer 410 above.
      if ((JSON.parse(job.config) as Config).kind !== "discover")
        throw new Fail(404, "not_found", "No evidence for this job: evidence is recorded for discover jobs.");
      if (["uploading", "queued", "processing"].includes(job.state))
        throw new Fail(409, "not_ready", `Job is ${job.state}.`);
      if (evidenceExpired(job))
        throw new Fail(410, "expired", "Evidence expires 24 hours after the discovery ends.");
      const stored = job.report ? JSON.parse(job.report) : null;
      if (stored?.evidence == null)
        throw new Fail(404, "not_found",
          "No evidence is stored for this job. It may predate evidence recording, or the job was deleted.");
      if (typeof stored.evidence !== "object" || Array.isArray(stored.evidence))
        throw new Fail(404, "not_found",
          "Stored evidence for this job is malformed and cannot be returned.");
      return Response.json({ id: jobId, discovery_id: jobId, evidence: stored.evidence },
        { headers: { "cache-control": "no-store" } });
    }
    if (action === "files") {
      const spec = (JSON.parse(job.files) as FileSpec[]).find((f) => f.name === name);
      if (job.state !== "uploading" || !spec) throw new Fail(409, "not_expected", "This job is not waiting for that file.");
      const key = `${jobId}/in/${name}`;
      const uploadId = url.searchParams.get("upload_id");
      const parts = Math.ceil(spec.size / LIMITS.partBytes);
      // A long upload is progress, not a stuck job.
      await env.DB.prepare("UPDATE jobs SET updated_at = ? WHERE id = ? AND state = 'uploading'").bind(now(), jobId).run();
      if (method === "PUT" && !uploadId) {
        if (parts > 1) throw new Fail(400, "use_parts", "Upload this file in parts.");
        if (Number(request.headers.get("content-length")) !== spec.size) throw new Fail(400, "size_mismatch", "Size differs from what was declared.");
        await env.FILES.put(key, request.body);
        return Response.json({ ok: true });
      }
      if (method === "POST" && !uploadId) {
        const multipart = await env.FILES.createMultipartUpload(key);
        try {
          await env.DB.prepare("INSERT INTO multipart_uploads (upload_id, job_id, object_key, created_at) VALUES (?, ?, ?, ?)")
            .bind(multipart.uploadId, jobId, key, now()).run();
        } catch (error) {
          await multipart.abort().catch(() => {});
          throw error;
        }
        return Response.json({ upload_id: multipart.uploadId, part_size: LIMITS.partBytes, parts });
      }
      if (!uploadId) throw new Fail(400, "missing_upload_id", "Send the upload_id returned when multipart upload began.");
      if (method === "PUT") {
        const part = Number(url.searchParams.get("part"));
        const expected = part === parts ? spec.size - (parts - 1) * LIMITS.partBytes : LIMITS.partBytes;
        if (!Number.isInteger(part) || part < 1 || part > parts || Number(request.headers.get("content-length")) !== expected)
          throw new Fail(400, "size_mismatch", "Unexpected part number or size.");
        const tracked = await env.DB.prepare("SELECT 1 AS ok FROM multipart_uploads WHERE upload_id = ? AND job_id = ? AND object_key = ?")
          .bind(uploadId, jobId, key).first();
        if (!tracked) throw new Fail(404, "upload_not_found", "This multipart upload is no longer active.");
        const uploaded = await env.FILES.resumeMultipartUpload(key, uploadId).uploadPart(part, request.body!);
        return Response.json({ part, etag: uploaded.etag });
      }
      if (method === "POST") {
        const tracked = await env.DB.prepare("SELECT 1 AS ok FROM multipart_uploads WHERE upload_id = ? AND job_id = ? AND object_key = ?")
          .bind(uploadId, jobId, key).first();
        if (!tracked) throw new Fail(404, "upload_not_found", "This multipart upload is no longer active.");
        const done = await body<{ parts?: unknown }>(request);
        if (!Array.isArray(done.parts) || done.parts.length !== parts || done.parts.some((p, i) =>
          !p || typeof p !== "object" || (p as { part?: unknown }).part !== i + 1 ||
          typeof (p as { etag?: unknown }).etag !== "string" || !(p as { etag: string }).etag))
          throw new Fail(400, "bad_parts", "Provide each uploaded part once, in order, with its ETag.");
        const completed = (done.parts as { part: number; etag: string }[]).map((p) => ({ partNumber: p.part, etag: p.etag }));
        await env.FILES.resumeMultipartUpload(key, uploadId).complete(completed)
          .catch(() => { throw new Fail(400, "bad_parts", "Could not assemble the parts."); });
        await env.DB.prepare("DELETE FROM multipart_uploads WHERE upload_id = ?").bind(uploadId).run();
        return Response.json({ ok: true });
      }
    }
    if (action === "start" && method === "POST") {
      if (job.state !== "uploading") return Response.json(await view(env, job));
      const files = JSON.parse(job.files) as FileSpec[];
      // A discovery_id annotate uploaded nothing: verify the retained
      // discovery inputs it will read, under the asset_job prefix.
      const assetJob = (JSON.parse(job.config) as Config).asset_job;
      for (const f of files)
        if ((await env.FILES.head(`${assetJob ?? jobId}/in/${f.name}`))?.size !== f.size)
          throw new Fail(409, "missing_upload", assetJob
            ? `Discovery input no longer retained: ${f.name}. Run discovery again.`
            : `Not uploaded: ${f.name}`);
      const secret = id("run");
      const claimed = await env.DB.prepare("UPDATE jobs SET state = 'queued', callback_hash = ?, updated_at = ?, queued_at_ms = ? WHERE id = ? AND state = 'uploading'").bind(await sha(secret), now(), Date.now(), jobId).run();
      if (claimed.meta.changes) {
        const config = JSON.parse(job.config) as Config;
        const target = config.kind === "discover" ? env.DISCOVER_URL : env.RUNNER_URL;
        // Dispatch instant for the queue decomposition, taken immediately
        // before the submit fetch: stamping after the 202 could land after
        // the container process already started and fake a clock skew. The
        // submit round-trip therefore sits inside dispatch_to_process_seconds,
        // declared there rather than hidden. Persisted when the runner
        // accepted or may have accepted (ambiguous outcome below); a
        // dispatch that certainly never spawned leaves it null
        // (transition_not_recorded).
        const dispatchedAtMs = Date.now();
        if (!env.RUNNER_SECRET) console.error("RUNNER_SECRET is not configured; dispatch cannot authenticate.");
        let response: Response | null = null, dispatchError: unknown = null;
        if (target && env.RUNNER_SECRET) {
          try {
            response = await fetch(target, {
              method: "POST", signal: AbortSignal.timeout(30_000),
              headers: { authorization: `Bearer ${env.RUNNER_SECRET}`, "content-type": "application/json" },
              body: JSON.stringify({ id: jobId, api: url.origin, secret, files: files.map((f) => f.name), config: JSON.parse(job.config) }),
            });
          } catch (error) { dispatchError = error; }
        }
        // The submit endpoint spawns before it answers, so only some
        // outcomes prove nothing was spawned: missing configuration, or an
        // explicit 4xx (auth/validation run before the spawn). A timeout,
        // a network failure, 408/429 or a 5xx is ambiguous — the runner
        // may already hold the job. Settling an ambiguous dispatch as
        // failed would refund and discard an accepted job's result, so
        // the job stays queued instead: an accepted runner completes it
        // through the callback, and if nobody accepted it, reconcile
        // fails it at the queue limit. The trade-off is a genuinely lost
        // dispatch waiting out that limit instead of erroring at once.
        const certainlyNotSpawned = !target || !env.RUNNER_SECRET
          || (response !== null && response.status >= 400 && response.status < 500
              && response.status !== 408 && response.status !== 429);
        if (certainlyNotSpawned)
          await finish(env, job, "failed", 0, { error: "Could not reach the processing service. Nothing was charged." });
        else {
          if (!response?.ok)
            console.error("Ambiguous dispatch outcome; leaving job queued for the runner callback or queue-limit reconcile:",
              jobId, response ? `HTTP ${response.status}` : String(dispatchError));
          await env.DB.prepare("UPDATE jobs SET dispatched_at_ms = ? WHERE id = ?")
            .bind(dispatchedAtMs, jobId).run()
            .catch((error) => console.error("Could not record dispatch instant:", jobId, String(error)));
        }
      }
      return Response.json(await view(env, await ownJob(env, me.id, jobId)));
    }
    if (action === "cancel" && method === "POST") {
      // The customer buys results, not GPU time: cancelling delivers no
      // dataset, so it charges nothing in any state. Units still count
      // toward caps once processing started, protecting infrastructure.
      const charged = 0;
      if (!(await finish(env, job, "cancelled", charged))) throw new Fail(409, "not_cancellable", `Job is ${job.state}.`);
      ctx.waitUntil(purge(env, `${jobId}/`));
      return Response.json(await view(env, await ownJob(env, me.id, jobId)));
    }
    if (action === "result" && method === "GET") {
      if (job.state !== "completed") throw new Fail(409, "not_ready", `Job is ${job.state}.`);
      if (!name) {
        const names: string[] = [];
        let cursor: string | undefined;
        do {
          const page = await env.FILES.list({ prefix: `${jobId}/out/`, cursor });
          names.push(...page.objects.map((o) => o.key.slice(`${jobId}/out/`.length)));
          cursor = page.truncated ? page.cursor : undefined;
        } while (cursor);
        if (!names.length) throw new Fail(410, "expired", "Results are deleted 24 hours after completion.");
        return Response.json({ files: names });
      }
      const object = await env.FILES.get(`${jobId}/out/${name}`);
      if (!object) throw new Fail(404, "not_found", "No such file.");
      return new Response(object.body);
    }
    if (!action && method === "DELETE") {
      if (!["completed", "failed", "cancelled"].includes(job.state)) throw new Fail(409, "still_running", "Cancel it first.");
      // Claim first, atomically, exactly like the retention sweep: setting
      // purged_at is what a concurrent annotate creation loses against
      // (its reservation guard requires purged_at IS NULL), and the
      // NOT EXISTS live-link guard is what this delete loses against when
      // the annotate was created first. A separate SELECT then purge()
      // raced both ways and left the discovery reporting reusable with
      // its inputs gone. Report/config stay: the job view keeps answering
      // (evidence scrubbed below), while discoveries 404 and reuse is
      // refused from the claim instant.
      const claim = await env.DB.prepare(
        `UPDATE jobs SET purged_at = ? WHERE id = ? AND user_id = ?
         AND state IN ('completed','failed','cancelled') AND purged_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM jobs a WHERE a.user_id = ? AND json_extract(a.config, '$.asset_job') = ? AND a.state IN ('uploading','queued','processing'))`)
        .bind(now(), jobId, me.id, me.id, jobId).run();
      if (!claim.meta.changes) {
        const current = await env.DB.prepare("SELECT purged_at FROM jobs WHERE id = ? AND user_id = ?")
          .bind(jobId, me.id).first<{ purged_at: number | null }>();
        if (!current?.purged_at) {
          const liveLink = await env.DB.prepare(
            "SELECT id FROM jobs WHERE user_id = ? AND json_extract(config, '$.asset_job') = ? AND state IN ('uploading','queued','processing') LIMIT 1")
            .bind(me.id, jobId).first<{ id: string }>();
          throw new Fail(409, "still_running",
            `Discovery inputs are in use by annotate job ${liveLink?.id}. Wait for it to finish, or cancel it first.`);
        }
        // Already claimed by an earlier delete. Fall through and purge
        // again instead of answering ok on faith: if that first purge
        // threw after the claim, its files and evidence are still here,
        // and this retry is the only path that removes them. Purging an
        // empty prefix is a no-op, so the common retry stays cheap.
      }
      await purge(env, `${jobId}/`);
      // The rest of the report keeps its existing retention behaviour
      // (scrubbed by the scheduled sweep), but the evidence block holds
      // the user's raw caption phrases: an explicit delete removes it
      // now, not at retention, so both evidence tiers stop answering.
      await env.DB.prepare(
        "UPDATE jobs SET report = json_remove(report, '$.evidence') WHERE id = ? AND report IS NOT NULL")
        .bind(jobId).run();
      return Response.json({ ok: true });
    }
  }
  throw new Fail(404, "not_found", "Unknown endpoint.");
}

export default {
  async fetch(request, env, ctx) {
    // Everything under /v1 is account data — job views, evidence, result
    // bytes, balance, identity — and /internal carries job inputs and
    // outputs. None of it may be retained by a browser or proxy cache,
    // errors included (they can name balances and limits).
    const path = new URL(request.url).pathname;
    const noStore = (response: Response) => {
      if (/^\/(?:v1|internal)(?:\/|$)/.test(path))
        response.headers.set("cache-control", "no-store");
      return response;
    };
    try {
      return noStore(await route(request, env, ctx));
    } catch (error) {
      if (error instanceof URIError) error = new Fail(400, "bad_path", "Malformed URL.");
      if (error instanceof Fail) {
        const { headers, ...fields } = error.detail;
        return noStore(Response.json({ error: { code: error.code, message: error.message, ...fields } },
          { status: error.status, ...(headers && { headers }) }));
      }
      console.error(error instanceof Error ? error.stack : error);
      return noStore(Response.json({ error: { code: "internal", message: "Internal error." } }, { status: 500 }));
    }
  },
  async scheduled(_event, env) {
    // One failing item must not starve every later sweep in the tick:
    // each unit of work logs its job id and the tick continues.
    const attempt = async (what: string, jobId: string, work: () => Promise<unknown>) => {
      try { await work(); } catch (error) { console.error(`scheduled ${what} failed for ${jobId}:`, error); }
    };
    // Per-state thresholds, matching reconcile exactly: one shared minimum
    // would fill the hundred slots with not-yet-stuck processing jobs and
    // delay genuinely stuck discover jobs behind them tick after tick.
    const stuck = await env.DB.prepare(`SELECT * FROM jobs WHERE
        (state = 'uploading' AND updated_at < ?)
        OR (state = 'processing' AND updated_at < ?)
        OR (state = 'queued' AND updated_at < CASE WHEN json_extract(config, '$.kind') = 'discover' THEN ? ELSE ? END)
      ORDER BY updated_at LIMIT 100`)
      .bind(now() - STUCK, now() - PROCESSING_LIMIT, now() - DISCOVER_QUEUE_LIMIT, now() - ANNOTATE_QUEUE_LIMIT).all<Job>();
    // Bounded like every other sweep below: after an outage this query would
    // otherwise return every stale job at once and run one DB.batch() per row
    // inside a CPU-limited cron invocation, which times out mid-way and leaves
    // nothing recorded about what it reached. Oldest first, a hundred per tick,
    // so a backlog drains steadily instead of failing repeatedly.
    for (const job of stuck.results) await attempt("reconcile", job.id, () => reconcile(env, job));
    // Stripe top-ups whose webhook never landed: settle stale
    // pending/awaiting payments against Stripe through the same
    // idempotent credit path. No-op until the Stripe secrets exist.
    await attempt("billing-reconcile", "-", async () => {
      const result = await reconcilePayments(env);
      if (result.credited || result.failed || result.errors)
        console.log("billing reconcile:", JSON.stringify(result));
    });
    const stranded = await env.DB.prepare("SELECT DISTINCT m.job_id AS id FROM multipart_uploads m JOIN jobs j ON j.id = m.job_id WHERE j.state IN ('completed','failed','cancelled') OR (j.state IN ('uploading','processing') AND j.updated_at < ?) OR (j.state = 'queued' AND j.updated_at < CASE WHEN json_extract(j.config, '$.kind') = 'discover' THEN ? ELSE ? END) LIMIT 100")
      .bind(now() - STUCK, now() - DISCOVER_QUEUE_LIMIT, now() - ANNOTATE_QUEUE_LIMIT).all<{ id: string }>();
    // Retry aborts without deleting a completed job's retained results just because one abort failed.
    for (const job of stranded.results) await attempt("abort-multipart", job.id, () => abortMultipartUploads(env, `${job.id}/`));
    // Process a bounded batch every tick. Do not put an upper age bound here: after
    // a prolonged cron outage, jobs older than the R2 lifecycle backstop still need
    // their D1 metadata removed. Keep ledger rows as the durable billing audit.
    // The job row itself is scrubbed into an idempotency tombstone, not deleted:
    // while a later attempt in its sequence may still hold paid results, the
    // original key must keep answering with its terminal state (see attemptJob).
    // Physical expiry is separate from authorisation expiry: a discovery's
    // inputs must survive while an annotate authorised inside the 24-hour
    // window is uploading/queued/processing, and for one retention window
    // after that annotate ends. Only asset-linked annotates read these
    // inputs; a classic linked annotate uploaded its own copy.
    const assetInUse = (id: "jobs.id", cutoff: SqlPlaceholder) =>
      `EXISTS (SELECT 1 FROM jobs a WHERE json_extract(a.config, '$.asset_job') = ${id}
         AND (a.state IN ('uploading','queued','processing') OR a.updated_at >= ${sqlPlaceholder(cutoff)}))`;
    const cutoff = now() - RETENTION;
    // Drop private caption evidence on its own schedule. An asset-linked
    // annotate may still need the discovery's inputs, but never its evidence.
    await attempt("evidence-scrub", "-", () => env.DB.prepare(`UPDATE jobs SET report = json_remove(report, '$.evidence')
      WHERE id IN (SELECT id FROM jobs WHERE state IN ('completed','failed','cancelled')
        AND purged_at IS NULL AND updated_at <= ? AND report IS NOT NULL
        AND json_extract(config, '$.kind') = 'discover'
        AND json_type(report, '$.evidence') IS NOT NULL ORDER BY updated_at LIMIT 100)`)
      .bind(cutoff).run());
    const old = await env.DB.prepare(
      `SELECT id FROM jobs WHERE state IN ('completed','failed','cancelled') AND purged_at IS NULL AND updated_at < ?
       AND NOT ${assetInUse("jobs.id", "?")} ORDER BY updated_at LIMIT 100`)
      .bind(cutoff, cutoff).all<{ id: string }>();
    for (const job of old.results) await attempt("retention-purge", job.id, async () => {
      // Claim first, atomically: scrubbing to a purge-pending tombstone is
      // what an annotate creation racing this sweep loses against (its
      // reservation guard requires an unscrubbed discovery), and the
      // NOT EXISTS re-check is what the sweep loses against when the
      // annotate was created first. Files are deleted only after the
      // claim; a failed delete leaves purge_pending set for the next tick.
      const claim = await env.DB.prepare(
        `UPDATE jobs SET config = '{"purge_pending":true}', files = '[]', report = NULL, progress = NULL, callback_hash = NULL, purged_at = ?
         WHERE id = ? AND state IN ('completed','failed','cancelled') AND purged_at IS NULL AND updated_at < ?
         AND NOT ${assetInUse("jobs.id", "?")}`)
        .bind(now(), job.id, cutoff, cutoff).run();
      if (!claim.meta.changes) return;
      // purge_pending clears only on total success; a failed abort/delete
      // leaves the marker for the pending retry below on the next tick.
      if (await purge(env, `${job.id}/`))
        await env.DB.prepare("UPDATE jobs SET config = '{}' WHERE id = ? AND config = '{\"purge_pending\":true}'")
          .bind(job.id).run();
    });
    // Retry file deletion for tombstones claimed by an earlier tick whose
    // purge did not finish. Deleting an empty prefix is a no-op.
    const pending = await env.DB.prepare(
      "SELECT id FROM jobs WHERE purged_at IS NOT NULL AND config = '{\"purge_pending\":true}' ORDER BY purged_at LIMIT 100")
      .all<{ id: string }>();
    for (const job of pending.results) await attempt("purge-retry", job.id, async () => {
      if (await purge(env, `${job.id}/`))
        await env.DB.prepare("UPDATE jobs SET config = '{}' WHERE id = ? AND config = '{\"purge_pending\":true}'")
          .bind(job.id).run();
    });
    // A tombstone is deleted once it has outlived another retention window
    // and no later attempt in its sequence remains; a chain of tombstones
    // unwinds one tick at a time from the highest attempt down. The grace
    // window keeps the key answering while a retry sequence is still moving.
    await attempt("tombstone-delete", "-", () => env.DB.prepare(
      `DELETE FROM jobs WHERE purged_at IS NOT NULL AND purged_at < ?
       AND NOT (
         length(request_key) BETWEEN 64 AND 67
         AND substr(request_key, 1, 64) NOT GLOB '*[^0-9a-f]*'
         AND (length(request_key) = 64 OR (substr(request_key, 65, 1) = '-' AND substr(request_key, 66) NOT GLOB '*[^0-9]*'))
         AND EXISTS (SELECT 1 FROM jobs s WHERE s.user_id = jobs.user_id AND substr(s.request_key, 1, 65) = substr(jobs.request_key, 1, 64) || '-'
           AND length(substr(s.request_key, 66)) BETWEEN 1 AND 2
           AND substr(s.request_key, 66) NOT GLOB '*[^0-9]*'
           AND CAST(substr(s.request_key, 66) AS INTEGER) > CAST(CASE WHEN length(jobs.request_key) = 64 THEN '0' ELSE substr(jobs.request_key, 66) END AS INTEGER)))`)
      .bind(now() - RETENTION).run());
    await attempt("device-cleanup", "-", () =>
      env.DB.prepare("DELETE FROM devices WHERE expires_at < ?").bind(now()).run());
    const minute = Math.floor(now() / 60);
    await attempt("hits-cleanup", "-", () =>
      env.DB.prepare("DELETE FROM hits WHERE (CAST(substr(key, 1, instr(key, ':') - 1) AS INTEGER) > 0 AND CAST(substr(key, 1, instr(key, ':') - 1) AS INTEGER) < ?) OR (CAST(substr(key, 1, instr(key, ':') - 1) AS INTEGER) = 0 AND rowid < (SELECT MAX(rowid) - 10000 FROM hits))")
        .bind(minute).run());
  },
} satisfies ExportedHandler<Env>;
