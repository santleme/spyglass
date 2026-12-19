#!/bin/sh
# Decide whether this push needs a Vercel deployment.
# Usage: vercel-triage.sh <previous-deployment-sha|none|unknown>
#   <sha>    last actual deployment of this branch: diff against it
#   none     confirmed never deployed: first-preview merge-base test
#   unknown  reference undetermined: deploy, never guess "never deployed"
#            (a stale preview surviving a site revert is worse than quota)
# Env: FORCE_DEPLOY=1 forces a deployment (workflow_dispatch).
#      BRANCH is the pushed branch name.
# Writes deploy=true|false to $GITHUB_OUTPUT when set; always prints why.
# A cancelled ignoreCommand build still spends Hobby quota, and GitHub's
# paths filter compares a PR against its base (three-dot), which both
# redeploys on API-only pushes and misses site reverts. Comparing site
# paths against the last actual deployment of this branch gets both right.
set -u

SITE_PATHS="src public package.json package-lock.json next.config.ts next.config.js next.config.mjs tsconfig.json vercel.json .vercelignore .github/workflows/vercel.yml scripts/vercel-triage.sh scripts/vercel-prev-deployed.sh"
PREV="${1:-}"
HEAD_SHA="$(git rev-parse HEAD)"

decide() {
  echo "$2"
  if [ -n "${GITHUB_OUTPUT:-}" ]; then echo "deploy=$1" >> "$GITHUB_OUTPUT"; fi
  exit 0
}

# Site files differ between two trees? 0 = identical, 1 = differ, else error.
site_diff() {
  # shellcheck disable=SC2086
  git diff --quiet "$1" "$2" -- $SITE_PATHS
}

if [ "${FORCE_DEPLOY:-}" = "1" ]; then
  decide true "Manual dispatch: deploying."
fi

if [ "$PREV" = "unknown" ] || [ -z "$PREV" ]; then
  decide true "Previous deployment reference unknown: deploying to be safe."
fi

if [ "$PREV" = "none" ]; then
  if [ "${BRANCH:-}" = "main" ]; then
    decide true "No previous successful deployment of main: deploying production."
  fi
  # First run for this branch: a preview is only worth quota if the branch
  # changes site files relative to where it forked from main.
  BASE="$(git merge-base origin/main HEAD 2>/dev/null)" || BASE=""
  if [ -z "$BASE" ]; then
    decide true "No previous run and no merge-base with main: deploying to be safe."
  fi
  site_diff "$BASE" "$HEAD_SHA"
  case $? in
    0) decide false "First run for branch and no site changes vs main: skipping preview." ;;
    1) decide true "First run for branch with site changes vs main: deploying preview." ;;
    *) decide true "Diff failed: deploying to be safe." ;;
  esac
fi

if [ "$PREV" = "$HEAD_SHA" ]; then
  decide false "This exact commit already deployed successfully: skipping."
fi

if ! git cat-file -e "$PREV^{commit}" 2>/dev/null; then
  decide true "Previous deployed commit $PREV is unreachable (force-push?): deploying."
fi

site_diff "$PREV" "$HEAD_SHA"
case $? in
  0) decide false "No site changes since last successful deployment ($PREV): skipping." ;;
  1) decide true "Site files changed since last successful deployment ($PREV): deploying." ;;
  *) decide true "Diff failed: deploying to be safe." ;;
esac
