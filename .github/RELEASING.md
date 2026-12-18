# Spyglass releases

## One-time setup

1. In GitHub, protect `main` with an active branch ruleset. Require pull requests and the four CI checks from GitHub Actions (Landing page, API and local integration tests, CLI build and tests, Python engine tests). Block force pushes. Approval is deliberately not required: this is a two-founder team whose PRs are opened by the owner's account (agents push with it), so a required second approval would be pure friction — the protection that matters is PRs, status checks, and no force pushes. The publication job checks that GitHub reports the branch as protected and that active rules require pull requests and status checks and block force pushes. Branch rulesets are unavailable to a private repository on the free plan (the rules endpoint answers 403 and the branch reports unprotected); in that one case the job instead verifies the release commit itself — it must have arrived through a pull request merged into `main`, with the four CI checks green on that exact commit, anchored by ancestry to the last published version. Making the repository public again, or upgrading the plan, restores the ruleset check automatically.
2. Create the GitHub environment `npm-production`. Restrict deployment branches to the branch `main`. Leave environment reviewers unset.
3. In the npm settings for `@spyglass-ai/cli`, set the GitHub Actions trusted publisher to owner `santleme`, repository `spyglass`, workflow file `publish-cli.yml`, and environment `npm-production`. Allow the publish operation. Use GitHub-hosted runners. After the first successful OIDC release, disable publishing via traditional npm tokens if nothing else uses them.

Complete setup before merging the release workflow. npm accepts the OIDC identity from the publishing job, so no npm secret is needed in GitHub. The initial reference is the existing `cli-v0.4.2` tag, whose commit matches the registry's `gitHead`.

- [GitHub branch protection](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches)
- [GitHub deployment environments](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments)
- [npm Trusted Publishing](https://docs.npmjs.com/trusted-publishers/)

## What runs after merge

The `CI` workflow tests the merged commit. Its successful `main` push run can start `Publish CLI` when the tested SHA matches the workflow's source SHA. A newer merge gets its own CI run. Only the publish job gets OIDC and GitHub Release permissions.

CLI releases are calculated against the last publicly published version. Changes in shipped source, manifests, the build configuration, or the package's docs, skill and license trigger a release. Tests and external files alone do not. The CLI currently builds from `cli/src` and has no shared source outside that directory. Add any new shared build input to `cliInputs` in `scripts/cli-release.mjs`. The public install script is included as a test fixture.

Use Conventional Commits for CLI changes. Use `!` in the Conventional Commit header for a breaking change, or start a final footer paragraph with `BREAKING CHANGE:`. Breaking changes bump major, `feat` bumps minor and other distributed changes bump patch. Squash merge titles or the source commits of regular merges supply the release notes. The changelog and package version are generated in the tarball and the notes go in the GitHub Release. The workflow writes no commits to `main`. This keeps release recovery independent of Semantic Release’s normal tag-before-publish sequence and avoids a second merge for version metadata.

The pipeline builds and tests the package, packs it, and installs the tarball in a fresh prefix. Before publishing it checks that the deployed Cloudflare API inputs match the tested release commit. The publish job checks out with `persist-credentials: false`, so no token sits in `.git/config` during the npm publish step; the two fetches the release script needs (the deployed API commit and the release tags) authenticate individually with an `extraheader` passed through the child process environment, scoped to `github.com`, and refuse to run without `GH_TOKEN` instead of fetching anonymously — anonymous fetch stopped working when the repository became private. Keep the API backward compatible with the npm CLI already in use during rollout. Breaking API changes need a parallel or transitional contract. The workflow verifies the npm dist-tag, source commit and package integrity, then installs the public version and creates the matching GitHub Release and tag.

Cloudflare, Modal and Vercel retain their existing deploy workflows and last-deployed comparisons. A CLI-only change does not trigger their builds. A change to the public copy of the skill does trigger a site deploy.

## Dry-run and recovery

From a clean checkout based on `main`, with full history and tags, run:

```sh
GH_TOKEN="$(gh auth token)" node scripts/cli-release.mjs prepare "$(mktemp -d)"
```

This reads the public registry and GitHub, prints the plan, and builds and installs the candidate locally when there is one. It uses no publishing permissions. The published artifact is the tested tarball from the same workflow run.

If npm already accepted a version, a rerun or the next successful main CI reconciles its source and integrity, repeats the public installation smoke and completes the GitHub Release. If npm has not accepted the version, the planner derives it again from the latest registry version. Re-run the **whole** Publish CLI workflow after fixing a transient deployment or registry error so it rebuilds the plan. The workflow rejects an unexpected registry version, tag conflict or API deployment mismatch rather than overwriting an existing version.
