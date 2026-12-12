# Runbook

## 1. One-time setup

### GitHub App (recommended over a PAT)

1. Org settings → Developer settings → GitHub Apps → **New GitHub App**. No webhook.
2. Repository permissions: **Contents: Read & write**, **Pull requests: Read & write**, **Metadata: Read**. Nothing else; in particular no Administration permission.
3. Install it on the target repositories (or all repositories) and generate a private key.
4. Set `GITHUB_APP_ID` and `GITHUB_APP_PRIVATE_KEY_FILE` (mounted secret).

GitHub Enterprise Server: set `GITHUB_API_URL=https://<host>/api/v3` and `GITHUB_WEB_URL=https://<host>`.

For a pilot, a fine-grained PAT with the same permissions on the pilot repos works (`GITHUB_TOKEN`).

### Branch protection (required)

Create an org-level ruleset for the default branch: require a pull request with ≥1 approval, require status checks, dismiss stale approvals on push, and no bypass for the app. See docs/APPROACH.md, "Human review is enforced by the host".

Create the labels `react-19`, `automated-migration` and `needs-human` (GitHub creates missing labels on first use; creating them up front lets you pick colors).

### Anthropic

Create an API key for a dedicated workspace with a spend limit, and set `ANTHROPIC_API_KEY`. If your organization uses zero data retention, also set `AGENT_MESSAGE_THREADS=false`.

### Deploy

- Single host: `docker compose up -d --build` (see `docker-compose.yml`).
- Kubernetes: edit and apply `deploy/k8s/migrator.yaml`. It runs one replica with a PVC; the `Recreate` strategy is intentional.

Sizing: each concurrent job needs about 1 CPU and 2 GB RAM, plus disk for one clone and `node_modules`. Start with `CONCURRENCY=2`, then raise it.

The workers need outbound access to your git host, your npm registry (a private registry needs `NPM_CONFIG_USERCONFIG` mounted) and `api.anthropic.com`.

## 2. Running a wave

```bash
# repos.txt: one "owner/name" per line
jq -R -s 'split("\n") | map(select(length>0)) | {repos: .}' repos.txt \
  | curl -X POST "$URL/api/jobs" -H "Authorization: Bearer $API_TOKEN" -H 'Content-Type: application/json' -d @-
```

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
