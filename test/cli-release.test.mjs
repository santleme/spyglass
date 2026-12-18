import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import {
  authenticatedFetchEnv, fetchOrigin, nextVersion, planRelease, protectedMain,
} from "../scripts/cli-release.mjs";

test("CLI release plans follow package changes and recover a partial publish", async (t) => {
  const previous = process.cwd();
  const repo = mkdtempSync(join(tmpdir(), "spyglass-release-test-"));
  process.chdir(repo);
  t.after(() => {
    process.chdir(previous);
    rmSync(repo, { recursive: true, force: true });
  });

  const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
  function commit(message, files) {
    for (const [file, contents] of Object.entries(files)) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, contents);
    }
    git("add", ".");
    git("commit", "--quiet", "-m", message);
    return git("rev-parse", "HEAD");
  }

  git("init", "--quiet", "-b", "main");
  git("config", "user.name", "Release Test");
  git("config", "user.email", "release@example.test");
  git("config", "commit.gpgsign", "false");
  const base = commit("chore: published version", { "cli/src/index.ts": "first", "cli/SKILL.md": "first" });
  git("tag", "cli-v0.4.2", base);
  const metadata = {
    "dist-tags": { latest: "0.4.2" },
    versions: { "0.4.2": { gitHead: base } },
  };
  const missingRelease = async () => null;

  const unrelated = commit("feat: update external components", {
    "public/docs/setup.md": "site",
    "engine/worker.py": "engine",
    "api/src/index.ts": "api",
    "cli/test/fixture.mjs": "test",
  });
  assert.deepEqual(await planRelease(unrelated, metadata, missingRelease), { mode: "skip" });

  const skill = commit("docs(cli): update instructions", { "cli/SKILL.md": "second" });
  const patch = await planRelease(skill, metadata, missingRelease);
  assert.equal(patch.version, "0.4.3");
  assert.match(patch.notes, /update instructions/);
  assert.doesNotMatch(patch.notes, /external components/);
  const example = commit("docs(cli): show a commit example\n\n```\nBREAKING CHANGE: example\n```", {
    "cli/README.md": "example",
  });
  assert.equal((await planRelease(example, metadata, missingRelease)).version, "0.4.3");
  const body = commit("docs(cli): describe major releases\n\nBREAKING CHANGE: example\n\nNote: this is a body example.", {
    "cli/README.md": "another example",
  });
  assert.equal((await planRelease(body, metadata, missingRelease)).version, "0.4.3");
  const prose = commit("docs(cli): illustrate a trailer\n\nExample: the following line is a sample\nBREAKING-CHANGE: example\n\nCo-authored-by: Ana <ana@example.com>", {
    "cli/README.md": "prose example",
  });
  assert.equal((await planRelease(prose, metadata, missingRelease)).version, "0.4.3");
  const identifier = commit("docs(cli): illustrate a reference\n\nBREAKING CHANGE: example\n\nExample: #123-456 is a sample identifier.", {
    "cli/README.md": "sample identifier",
  });
  assert.equal((await planRelease(identifier, metadata, missingRelease)).version, "0.4.3");
  const lockfile = commit("chore(deps): update CLI dependency", { "cli/package-lock.json": "{}" });
  assert.equal((await planRelease(lockfile, metadata, missingRelease)).version, "0.4.3");

  const feature = commit("FEAT(cli): support a new mode", { "cli/src/index.ts": "second" });
  const minor = await planRelease(feature, metadata, missingRelease);
  assert.equal(minor.version, "0.5.0");
  const breaking = commit("fix(cli)!: remove an obsolete flag", { "cli/src/index.ts": "third" });
  assert.equal((await planRelease(breaking, metadata, missingRelease)).version, "1.0.0");

  const published = {
    "dist-tags": { latest: minor.version },
    versions: {
      ...metadata.versions,
      [minor.version]: { gitHead: feature, spyglassRelease: true, dist: { integrity: "sha512-test" } },
    },
  };
  // npm accepted the uploaded artifact, but GitHub did not create a tag/release.
  const recovery = await planRelease(breaking, published, missingRelease);
  assert.equal(recovery.mode, "recover");
  assert.equal(recovery.source, feature);
  assert.equal(recovery.integrity, "sha512-test");
  assert.equal(recovery.next.version, "1.0.0");
  for (const trailer of [
    "BREAKING CHANGE:  update the client\nThe old option is no longer accepted.",
    "Refs #84\nBREAKING-CHANGE: update the client",
    "BREAKING CHANGE: remove the old flag\n\nCo-authored-by: Ana <ana@example.com>",
    "BREAKING CHANGE: remove the old flag\n\nRelates-to: #84",
    "BREAKING CHANGE: remove the old flag\n\nIssue: #84",
    "BREAKING CHANGE: remove the old flag\n\nIssue: #84, #85",
  ]) {
    git("checkout", "--quiet", "--detach", feature);
    const footer = commit(`fix(cli): rename an option\n\n${trailer}`, {
      "cli/src/index.ts": trailer,
    });
    assert.equal((await planRelease(footer, metadata, missingRelease)).version, "1.0.0");
  }
  git("tag", "cli-v0.5.0", feature);
  assert.deepEqual(await planRelease(feature, published, async () => ({ draft: false })), { mode: "skip" });
  assert.equal((await planRelease(feature, published, missingRelease)).mode, "recover");

  await assert.rejects(planRelease(feature, {
    ...published, "dist-tags": { latest: "0.4.2" },
  }, missingRelease), /newest stable version/);
});

