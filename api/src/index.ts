/** Spyglass API v1: auth, credits, jobs, temporary files. The GPU is only reached from here. */

import { verifyConcepts } from "./verify.js";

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
type Job = { id: string; user_id: string; state: string; config: string; files: string; reserved: number; used: number | null; error: string | null; report: string | null; callback_hash: string | null; created_at: number; updated_at: number };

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

function html(content: string, status = 200) {
  return new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Spyglass</title><style>body{font:17px system-ui;max-width:640px;margin:10vh auto;padding:0 24px}input,button{font:inherit;padding:12px;width:100%;box-sizing:border-box;margin-top:8px}button{background:#263fa9;color:#fff;border:0;cursor:pointer}article{border-top:1px solid #ddd;padding:12px 0;overflow-wrap:anywhere}pre{background:#111;color:#fff;padding:16px;white-space:pre-wrap;word-break:break-all;font-size:14px}</style><h1>Spyglass</h1>${content}`,
    { status, headers: { "content-type": "text/html; charset=utf-8", "referrer-policy": "no-referrer", "cache-control": "no-store",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'" } });
}

const JOIN = `<p>You are invited to the private beta. You need <a href="https://nodejs.org">Node.js</a> 20 or newer.</p>
<p><b>Run these in your terminal, one line at a time.</b> The first line removes the old tarball install if you have it; it may report an error if you do not, which is fine. Only run the last line after the install finishes without errors.</p><pre id="cmd"></pre><button id="copy">Copy command</button>
<p>Then try it on your own images or video:</p><pre>spyglass annotate ./video.mp4 --objects "hand,screwdriver" --frames 20 --max-credits 20</pre>
<p>Using an agent? Paste both lines and tell it what you want labeled. This link is yours; do not share it.</p>
<script>const code=location.hash.slice(1),cmd=document.getElementById("cmd"),ok=/^inv_[a-f0-9]{32}$/.test(code);
cmd.textContent=ok?"npm uninstall -g @spyglass/cli\\nnpm install -g ${PACKAGE}\\nspyglass join \\""+location.href+"\\"":"This link is incomplete. Ask for a new one.";
document.getElementById("copy").onclick=()=>navigator.clipboard.writeText(cmd.textContent).then(()=>document.getElementById("copy").textContent="Copied")</script>`;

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
  if (path === "/join" && method === "GET") return html(JOIN);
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
      new Response(`<!doctype html><meta charset="utf-8"><title>Spyglass login</title><style>body{font:18px system-ui;max-width:420px;margin:15vh auto;padding:0 24px}input,button{font:inherit;padding:12px;width:100%;box-sizing:border-box;margin-top:8px}button{background:#263fa9;color:#fff;border:0}</style><h1>Spyglass</h1>${message}`,
        { status, headers: { "content-type": "text/html; charset=utf-8", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'" } });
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
    const existing = await env.DB.prepare("SELECT * FROM jobs WHERE user_id = ? AND request_key = ?").bind(me.id, key).first<Job>();
    if (existing) return Response.json(view(existing));
    const { files, config, units } = plan(input);
    if (!Number.isInteger(input.max_credits) || units > input.max_credits!) throw new Fail(402, "over_max_cost", `This job can use ${units} credits, above the authorized maximum.`);
    const jobId = id("job");
    const at = now();
    const spentSince = "(SELECT COALESCE(SUM(CASE WHEN state IN ('completed','failed','cancelled') THEN used ELSE reserved END), 0) FROM jobs WHERE created_at > ?)";
    // One statement decides: balance, global caps and concurrency cannot be raced past.
    const reserve = env.DB.prepare(
      `INSERT INTO ledger (user_id, kind, amount, units, ref, at) SELECT ?1, 'reservation', -?2, ?2, ?3, ?4
       WHERE (SELECT COALESCE(SUM(amount), 0) FROM ledger WHERE user_id = ?1) >= ?2
       AND ${spentSince.replace("?", "?5")} + ?2 <= ?6 AND ${spentSince.replace("?", "?7")} + ?2 <= ?8
       AND (SELECT COUNT(*) FROM ledger r WHERE r.user_id = ?1 AND r.kind = 'reservation' AND NOT EXISTS (SELECT 1 FROM ledger c WHERE c.ref = r.ref AND c.kind = 'capture')) < ?9`)
      .bind(me.id, units, jobId, at, at - 86400, Number(env.DAILY_UNIT_CAP), at - 30 * 86400, Number(env.MONTHLY_UNIT_CAP), LIMITS.activeJobs);
    // Both or neither: a batch is one transaction. A repeated key fails the insert and rolls the reservation back.
    const insert = env.DB.prepare(
      "INSERT INTO jobs (id, user_id, request_key, state, config, files, reserved, created_at, updated_at) SELECT ?1, ?2, ?3, 'uploading', ?4, ?5, ?6, ?7, ?7 WHERE EXISTS (SELECT 1 FROM ledger WHERE ref = ?1 AND kind = 'reservation')")
      .bind(jobId, me.id, key, JSON.stringify(config), JSON.stringify(files), units, at);
    let reserved: D1Result;
    try {
      [reserved] = await env.DB.batch([reserve, insert]);
    } catch (error) {
      const winner = await env.DB.prepare("SELECT * FROM jobs WHERE user_id = ? AND request_key = ?").bind(me.id, key).first<Job>();
      if (!winner) throw error;
      return Response.json(view(winner));
    }
    if (!reserved.meta.changes) {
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
      const row = await env.DB.prepare("SELECT * FROM jobs WHERE user_id = ? AND request_key = ?")
        .bind(me.id, requestKey).first<Job>();
      return Response.json({ job: row ? view(await reconcile(env, row)) : null });
    }
    const activeOnly = url.searchParams.get("active") === "1";
    const rows = await env.DB.prepare(activeOnly
      ? "SELECT * FROM jobs WHERE user_id = ? AND state IN ('uploading', 'queued', 'processing') ORDER BY created_at DESC LIMIT 100"
      : "SELECT * FROM jobs WHERE user_id = ? ORDER BY created_at DESC LIMIT 20").bind(me.id).all<Job>();
    const jobs = await Promise.all(rows.results.map(async (j) => view(await reconcile(env, j))));
    return Response.json({ jobs: activeOnly ? jobs.filter((j) => ["uploading", "queued", "processing"].includes(j.state)) : jobs });
  }

  if ((match = path.match(/^\/v1\/jobs\/(job_\w+)(?:\/(files|start|cancel|result)(?:\/(.+))?)?$/))) {
    const [, jobId, action, rest] = match;
    const job = await ownJob(env, me.id, jobId);
    const name = rest ? decodeURIComponent(rest) : "";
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
    const old = await env.DB.prepare("SELECT id FROM jobs WHERE state IN ('completed','failed','cancelled') AND updated_at < ? ORDER BY updated_at LIMIT 100")
      .bind(now() - RETENTION).all<{ id: string }>();
    for (const job of old.results) {
      await purge(env, `${job.id}/`);
      await env.DB.prepare("DELETE FROM jobs WHERE id = ? AND state IN ('completed','failed','cancelled') AND updated_at < ?")
        .bind(job.id, now() - RETENTION).run();
    }
    await env.DB.prepare("DELETE FROM devices WHERE expires_at < ?").bind(now()).run();
    const minute = Math.floor(now() / 60);
    await env.DB.prepare("DELETE FROM hits WHERE (CAST(substr(key, 1, instr(key, ':') - 1) AS INTEGER) > 0 AND CAST(substr(key, 1, instr(key, ':') - 1) AS INTEGER) < ?) OR (CAST(substr(key, 1, instr(key, ':') - 1) AS INTEGER) = 0 AND rowid < (SELECT MAX(rowid) - 10000 FROM hits))")
      .bind(minute).run();
  },
} satisfies ExportedHandler<Env>;
