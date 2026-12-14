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
import { Command, InvalidArgumentError } from "commander";
import { CliError as BaseCliError } from "./errors.js";
import { fetchPublic } from "./remote.js";

const CONFIG = join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "spyglass", "config.json");
const PACKAGE_VERSION = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;
const MEDIA = /\.(jpe?g|png|webp|bmp|mp4|mov|mkv|webm|avi)$/i;
const program = new Command();

const HINTS: Record<string, { hint: string; next?: string }> = {
  not_authenticated: { hint: "No valid token for this API.", next: "spyglass join <invite link>" },
  bad_invite: { hint: "The invite link is invalid, expired or already used; ask for a new one." },
  insufficient_credits: { hint: "Balance is below the job maximum. Lower --frames or ask for more credits.", next: "spyglass credits" },
  over_max_cost: { hint: "The job would exceed --max-credits. Re-estimate, then raise the cap only with the user's approval.", next: "spyglass estimate <input> --objects <list>" },
  limit_reached: { hint: "A daily/monthly or concurrency limit is full; nothing was charged.", next: "spyglass limits" },
  rate_limited: { hint: "Too many requests; wait and retry. Nothing was charged." },
  still_running: { hint: "The job is still running; do not start a duplicate.", next: "spyglass download <job>" },
  expired: { hint: "Results are deleted about 24 hours after a job ends; re-running uses credits again." },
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
type Job = { id: string; state: string; reserved: number; used: number | null; error: string | null;
  report: { images: number; objects: number; failures: unknown[]; kind?: string; sampled_frames?: number; concepts?: Concept[] } | null };

const MAX_BYTES = 2 * 1024 ** 3;

/** A direct link to a media file is fetched by this machine, never by Spyglass servers. */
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
type Options = { objects: string; format: string; frames: number; dedup?: number; interval?: number; maxCredits?: number; output: string; wait: boolean; discoverFrames: number };
const fileSpecs = (files: Awaited<ReturnType<typeof collect>>) => files.map(({ name, size }) => ({ name, size }));
const settings = (files: Awaited<ReturnType<typeof collect>>, o: Options) => ({
  files: fileSpecs(files), objects: o.objects.split(",").map((s) => s.trim()).filter(Boolean),
  format: o.format, frames: o.frames, dedup: o.dedup ?? null, interval: o.interval ?? null,
});
const discoverSettings = (files: Awaited<ReturnType<typeof collect>>, frames: number) =>
  ({ kind: "discover", files: fileSpecs(files), frames });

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

program.name("spyglass").description("Annotate images and videos by naming what to find. Processing runs on Spyglass servers.")
  .version(PACKAGE_VERSION).option("--api <url>", "API address (or SPYGLASS_API)").option("--json", "machine readable output (automatic when stdout is not a TTY)").option("--no-json", "human readable output even when piped").exitOverride();

program.command("login").description("authorize this device in the browser").action(async () => {
  const api = await apiUrl();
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

program.command("join").description("accept an invite link").argument("<link>").action(async (link: string) => {
  const url = URL.canParse(link) ? new URL(link) : null;
  if (!url || !url.hash.startsWith("#inv_")) throw new CliError("That is not an invite link.", 2, "bad_input");
  program.setOptionValue("api", url.origin);
  const api = await apiUrl();
  const reply = await json<{ token: string; email: string }>("/v1/auth/invite", { invite: url.hash.slice(1) }, {}, true);
  await save(api, reply.token);
  print({ ok: true, email: reply.email }, `Logged in as ${reply.email}. Try: spyglass credits`);
});

program.command("logout").description("revoke this device's token").action(async () => {
  await request("/v1/auth/logout", { method: "POST" });
  await rm(CONFIG, { force: true });
  print({ ok: true }, "Logged out.");
});
program.command("whoami").action(async () => {
  const me = await json<{ email: string }>("/v1/me");
  print(me, me.email);
});
program.command("credits").description("balance and recent ledger entries").action(async () => {
  const data = await json<{ balance: number; history: { kind: string; amount: number }[] }>("/v1/credits");
  print(data, `${data.balance} credits (1 credit = 1 image)`);
});

const annotation = (command: Command) => command
  .argument("<input>", "image, video, directory, or direct link to a file")
  .requiredOption("--objects <list>", "comma separated things to find, or auto to discover them")
  .option("--format <format>", "coco, yolo or yolo-seg", "coco")
  .option("--frames <n>", "most images to produce from videos", integer, 100)
  .option("--discover-frames <n>", "sampled frames for --objects auto (1-20, 10 credits each)", integer, 20)
  .option("--interval <seconds>", "time between video frames", number)
  .option("--dedup <difference>", "drop near-identical video frames, e.g. 2", number);

/** Create (or resume) a job, upload, start. The same key always resumes the same
 *  job, so re-running a command never bills twice; a failed attempt is numbered
 *  and the next run moves past it. */
async function submit(config: object, files: Awaited<ReturnType<typeof collect>>, key: string, maxCredits: number) {
  let job!: Job;
  for (let attempt = 0; attempt < 50; attempt++) {
    job = await json<Job>("/v1/jobs", { ...config, max_credits: maxCredits }, { "idempotency-key": attempt ? `${key}-${attempt}` : key, "x-spyglass-resume-sequence": "1" });
    if (job.state === "failed" || job.state === "cancelled") continue;
    if (job.state !== "completed") break;
    const gone = await request(`/v1/jobs/${job.id}/result`).then(() => false, (error) => { if (error.code === "expired") return true; throw error; });
    if (!gone) break;
    progress("results_expired", { job: job.id }, `${job.id}: its results were deleted; starting a new job, which uses credits again`);
  }
  if (job.state === "failed" || job.state === "cancelled") throw new CliError(job.error ?? `Job ${job.state}.`, 1, `job_${job.state}`, job.id);
  progress("job_reserved", { job: job.id, max_credits: job.reserved }, `job ${job.id}: up to ${job.reserved} credits reserved`);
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
const estimate = (config: object) => json<{ max_credits: number; balance: number; affordable: boolean }>("/v1/estimates", config);

/** The discovery job a re-run would resume, if it already exists and is not a
 *  dead attempt. Probing by idempotency key creates and charges nothing, so
 *  the balance check for a fresh discovery never blocks resuming a paid one. */
async function resumableJob(key: string): Promise<Job | null> {
  for (let attempt = 0; attempt < 50; attempt++) {
    const { job } = await json<{ job: Job | null }>(
      `/v1/jobs?request_key=${encodeURIComponent(attempt ? `${key}-${attempt}` : key)}`, undefined,
      { "x-spyglass-resume-sequence": "1" });
    if (!job) return null;
    if (job.state === "failed" || job.state === "cancelled") continue;
    if (job.state === "completed") {
      const gone = await request(`/v1/jobs/${job.id}/result`)
        .then(() => false, (error) => { if (error.code === "expired") return true; throw error; });
      if (gone) continue; // submit would start (and charge) a new attempt
    }
    return job;
  }
  return null;
}

annotation(program.command("estimate").description("most credits a job could use; uploads nothing")).action(async (input, o: Options) => {
  const files = await collect(input);
  if (o.objects.trim() === "auto") {
    const [discover, annotate] = await Promise.all([
      estimate(discoverSettings(files, o.discoverFrames)),
      estimate({ ...settings(files, o), objects: ["object"] }), // price does not depend on the names
    ]);
    const total = discover.max_credits + annotate.max_credits;
    return print(
      { discover_max_credits: discover.max_credits, annotate_max_credits: annotate.max_credits, max_credits: total, balance: discover.balance, affordable: discover.balance >= total },
      `Discovery up to ${discover.max_credits} + annotation up to ${annotate.max_credits} = ${total} credits. Balance: ${discover.balance}.`);
  }
  const data = await estimate(settings(files, o));
  print(data, `Up to ${data.max_credits} credits. Balance: ${data.balance}.`);
});

program.command("discover").description("name the objects in images or video, without labeling")
  .argument("<input>", "image, video, directory, or direct link to a file")
  .option("--frames <n>", "sampled frames to caption (1-20, 10 credits each)", integer, 20)
  .requiredOption("--max-credits <n>", "never spend more than this", integer)
  .option("--no-wait", "return the job id without waiting")
  .action(async (input, o: { frames: number; maxCredits: number; wait: boolean }) => {
    const files = await collect(input);
    const config = discoverSettings(files, o.frames);
    const key = jobKey([config, files.map((f) => [f.source, f.mtime]), o.maxCredits]);
    const job = await submit(config, files, key, o.maxCredits);
    if (!o.wait) return print(job, job.id);
    const done = await follow(job.id);
    const concepts = done.report?.concepts ?? [];
    const summary = { ...done, concepts, credits_used: done.used };
    print(summary, concepts.length
      ? concepts.map((c) => `${c.name}  (${Object.keys(c.categories).join("/") || "uncategorized"}, seen in ${c.frames_seen} frame(s)${c.verified ? ", verified" : ""})`).join("\n") +
        `\nUsed ${done.used} credits.`
      : `No concepts discovered. Used ${done.used} credits.`);
  });

annotation(program.command("annotate").description("upload, process and download a dataset"))
  .requiredOption("--max-credits <n>", "never spend more than this, discovery included", integer)
  .option("--output <dir>", "where to put the dataset", "./dataset")
  .option("--no-wait", "return the job id without waiting (discovery still runs first for --objects auto)")
  .action(async (input, o: Options) => {
    const started = Date.now();
    if ((await readdir(o.output).catch(() => [])).length) throw new CliError(`Output directory is not empty: ${o.output}`, 2, "output_not_empty");
    const files = await collect(input);
    let objects = o.objects;
    let budget = o.maxCredits!;
    let discovered: Concept[] | undefined;
    if (o.objects.trim() === "auto") {
      const [discoverEst, annotateEst] = await Promise.all([
        estimate(discoverSettings(files, o.discoverFrames)),
        estimate({ ...settings(files, o), objects: ["object"] }),
      ]);
      if (discoverEst.max_credits + annotateEst.max_credits > budget)
        throw new CliError(
          `Discovery (up to ${discoverEst.max_credits}) + annotation (up to ${annotateEst.max_credits}) exceeds --max-credits ${budget}. Nothing was charged.`,
          4, "over_max_cost");
      const config = discoverSettings(files, o.discoverFrames);
      const key = jobKey([config, files.map((f) => [f.source, f.mtime]), "auto", budget]);
      // A fresh discovery is charged before annotation is reserved, so the
      // balance must cover both legs upfront or the user pays for discovery
      // and gets no dataset. Resuming an existing discovery is exempt: that
      // leg is already paid/reserved, only annotation needs balance.
      if (!(await resumableJob(key))
          && discoverEst.balance < discoverEst.max_credits + annotateEst.max_credits)
        throw new CliError(
          `Discovery (up to ${discoverEst.max_credits}) + annotation (up to ${annotateEst.max_credits}) needs `
          + `${discoverEst.max_credits + annotateEst.max_credits} credits but the balance is ${discoverEst.balance}. Nothing was charged.`,
          4, "insufficient_credits");
      const discoverJob = await submit(config, files, key, discoverEst.max_credits);
      const done = await follow(discoverJob.id);
      discovered = (done.report?.concepts ?? [])
        .filter((c) => c.verified !== false)
        .sort((a, b) => b.frames_seen - a.frames_seen)
        .slice(0, 10);
      if (!discovered.length)
        throw new CliError("Discovery found no concepts to annotate. Nothing beyond discovery was charged.", 1, "no_concepts", done.id);
      objects = discovered.map((c) => c.name).join(",");
      budget -= done.used ?? discoverEst.max_credits;
      progress("discovered", { job: done.id, objects: discovered.map((c) => c.name), credits_used: done.used },
        `discovered: ${objects} (${done.used} credits)`);
      if (annotateEst.max_credits > budget)
        throw new CliError(
          `Annotation can use ${annotateEst.max_credits} credits but only ${budget} remain of --max-credits ${o.maxCredits}. Stopping before annotation.`,
          4, "over_max_cost", done.id);
    }
    const config = settings(files, { ...o, objects });
    // The same command on the same files resumes the same job; it is never billed twice. --output marks a new run.
    const key = jobKey([config, files.map((f) => [f.source, f.mtime]), resolve(o.output), o.maxCredits]);
    const job = await submit(config, files, key, budget);
    if (!o.wait) return print(discovered ? { ...job, discovered_objects: discovered.map((c) => c.name) } : job, job.id);
    const done = await follow(job.id);
    const output = await download(done.id, o.output);
    const partial = done.report!.failures.length;
    const summary = { ...done, output, credits_used: done.used, ...(discovered && { discovered_objects: discovered.map((c) => c.name) }),
      elapsed_seconds: Math.round((Date.now() - started) / 1000) };
    print(summary, `${done.report!.images} images, ${done.report!.objects} objects in ${output}. Used ${done.used} credits in ${summary.elapsed_seconds}s.${partial ? ` ${partial} inputs failed; see report.json.` : ""}`);
    if (partial) process.exitCode = 1;
  });

program.command("limits").description("balance, active jobs and what to do next").action(async () => {
  const [me, credits, jobs] = await Promise.all([
    json<{ email: string }>("/v1/me"),
    json<{ balance: number; unit: string }>("/v1/credits"),
    json<{ jobs: Job[] }>("/v1/jobs?active=1"),
  ]);
  const active = jobs.jobs.filter((j) => ["uploading", "queued", "processing"].includes(j.state));
  const data = { email: me.email, balance: credits.balance, unit: credits.unit, active_jobs: active.length, active_job_ids: active.map((j) => j.id) };
  print(data, `${me.email}: ${credits.balance} credits, ${active.length} active job(s)${active.length ? " (" + data.active_job_ids.join(", ") + ")" : ""}.`);
});
program.command("doctor").description("check version, API reachability and login").action(async () => {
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
program.command("jobs").description("recent jobs").action(async () => {
  const data = await json<{ jobs: Job[] }>("/v1/jobs");
  print(data, data.jobs.map((j) => `${j.id}  ${j.state}  ${j.used ?? j.reserved} credits`).join("\n") || "No jobs.");
});
program.command("status").argument("<job>").action(async (id) => {
  const job = await json<Job>(`/v1/jobs/${encodeURIComponent(id)}`);
  print(job, `${job.id}  ${job.state}${job.error ? "  " + job.error : ""}`);
});
program.command("download").argument("<job>").option("--output <dir>", "", "./dataset").action(async (id, o) => {
  await follow(encodeURIComponent(id));
  const output = await download(encodeURIComponent(id), o.output);
  print({ id, output }, `Saved to ${output}`);
});
program.command("cancel").argument("<job>").description("free while uploading; charged once queued").action(async (id) => {
  const job = await json<Job>(`/v1/jobs/${encodeURIComponent(id)}/cancel`, {});
  print(job, `${job.id} cancelled. Used ${job.used} credits.`);
});

const wantsJson = () => !process.argv.includes("--no-json") && (process.argv.includes("--json") || !process.stdout.isTTY);
for (const command of [program, ...program.commands]) {
  command.configureOutput({ outputError: (str, write) => { if (!wantsJson()) write(str); } });
}
program.parseAsync().catch((error) => {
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
