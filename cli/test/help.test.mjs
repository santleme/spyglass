import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const COMMANDS = ["join", "estimate", "discover", "annotate", "jobs", "status", "evidence", "download", "cancel",
  "balance", "topup", "limits", "whoami", "login", "logout", "doctor"];

const home = mkdtempSync(join(tmpdir(), "spyglass-help-"));
after(() => rmSync(home, { recursive: true, force: true }));
const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { env: { HOME: home, XDG_CONFIG_HOME: home }, encoding: "utf8" });
const flat = (text) => text.replace(/\s+/g, " ");

test("the main help lists every command once, grouped, in order", () => {
  const help = run("--help").stdout;
  const order = ["Turn a video", "Examples:", "Start here:", "Check your work:", "Account:", "Options:"];
  assert.deepEqual(order.map((title) => help.indexOf(title)), order.map((title) => help.indexOf(title)).sort((a, b) => a - b));
  assert.ok(order.every((title) => help.includes(title)));
  const listed = help.slice(help.indexOf("Start here:"), help.indexOf("Options:")).match(/^  [a-z]+/gm).map((l) => l.trim());
  assert.deepEqual(listed, COMMANDS);
  assert.deepEqual(help.slice(help.indexOf("Options:")).match(/--[a-z-]+(?= )/g).slice(0, 3), ["--json", "--no-json", "--api"]);
  assert.doesNotMatch(help, /Processing runs|concept|categor|caption/i);
});

test("every command has a description, and every flag of it too", () => {
  for (const name of COMMANDS) {
    const help = run(name, "--help").stdout;
    const description = help.split("\n\n")[1];
    assert.match(description, /^[A-Za-z]/, name);
    assert.doesNotMatch(description, /^(Arguments|Options):/, name);
    assert.doesNotMatch(help, /^  --?[a-z-]+( <[a-z]+>)?\s*(\(default.*)?$/m, name);
    assert.doesNotMatch(help, /concept|categor|caption/i, name);
  }
});

test("the main commands show two examples and their limits", () => {
  for (const name of ["join", "estimate", "discover", "annotate"])
    assert.equal(run(name, "--help").stdout.split("Examples:\n")[1].trim().split("\n").length, 2, name);
  const help = flat(run("annotate", "--help").stdout);
  assert.match(help, /\(default: 100, max: 2,000\)/);
  assert.match(help, /Only with --objects auto\. Discovery is included, up to 20 sampled frames\./);
});

test("login without an API address points to join, same code and exit", () => {
  const login = run("login");
  const { error } = JSON.parse(login.stdout);
  assert.equal(login.status, 2);
  assert.equal(error.code, "no_api");
  assert.match(error.message, /New here\? Start with: spyglass join "<invite link>"/);
});
