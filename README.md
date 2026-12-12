# react19-migration-agent

A self-hosted service that upgrades React 18 repositories to React 19 and opens a **pull request per repository for human review**. It never merges.

```
repo list ──► queue ──► worker: clone → install → baseline typecheck/tests
                              → OpenRewrite recipes (deterministic codemod + dependency bump)  ── commit 1
                              → Claude agent fixes what the codemod flagged                    ── commit 2
                              → independent re-verification (rescan, typecheck, tests)
                              → push branch → open PR (draft + "needs-human" if anything is left)
                                                        │
                                       human reviews, approves, merges
```

- **Deterministic first.** OpenRewrite recipes do the mechanical work identically in every repo.
- **Agent second, and constrained.** Claude only sees the leftover items. It can read, search and edit source files, and run the typecheck. It cannot run shell commands, touch `package.json`, lock files or CI, or push.
- **Never trusted blindly.** After the agent finishes, the service rescans and typechecks itself. The PR states exactly what is left.
- **Humans merge.** Branch protection on the git host enforces review; the bot has no merge code path.

## Documentation

| Doc | For |
|---|---|
| [docs/USER_GUIDE.md](docs/USER_GUIDE.md) | **Start here.** Install, try it locally, manage `repos.txt`, run, track progress, review PRs |
| [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) | Deploying on a CI runner, Docker Compose VM or Kubernetes; GitHub App; branch protection; SSO |
| [docs/RUNBOOK.md](docs/RUNBOOK.md) | Operating it: waves, failures, backups |
| [docs/APPROACH.md](docs/APPROACH.md) | Design, security model, rollout plan, extending |

## Layout

| Path | What |
|---|---|
| `packages/recipes` | OpenRewrite recipes for React 18 → 19 (TypeScript), a local runner, and the HTML diff report |
| `packages/service` | The service: job queue (SQLite), worker pool, migration pipeline, Claude agent, GitHub integration, API, dashboard |
| `Dockerfile`, `docker-compose.yml` | Single-host deployment |
| `deploy/k8s/migrator.yaml` | Kubernetes deployment |
| `repos.txt` | **The list of repositories to migrate**: add one per line; the service tracks it |
| `.env.example` | Every configuration option, documented |

## Quick start (local trial, no GitHub, no API key)

```bash
npm install && npm run build
export API_TOKEN=$(openssl rand -hex 16) GIT_HOST=local DATA_DIR=./data
echo /path/to/some-react18-repo >> repos.txt                         # any local git repo
node packages/service/dist/cli.js run                               # processes new entries in repos.txt
cat data/local-prs/*.md                                             # the PR it would open
open data/reports/1/report.html                                     # side-by-side diff report
```

With no `ANTHROPIC_API_KEY`, the agent step is skipped ("codemod-only mode") and the flagged items are listed in the PR as to-dos.

## Run against GitHub

```bash
cp .env.example .env     # set API_TOKEN, GITHUB_TOKEN (or GitHub App), ANTHROPIC_API_KEY
docker compose up -d --build
echo "acme/web-app" >> repos.txt     # picked up by the running service within a minute
open "http://localhost:8080/?token=$API_TOKEN"     # dashboard
```

Or one-shot from a CI runner or laptop: `node packages/service/dist/cli.js run`. Repositories can also be queued over the API (below).

## API

All routes need `Authorization: Bearer $API_TOKEN` (the browser dashboard: open `/?token=…` once to set a cookie).

| Method | Path | |
|---|---|---|
| `POST` | `/api/jobs` | `{"repos": ["owner/name", …]}` (up to 5,000 per call). Skips repos that already have an active job. |
| `GET` | `/api/jobs?status=…` | List jobs (`queued`, `running`, `pr_opened`, `no_changes`, `blocked`, `failed`) |
| `GET` | `/api/jobs/:id` | One job, with its summary |
| `POST` | `/api/jobs/:id/retry` | Queue a finished job again |
| `GET` | `/jobs/:id/report` · `/jobs/:id/log` | HTML diff report · job log |
| `GET` | `/api/stats` | Counts per status |
| `GET` | `/healthz` | Liveness (no auth) |

## Develop

```bash
npm install
npm run build
npm test                                          # recipes (15) + service unit/agent tests (20)
E2E=1 E2E_REMOTES=/dir/with/bare/repos npx jest -w packages/service test/e2e.test.ts   # full pipeline
```

The agent tests use the real Anthropic SDK tool runner against a scripted HTTP backend (`test/fake-anthropic.ts`), so they need no API key and no network.

## Licensing

`@openrewrite/rewrite` is published under the Moderne Source Available License. Have legal confirm that internal use fits it before rollout. This repository's own code is the client's (`UNLICENSED`, private).
