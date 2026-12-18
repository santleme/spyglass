import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout } from "node:timers/promises";

const packageName = "@spyglass-ai/cli";
const registry = "https://registry.npmjs.org";
const repository = "santleme/spyglass";
const migrationVersion = "0.4.2";
const cliInputs = [
  "cli/src", "cli/tsconfig.json", "cli/package.json", "cli/package-lock.json",
  "cli/README.md", "cli/CHANGELOG.md", "cli/SKILL.md", "cli/LICENSE",
];
// Wrangler's Worker also bundles the shared branding files from the site.
const apiInputs = ["api", "src/components", "src/app/tokens.css", "src/app/icon.svg", "src/app/favicon.ico"];
const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const shaPattern = /^[a-f0-9]{40}$/;

const run = (file, args, options) => execFileSync(file, args, { encoding: "utf8", ...options })?.trim();
const git = (...args) => run("git", args);

// The publish job checks out with persist-credentials: false so the token
// never lands in .git/config where later steps (npm publish) could read it.
// That also means plain `git fetch origin` is anonymous, which stopped
// working when the repository became private. Authenticate each fetch
// individually instead: the header travels in the child process
// environment only — never in argv, never in a config file, and scoped to
// github.com so git cannot send it to another host. Without a token the
// fetch refuses to run rather than falling back to anonymous access.
export function authenticatedFetchEnv(token = process.env.GH_TOKEN) {
  if (!token) {
    throw new Error("GH_TOKEN is required to fetch from the private repository; refusing anonymous fetch");
  }
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  return {
    ...process.env,
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
    GIT_TERMINAL_PROMPT: "0",
  };
}

export function fetchOrigin(args, token) {
  run("git", ["fetch", ...args], { env: authenticatedFetchEnv(token) });
}
const npm = (args, cwd) => run("npm", args, { cwd, stdio: "inherit" });
const tag = (version) => `cli-v${version}`;
const tagCommit = (version) => git("rev-parse", "--verify", `refs/tags/${tag(version)}^{commit}`);
const diff = (before, after, inputs) => git("diff", "--name-only", before, after, "--", ...inputs);
const isAncestor = (before, after) => git("merge-base", before, after) === before;
const compareVersions = (a, b) => {
  const right = b.split(".").map(Number);
  return a.split(".").map(Number).map((part, i) => part - right[i]).find(Boolean) ?? 0;
};

function hasBreakingFooter(message) {
  let fence;
  const lines = message.split("\n").map((line) => {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) {
        fence = undefined;
      }
      return "[Markdown example]";
    }
    if (!marker) return line;
    fence = marker[1];
    return "[Markdown example]";
  });
  // Trailers can be in separate final paragraphs, for example when GitHub
  // appends a co-author. Inline continuation lines need no indentation.
  const [, ...paragraphs] = lines.join("\n").trimEnd().split(/\n[ \t]*\n/);
  const breaking = /^BREAKING[ -]CHANGE: [ \t]*\S/m;
  const knownTrailer = /^(?:(?:refs|fixes|closes|co-authored-by|signed-off-by|reviewed-by|acked-by|tested-by|reported-by): |[\w-]+ #)[ \t]*\S/i;
  const customTrailer = /^(?:[\w]+(?:-[\w]+)+: [ \t]*\S|[\w-]+: [ \t]*#\d+(?:[ \t]*,[ \t]*#\d+)*[ \t]*(?:\n|$))/;
  for (const paragraph of paragraphs.reverse()) {
    if (paragraph.search(breaking) === 0) return true;
    if (!knownTrailer.test(paragraph) && !customTrailer.test(paragraph)) break;
    if (breaking.test(paragraph)) return true;
  }
  return false;
}

export function releaseChanges(base, head) {
  if (!isAncestor(base, head)) throw new Error(`${base} is outside the release history of ${head}`);
  if (!diff(base, head, cliInputs)) return null;
  const commits = git("log", "--full-history", "--no-merges", "--format=%H", `${base}..${head}`, "--", ...cliInputs);
  let bump = "patch";
  const notes = [];
  for (const commit of commits.split("\n").filter(Boolean)) {
    const message = git("show", "-s", "--format=%B", commit);
    const subject = message.split("\n")[0];
    // Squash merges carry the PR title. Regular merges retain these source commits.
    const conventional = /^([a-z][\w-]*)(\([^)]+\))?(!)?: /i.exec(subject);
    if (conventional?.[3] || hasBreakingFooter(message)) bump = "major";
    if (bump === "patch" && conventional?.[1].toLowerCase() === "feat") bump = "minor";
    notes.push(`- ${subject} ([${commit.slice(0, 7)}](https://github.com/${repository}/commit/${commit}))`);
  }
  if (notes.length === 0) notes.push("- Updated the distributed CLI files.");
  return { bump, notes: notes.join("\n") };
}

