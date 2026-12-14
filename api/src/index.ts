/** Spyglass API v1: auth, credits, jobs, temporary files. The GPU is only reached from here. */

import { verifyConcepts } from "./verify.js";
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
  DAILY_UNIT_CAP: string;
  MONTHLY_UNIT_CAP: string;
  RESEND_API_KEY?: string;
  MAIL_FROM?: string; // needs a domain verified in Resend
  RESULT_FILE_RATE_LIMIT?: string;
  DEVICE_POLL_RATE_LIMIT?: string;
}

const LIMITS = { files: 200, fileBytes: 2 * 1024 ** 3, jobBytes: 2 * 1024 ** 3, partBytes: 50 * 1024 ** 2, frames: 2000, concepts: 10, activeJobs: 4, perMinute: 600, resultFilesPerMinute: 5000, discoverFrames: 20, discoverCreditsPerFrame: 10 };
const FORMATS = ["coco", "yolo", "yolo-seg"];
const VIDEO = /\.(mp4|mov|mkv|webm|avi)$/i;
const MEDIA = /\.(jpe?g|png|webp|bmp|mp4|mov|mkv|webm|avi)$/i;
const RETENTION = 24 * 3600;
const STUCK = 45 * 60; // uploading with no progress
const PROCESSING_LIMIT = 75 * 60; // runner timeout is 60 minutes; allow result delivery after it
const QUEUE_LIMIT = 4 * 3600; // jobs run one at a time, so waiting can be long

type FileSpec = { name: string; size: number };
type Config = { kind: "annotate" | "discover"; objects: string[]; format: string; frames: number; dedup: number | null; interval: number | null };
type Job = { id: string; user_id: string; state: string; config: string; files: string; reserved: number; used: number | null; error: string | null; report: string | null; callback_hash: string | null; created_at: number; updated_at: number; purged_at: number | null };

class Fail extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}

const now = () => Math.floor(Date.now() / 1000);
const id = (prefix: string) => `${prefix}_${crypto.randomUUID().replaceAll("-", "")}`;
const sha = async (value: string) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)))].map((b) => b.toString(16).padStart(2, "0")).join("");
const bearer = (request: Request) => request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
const body = async <T>(request: Request): Promise<T> => {
  const value = await request.json().catch(() => null);
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Fail(400, "bad_json", "Body must be a JSON object.");
  return value as T;
};

async function rateLimit(env: Env, key: string, max: number) {
  // Prefix the minute so pruning is reliable for every scope (user, IP, or result download).
  const row = await env.DB.prepare("INSERT INTO hits (key, n) VALUES (?, 1) ON CONFLICT(key) DO UPDATE SET n = n + 1 RETURNING n")
    .bind(`${Math.floor(now() / 60)}:${key}`).first<{ n: number }>();
  if (row!.n > max) throw new Fail(429, "rate_limited", "Too many requests. Wait a minute.");
}

async function user(request: Request, env: Env) {
  const row = await env.DB.prepare("SELECT u.id, u.email FROM tokens t JOIN users u ON u.id = t.user_id WHERE t.hash = ?")
    .bind(await sha(bearer(request))).first<{ id: string; email: string }>();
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

const balance = async (env: Env, userId: string) =>
  (await env.DB.prepare("SELECT COALESCE(SUM(amount), 0) AS b FROM ledger WHERE user_id = ?").bind(userId).first<{ b: number }>())!.b;

/** Checks the request and returns the most images it can produce, which is what gets reserved. */
function plan(input: { kind?: string; files?: FileSpec[]; objects?: string[]; format?: string; frames?: number; dedup?: number | null; interval?: number | null }) {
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
    // Discovery names the objects itself; sampled frames are the unit of work,
    // priced per frame because a caption costs far more than a labeling pass.
    const requested = input.frames ?? LIMITS.discoverFrames;
    if (!Number.isInteger(requested) || requested < 1 || requested > LIMITS.discoverFrames)
      throw new Fail(400, "bad_frames", `frames must be 1 to ${LIMITS.discoverFrames} for discover.`);
    // Images yield at most one sampled frame each, so reserving the full cap
    // for a photo-only job would over-reserve (and refuse affordable jobs).
    const frames = files.some((f) => VIDEO.test(f.name)) ? requested : Math.min(requested, files.length);
    const config: Config = { kind, objects: [], format: "coco", frames, dedup: null, interval: null };
    return { files, config, units: frames * LIMITS.discoverCreditsPerFrame };
  }
  const objects = (Array.isArray(input.objects) ? input.objects : []).map((o) => String(o).trim()).filter(Boolean);
  if (!objects.length || objects.length > LIMITS.concepts || new Set(objects).size !== objects.length || objects.some((o) => o.length > 100 || /[\x00-\x1f]/.test(o)))
    throw new Fail(400, "bad_objects", `Give 1 to ${LIMITS.concepts} distinct concepts.`);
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
  const config: Config = { kind, objects, format, frames: units, dedup: positive(input.dedup), interval: positive(input.interval) };
  return { files, config, units };
}

