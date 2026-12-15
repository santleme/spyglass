#!/usr/bin/env node
/** stdout carries results only; progress goes to stderr. JSON is automatic when stdout is not a TTY
 *  (agents and scripts never get human text); --no-json forces text. In JSON mode progress is JSON
 *  Lines on stderr and errors are one JSON object on stdout with code, hint and next command.
 *  Exit: 0 ok, 1 failed, 2 usage, 3 auth, 4 cost, 5 not finished. */
import { createHash, randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { createReadStream, createWriteStream, readFileSync, rmSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { Command, InvalidArgumentError, Option } from "commander";
import { banner, startScreen } from "./banner/index.js";
import { CliError as BaseCliError } from "./errors.js";
import { describe, DESCRIPTION, JOIN } from "./help.js";
import { fetchPublic } from "./remote.js";

const CONFIG = join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "spyglass", "config.json");
const PACKAGE_VERSION = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;
const MEDIA = /\.(jpe?g|png|webp|bmp|mp4|mov|mkv|webm|avi)$/i;
const program = new Command();

const HINTS: Record<string, { hint: string; next?: string }> = {
  not_authenticated: { hint: "No valid token for this API.", next: "spyglass join <invite link>" },
  bad_invite: { hint: "The invite link is invalid, expired or already used; ask for a new one." },
  insufficient_balance: { hint: "Balance is below the job maximum. Lower --frames or ask for more balance.", next: "spyglass balance" },
  over_max_cost: { hint: "The job would exceed --max-cost. Re-estimate, then raise the cap only with the user's approval.", next: "spyglass estimate <input> --objects <list>" },
  upgrade_required: { hint: "This CLI speaks the old credit unit. Upgrade: npm install -g @spyglass-ai/cli@latest." },
  limit_reached: { hint: "A daily/monthly or concurrency limit is full; nothing was charged.", next: "spyglass limits" },
  rate_limited: { hint: "Too many requests; wait and retry. Nothing was charged." },
  still_running: { hint: "The job is still running; do not start a duplicate.", next: "spyglass download <job>" },
  expired: { hint: "Results are deleted about 24 hours after a job ends; re-running costs again." },
  not_ready: { hint: "The job has not finished yet.", next: "spyglass status <job>" },
  output_not_empty: { hint: "Pick an empty or new --output directory; existing files are never overwritten." },
  bad_input: { hint: "Supported: jpg/png/webp/bmp images, mp4/mov/mkv/webm/avi videos, a folder of them, or a direct file link." },
  unsafe_url: { hint: "Use a direct media link on a public host; links to local/private hosts and insecure redirects are blocked." },
  network: { hint: "Check connectivity and the API address.", next: "spyglass doctor" },
  no_api: { hint: "Pass --api <url>, set SPYGLASS_API, or log in with an invite link.", next: "spyglass join <invite link>" },
};
class CliError extends BaseCliError {
  constructor(message: string, exit = 1, code = "error", job?: string) {
    super(message, exit, code, job);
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
  const url = new URL(api);
  if (url.protocol !== "https:" && !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) throw new CliError("The API must use https.", 2, "insecure_api");
  return url.origin;
};
const jsonMode = () => program.opts().json ?? !process.stdout.isTTY;
const note = (message: string) => process.stderr.write(message + "\n");
/** Progress: human text on a TTY, one JSON object per line on stderr otherwise. */
const progress = (event: string, data: Record<string, unknown>, text: string) =>
  note(jsonMode() ? JSON.stringify({ event, ...data }) : text);
const print = (value: unknown, text: string): void => {
  process.stdout.write((jsonMode() ? JSON.stringify(value) : text) + "\n");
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

async function request(path: string, init: RequestInit & { duplex?: "half" } = {}, anonymous = false) {
  const stored = await saved();
  if (!anonymous && !stored.token && !process.env.SPYGLASS_TOKEN) throw new CliError("Not logged in. Run `spyglass join <invite link>`.", 3, "not_authenticated");
  const api = await apiUrl();
  // A saved token is only ever sent to the API that issued it.
  const token = process.env.SPYGLASS_TOKEN ?? (stored.api === api ? stored.token : undefined);
  if (!anonymous && !token) throw new CliError("Not logged in. Run `spyglass login`.", 3, "not_authenticated");
  let response = await fetch(api + path, { ...init, headers: { ...(token && !anonymous ? { authorization: `Bearer ${token}` } : {}), ...init.headers } })
    .catch((error) => { throw networkError(api, error); });
  for (let attempt = 0; response.status === 429 && (init.method ?? "GET") === "GET" && attempt < 3; attempt++) {
    progress("rate_limited", { wait_seconds: 30 }, "rate limited, waiting");
    await new Promise((r) => setTimeout(r, 30_000));
    response = await fetch(api + path, { ...init, headers: { authorization: `Bearer ${token}` } })
      .catch((error) => { throw networkError(api, error); });
  }
  if (!response.ok) {
    const problem = (await response.json().catch(() => ({}))) as { error?: { code: string; message: string } };
    const code = problem.error?.code ?? `http_${response.status}`;
    const exit = response.status === 401 ? 3 : response.status === 402 ? 4 : response.status === 400 ? 2 : 1;
    throw new CliError(problem.error?.message ?? `Request failed (${response.status}).`, exit, code);
  }
  return response;
}
const json = async <T>(path: string, data?: unknown, headers: Record<string, string> = {}, anonymous = false) =>
  (await request(path, data === undefined ? { headers } : { method: "POST", body: JSON.stringify(data), headers: { "content-type": "application/json", ...headers } }, anonymous)).json() as Promise<T>;

type Concept = { name: string; categories: Record<string, number>; frames_seen: number; example_phrases: string[]; verified: boolean | null };
type Job = { id: string; state: string; reserved_micro: number; used_micro: number | null;
  reserved_usd: number; used_usd: number | null; error: string | null;
  config?: { objects?: string[]; frames?: number } & Record<string, unknown>;
  report: { images: number; objects: number; failures: unknown[]; kind?: string; sampled_frames?: number; caption_failed?: number; near_duplicates_removed?: number; preview?: string | null; concepts?: Concept[] } | null };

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
  const info = await stat(input).catch(() => { throw new CliError(`No such file or directory: ${input}`, 2, "bad_input"); });
  const paths = info.isDirectory()
    ? (await readdir(input, { withFileTypes: true })).filter((e) => e.isFile() && !e.name.startsWith(".") && MEDIA.test(e.name)).map((e) => join(input, e.name)).sort()
    : [input];
  if (!paths.length || !paths.every((p) => MEDIA.test(p))) throw new CliError("No supported images or videos (subdirectories are not read).", 2, "bad_input");
  return Promise.all(paths.map(async (path) => ({ path, name: basename(path), size: (await stat(path)).size, mtime: (await stat(path)).mtimeMs, source: resolve(path) })));
}

async function upload(jobId: string, file: { path: string; name: string; size: number }) {
  const target = `/v1/jobs/${jobId}/files/${encodeURIComponent(file.name)}`;
  const send = async (path: string, start: number, end: number) => (await request(path, {
    method: "PUT", duplex: "half", headers: { "content-length": String(end - start + 1) },
    body: Readable.toWeb(createReadStream(file.path, { start, end })) as ReadableStream,
  })).json() as Promise<{ part: number; etag: string }>;
  const size = 50 * 1024 ** 2; // must match the API's part size
  if (file.size <= size) return void (await send(target, 0, file.size - 1));
  const { upload_id, parts } = await json<{ upload_id: string; parts: number }>(target, {});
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
/** Never rounded: a printed ceiling must still cover the job when passed to --max-cost. */
const dollars = (micro: number | null | undefined) =>
  micro === null || micro === undefined ? "$0.00"
    : `$${(micro / 1_000_000).toFixed(6).replace(/(\.\d{2,}?)0+$/, "$1")}`;
type Options = { objects: string; format: string; frames: number; dedup?: number; interval?: number; maxCost?: number; output: string; wait: boolean; discoverFrames: number };
const fileSpecs = (files: Awaited<ReturnType<typeof collect>>) => files.map(({ name, size }) => ({ name, size }));
const settings = (files: Awaited<ReturnType<typeof collect>>, o: Options) => ({
  files: fileSpecs(files), objects: o.objects.split(",").map((s) => s.trim()).filter(Boolean),
  format: o.format, frames: o.frames, dedup: o.dedup ?? null, interval: o.interval ?? null,
});
const discoverSettings = (files: Awaited<ReturnType<typeof collect>>, frames: number, included = false) =>
  ({ kind: "discover", files: fileSpecs(files), frames, included });

async function download(jobId: string, output: string) {
  const root = resolve(output);
  const existing = await readdir(root).catch(() => []);
  if (existing.length) throw new CliError(`Output directory is not empty: ${root}`, 2, "output_not_empty", jobId);
  const { files } = await json<{ files: string[] }>(`/v1/jobs/${jobId}/result`);
  // Use a unique sibling directory: never remove a pre-existing `<output>.partial` belonging to the user.
  const parent = dirname(root);
  await mkdir(parent, { recursive: true });
  const staging = await mkdtemp(join(parent, `.${basename(root)}.partial-`));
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
    await rmdir(root).catch(() => {}); // only succeeds on an empty destination, checked above
    // Keep the tree private while downloading, then publish the root with normal mkdir/umask permissions.
    await chmod(staging, 0o777 & ~process.umask());
    await rename(staging, root);
    return root;
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
}

async function follow(jobId: string, minutes = 90) {
  let last = "";
  for (const end = Date.now() + minutes * 60_000; Date.now() < end; await new Promise((r) => setTimeout(r, 2000))) {
    const job = await json<Job>(`/v1/jobs/${jobId}`);
    if (job.state !== last) progress("job_state", { job: jobId, state: (last = job.state) }, `${jobId}: ${last}`);
    if (job.state === "completed") return job;
    if (job.state === "failed" || job.state === "cancelled") throw new CliError(job.error ?? `Job ${job.state}.`, 1, `job_${job.state}`, jobId);
  }
  throw new CliError(`Still running. Check later: spyglass status ${jobId}`, 5, "still_running", jobId);
}

program.name("spyglass").description(DESCRIPTION)
  .version(PACKAGE_VERSION).option("--api <url>", "advanced: API address (or SPYGLASS_API)").option("--json", "machine-readable output (for scripts and agents)").option("--no-json", "human-readable output even when piped").exitOverride();

program.addHelpText("before", banner);

program.command("login").action(async () => {
  const api = await apiUrl().catch((error) => {
    if (error.code !== "no_api") throw error;
    throw new CliError(`No API address. New here? Start with: ${JOIN}`, 2, "no_api");
  });
  const device = await json<{ device_code: string; user_code: string; verification_url: string; interval: number; expires_in: number }>("/v1/auth/device", {}, {}, true);
  progress("login", { verification_url: device.verification_url, user_code: device.user_code }, `Open ${device.verification_url}\nCode: ${device.user_code}`);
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
  const reply = await json<{ token: string; email: string }>("/v1/auth/invite", { invite: url.hash.slice(1) }, {}, true);
  await save(api, reply.token);
  print({ ok: true, email: reply.email }, `Logged in as ${reply.email}. Try: spyglass balance`);
});

program.command("logout").action(async () => {
  await request("/v1/auth/logout", { method: "POST" });
  await rm(CONFIG, { force: true });
  print({ ok: true }, "Logged out.");
});
program.command("whoami").action(async () => {
  const me = await json<{ email: string }>("/v1/me");
  print(me, me.email);
});
program.command("balance").action(async () => {
  const data = await json<{ balance_micro: number; balance_usd: number; history: unknown[] }>("/v1/balance");
  print(data, `${dollars(data.balance_micro)} balance (video $0.10/min at 1 FPS, images $2 per 1,000)`);
});

const INPUT = "image, video, folder (up to 200 files) or direct link to a file; 2 GB at most";
const annotation = (command: Command) => command
  .argument("<input>", INPUT)
  .requiredOption("--objects <list>", 'objects to find, comma separated (at most 10), or "auto" to discover them')
  .addOption(new Option("--format <format>", "coco: one JSON file with boxes and masks; yolo: a text file of boxes per image; yolo-seg: a text file of mask outlines per image").default("coco", "coco"))
  .addOption(new Option("--frames <n>", "most frames to produce from videos; you pay per processed frame ($0.10/min at 1 FPS)").argParser(integer).default(100, "100, max: 2,000"))
  .option("--discover-frames <n>", "Only with --objects auto. Discovery is included, up to 20 sampled frames.", integer, 20)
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
  progress("job_reserved", { job: job.id, max_cost_micro: job.reserved_micro, max_cost_usd: job.reserved_usd }, `job ${job.id}: up to ${dollars(job.reserved_micro)} reserved`);
  if (job.state === "uploading") {
    for (const [i, file] of files.entries()) {
      await upload(job.id, file);
      progress("uploaded", { files: i + 1, total: files.length }, `uploaded ${i + 1}/${files.length}`);
    }
    job = await json<Job>(`/v1/jobs/${job.id}/start`, {});
  }
  if (job.state === "failed") throw new CliError(job.error ?? "Job failed.", 1, "job_failed", job.id);
  return job;
}
const jobKey = (parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
type Estimate = { max_cost_micro: number; max_cost_usd: number; balance_micro: number; balance_usd: number;
  affordable: boolean; breakdown: { video_frames: number; images: number; sampled_frames: number; discovery_micro: number } };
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
  const files = await collect(input);
  if (o.objects.trim() === "auto") {
    const [discover, annotate] = await Promise.all([
      estimate(discoverSettings(files, o.discoverFrames, true)),
      estimate({ ...settings(files, o), objects: ["object"] }), // price does not depend on the names
    ]);
    const total = discover.max_cost_micro + annotate.max_cost_micro;
    return print(
      { discover_max_cost_micro: discover.max_cost_micro, annotate_max_cost_micro: annotate.max_cost_micro,
        max_cost_micro: total, max_cost_usd: total / 1_000_000,
        net_max_cost_micro: annotate.max_cost_micro, net_max_cost_usd: annotate.max_cost_micro / 1_000_000,
        balance_micro: discover.balance_micro, balance_usd: discover.balance_usd,
        affordable: discover.balance_micro >= total, breakdown: annotate.breakdown },
      `Annotation up to ${dollars(annotate.max_cost_micro)} plus a ${dollars(discover.max_cost_micro)} discovery hold, refunded when annotation completes: ${dollars(total)} authorized at most, ${dollars(annotate.max_cost_micro)} net. Balance: ${dollars(discover.balance_micro)}. You pay only for processed frames.`);
  }
  const data = await estimate(settings(files, o));
  const parts = [data.breakdown.video_frames ? `${data.breakdown.video_frames} video frames` : "",
    data.breakdown.images ? `${data.breakdown.images} images` : ""].filter(Boolean).join(" + ");
  print(data, `Up to ${dollars(data.max_cost_micro)}${parts ? ` (${parts})` : ""}. Balance: ${dollars(data.balance_micro)}. You pay only for processed frames.`);
});

program.command("discover")
  .argument("<input>", INPUT)
  .option("--frames <n>", "frames to look at, 1 to 20; standalone discovery is a flat $0.25", integer, 20)
  .requiredOption("--max-cost <usd>", "your dollar cap, required; you are never charged above it", money)
  .option("--no-wait", "submit the job and return at once: the job ID in human mode, the full job object in JSON mode")
  .action(async (input, o: { frames: number; maxCost: number; wait: boolean }) => {
    const files = await collect(input);
    const config = discoverSettings(files, o.frames);
    const key = jobKey([config, files.map((f) => [f.source, f.mtime]), o.maxCost]);
    const job = await submit(config, files, key, o.maxCost);
    if (!o.wait) return print(job, job.id);
    const done = await follow(job.id);
    const concepts = done.report?.concepts ?? [];
    const summary = { ...done, concepts, cost_used_micro: done.used_micro, cost_used_usd: done.used_usd };
    print(summary, concepts.length
      ? concepts.map((c) => `${c.name}  (${Object.keys(c.categories).map((group) => `${group}, `).join("")}seen in ${c.frames_seen} frame(s)${c.verified ? ", verified" : ""})`).join("\n") +
        `\nUsed ${dollars(done.used_micro)}.`
      : `No objects discovered. Used ${dollars(done.used_micro)}.`);
  });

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
    cost_used_micro: done.used_micro, cost_used_usd: done.used_usd,
    balance_micro: balance?.balance_micro ?? null, balance_usd: balance?.balance_usd ?? null,
    elapsed_seconds: elapsed, ...extra };
  const duration = elapsed >= 60 ? `${Math.floor(elapsed / 60)}m ${elapsed % 60}s` : `${elapsed}s`;
  const human = [
    "Dataset ready",
    `Frames: ${delivered} delivered of ${requested} requested${removed ? ` (${removed} similar removed)` : ""}`,
    `Format: ${o.format}  Objects: ${done.report!.objects}  Time: ${duration}`,
    `Cost: ${dollars(done.used_micro)}${balance ? `  Balance: ${dollars(balance.balance_micro)}` : ""}`,
    ...(summary.preview ? [`Preview: ${summary.preview}`] : []),
    `Report: ${output}/report.json`,
    "Annotations are model-generated, not human reviewed.",
  ].join("\n");
  return { summary, human };
}