test("pre-1.0 versions use a minor bump for features and a major bump for breaking changes", () => {
  assert.equal(nextVersion("0.4.2", "patch"), "0.4.3");
  assert.equal(nextVersion("0.4.2", "minor"), "0.5.0");
  assert.equal(nextVersion("0.4.2", "major"), "1.0.0");
});

test("protectedMain verifies the ruleset, or the merged source when rules are unavailable", async () => {
  const source = "1bf5f8e789f504819b3d9c067493b5bde26bb95d";
  const branch = { protected: true, commit: { sha: source } };
  const rules = [{ type: "pull_request" }, { type: "required_status_checks" }, { type: "non_fast_forward" }];
  const upgrade403 = new Error(
    "GitHub rules/branches/main?per_page=100: HTTP 403: " +
    "Upgrade to GitHub Pro or make this repository public to enable this feature.");
  const checks = (conclusion = "success") => ({
    check_runs: [
      "Landing page", "API and local integration tests", "CLI build and tests", "Python engine tests",
    ].map((name, id) => ({ id, name, status: "completed", conclusion })),
  });
  const fake = (overrides = {}) => async (path) => {
    if (path in overrides) {
      const value = overrides[path];
      if (value instanceof Error) throw value;
      return value;
    }
    if (path === "branches/main") return branch;
    if (path.startsWith("rules/branches/")) return rules;
    if (path.startsWith(`commits/${source}/pulls`)) {
      return [{ merged_at: "2026-12-18T21:51:55Z", base: { ref: "main" } }];
    }
    if (path.startsWith(`commits/${source}/check-runs`)) return checks();
    throw new Error(`unexpected GitHub path ${path}`);
  };

  // Public/Pro path: the ruleset itself is verified, unchanged.
  assert.equal(await protectedMain(source, fake()), branch);
  await assert.rejects(
    protectedMain(source, fake({ "rules/branches/main?per_page=100": rules.slice(0, 2) })),
    /Enable a main branch ruleset/);

  // Private free-plan path: rules endpoint 403s and the branch reports
  // unprotected, so the merged source and its checks carry the proof.
  const privateBranch = { protected: false, commit: { sha: source } };
  const privateRepo = (overrides = {}) => fake({
    "branches/main": privateBranch,
    "rules/branches/main?per_page=100": upgrade403,
    ...overrides,
  });
  assert.equal(await protectedMain(source, privateRepo()), privateBranch);

  // A direct push has no merged pull request: refuse.
  await assert.rejects(
    protectedMain(source, privateRepo({ [`commits/${source}/pulls?per_page=100`]: [] })),
    /did not arrive through a pull request/);
  // An unmerged or non-main pull request does not count either.
  await assert.rejects(
    protectedMain(source, privateRepo({
      [`commits/${source}/pulls?per_page=100`]: [{ merged_at: null, base: { ref: "main" } }],
    })),
    /did not arrive through a pull request/);

  // Missing or red required checks refuse, naming the check.
  await assert.rejects(
    protectedMain(source, privateRepo({
      [`commits/${source}/check-runs?per_page=100`]: checks("failure"),
    })),
    /required checks are not green.*Landing page/);
  const partial = checks();
  partial.check_runs = partial.check_runs.slice(0, 3);
  await assert.rejects(
    protectedMain(source, privateRepo({ [`commits/${source}/check-runs?per_page=100`]: partial })),
    /Python engine tests/);

  // Any other 403 fails closed instead of degrading.
  await assert.rejects(
    protectedMain(source, fake({
      "rules/branches/main?per_page=100": new Error(
        "GitHub rules/branches/main?per_page=100: HTTP 403: API rate limit exceeded"),
    })),
    /rate limit/);
});