/** Terminal transition. Only the first caller wins, and it settles the reservation exactly once. */
async function finish(env: Env, job: Job, state: "completed" | "failed" | "cancelled", used: number, extra: { error?: string; report?: string } = {}) {
  const spent = Math.min(job.reserved, Math.max(0, used));
  const at = now();
  const [changed] = await env.DB.batch([
    env.DB.prepare("UPDATE jobs SET state = ?, used = ?, error = ?, report = ?, updated_at = ? WHERE id = ? AND state IN ('uploading','queued','processing')")
      .bind(state, spent, extra.error ?? null, extra.report ?? null, at, job.id),
    // Guarded by the row above: these only apply to the state and amount that were actually stored.
    env.DB.prepare("INSERT OR IGNORE INTO ledger (user_id, kind, amount, units, ref, at) SELECT user_id, 'release', reserved - used, reserved - used, id, ? FROM jobs WHERE id = ? AND state IN ('completed','failed','cancelled')").bind(at, job.id),
    env.DB.prepare("INSERT OR IGNORE INTO ledger (user_id, kind, amount, units, ref, at) SELECT user_id, 'capture', 0, used, id, ? FROM jobs WHERE id = ? AND state IN ('completed','failed','cancelled')").bind(at, job.id),
  ]);
  return changed.meta.changes > 0;
}

const view = (job: Job) => ({
  id: job.id, state: job.state, reserved: job.reserved, used: job.used, error: job.error,
  config: JSON.parse(job.config), report: job.report ? JSON.parse(job.report) : null,
  created_at: job.created_at, updated_at: job.updated_at,
});