annotation(program.command("annotate"))
  .requiredOption("--max-cost <usd>", "your dollar cap, required, discovery included; you are never charged above it", money)
  .option("--output <dir>", "where to put the dataset", "./dataset")
  .option("--no-wait", "submit the job and return at once: the job ID in human mode, the full job object in JSON mode (with --objects auto, discovery runs first and the object also has discovered_objects)")
  .action(async (input, o: Options) => {
    const started = Date.now();
    if ((await readdir(o.output).catch(() => [])).length) throw new CliError(`Output directory is not empty: ${o.output}`, 2, "output_not_empty");
    const files = await collect(input);
    let objects = o.objects;
    let budget = o.maxCost!;
    let discovered: Concept[] | undefined;
    let discoveryJobId: string | undefined;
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
      const job = await submit(existing.config ?? settings(files, o), files, autoKey!, existing.reserved_micro);
      if (!o.wait) return print({ ...job, discovered_objects: job.config?.objects ?? existing.config?.objects ?? [] }, job.id);
      const done = await follow(job.id);
      const output = await download(done.id, o.output);
      const partial = done.report!.failures.length;
      const { summary, human } = await datasetSummary(done, output, o, started,
        { discovered_objects: done.config?.objects ?? [] });
      print(summary, human + (partial ? `
${partial} inputs failed; see report.json.` : ""));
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
          `Annotation (up to ${dollars(annotateEst.max_cost_micro)}) plus the ${dollars(discoverEst.max_cost_micro)} discovery hold exceeds --max-cost ${dollars(budget)}. Nothing was charged.`,
          4, "over_max_cost");
      const config = discoverSettings(files, o.discoverFrames, true);
      const key = jobKey([config, files.map((f) => [f.source, f.mtime]), "auto", budget]);
      // The balance must cover the discovery hold plus the annotation leg
      // upfront, or the user gets concepts and no dataset.
      if (!(await resumableJob(key))
          && discoverEst.balance_micro < discoverEst.max_cost_micro + annotateEst.max_cost_micro)
        throw new CliError(
          `Annotation plus the discovery hold needs up to ${dollars(discoverEst.max_cost_micro + annotateEst.max_cost_micro)} but the balance is ${dollars(discoverEst.balance_micro)}. Nothing was charged.`,
          4, "insufficient_balance");
      const discoverJob = await submit(config, files, key, discoverEst.max_cost_micro);
      const done = await follow(discoverJob.id);
      discovered = (done.report?.concepts ?? [])
        .filter((c) => c.verified !== false)
        .sort((a, b) => b.frames_seen - a.frames_seen)
        .slice(0, 10);
      if (!discovered.length)
        throw new CliError(`Discovery found no ${jsonMode() ? "concepts" : "objects"} to annotate. The ${dollars(done.used_micro)} discovery fee stands; no annotation was charged.`, 1, "no_concepts", done.id);
      objects = discovered.map((c) => c.name).join(",");
      discoveryJobId = done.id;
      budget -= done.used_micro ?? discoverEst.max_cost_micro;
      progress("discovered", { job: done.id, objects: discovered.map((c) => c.name), cost_used_micro: done.used_micro },
        `discovered: ${objects} (discovery hold refunded when annotation completes)`);
      if (annotateEst.max_cost_micro > budget)
        throw new CliError(
          `Annotation can cost ${dollars(annotateEst.max_cost_micro)} but only ${dollars(budget)} remains of --max-cost ${dollars(o.maxCost!)}. Stopping before annotation.`,
          4, "over_max_cost", done.id);
    }
    const annotate = settings(files, { ...o, objects });
    const config = { ...annotate, ...(discoveryJobId ? { included_discovery_job: discoveryJobId } : {}) };
    // The same command on the same files resumes the same job; it is never billed twice. --output marks a new run.
    // Auto runs key on files+options only (autoKey, looked up before any
    // discovery); explicit objects key on the full config minus the link.
    const key = autoKey ?? jobKey([annotate, files.map((f) => [f.source, f.mtime]), resolve(o.output), o.maxCost]);
    const job = await submit(config, files, key, budget);
    if (!o.wait) return print(discovered ? { ...job, discovered_objects: discovered.map((c) => c.name) } : job, job.id);
    const done = await follow(job.id);
    const output = await download(done.id, o.output);
    const partial = done.report!.failures.length;
    const { summary, human } = await datasetSummary(done, output, o, started,
      discovered ? { discovered_objects: discovered.map((c) => c.name) } : {});
    print(summary, human + (partial ? `
${partial} inputs failed; see report.json.` : ""));
    if (partial) process.exitCode = 1;
  });

