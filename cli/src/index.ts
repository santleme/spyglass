#!/usr/bin/env node
/** stdout carries results only; progress goes to stderr. Exit: 0 ok, 1 failed, 2 usage, 3 auth, 4 cost, 5 not finished. */
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, rmSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { Command, InvalidArgumentError } from "commander";

const CONFIG = join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "spyglass", "config.json");
const MEDIA = /\.(jpe?g|png|webp|bmp|mp4|mov|mkv|webm|avi)$/i;
const program = new Command();

class CliError extends Error {
  constructor(message: string, public exit = 1, public code = "error", public job?: string) { super(message); }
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
  if (url.protocol !== "https:" && !["127.0.0.1", "localhost"].includes(url.hostname)) throw new CliError("The API must use https.", 2, "insecure_api");
  return url.origin;
};
const note = (message: string) => process.stderr.write(message + "\n");
const print = (value: unknown, text: string): void => {
  process.stdout.write((program.opts().json ? JSON.stringify(value) : text) + "\n");
};

async function request(path: string, init: RequestInit & { duplex?: "half" } = {}, anonymous = false) {
  const stored = await saved();
  if (!anonymous && !stored.token && !process.env.SPYGLASS_TOKEN) throw new CliError("Not logged in. Run `spyglass join <invite link>`.", 3, "not_authenticated");
  const api = await apiUrl();
  // A saved token is only ever sent to the API that issued it.
  const token = process.env.SPYGLASS_TOKEN ?? (stored.api === api ? stored.token : undefined);
  if (!anonymous && !token) throw new CliError("Not logged in. Run `spyglass login`.", 3, "not_authenticated");
  let response = await fetch(api + path, { ...init, headers: { ...(token && !anonymous ? { authorization: `Bearer ${token}` } : {}), ...init.headers } })
    .catch(() => { throw new CliError(`Cannot reach ${api}.`, 1, "network"); });
  for (let attempt = 0; response.status === 429 && (init.method ?? "GET") === "GET" && attempt < 3; attempt++) {
    note("rate limited, waiting");
    await new Promise((r) => setTimeout(r, 30_000));
    response = await fetch(api + path, { ...init, headers: { authorization: `Bearer ${token}` } });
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
  (await request(path, data === undefined ? {} : { method: "POST", body: JSON.stringify(data), headers: { "content-type": "application/json", ...headers } }, anonymous)).json() as Promise<T>;

type Job = { id: string; state: string; reserved: number; used: number | null; error: string | null; report: { images: number; objects: number; failures: unknown[] } | null };

const MAX_BYTES = 2 * 1024 ** 3;

/** A direct link to a media file is fetched by this machine, never by Spyglass servers. */
async function fetchLink(link: string) {
  const url = new URL(link);
  const name = basename(decodeURIComponent(url.pathname));
  if (!MEDIA.test(name)) throw new CliError("The link must point straight at an image or video file (.mp4, .mov, .jpg ...), not a web page.", 2, "bad_input");
  const response = await fetch(url).catch(() => null);
  if (!response?.ok || !response.body) throw new CliError(`Could not download ${url.host}.`, 1, "network");
  const folder = await mkdtemp(join(tmpdir(), "spyglass-"));
  process.on("exit", () => rmSync(folder, { recursive: true, force: true }));
  const path = join(folder, name);
  let received = 0;
  note(`downloading ${name}`);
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
  const done = [];
  for (let part = 1; part <= parts; part++) {
    done.push(await send(`${target}?upload_id=${id}&part=${part}`, (part - 1) * size, Math.min(part * size, file.size) - 1));
    note(`${file.name}: part ${part}/${parts}`);
  }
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
type Options = { objects: string; format: string; frames: number; dedup?: number; interval?: number; maxCredits?: number; output: string; wait: boolean };
const settings = (files: Awaited<ReturnType<typeof collect>>, o: Options) => ({
  files: files.map(({ name, size }) => ({ name, size })), objects: o.objects.split(",").map((s) => s.trim()).filter(Boolean),
  format: o.format, frames: o.frames, dedup: o.dedup ?? null, interval: o.interval ?? null,
});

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
        if (++finished % 50 === 0 || finished === files.length) note(`downloaded ${finished}/${files.length}`);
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
    if (job.state !== last) note(`${jobId}: ${(last = job.state)}`);
    if (job.state === "completed") return job;
    if (job.state === "failed" || job.state === "cancelled") throw new CliError(job.error ?? `Job ${job.state}.`, 1, `job_${job.state}`, jobId);
  }
  throw new CliError(`Still running. Check later: spyglass status ${jobId}`, 5, "still_running", jobId);
}

program.name("spyglass").description("Annotate images and videos by naming what to find. Processing runs on Spyglass servers.")
  .version("0.1.2").option("--api <url>", "API address (or SPYGLASS_API)").option("--json", "machine readable output").exitOverride();

program.command("login").description("authorize this device in the browser").action(async () => {
  const api = await apiUrl();
  const device = await json<{ device_code: string; user_code: string; verification_url: string; interval: number; expires_in: number }>("/v1/auth/device", {}, {}, true);
  note(`Open ${device.verification_url}\nCode: ${device.user_code}`);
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
  .requiredOption("--objects <list>", "comma separated things to find")
  .option("--format <format>", "coco, yolo or yolo-seg", "coco")
  .option("--frames <n>", "most images to produce from videos", integer, 100)
  .option("--interval <seconds>", "time between video frames", number)
  .option("--dedup <difference>", "drop near-identical video frames, e.g. 2", number);

annotation(program.command("estimate").description("most credits a job could use; uploads nothing")).action(async (input, o: Options) => {
  const data = await json<{ max_credits: number; balance: number }>("/v1/estimates", settings(await collect(input), o));
  print(data, `Up to ${data.max_credits} credits. Balance: ${data.balance}.`);
});

annotation(program.command("annotate").description("upload, process and download a dataset"))
  .requiredOption("--max-credits <n>", "never spend more than this", integer)
  .option("--output <dir>", "where to put the dataset", "./dataset")
  .option("--no-wait", "return the job id without waiting")
  .action(async (input, o: Options) => {
    if ((await readdir(o.output).catch(() => [])).length) throw new CliError(`Output directory is not empty: ${o.output}`, 2, "output_not_empty");
    const files = await collect(input);
    const config = settings(files, o);
    // The same command on the same files resumes the same job; it is never billed twice. --output marks a new run.
    const key = createHash("sha256").update(JSON.stringify([config, files.map((f) => [f.source, f.mtime]), resolve(o.output), o.maxCredits])).digest("hex");
    // Attempts are numbered, so running again finds the latest one instead of starting another each time.
    let job!: Job;
    for (let attempt = 0; attempt < 50; attempt++) {
      job = await json<Job>("/v1/jobs", { ...config, max_credits: o.maxCredits }, { "idempotency-key": attempt ? `${key}-${attempt}` : key });
      if (job.state === "failed" || job.state === "cancelled") continue;
      if (job.state !== "completed") break;
      const gone = await request(`/v1/jobs/${job.id}/result`).then(() => false, (error) => { if (error.code === "expired") return true; throw error; });
      if (!gone) break;
      note(`${job.id}: its results were deleted; starting a new job, which uses credits again`);
    }
    if (job.state === "failed" || job.state === "cancelled") throw new CliError(job.error ?? `Job ${job.state}.`, 1, `job_${job.state}`, job.id);
    note(`job ${job.id}: up to ${job.reserved} credits reserved`);
    if (job.state === "uploading") {
      for (const [i, file] of files.entries()) {
        await upload(job.id, file);
        note(`uploaded ${i + 1}/${files.length}`);
      }
      job = await json<Job>(`/v1/jobs/${job.id}/start`, {});
    }
    if (job.state === "failed") throw new CliError(job.error ?? "Job failed.", 1, "job_failed", job.id);
    if (!o.wait) return print(job, job.id);
    const done = await follow(job.id);
    const output = await download(done.id, o.output);
    const partial = done.report!.failures.length;
    print({ ...done, output }, `${done.report!.images} images, ${done.report!.objects} objects in ${output}. Used ${done.used} credits.${partial ? ` ${partial} inputs failed; see report.json.` : ""}`);
    if (partial) process.exitCode = 1;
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

program.parseAsync().catch((error) => {
  if (error.code?.startsWith?.("commander.")) process.exit(error.exitCode === 0 ? 0 : 2);
  const exit = error instanceof CliError ? error.exit : 1;
  const detail = { error: { code: error.code ?? "error", message: error.message }, job: error.job };
  if (program.opts().json) process.stdout.write(JSON.stringify(detail) + "\n");
  else note(`error: ${error.message}`);
  process.exit(exit);
});
