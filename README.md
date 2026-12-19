# spyglass

Annotate images and videos by naming what to find. Private beta, by invitation; invited accounts can top up balance (US$20 for R$99 by Pix or US$20 by card).

| Folder | What it is | Runs on |
|---|---|---|
| `src/` | Landing page (Next.js) | Vercel |
| `api/` | Accounts, balance, jobs, invite links | Cloudflare Workers, D1, R2 |
| `engine/` | Frame selection, SAM 3, dataset export | Modal (GPU) |
| `cli/` | The `spyglass` command and the agent skill | The user's machine |

```bash
npm install && npm run dev     # landing page on http://localhost:3000; see .env.example
npm run lint && npm run build
```

## Run everything locally

Order: engine first (it is the runner the API dispatches to), then the API, then the CLI against it; the
landing page is independent and can run any time.

1. Engine — [`engine/README.md`](engine/README.md): local CPU run and tests, no GPU or cost.
2. API — [`api/README.md`](api/README.md): `npm ci`, fill `api/.dev.vars` from `.dev.vars.example`
   (`RUNNER_URL` points at the engine runner), then `npm run dev -- --local --port 8787`.
3. CLI — [`cli/README.md`](cli/README.md): `npm ci && npm test` for development; point a built CLI at the
   local API with `SPYGLASS_API=http://127.0.0.1:8787`.
4. Landing — `npm install && npm run dev` above (http://localhost:3000).

Local verification is split by component: `npm run test:api` starts a local Wrangler/D1 integration fixture,
`npm run test:cli` builds and tests the CLI, and `npm run test:engine` runs the CPU-only Python tests (requires
its development dependencies and ffmpeg); `npm run test:all` runs all four suites in sequence (each
component's dependencies must be installed first). `npm run typecheck:api` and `npm run typecheck:cli` check the two
TypeScript packages. CI runs these checks independently alongside the landing-page lint and production build.

The site deploys from GitHub Actions (`.github/workflows/vercel.yml`), not Vercel's Git
integration, so pushes that don't change site files never spend deployment quota: pushes
to `main` deploy as production when site files changed since its last successful
deployment, and previews for other branches are triggered manually via `workflow_dispatch`
on that branch. It needs three repository secrets:
`VERCEL_TOKEN`, `VERCEL_ORG_ID` and `VERCEL_PROJECT_ID`.
The API and the GPU service deploy automatically from GitHub Actions on every push to
`main` that touches `api/` or `engine/` (`.github/workflows/deploy.yml`). It needs four
repository secrets: `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `MODAL_TOKEN_ID` and
`MODAL_TOKEN_SECRET`.

What agents read is mostly in `public/`: `llms.txt`, `auth.md`, `skill.md` (same as `cli/SKILL.md`),
`index.md`, `robots.txt`, `sitemap.xml`, `install` and `install.ps1`, the discovery manifests in
`.well-known/` (`ard.json`, `ai-catalog.json`), and `docs/` — the Markdown source of every docs page.
`/docs.md` and `/llms-full.txt` are not files there; they are routes in `src/app/` generated from
those docs pages.

`api/`, `engine/`, `cli/` and `benchmarks/` each have their own README. The CLI is published to npm as `@spyglass-ai/cli`
(`npm install -g @spyglass-ai/cli`). Package changes release automatically after a
successful CI run on `main`. See the [release guide](.github/RELEASING.md) for
Conventional Commits, one-time Trusted Publishing setup and recovery.

Licensing is per component — the CLI is Apache-2.0, the engine and API are
proprietary. See `LICENSING.md`.