async function reconcile(env: Env, job: Job) {
  if (["uploading", "queued", "processing"].includes(job.state) && now() - job.updated_at > (job.state === "queued" ? QUEUE_LIMIT : job.state === "processing" ? PROCESSING_LIMIT : STUCK)) {
    await finish(env, job, "failed", 0, { error: "Timed out. Nothing was charged." });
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
// SQL form of "a later attempt in this sequence exists", for atomic guards.
// Inert for non-sequence keys (attempt 999 exceeds any two-digit suffix).
const laterAttempt = (user: string, base: string, attempt: string) =>
  `EXISTS (SELECT 1 FROM jobs s WHERE s.user_id = ${user} AND substr(s.request_key, 1, 65) = ${base} || '-'
    AND length(substr(s.request_key, 66)) BETWEEN 1 AND 2
    AND substr(s.request_key, 66) NOT GLOB '*[^0-9]*'
    AND CAST(substr(s.request_key, 66) AS INTEGER) > ${attempt})`;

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

async function abortMultipartUploads(env: Env, prefix: string) {
  // R2 does not return unfinished multipart uploads from list(); keep their ids in D1 and abort by key.
  const pending = await env.DB.prepare("SELECT upload_id, object_key FROM multipart_uploads WHERE substr(object_key, 1, ?) = ?")
    .bind(prefix.length, prefix).all<{ upload_id: string; object_key: string }>();
  for (const upload of pending.results) {
    try {
      await env.FILES.resumeMultipartUpload(upload.object_key, upload.upload_id).abort();
      await env.DB.prepare("DELETE FROM multipart_uploads WHERE upload_id = ?").bind(upload.upload_id).run();
    } catch (error) {
      // Leave the record for a later scheduled retry; the bucket lifecycle rule is the final backstop.
      console.error(`Could not abort multipart upload ${upload.upload_id}:`, error);
    }
  }
}

async function purge(env: Env, prefix: string) {
  await abortMultipartUploads(env, prefix);
  let cursor: string | undefined;
  do {
    const page = await env.FILES.list({ prefix, cursor });
    if (page.objects.length) await env.FILES.delete(page.objects.map((o) => o.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
}
const safePath = (path: string) => /^[\w.\- ]+(\/[\w.\- ]+)?$/.test(path) && !path.split("/").some((p) => p.startsWith("."));

/** Approve a beta request. The same ref deterministically returns the same private link and grant. */
async function createInvite(env: Env, origin: string, input: { email: string; credits: number; ref: string }) {
  const email = String(input.email ?? "").trim().toLowerCase();
  if (!/^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+$/.test(email) || !Number.isInteger(input.credits) || input.credits < 0 || input.credits > 100000 ||
      typeof input.ref !== "string" || !input.ref.trim() || input.ref.length > 200 || /[\x00-\x1f\x7f]/.test(input.ref))
    throw new Fail(400, "bad_invite", "Need a valid email, integer credits and a 1-200 character unique ref.");

  // A keyed derivation lets retries reproduce the original private link without storing its bearer secret.
  // INVITE_SECRET keeps links reproducible when the admin password changes; without it, the password is the key.
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.INVITE_SECRET || env.ADMIN_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const material = new TextEncoder().encode(`${email}\n${input.ref}`);
  const invite = `inv_${[...new Uint8Array(await crypto.subtle.sign("HMAC", key, material))].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32)}`;
  const inviteHash = await sha(invite);

  const prior = await env.DB.prepare("SELECT u.id, u.email, u.invite_hash, u.invite_ref, l.amount FROM ledger l JOIN users u ON u.id = l.user_id WHERE l.ref = ? AND l.kind = 'adjustment'")
    .bind(input.ref).first<{ id: string; email: string; invite_hash: string | null; invite_ref: string | null; amount: number }>();
  if (prior && (prior.email !== email || prior.amount !== input.credits))
    throw new Fail(409, "invite_ref_conflict", "This ref was already used for a different email or credit amount.");
  // A retry succeeds only if the code it rebuilds is the one that still works. It never turns an old link back on.
  if (prior && prior.invite_hash !== inviteHash) {
    const replace = "To send a new link without granting again, use a new ref with 0 credits.";
    if (prior.invite_ref === input.ref)
      throw new Fail(409, "invite_unreproducible", `This link cannot be rebuilt because the signing secret changed. The link already sent still works. ${replace}`);
    if (prior.invite_ref === null)
      throw new Fail(409, "invite_legacy", `This ref is from an older version and its link cannot be shown again. ${replace}`);
    throw new Fail(409, "invite_revoked", "This invite was replaced and cannot be reissued. Create a new invite with a new ref.");
  }

  await env.DB.prepare("INSERT INTO users (id, email, created_at) VALUES (?, ?, ?) ON CONFLICT(email) DO NOTHING")
    .bind(id("usr"), email, now()).run();
  const owner = (await env.DB.prepare("SELECT id FROM users WHERE email = ?").bind(email).first<{ id: string }>())!;
  // One transaction: the link becomes active only together with its grant, and only the first time the ref is used.
  await env.DB.batch([
    env.DB.prepare("UPDATE users SET invite_hash = ?, invite_ref = ? WHERE id = ? AND NOT EXISTS (SELECT 1 FROM ledger WHERE ref = ? AND kind = 'adjustment')")
      .bind(inviteHash, input.ref, owner.id, input.ref),
    env.DB.prepare("INSERT OR IGNORE INTO ledger (user_id, kind, amount, ref, at) VALUES (?, 'adjustment', ?, ?, ?)").bind(owner.id, input.credits, input.ref, now()),
  ]);
  // Check again after INSERT OR IGNORE to catch concurrent calls that raced with different payloads.
  const granted = await env.DB.prepare("SELECT user_id, amount FROM ledger WHERE ref = ? AND kind = 'adjustment'")
    .bind(input.ref).first<{ user_id: string; amount: number }>();
  if (!granted || granted.user_id !== owner.id || granted.amount !== input.credits)
    throw new Fail(409, "invite_ref_conflict", "This ref was already used for a different email or credit amount.");
  const credits = await balance(env, owner.id);
  // The code sits after "#", so it is never sent to the server or written to its logs.
  const link = `${origin}/join#${invite}`;
  const message = `You are in the Spyglass private beta with ${credits} credits (1 credit = 1 image).\n\nOpen your private link to get started:\n${link}`;
  let emailed = false;
  if (env.RESEND_API_KEY && env.MAIL_FROM) {
    const sent = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, "content-type": "application/json", "idempotency-key": `invite-${inviteHash}` },
      body: JSON.stringify({ from: env.MAIL_FROM, to: email, subject: "Your Spyglass beta access", text: message }),
    }).catch(() => null);
    emailed = Boolean(sent?.ok);
  }
  return { email, balance: credits, link, emailed, ...(emailed ? {} : { message }) };
}

const escape = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

async function adminPage(env: Env, notice = "") {
  const people = await env.DB.prepare("SELECT u.email, COALESCE(SUM(l.amount), 0) AS credits FROM users u LEFT JOIN ledger l ON l.user_id = u.id GROUP BY u.id ORDER BY u.created_at DESC LIMIT 100").all<{ email: string; credits: number }>();
  const form = (who: string, label: string) => `<form method="post" action="/admin/approve">${who}
<input name="credits" type="number" min="0" max="100000" value="100" aria-label="Credits" required><button>${label}</button></form>`;
  return html(`${notice}<h2>Invite someone</h2>${form('<input type="email" name="email" placeholder="Their email" required>', "Create link")}<h2>People with access</h2>` +
    people.results.map((u) => `<article><p>${escape(u.email)}: <b>${u.credits}</b> credits</p>${form(`<input type="hidden" name="email" value="${escape(u.email)}">`, "Add credits and new link")}</article>`).join(""));
}

const PACKAGE = "@spyglass-ai/cli";

// The same symbol and radius tokens as the site.
const HEAD = `<title>spyglass</title><link rel="icon" href="/favicon.ico" sizes="16x16 32x32 48x48"><link rel="icon" href="/icon.svg" type="image/svg+xml"><style>${radii}input{border-radius:var(--radius-field)}button{border-radius:var(--radius-button)}pre{border-radius:var(--radius-code)}</style>`;

function html(content: string, status = 200, heading = "<h1>Spyglass</h1>") {
  return new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><style>body{font:17px system-ui;max-width:640px;margin:10vh auto;padding:0 24px}input,button{font:inherit;padding:12px;width:100%;box-sizing:border-box;margin-top:8px}button{background:#263fa9;color:#fff;border:0;cursor:pointer}article{border-top:1px solid #ddd;padding:12px 0;overflow-wrap:anywhere}pre{background:#111;color:#fff;padding:16px;white-space:pre-wrap;word-break:break-all;font-size:14px}</style>${HEAD}${heading}${content}`,
    { status, headers: { "content-type": "text/html; charset=utf-8", "referrer-policy": "no-referrer", "cache-control": "no-store",
      "content-security-policy": "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'" } });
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
<h1 aria-label="Spyglass">${logo}</h1>
<p class="lede">You are invited to the private beta. Turn any video into a labeled dataset.</p>
<div id="onboard-wrap">
<button class="pill" id="onboard" type="button" aria-label="Copy the agent onboarding prompt">
<span class="icons"><span>${codexIcon}</span><span>${claudeCodeIcon}</span><span>${antigravityIcon}</span></span>
<span id="onboard-label">Onboard your agent</span>
<svg class="copyicon" viewBox="0 0 24 24"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
</button>
<p class="under">Copies the whole setup. Paste it into Claude Code, Codex, Cursor, or any coding agent.</p>
<div id="fallback" hidden><p>Copy was blocked by your browser. Select this text and copy it to your agent:</p><textarea id="fallback-text" readonly></textarea></div>
</div>
<p class="bad" id="bad" hidden>This link is incomplete. Ask for a new one.</p>
<p class="note"><svg class="lock" viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg><span>This link is yours; do not share it.</span></p>
</div></main>
<canvas id="scene" aria-hidden="true"></canvas>
<script>const code=location.hash.slice(1),ok=/^inv_[a-f0-9]{32}$/.test(code);
const prompt='Install the Spyglass CLI (npm install -g ${PACKAGE}), join with my invite: spyglass join "'+location.href+'" — then ask me what dataset I want and build it with spyglass annotate --objects auto --discover-frames 5 --frames 50 --max-credits 100. Docs: https://spyglass-roan.vercel.app/docs.md';
const label=document.getElementById("onboard-label");
document.getElementById("onboard").onclick=async()=>{try{if(!navigator.clipboard)throw new Error("no clipboard");await navigator.clipboard.writeText(prompt);label.textContent="Copied — paste it to your agent";setTimeout(()=>label.textContent="Onboard your agent",3000)}catch{const f=document.getElementById("fallback"),t=document.getElementById("fallback-text");t.value=prompt;f.hidden=false;t.focus();t.select()}};
if(!ok){document.getElementById("onboard-wrap").hidden=true;document.getElementById("bad").hidden=false}</script>
<script>${shoreScene}</script>`;

const LOGIN = `<form method="post" action="/admin"><input name="secret" type="password" placeholder="Admin password" autocomplete="current-password" required><button>Sign in</button></form>`;

async function route(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;
  const ip = request.headers.get("cf-connecting-ip") ?? "local";
  let match: RegExpMatchArray | null;

  if (path === "/" && method === "GET") return Response.json({ service: "Spyglass API", version: "v1", docs: "https://spyglass-roan.vercel.app/docs.md", skill: "https://spyglass-roan.vercel.app/skill.md" });
  if (path === "/robots.txt") return new Response("User-agent: *\nDisallow: /\n");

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
    const hash = await sha(String(device_code));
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
  if (path === "/join" && method === "GET") return html(JOIN, 200, "");
  if (path === "/v1/auth/invite" && method === "POST") {
    await rateLimit(env, `invite:${ip}`, 10);
    const { invite } = await body<{ invite: string }>(request);
    const owner = await env.DB.prepare("SELECT id, email FROM users WHERE invite_hash = ?").bind(await sha(String(invite))).first<{ id: string; email: string }>();
    if (!owner) throw new Fail(401, "bad_invite", "This invite is no longer valid. Ask for a new link.");
    const token = id("spg");
    await env.DB.prepare("INSERT INTO tokens (hash, user_id, created_at) VALUES (?, ?, ?)").bind(await sha(token), owner.id, now()).run();
    return Response.json({ token, email: owner.email });
  }
  if (path === "/admin" || path.startsWith("/admin/")) {
    const session = env.ADMIN_SECRET ? await sha(`session:${env.ADMIN_SECRET}`) : "";
    const signedIn = session !== "" && (request.headers.get("cookie") ?? "").includes(`spyglass_admin=${session}`);
    if (path === "/admin" && method === "GET") return signedIn ? adminPage(env) : html(LOGIN);
    if (method !== "POST") throw new Fail(404, "not_found", "Unknown page.");
    const form = await request.formData();
    if (path === "/admin") {
      await rateLimit(env, `admin:${ip}`, 10);
      if (!session || String(form.get("secret")).trim() !== env.ADMIN_SECRET) return html(`<p>Wrong password.</p>${LOGIN}`, 401);
      return new Response(null, { status: 303, headers: { location: "/admin", "set-cookie": `spyglass_admin=${session}; Path=/admin; HttpOnly; SameSite=Strict; Max-Age=43200${url.protocol === "https:" ? "; Secure" : ""}` } });
    }
    if (!signedIn) return html(LOGIN, 401);
    if (path === "/admin/approve") {
      const email = String(form.get("email")).trim().toLowerCase();
      // The minute is part of the ledger ref, so a double click cannot grant twice.
      const made = await createInvite(env, url.origin, { email, credits: Number(form.get("credits")), ref: `beta-${email}-${Math.floor(now() / 60)}` });
      const mail = `mailto:${encodeURIComponent(email)}?subject=${encodeURIComponent("Your Spyglass beta access")}&body=${encodeURIComponent(`You are in. Open your private link:\n${made.link}`)}`;
      return adminPage(env, `<p>Ready: <b>${escape(email)}</b>: ${made.balance} credits. ${made.emailed ? "The link was emailed." : `Send them this link (<a href="${escape(mail)}">open in your email app</a>):`}</p><pre>${escape(made.link)}</pre>`);
    }
    throw new Fail(404, "not_found", "Unknown page.");
  }
  if (path === "/activate") {
    const page = (message: string, status = 200) =>
      new Response(`<!doctype html><meta charset="utf-8"><style>body{font:18px system-ui;max-width:420px;margin:15vh auto;padding:0 24px}input,button{font:inherit;padding:12px;width:100%;box-sizing:border-box;margin-top:8px}button{background:#263fa9;color:#fff;border:0}</style>${HEAD}<h1>Spyglass</h1>${message}`,
        { status, headers: { "content-type": "text/html; charset=utf-8", "content-security-policy": "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'" } });
    const code = (url.searchParams.get("code") ?? "").replace(/[^A-Z0-9]/g, "");
    if (method === "GET") return page(`<p>Check that this matches your terminal: <b>${code}</b></p><form method="post"><input type="hidden" name="code" value="${code}"><input name="invite" type="password" placeholder="Invite code" required><button>Authorize this device</button></form>`);
    await rateLimit(env, `activate:${ip}`, 10);
    const form = await request.formData();
    const owner = await env.DB.prepare("SELECT id FROM users WHERE invite_hash = ?").bind(await sha(String(form.get("invite")))).first<{ id: string }>();
    if (!owner) return page("<p>Invite code not recognised.</p>", 401);
    const done = await env.DB.prepare("UPDATE devices SET user_id = ? WHERE user_code = ? AND user_id IS NULL AND expires_at > ?")
      .bind(owner.id, String(form.get("code")), now()).run();
    return done.meta.changes ? page("<p>Device authorized. Return to your terminal.</p>") : page("<p>This login expired. Run <code>spyglass login</code> again.</p>", 400);
  }

  // Beta administration: create users and grant credits. There is no payment yet.
  if (path.startsWith("/v1/admin/") && method === "POST") {
    if (!env.ADMIN_SECRET || bearer(request) !== env.ADMIN_SECRET) throw new Fail(401, "not_authenticated", "Admin only.");
    const input = await body<{ email: string; credits: number; ref: string }>(request);
    if (path === "/v1/admin/invites") return Response.json(await createInvite(env, url.origin, input));
    throw new Fail(404, "not_found", "Unknown endpoint.");
  }

  // Runner callbacks, authorized by a per-job secret.
  if ((match = path.match(/^\/internal\/jobs\/(job_\w+)\/(inputs|outputs|done)(?:\/(.+))?$/))) {
    const [, jobId, kind, rest] = match;
    const job = await env.DB.prepare("SELECT * FROM jobs WHERE id = ?").bind(jobId).first<Job>();
    if (!job || job.callback_hash !== (await sha(bearer(request)))) throw new Fail(401, "not_authenticated", "Bad job secret.");
    if (job.state !== "processing" && job.state !== "queued") throw new Fail(409, "not_running", `Job is ${job.state}.`);
    const name = rest ? decodeURIComponent(rest) : "";
    if (kind === "inputs" && method === "GET") {
      await env.DB.prepare("UPDATE jobs SET state = 'processing', updated_at = ? WHERE id = ? AND state = 'queued'").bind(now(), jobId).run();
      const object = await env.FILES.get(`${jobId}/in/${name}`);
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
    if (kind === "done" && method === "POST") {
      const result = await body<{ report?: { images: number; credits?: number; kind?: string; concepts?: Array<Record<string, unknown>> }; error?: string }>(request);
      if (result.report) {
        const config = JSON.parse(job.config) as Config;
        if ((result.report.kind ?? config.kind) === "discover") {
          // Selective Clef-2 verification over the sampled frames the runner
          // uploaded; best-effort, never a reason to fail the job.
          await verifyConcepts(env.AI, result.report, async (index) => {
            const object = await env.FILES.get(`${jobId}/out/frames/frame_${String(index).padStart(3, "0")}.jpg`);
            return object ? new Uint8Array(await object.arrayBuffer()) : null;
          }).catch(() => {});
          await env.FILES.put(`${jobId}/out/concepts.json`,
            JSON.stringify({ concepts: result.report.concepts ?? [] })).catch(() => {});
        }
        await finish(env, job, "completed", result.report.credits ?? result.report.images, { report: JSON.stringify(result.report) });
      }
      else await finish(env, job, "failed", 0, { error: String(result.error ?? "Processing failed.").slice(0, 500) });
      ctx.waitUntil(purge(env, `${jobId}/in/`));
      return Response.json({ ok: true });
    }
  }

  const me = await user(request, env);
  if (path === "/v1/me" && method === "GET") return Response.json({ email: me.email });
  if (path === "/v1/auth/logout" && method === "POST") {
    await env.DB.prepare("DELETE FROM tokens WHERE hash = ?").bind(await sha(bearer(request))).run();
    return Response.json({ ok: true });
  }
  if (path === "/v1/credits" && method === "GET") {
    const history = await env.DB.prepare("SELECT kind, amount, units, ref, at FROM ledger WHERE user_id = ? ORDER BY id DESC LIMIT 20").bind(me.id).all();
    return Response.json({ balance: await balance(env, me.id), unit: "image", history: history.results });
  }
  if (path === "/v1/estimates" && method === "POST") {
    const { units, config } = plan(await body(request));
    const available = await balance(env, me.id);
    return Response.json({ max_credits: units, balance: available, affordable: available >= units, config });
  }

  if (path === "/v1/jobs" && method === "POST") {
    const input = await body<Parameters<typeof plan>[0] & { max_credits?: number }>(request);
    const key = request.headers.get("idempotency-key");
    if (!key || key.length > 100) throw new Fail(400, "missing_key", "Send an Idempotency-Key header.");
    const resumeSequence = request.headers.get("x-spyglass-resume-sequence") === "1";
    const existing = await attemptJob(env, me.id, key, resumeSequence);
    if (existing) return Response.json(view(await reconcile(env, existing)));
    const { files, config, units } = plan(input);
    if (!Number.isInteger(input.max_credits) || units > input.max_credits!) throw new Fail(402, "over_max_cost", `This job can use ${units} credits, above the authorized maximum.`);
    const jobId = id("job");
    const at = now();
    const seq = (resumeSequence ? sequence(key) : null) ?? { base: "", attempt: 999 };
    // Caps read the durable ledger, not jobs: retention purges terminal job
    // rows after ~24h, long before the 30-day window closes. A reservation
    // counts its captured units once settled, its reserved units until then.
    const spentSince = "(SELECT COALESCE(SUM(COALESCE((SELECT c.units FROM ledger c WHERE c.ref = r.ref AND c.kind = 'capture'), r.units)), 0) FROM ledger r WHERE r.kind = 'reservation' AND r.at > ?)";
    // One statement decides: balance, global caps, concurrency and the
    // attempt sequence cannot be raced past.
    const reserve = env.DB.prepare(
      `INSERT INTO ledger (user_id, kind, amount, units, ref, at) SELECT ?1, 'reservation', -?2, ?2, ?3, ?4
       WHERE (SELECT COALESCE(SUM(amount), 0) FROM ledger WHERE user_id = ?1) >= ?2
       AND ${spentSince.replace("?", "?5")} + ?2 <= ?6 AND ${spentSince.replace("?", "?7")} + ?2 <= ?8
       AND (SELECT COUNT(*) FROM ledger r WHERE r.user_id = ?1 AND r.kind = 'reservation' AND NOT EXISTS (SELECT 1 FROM ledger c WHERE c.ref = r.ref AND c.kind = 'capture')) < ?9
       AND NOT ${laterAttempt("?1", "?10", "?11")}`)
      .bind(me.id, units, jobId, at, at - 86400, Number(env.DAILY_UNIT_CAP), at - 30 * 86400, Number(env.MONTHLY_UNIT_CAP), LIMITS.activeJobs, seq.base, seq.attempt);
    // Both or neither: a batch is one transaction. A repeated key fails the insert and rolls the reservation back.
    const insert = env.DB.prepare(
      `INSERT INTO jobs (id, user_id, request_key, state, config, files, reserved, created_at, updated_at) SELECT ?1, ?2, ?3, 'uploading', ?4, ?5, ?6, ?7, ?7 WHERE EXISTS (SELECT 1 FROM ledger WHERE ref = ?1 AND kind = 'reservation') AND NOT ${laterAttempt("?2", "?8", "?9")}`)
      .bind(jobId, me.id, key, JSON.stringify(config), JSON.stringify(files), units, at, seq.base, seq.attempt);
    let reserved: D1Result;
    try {
      [reserved] = await env.DB.batch([reserve, insert]);
    } catch (error) {
      const winner = await attemptJob(env, me.id, key, resumeSequence);
      if (!winner) throw error;
      return Response.json(view(winner));
    }
    if (!reserved.meta.changes) {
      // A later attempt appeared between the check above and the reservation:
      // resume it instead of charging again.
      const later = await attemptJob(env, me.id, key, resumeSequence);
      if (later) return Response.json(view(await reconcile(env, later)));
      if ((await balance(env, me.id)) < units) throw new Fail(402, "insufficient_credits", `Needs ${units} credits.`);
      throw new Fail(429, "limit_reached", "Too many active jobs, or the service budget is used up for now.");
    }
    return Response.json(view((await ownJob(env, me.id, jobId))), { status: 201 });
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
      return Response.json({ job: row ? view(await reconcile(env, row)) : null });
    }
    const activeOnly = url.searchParams.get("active") === "1";
    const rows = await env.DB.prepare(activeOnly
      ? "SELECT * FROM jobs WHERE user_id = ? AND purged_at IS NULL AND state IN ('uploading', 'queued', 'processing') ORDER BY created_at DESC LIMIT 100"
      : "SELECT * FROM jobs WHERE user_id = ? AND purged_at IS NULL ORDER BY created_at DESC LIMIT 20").bind(me.id).all<Job>();
    const jobs = await Promise.all(rows.results.map(async (j) => view(await reconcile(env, j))));
    return Response.json({ jobs: activeOnly ? jobs.filter((j) => ["uploading", "queued", "processing"].includes(j.state)) : jobs });
  }

  if ((match = path.match(/^\/v1\/jobs\/(job_\w+)(?:\/(files|start|cancel|result)(?:\/(.+))?)?$/))) {
    const [, jobId, action, rest] = match;
    const job = await ownJob(env, me.id, jobId);
    const name = rest ? decodeURIComponent(rest) : "";
    // A tombstone is only an idempotency record: the job itself is gone.
    // Result checks still answer 410 so a client holding a completed
    // attempt knows its files expired and may start a new attempt.
    if (job.purged_at) {
      if (action === "result" && method === "GET") throw new Fail(410, "expired", "Results are deleted 24 hours after completion.");
      throw new Fail(404, "not_found", "No such job.");
    }
    if (!action && method === "GET") return Response.json(view(job));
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
      if (job.state !== "uploading") return Response.json(view(job));
      const files = JSON.parse(job.files) as FileSpec[];
      for (const f of files) if ((await env.FILES.head(`${jobId}/in/${f.name}`))?.size !== f.size) throw new Fail(409, "missing_upload", `Not uploaded: ${f.name}`);
      const secret = id("run");
      const claimed = await env.DB.prepare("UPDATE jobs SET state = 'queued', callback_hash = ?, updated_at = ? WHERE id = ? AND state = 'uploading'").bind(await sha(secret), now(), jobId).run();
      if (claimed.meta.changes) {
        const config = JSON.parse(job.config) as Config;
        const target = config.kind === "discover" ? env.DISCOVER_URL : env.RUNNER_URL;
        const response = !target ? null : await fetch(target, {
          method: "POST", headers: { authorization: `Bearer ${env.RUNNER_SECRET}`, "content-type": "application/json" },
          body: JSON.stringify({ id: jobId, api: url.origin, secret, files: files.map((f) => f.name), config: JSON.parse(job.config) }),
        }).catch(() => null);
        if (!response?.ok) await finish(env, job, "failed", 0, { error: "Could not reach the processing service. Nothing was charged." });
      }
      return Response.json(view(await ownJob(env, me.id, jobId)));
    }
    if (action === "cancel" && method === "POST") {
      // Free while uploading. Once queued the GPU has been called, so the reservation is charged.
      const charged = job.state === "uploading" ? 0 : job.reserved;
      if (!(await finish(env, job, "cancelled", charged))) throw new Fail(409, "not_cancellable", `Job is ${job.state}.`);
      ctx.waitUntil(purge(env, `${jobId}/`));
      return Response.json(view(await ownJob(env, me.id, jobId)));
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
      await purge(env, `${jobId}/`);
      return Response.json({ ok: true });
    }
  }
  throw new Fail(404, "not_found", "Unknown endpoint.");
}