test("origin fetches authenticate per-fetch and fail closed without a token", (t) => {
  // No token: refuse before touching the network instead of fetching
  // anonymously, which a private repository rejects anyway.
  assert.throws(() => authenticatedFetchEnv(""), /GH_TOKEN is required/);
  assert.throws(() => fetchOrigin(["--tags", "origin"], ""), /GH_TOKEN is required/);

  // The credential travels only in the child environment, scoped to
  // github.com, with terminal prompting disabled.
  const env = authenticatedFetchEnv("test-token");
  assert.equal(env.GIT_CONFIG_COUNT, "1");
  assert.equal(env.GIT_CONFIG_KEY_0, "http.https://github.com/.extraheader");
  assert.equal(env.GIT_TERMINAL_PROMPT, "0");
  const header = env.GIT_CONFIG_VALUE_0;
  assert.match(header, /^AUTHORIZATION: basic /);
  assert.equal(
    Buffer.from(header.slice("AUTHORIZATION: basic ".length), "base64").toString(),
    "x-access-token:test-token");

  // Wiring: a real fetch through fetchOrigin brings the tag in, and the
  // token never lands in .git/config (persist-credentials stays false).
  const previous = process.cwd();
  const folder = mkdtempSync(join(tmpdir(), "spyglass-fetch-test-"));
  t.after(() => {
    process.chdir(previous);
    rmSync(folder, { recursive: true, force: true });
  });
  const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
  const origin = join(folder, "origin.git");
  const work = join(folder, "work");
  git("init", "--quiet", "--bare", "-b", "main", origin);
  git("init", "--quiet", "-b", "main", work);
  process.chdir(work);
  git("config", "user.name", "Release Test");
  git("config", "user.email", "release@example.test");
  git("config", "commit.gpgsign", "false");
  writeFileSync("file.txt", "release");
  git("add", ".");
  git("commit", "--quiet", "-m", "chore: release");
  git("tag", "cli-v9.9.9");
  git("push", "--quiet", origin, "main", "cli-v9.9.9");
  git("tag", "-d", "cli-v9.9.9");
  git("remote", "add", "origin", origin);
  assert.equal(git("tag", "--list", "cli-v9.9.9"), "");
  fetchOrigin(["--tags", "origin"], "test-token");
  assert.notEqual(git("tag", "--list", "cli-v9.9.9"), "");
  assert.doesNotMatch(git("config", "--list", "--local"), /extraheader|test-token/);
});
