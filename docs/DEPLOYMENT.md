# Deployment guide

How to run the service on your own infrastructure. Pick **one** of the options in §4. Sections 1–3 apply to all of them.

| Option | Good for | State |
|---|---|---|
| A. Laptop or CI runner (`run`) | Pilot, small batches | Lives on the machine running it |
| B. Docker Compose on one VM | Most teams: simple, one box | Docker volume |
| C. Kubernetes | Teams that already run everything on k8s | PersistentVolume |

The service is one process that serves the API and dashboard and runs the workers. It uses one replica. You scale it with `CONCURRENCY` and machine size, not with more replicas. The job store is SQLite; see APPROACH.md "Extending" for moving to Postgres.

## 1. Requirements

**Machine:** about 1 CPU and 2 GB RAM per concurrent job, plus 2 GB for the service. Disk needs about 5 GB per concurrent job (clone plus `node_modules`, deleted after each job), plus room for reports (roughly 1 MB per repo).

| Concurrency | Suggested size |
|---|---|
| 2 (pilot) | 4 vCPU / 8 GB / 50 GB |
| 4–6 (waves) | 8 vCPU / 16 GB / 100 GB |
| 8–12 | 16 vCPU / 32 GB / 200 GB |

**Outbound network:**

| Destination | Why |
|---|---|
| Your git host (`github.com` / GHES host), HTTPS 443 | Clone, push, PR API |
| Your npm registry (`registry.npmjs.org` or private) | Installing each repo's dependencies |
| `api.anthropic.com`, HTTPS 443 | Agent (only if `ANTHROPIC_API_KEY` is set) |

No inbound access is needed except to reach the dashboard and API. Keep that on your private network or behind SSO (§5).

## 2. GitHub access

### Pilot: fine-grained personal access token

GitHub → Settings → Developer settings → Fine-grained tokens. Select the pilot repositories and grant **Contents: Read and write**, **Pull requests: Read and write** (Metadata: Read is automatic). Set `GITHUB_TOKEN`.

### Rollout: GitHub App (recommended)

1. Organization → Settings → Developer settings → GitHub Apps → **New GitHub App**.
   - Name: e.g. `react19-migration-bot`. Homepage: any internal URL. **Uncheck Webhook.**
   - Repository permissions: **Contents: Read & write**, **Pull requests: Read & write**, **Metadata: Read**. Nothing else.
2. Create the app, then **Generate a private key** (downloads a `.pem`).
3. **Install App** → on the organization → all repositories, or the ones you will migrate.
4. Configure the service: `GITHUB_APP_ID=<App ID>` and `GITHUB_APP_PRIVATE_KEY_FILE=/secrets/github-app.pem`, with the file mounted read-only.

The service creates short-lived installation tokens itself and refreshes them.

**GitHub Enterprise Server:** additionally set `GITHUB_API_URL=https://<host>/api/v3` and `GITHUB_WEB_URL=https://<host>`.

### Anthropic (optional)

Create a key in a dedicated workspace with a monthly spend limit. Set `ANTHROPIC_API_KEY`. If your organization has zero data retention, set `AGENT_MESSAGE_THREADS=false`.

## 3. Require human review on the target repositories

Do this before the first real run. The service never merges, but branch protection guarantees nobody merges a bot PR without review.

Organization → Settings → Rules → Rulesets → **New branch ruleset**:

- Target: default branch of all (or the migrated) repositories.
- ✅ Require a pull request before merging → required approvals **≥ 1**, ✅ dismiss stale approvals when new commits are pushed.
- ✅ Require status checks to pass (your existing CI).
- Bypass list: **do not** add the GitHub App.
- Optionally ✅ require review from Code Owners.

## 4. Install

### Option A: laptop or CI runner

```bash
git clone git@github.com:Projects-Cloudbyvin/OpenRewrite-react.git && cd OpenRewrite-react
npm ci && npm run build
cp .env.example .env && $EDITOR .env
set -a; source .env; set +a
node packages/service/dist/cli.js run        # processes new entries in repos.txt, then exits
```

**As a scheduled CI job.** Keep `DATA_DIR` on a persistent disk or cache. Otherwise the job history is lost and repos from `repos.txt` are processed again on every run. Example GitHub Actions job on a self-hosted runner:

```yaml
on: { workflow_dispatch: {}, schedule: [{ cron: "0 2 * * 1-5" }] }
jobs:
  migrate:
    runs-on: [self-hosted, linux]
    timeout-minutes: 360
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 24 }
      - run: npm ci && npm run build
      - run: node packages/service/dist/cli.js run
        env:
          API_TOKEN: ${{ secrets.MIGRATOR_API_TOKEN }}
          GITHUB_TOKEN: ${{ secrets.MIGRATOR_GITHUB_TOKEN }}   # not the workflow's own GITHUB_TOKEN
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
          DATA_DIR: /var/lib/react19-migrator                  # persistent on the runner
```

### Option B: Docker Compose on a VM

