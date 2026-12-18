import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const secret = () => randomBytes(32).toString("hex");
const fixtureVars = {
  ADMIN_SECRET: secret(),
  RUNNER_SECRET: secret(),
  RUNNER_URL: "http://127.0.0.1:8788/",
  DISCOVER_URL: "http://127.0.0.1:8788/",
  // Keep the integration test small while proving the same production rate-limiter path.
  RESULT_FILE_RATE_LIMIT: "3",
  DEVICE_POLL_RATE_LIMIT: "3",
  DAILY_UNIT_CAP: "2000",
  MONTHLY_UNIT_CAP: "20000",
  // Stripe billing against the fake Stripe the integration tests run on
  // port 8789 (see api.test.mjs). Test-mode-shaped keys, never real.
  STRIPE_SECRET_KEY: "sk_test_fixture",
  STRIPE_WEBHOOK_SECRET: secret(),
  STRIPE_API_BASE_URL: "http://127.0.0.1:8789",
};
const fixtureDir = await mkdtemp(join(tmpdir(), "spyglass-api-test-"));
const varsPath = join(fixtureDir, ".dev.vars");
await writeFile(varsPath, Object.entries(fixtureVars).map(([key, value]) => `${key}=${value}`).join("\n") + "\n", { mode: 0o600 });
let worker, testsProcess, signalExitCode;

async function waitForWorker() {
  const until = Date.now() + 30_000;
  let lastError;
  while (Date.now() < until) {
    if (worker.exitCode !== null) throw new Error(`Wrangler exited before becoming ready (code ${worker.exitCode}).`);
    try {
      const response = await fetch("http://127.0.0.1:8787/");
      if (response.ok) return;
      lastError = new Error(`API health check returned ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Timed out waiting for Wrangler at http://127.0.0.1:8787/: ${lastError}`);
}

function terminate(child) {
  if (child && child.exitCode === null) child.kill("SIGTERM");
}
const onSigint = () => { signalExitCode = 130; process.exitCode = 130; terminate(testsProcess); terminate(worker); };
const onSigterm = () => { signalExitCode = 143; process.exitCode = 143; terminate(testsProcess); terminate(worker); };
process.once("SIGINT", onSigint);
process.once("SIGTERM", onSigterm);

try {
  const database = spawnSync(process.execPath, ["scripts/db-local.mjs"], { cwd: root, stdio: "inherit" });
  if (database.status !== 0) throw new Error(`Could not prepare local D1 (exit ${database.status}).`);

  worker = spawn(process.execPath, [
    join(root, "node_modules/wrangler/bin/wrangler.js"), "dev", "--local", "--ip", "127.0.0.1", "--port", "8787", "--env-file", varsPath,
  ], { cwd: root, stdio: "inherit" });
  await waitForWorker();

  testsProcess = spawn(process.execPath, ["--test", "test/api.test.mjs", "test/verify.test.mjs", "test/money.test.mjs", "test/migration.test.mjs", "test/billing.test.mjs"], {
    cwd: root, stdio: "inherit", env: {
      ...process.env,
      TEST_ADMIN_SECRET: fixtureVars.ADMIN_SECRET,
      TEST_STRIPE_WEBHOOK_SECRET: fixtureVars.STRIPE_WEBHOOK_SECRET,
      TEST_DEVICE_POLL_RATE_LIMIT: fixtureVars.DEVICE_POLL_RATE_LIMIT,
      TEST_RESULT_FILE_RATE_LIMIT: fixtureVars.RESULT_FILE_RATE_LIMIT,
    },
  });
  const code = await new Promise((resolve, reject) => {
    testsProcess.once("error", reject);
    testsProcess.once("exit", (status, signal) => resolve(status ?? (signal ? 1 : 0)));
  });
  if (code !== 0 && signalExitCode === undefined) process.exitCode = code;
} catch (error) {
  console.error(error);
  if (signalExitCode === undefined) process.exitCode = 1;
} finally {
  terminate(testsProcess);
  if (worker && worker.exitCode === null) {
    const stopped = new Promise((resolve) => worker.once("exit", resolve));
    worker.kill("SIGTERM");
    let timer;
    await Promise.race([stopped, new Promise((resolve) => { timer = setTimeout(resolve, 5000); })]);
    clearTimeout(timer);
    if (worker.exitCode === null) {
      const killed = new Promise((resolve) => worker.once("exit", resolve));
      worker.kill("SIGKILL");
      await killed;
    }
  }
  process.removeListener("SIGINT", onSigint);
  process.removeListener("SIGTERM", onSigterm);
  await rm(fixtureDir, { recursive: true, force: true });
}