program.command("limits").action(async () => {
  const [me, balance, jobs] = await Promise.all([
    json<{ email: string }>("/v1/me"),
    json<{ balance_micro: number; balance_usd: number; unit: string }>("/v1/balance"),
    json<{ jobs: Job[] }>("/v1/jobs?active=1"),
  ]);
  const active = jobs.jobs.filter((j) => ["uploading", "queued", "processing"].includes(j.state));
  const data = { email: me.email, balance_micro: balance.balance_micro, balance_usd: balance.balance_usd, unit: balance.unit, active_jobs: active.length, active_job_ids: active.map((j) => j.id) };
  print(data, `${me.email}: ${dollars(balance.balance_micro)} balance, ${active.length} active job(s)${active.length ? " (" + data.active_job_ids.join(", ") + ")" : ""}.`);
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
    process.exitCode = error instanceof CliError && ["no_api", "insecure_api"].includes(error.code) ? error.exit : 1;
    return;
  }
  try {
    const me = await json<{ email: string }>("/v1/me");
    checks.authenticated = true; checks.email = me.email;
  } catch (error) {
    checks.problem = error instanceof Error ? error.message : String(error);
    print(checks, `spyglass ${checks.version}: ${checks.api} reachable, but ${checks.problem}${checks.hint ? " " + checks.hint : ""}`);
    process.exitCode = error instanceof CliError ? error.exit : 1;
    return;
  }
  print(checks, `spyglass ${checks.version} on node ${process.version}: ${checks.api} reachable, logged in as ${checks.email}.${checks.hint ? " " + checks.hint : ""}`);
});
program.command("jobs").action(async () => {
  const data = await json<{ jobs: Job[] }>("/v1/jobs");
  print(data, data.jobs.map((j) => `${j.id}  ${j.state}  ${dollars(j.used_micro ?? j.reserved_micro)}`).join("\n") || "No jobs.");
});
program.command("status").argument("<job>", "job id, listed by spyglass jobs").action(async (id) => {
  const job = await json<Job>(`/v1/jobs/${encodeURIComponent(id)}`);
  print(job, `${job.id}  ${job.state}${job.error ? "  " + job.error : ""}`);
});
program.command("download").argument("<job>", "job id, listed by spyglass jobs").option("--output <dir>", "folder for the dataset; must be empty or new", "./dataset").action(async (id, o) => {
  await follow(encodeURIComponent(id));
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
  command.configureOutput({ outputError: (str, write) => { if (!wantsJson()) write(str); } });
}
// A bare `spyglass` welcomes a person with a short start screen; everyone else still gets the usage error.
const greeting = process.argv.length === 2 ? startScreen() : "";
if (greeting) {
  process.stdout.write(greeting);
} else program.parseAsync().catch((error) => {
  if (error.code?.startsWith?.("commander.")) {
    if (error.exitCode === 0) process.exit(0);
    if (wantsJson()) {
      const message = String(error.message).replace(/^error:\s*/, "").trim();
      process.stdout.write(JSON.stringify({ error: { code: "usage", message, hint: "Run spyglass --help for usage." } }) + "\n");
    }
    process.exit(2);
  }
  const exit = error instanceof BaseCliError ? error.exit : 1;
  const hint = error instanceof BaseCliError ? error.hint ?? HINTS[error.code]?.hint : undefined;
  const next = error instanceof BaseCliError ? error.next : undefined;
  const detail = { error: { code: error.code ?? "error", message: error.message, hint, next }, job: error.job };
  if (jsonMode()) process.stdout.write(JSON.stringify(detail) + "\n");
  else note(`error: ${error.message}${hint ? "\n" + hint : ""}${next ? "\nNext: " + next : ""}`);
  process.exit(exit);
});