```bash
# on the VM (Docker Engine + Compose plugin installed)
git clone git@github.com:Projects-Cloudbyvin/OpenRewrite-react.git && cd OpenRewrite-react
cp .env.example .env && $EDITOR .env           # API_TOKEN, GitHub, Anthropic, PUBLIC_URL, CONCURRENCY
mkdir -p secrets && cp ~/github-app.pem secrets/ && chmod 600 secrets/github-app.pem   # if using an App
#   then uncomment the secrets volume line in docker-compose.yml and set
#   GITHUB_APP_PRIVATE_KEY_FILE=/secrets/github-app.pem in .env
docker compose up -d --build
docker compose logs -f                          # "listening on :8080"
```

- `repos.txt` on the VM is mounted into the container. Edit it (or `git pull` a version committed by your team) and the service picks up new lines within `REPOS_FILE_POLL_SEC`.
- The port is bound to `127.0.0.1:8080`. Reach it through a reverse proxy (§5) or an SSH tunnel: `ssh -L 8080:localhost:8080 vm`.
- Data (job database, reports) lives in the `migrator-data` volume.

### Option C: Kubernetes

1. **Build and push the image** to your registry:
   ```bash
   docker build -t registry.example.com/react19-migration-agent:0.1.0 .
   docker push registry.example.com/react19-migration-agent:0.1.0
   ```
2. **Edit `deploy/k8s/migrator.yaml`:** set the image, the ConfigMap values (`PUBLIC_URL`, `CONCURRENCY`, GHES URLs) and resources. Use the PVC size from §1.
3. **Create secrets** without committing them (delete the placeholder Secret from the YAML first):
   ```bash
   kubectl create namespace react19-migration
   kubectl -n react19-migration create secret generic migrator-secrets \
     --from-literal=API_TOKEN=$(openssl rand -hex 32) \
     --from-literal=ANTHROPIC_API_KEY=sk-ant-... \
     --from-literal=GITHUB_APP_ID=123456 \
     --from-file=github-app.pem=./github-app.pem
   ```
4. **Apply** and load the repository list:
   ```bash
   kubectl apply -f deploy/k8s/migrator.yaml
   kubectl -n react19-migration create configmap migrator-repos --from-file=repos.txt \
     --dry-run=client -o yaml | kubectl apply -f -
   kubectl -n react19-migration rollout status deploy/migrator
   ```
5. **Update the list later** by re-running the `configmap` command. Kubernetes refreshes the file in the pod within about a minute, and the service queues the new entries.

Keep `replicas: 1` and `strategy: Recreate`, since SQLite must not be shared by two pods. The long `terminationGracePeriodSeconds` lets running migrations finish during a rollout.

## 5. Expose the dashboard safely

The dashboard and API are protected by `API_TOKEN`. Don't publish them on the internet anyway.

- **Internal only:** a private load balancer or ingress reachable over VPN.
- **With SSO (recommended):** put an authenticating proxy in front, such as oauth2-proxy, Cloudflare Access, Google IAP or your ingress's OIDC auth. Example nginx snippet behind oauth2-proxy:
  ```nginx
  location / {
      auth_request /oauth2/auth;
      proxy_pass http://127.0.0.1:8080;
      proxy_read_timeout 120s;
  }
  ```
- Use **HTTPS** at the proxy, and set `PUBLIC_URL` to that URL so PR descriptions link to the reports.

## 6. Verify the deployment

```bash
curl -s https://<host>/healthz                                  # {"ok": true}
curl -s https://<host>/api/stats -H "Authorization: Bearer $API_TOKEN"
```

Then do a first real run with **one** repository you own:

1. Add it to `repos.txt` (or the ConfigMap).
2. Watch the dashboard: queued → running (steps) → `pr_opened`.
3. Open the PR on GitHub. Check the two commits, the description, and that the ruleset blocks merging without approval.

If it fails, the job log (`/jobs/<id>/log`) shows the step and error. See RUNBOOK.md §3.

## 7. Upgrade, back up, roll back

- **Upgrade:** `git pull` → `docker compose up -d --build`, or build a new image tag → `kubectl set image …`. Running jobs finish first (graceful shutdown). Jobs that were interrupted are queued again on start.
- **Back up** `DATA_DIR`: `jobs.sqlite` (history) and `reports/`. Use the volume snapshot, or `sqlite3 jobs.sqlite ".backup backup.sqlite"`. The temporary `work/` directory doesn't need backing up.
- **Roll back:** deploy the previous image or tag. The database schema is created automatically and is backwards compatible within 0.x.
- **Rotate secrets:** update `.env` or the Secret and restart. Revoking the GitHub App key or token stops all pushes immediately.

## 8. Security checklist before rollout

- [ ] Branch ruleset requires ≥ 1 approval; the bot is not on the bypass list (§3)
- [ ] The GitHub App has only Contents, Pull requests and Metadata permissions
- [ ] Dashboard not reachable from the internet; SSO in front (§5)
- [ ] Anthropic workspace has a spend limit; `AGENT_MESSAGE_THREADS=false` if you use zero data retention
- [ ] Egress limited to the git host, npm registry and `api.anthropic.com` (§1)
- [ ] Read "Known limit" in APPROACH.md → Security model. Repo install and test scripts run in the service container. Before migrating code you don't trust, move those steps into a per-job sandbox.
- [ ] Legal has confirmed the OpenRewrite (Moderne Source Available) licence covers your use