export default {
  async fetch(request, env, ctx) {
    try {
      return await route(request, env, ctx);
    } catch (error) {
      if (error instanceof URIError) error = new Fail(400, "bad_path", "Malformed URL.");
      if (error instanceof Fail) return Response.json({ error: { code: error.code, message: error.message } }, { status: error.status });
      console.error(error instanceof Error ? error.stack : error);
      return Response.json({ error: { code: "internal", message: "Internal error." } }, { status: 500 });
    }
  },
  async scheduled(_event, env) {
    const stuck = await env.DB.prepare("SELECT * FROM jobs WHERE state IN ('uploading','queued','processing') AND updated_at < ?").bind(now() - STUCK).all<Job>();
    for (const job of stuck.results) await reconcile(env, job);
    const stranded = await env.DB.prepare("SELECT DISTINCT m.job_id AS id FROM multipart_uploads m JOIN jobs j ON j.id = m.job_id WHERE j.state IN ('completed','failed','cancelled') OR (j.state IN ('uploading','processing') AND j.updated_at < ?) OR (j.state = 'queued' AND j.updated_at < ?) LIMIT 100")
      .bind(now() - STUCK, now() - QUEUE_LIMIT).all<{ id: string }>();
    // Retry aborts without deleting a completed job's retained results just because one abort failed.
    for (const job of stranded.results) await abortMultipartUploads(env, `${job.id}/`);
    // Process a bounded batch every tick. Do not put an upper age bound here: after
    // a prolonged cron outage, jobs older than the R2 lifecycle backstop still need
    // their D1 metadata removed. Keep ledger rows as the durable billing audit.
    // The job row itself is scrubbed into an idempotency tombstone, not deleted:
    // while a later attempt in its sequence may still hold paid results, the
    // original key must keep answering with its terminal state (see attemptJob).
    const old = await env.DB.prepare("SELECT id FROM jobs WHERE state IN ('completed','failed','cancelled') AND purged_at IS NULL AND updated_at < ? ORDER BY updated_at LIMIT 100")
      .bind(now() - RETENTION).all<{ id: string }>();
    for (const job of old.results) {
      await purge(env, `${job.id}/`);
      await env.DB.prepare("UPDATE jobs SET config = '{}', files = '[]', report = NULL, callback_hash = NULL, purged_at = ? WHERE id = ? AND state IN ('completed','failed','cancelled') AND purged_at IS NULL AND updated_at < ?")
        .bind(now(), job.id, now() - RETENTION).run();
    }
    // A tombstone is deleted once it has outlived another retention window
    // and no later attempt in its sequence remains; a chain of tombstones
    // unwinds one tick at a time from the highest attempt down. The grace
    // window keeps the key answering while a retry sequence is still moving.
    await env.DB.prepare(
      `DELETE FROM jobs WHERE purged_at IS NOT NULL AND purged_at < ?
       AND NOT (
         length(request_key) BETWEEN 64 AND 67
         AND substr(request_key, 1, 64) NOT GLOB '*[^0-9a-f]*'
         AND (length(request_key) = 64 OR (substr(request_key, 65, 1) = '-' AND substr(request_key, 66) NOT GLOB '*[^0-9]*'))
         AND EXISTS (SELECT 1 FROM jobs s WHERE s.user_id = jobs.user_id AND substr(s.request_key, 1, 65) = substr(jobs.request_key, 1, 64) || '-'
           AND length(substr(s.request_key, 66)) BETWEEN 1 AND 2
           AND substr(s.request_key, 66) NOT GLOB '*[^0-9]*'
           AND CAST(substr(s.request_key, 66) AS INTEGER) > CAST(CASE WHEN length(jobs.request_key) = 64 THEN '0' ELSE substr(jobs.request_key, 66) END AS INTEGER)))`)
      .bind(now() - RETENTION).run();
    await env.DB.prepare("DELETE FROM devices WHERE expires_at < ?").bind(now()).run();
    const minute = Math.floor(now() / 60);
    await env.DB.prepare("DELETE FROM hits WHERE (CAST(substr(key, 1, instr(key, ':') - 1) AS INTEGER) > 0 AND CAST(substr(key, 1, instr(key, ':') - 1) AS INTEGER) < ?) OR (CAST(substr(key, 1, instr(key, ':') - 1) AS INTEGER) = 0 AND rowid < (SELECT MAX(rowid) - 10000 FROM hits))")
      .bind(minute).run();
  },
} satisfies ExportedHandler<Env>;