export function nextVersion(version, bump) {
  if (!stable.test(version)) throw new Error(`Expected a stable version, got ${version}`);
  const [major, minor, patch] = version.split(".").map(Number);
  if (bump === "major") return `${major + 1}.0.0`;
  if (bump === "minor") return `${major}.${minor + 1}.0`;
  return `${major}.${minor}.${patch + 1}`;
}

async function registryMetadata() {
  // Transient registry failures retry with backoff; a confirmed response
  // (including 404-style absence in the payload) is never retried blindly.
  let lastError;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const response = await fetch(`${registry}/${encodeURIComponent(packageName)}`, {
        headers: { accept: "application/json", "cache-control": "no-cache" },
        signal: AbortSignal.timeout(30_000),
      });
      if (response.ok) return response.json();
      if (response.status < 500 && response.status !== 429)
        throw new Error(`npm registry returned HTTP ${response.status}`);
      lastError = new Error(`npm registry returned HTTP ${response.status}`);
    } catch (error) {
      if (/HTTP 4/.test(error.message) && !/429/.test(error.message)) throw error;
      lastError = error;
    }
    await setTimeout(Math.min(60_000, 2_000 * 2 ** attempt));
  }
  throw lastError;
}

async function github(path) {
  const response = await fetch(`https://api.github.com/repos/${repository}/${path}`, {
    headers: { authorization: `Bearer ${process.env.GH_TOKEN}`, accept: "application/vnd.github+json" },
    signal: AbortSignal.timeout(30_000),
  });
  if (response.status === 404) return null;
  if (!response.ok) {
    const detail = await response.json().catch(() => null);
    throw new Error(`GitHub ${path}: HTTP ${response.status}${detail?.message ? `: ${detail.message}` : ""}`);
  }
  return response.json();
}

function stableVersions(metadata) {
  return Object.keys(metadata.versions).filter((version) => stable.test(version)).sort(compareVersions);
}

function notesFor(base, head, version) {
  const changes = releaseChanges(base, head);
  if (!changes) throw new Error(`No CLI package changes for ${tag(version)}`);
  return changes.notes;
}

export async function planRelease(head, metadata, existingRelease) {
  const version = metadata["dist-tags"].latest;
  const versions = stableVersions(metadata);
  const published = metadata.versions[version];
  if (!published || version !== versions.at(-1) || compareVersions(version, migrationVersion) < 0) {
    throw new Error("The npm latest tag does not match the newest stable version");
  }
  // The historical 0.4.2 tag and npm gitHead are the verified migration anchor.
  const source = published.gitHead;
  if (!shaPattern.test(source ?? "") || !isAncestor(source, head)) {
    throw new Error(`npm ${version} has no verified source in main history`);
  }
  if (published.spyglassRelease === true) {
    const release = await existingRelease(version);
    if (!release || release.draft) {
      const previous = versions.at(-2);
      const base = tagCommit(previous);
      const changes = releaseChanges(base, source);
      if (!changes || nextVersion(previous, changes.bump) !== version) {
        throw new Error(`Cannot reconcile ${version} with its source ${source}`);
      }
      return {
        mode: "recover", version, source, notes: changes.notes, integrity: published.dist.integrity,
        next: planCandidate(version, source, head),
      };
    }
  }
  if (tagCommit(version) !== source) throw new Error(`npm ${version} disagrees with Git tag ${tag(version)}`);
  return planCandidate(version, source, head) ?? { mode: "skip" };
}

