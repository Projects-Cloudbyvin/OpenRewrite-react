# Runbook

## 1. One-time setup

Installation, GitHub App, branch protection, Anthropic key and the deploy options are covered in [DEPLOYMENT.md](DEPLOYMENT.md). Day-to-day use (the `repos.txt` list, reviewing PRs) is in [USER_GUIDE.md](USER_GUIDE.md).

## 2. Running a wave

Add the wave's repositories to `repos.txt` under a comment header (e.g. `# --- Wave 2 ---`). The running service queues them within `REPOS_FILE_POLL_SEC`; on Kubernetes, update the `migrator-repos` ConfigMap first. Check progress with `node packages/service/dist/cli.js list` or the dashboard.

Watch the dashboard. When the wave is done:

- **PR opened (ready):** owners review and merge.
- **PR opened (draft, `needs-human`):** owners finish the "Still to do" list on the same branch. The bot will not overwrite their commits.
- **Blocked:** the branch has human commits. Merge or close that PR, delete the branch, then retry.
- **Failed:** read `/jobs/:id/log`. Common causes are below.
- **No changes:** already on React 19, or no React dependency.

Retry a job: `POST /api/jobs/:id/retry`.

## 3. Common failures

| Symptom in log | Cause | Fix |
|---|---|---|
| `Baseline install failed` | Repo doesn't install on a clean machine (private registry, native deps, engines) | Mount `.npmrc`; add build tools to the image; or fix the repo first |
| `Install after upgrade failed` | Peer-dependency conflict with React 19 (old libraries) | Upgrade the library in the repo first, or add an override; retry |
| `recipes failed` | Parser error on unusual syntax | Run `node packages/recipes/dist/runner/run-local.js --dry-run <clone>` locally and file a recipe bug |
| GitHub `403` / `404` | App not installed on the repo, or missing permission | Install the app or fix its permissions |
| Agent `stopped without reporting` | Iteration cap hit | Raise `AGENT_MAX_ITERATIONS` for that run, or leave it to a human |
| Agent error / `refusal` | API error or the request was declined | The PR still opens as a draft with the items listed; retry later |

## 4. Operations

- **Restarts are safe.** Jobs that were running are re-queued at startup. `SIGTERM` waits for running jobs; give the container a long grace period.
- **Data** lives in `DATA_DIR`: `jobs.sqlite`, `reports/<id>/`, and `work/` (temporary clones, removed after each job). Back up `jobs.sqlite` and `reports/`.
- **Cost:** `grep "agent:" data/reports/*/job.log` lists the turns and tokens per repo.
- **Rotate secrets:** update the secret and restart. GitHub App installation tokens are short-lived and refreshed automatically.
- **Stop everything:** scale to 0 or `docker compose stop`. Queued jobs stay queued.