function planCandidate(version, source, head) {
  const changes = releaseChanges(source, head);
  if (!changes) return null;
  const next = nextVersion(version, changes.bump);
  if (git("tag", "--list", tag(next))) throw new Error(`Unpublished tag ${tag(next)} already exists`);
  return { mode: "publish", version: next, source: head, notes: changes.notes };
}

function smoke(spec, version) {
  const folder = mkdtempSync(join(tmpdir(), "spyglass-cli-smoke-"));
  try {
    npm(["install", "--global", "--prefix", folder, "--registry", registry, "--ignore-scripts", "--no-audit", "--no-fund", spec]);
    const bin = join(folder, "bin", "spyglass");
    if (run(bin, ["--version"]) !== version) throw new Error("Installed CLI version differs from planned version");
    if (!run(bin, ["--help"]).includes("estimate [options]")) throw new Error("Installed CLI help is incomplete");
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

function pack(plan, output, metadata) {
  const folder = mkdtempSync(join(tmpdir(), "spyglass-cli-build-"));
  try {
    // Export the verified commit, independent of untracked workspace files.
    const archive = execFileSync("git", ["archive", plan.source, "cli", "public/install"], { maxBuffer: 32 * 1024 * 1024 });
    execFileSync("tar", ["-x", "-C", folder], { input: archive });
    const cwd = join(folder, "cli");
    npm(["ci", "--ignore-scripts"], cwd);
    npm(["run", "typecheck"], cwd);
    npm(["test"], cwd);
    npm(["version", plan.version, "--allow-same-version", "--no-git-tag-version", "--ignore-scripts"], cwd);
    const manifestPath = join(cwd, "package.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    // npm retains these fields when publishing a tarball. They allow a retry
    // to reconcile a publish that succeeded before GitHub release creation.
    manifest.gitHead = plan.source;
    manifest.spyglassRelease = true;
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
    const changelog = join(cwd, "CHANGELOG.md");
    const history = [`## ${plan.version}\n\n${plan.notes}`];
    const versions = stableVersions(metadata);
    for (let i = versions.length - 1; i > 0 && metadata.versions[versions[i]].spyglassRelease === true; i--) {
      const version = versions[i];
      const source = metadata.versions[version].gitHead;
      history.push(`## ${version}\n\n${notesFor(tagCommit(versions[i - 1]), source, version)}`);
    }
    writeFileSync(changelog, `# Changelog\n\n${history.join("\n\n")}\n\n${readFileSync(changelog, "utf8").replace(/^# Changelog\s*/, "")}`);
    const [packed] = JSON.parse(run("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", output], { cwd }));
    plan.file = packed.filename;
    plan.integrity = packed.integrity;
    smoke(join(output, plan.file), plan.version);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

async function waitForApi(source) {
  for (let attempt = 0; attempt < 24; attempt++) {
    if ((await github("branches/main")).commit.sha !== source) return false;
    const deployed = run("python3", ["scripts/deploy-prev.py", "cloudflare-api"]);
    if (shaPattern.test(deployed)) {
      // API deploys may record a commit newer than the initial shallow view.
      fetchOrigin(["--no-tags", "origin", "main"]);
      if (git("cat-file", "-t", deployed) === "commit" && !diff(deployed, source, apiInputs)) {
        console.log(`Cloudflare deployment ${deployed} matches the tested API inputs`);
        return true;
      }
    }
    console.log(`Waiting for the matching Cloudflare deployment (last reference: ${deployed})`);
    await setTimeout(15_000);
  }
  throw new Error("The tested API tree has not deployed successfully");
}

async function publishedVersion(plan) {
  // Registry propagation regularly takes minutes; 40s failed twice.
  // Progressive backoff, ~6 minutes total, then the scheduled
  // reconciliation run recovers tag/release without republishing.
  for (let attempt = 0; attempt < 12; attempt++) {
    const metadata = await registryMetadata();
    const packageVersion = metadata.versions[plan.version];
    if (packageVersion && metadata["dist-tags"].latest === plan.version) {
      if (packageVersion.gitHead !== plan.source || packageVersion.spyglassRelease !== true ||
          packageVersion.dist.integrity !== plan.integrity) {
        throw new Error(`npm ${plan.version} differs from the tested package`);
      }
      return;
    }
    await setTimeout(Math.min(60_000, 5_000 * 2 ** attempt));
  }
  throw new Error(`npm latest did not converge to ${plan.version}`);
}

const requiredChecks = [
  "Landing page", "API and local integration tests", "CLI build and tests", "Python engine tests",
];

// Branch rulesets are unavailable to a private repository on the free
// plan: the rules endpoint answers 403 "Upgrade to GitHub Pro or make
// this repository public" and the branch reports protected: false, even
// though the ruleset still exists. In that one case, verify the release
// source itself instead of the ruleset: it must have arrived through a
// pull request merged into main, with every required CI check green on
// that exact commit. The planner already anchors the source to the last
// published gitHead by ancestry, so a rewritten main cannot publish.
// Any other 403 (rate limit, token scope) still fails closed.
async function verifyMergedSource(source, fetchGithub) {
  if (!shaPattern.test(source ?? "")) {
    throw new Error("Branch rules are unavailable and the release source is not a commit SHA");
  }
  const pulls = await fetchGithub(`commits/${source}/pulls?per_page=100`);
  if (!pulls?.some((pull) => pull.merged_at && pull.base?.ref === "main")) {
    throw new Error(
      `Branch rules are unavailable for this repository plan and ${source} did not arrive ` +
      "through a pull request merged into main; refusing to publish");
  }
  const runs = (await fetchGithub(`commits/${source}/check-runs?per_page=100`))?.check_runs ?? [];
  const failing = requiredChecks.filter((name) => {
    const latest = runs.filter((run) => run.name === name).sort((a, b) => b.id - a.id)[0];
    return latest?.status !== "completed" || latest?.conclusion !== "success";
  });
  if (failing.length) {
    throw new Error(
      `Branch rules are unavailable for this repository plan and required checks are not green ` +
      `on ${source}: ${failing.join(", ")}`);
  }
  console.log(
    "Branch rules unavailable on this repository plan; verified merged pull request " +
    `and required CI checks on ${source} instead`);
}

export async function protectedMain(source, fetchGithub = github) {
  const branch = await fetchGithub("branches/main");
  let rules;
  try {
    rules = await fetchGithub("rules/branches/main?per_page=100");
  } catch (error) {
    if (!/HTTP 403: Upgrade to GitHub Pro or make this repository public/.test(error.message)) throw error;
    await verifyMergedSource(source, fetchGithub);
    return branch;
  }
  // Two-founder team: PRs are opened by the owner's account (agents push
  // with it), so a required second approval is pure friction. Protection
  // that matters here: PR required, status checks required, no force push.
  const prRequired = rules?.some((rule) => rule.type === "pull_request");
  const checksRequired = rules?.some((rule) => rule.type === "required_status_checks");
  const noForcePush = rules?.some((rule) => rule.type === "non_fast_forward");
  if (!branch?.protected || !prRequired || !checksRequired || !noForcePush) {
    throw new Error("Enable a main branch ruleset requiring pull requests, status checks and blocking force pushes before publishing");
  }
  return branch;
}

async function publish(plan, output) {
  await protectedMain(plan.source);
  if (!isAncestor(plan.source, git("rev-parse", "HEAD"))) throw new Error("Release source is outside protected main");
  if (plan.mode === "publish") {
    const tarball = join(output, plan.file);
    const integrity = `sha512-${createHash("sha512").update(readFileSync(tarball)).digest("base64")}`;
    if (integrity !== plan.integrity) throw new Error("Release tarball has changed since the build");
    if (!(await registryMetadata()).versions[plan.version]) {
      const apiReady = await waitForApi(plan.source);
      const current = await protectedMain(plan.source);
      if (!apiReady || current.commit.sha !== plan.source) {
        console.log("main advanced before npm publish; its successful CI will plan the release.");
        return;
      }
      npm(["publish", tarball, "--ignore-scripts", "--access", "public", "--registry", registry]);
    }
  }
  await publishedVersion(plan);
  smoke(`${packageName}@${plan.version}`, plan.version);
  fetchOrigin(["--tags", "origin"]);
  const ref = `refs/tags/${tag(plan.version)}`;
  const present = git("tag", "--list", tag(plan.version));
  if (present && tagCommit(plan.version) !== plan.source) throw new Error(`${ref} has an unexpected target`);
  const existing = await github(`releases/tags/${tag(plan.version)}`);
  if (existing?.draft) {
    throw new Error(`Unexpected draft exists for ${ref}`);
  }
  if (!existing) {
    const noteFile = join(output, "RELEASE_NOTES.md");
    writeFileSync(noteFile, plan.notes + "\n");
    run("gh", ["release", "create", tag(plan.version), "--repo", repository, "--target", plan.source,
      "--title", `Spyglass CLI ${plan.version}`, "--notes-file", noteFile], { stdio: "inherit" });
  }
  console.log(`Verified ${packageName}@${plan.version} and ${tag(plan.version)}`);
}

async function main() {
  const [command, directory = "."] = process.argv.slice(2);
  const output = resolve(directory);
  if (command === "publish") {
    if (process.env.GITHUB_REPOSITORY !== repository || process.env.GITHUB_REF !== "refs/heads/main" ||
        process.env.GITHUB_SHA !== git("rev-parse", "HEAD")) {
      throw new Error("Publishing requires the protected main release workflow");
    }
    const plan = JSON.parse(readFileSync(join(output, "plan.json"), "utf8"));
    if (process.env.GITHUB_EVENT_NAME !== "workflow_run") {
      // Manual/scheduled runs only reconcile an already-published version:
      // never publish a new one without CI success for this SHA.
      if (plan.mode !== "recover") {
        console.log("No pending release to recover; new versions publish after CI.");
        return;
      }
      delete plan.next;
    }
    await publish(plan, output);
    if (plan.next) await publish(plan.next, output);
    return;
  }
  if (command !== "prepare") throw new Error("Usage: node scripts/cli-release.mjs <prepare|publish> <output-dir>");
  const metadata = await registryMetadata();
  const plan = await planRelease(git("rev-parse", "HEAD"), metadata, (version) => github(`releases/tags/${tag(version)}`));
  if (process.env.GITHUB_EVENT_NAME && process.env.GITHUB_EVENT_NAME !== "workflow_run") {
    // Recovery-only runs must not pack (or fail on) the next candidate:
    // a broken unpublished package cannot block reconciling a published one.
    delete plan.next;
    if (plan.mode === "publish") plan.mode = "skip";
  }
  console.log(`CLI release plan: ${JSON.stringify(plan)}`);
  if (plan.mode !== "skip") {
    mkdirSync(output, { recursive: true });
    if (plan.mode === "publish") pack(plan, output, metadata);
    if (plan.next) pack(plan.next, output, metadata);
    writeFileSync(join(output, "plan.json"), JSON.stringify(plan, null, 2) + "\n");
  }
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `mode=${plan.mode}\n`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
