# User guide

This guide takes you from a fresh clone to reviewed React 19 pull requests. For installing the service on servers or Kubernetes, see [DEPLOYMENT.md](DEPLOYMENT.md). For day-2 operations and troubleshooting, see [RUNBOOK.md](RUNBOOK.md).

## 1. What this tool does

You list repositories in `repos.txt`. For each one, the service:

1. clones it and records the current state (type errors, tests),
2. runs the OpenRewrite recipes (mechanical React 19 changes plus the dependency bump),
3. lets Claude fix what the recipes flagged, if an Anthropic key is configured,
4. checks the result itself, then pushes a `react-19-upgrade` branch and opens a pull request.

You review and merge the PRs. The tool never merges.

| PR you get | Meaning | What you do |
|---|---|---|
| **Normal PR** ("chore: upgrade to React 19") | Nothing known is left: no new type errors, tests no worse than before | Review the two commits, check the app, merge |
| **Draft PR** ("… (needs work)", label `needs-human`) | Some items need a person; they are listed under **Still to do** | Fix those items on the same branch, mark it ready, merge |

## 2. Prerequisites

- Node.js 24 (22.13 or newer works), npm, and git. Or just Docker.
- For real repositories: GitHub access (a token or GitHub App; see [DEPLOYMENT.md §2](DEPLOYMENT.md#2-github-access)).
- Optional: an Anthropic API key for the agent. Without it, the tool runs in **codemod-only mode**: recipes still run and PRs still open, and the flagged items are listed for humans.

## 3. Install

```bash
git clone git@github.com:Projects-Cloudbyvin/OpenRewrite-react.git
cd OpenRewrite-react
npm install
npm run build
cp .env.example .env        # then edit .env (see below)
```

The minimum `.env` for real GitHub repositories:

```bash
API_TOKEN=<openssl rand -hex 32>
GIT_HOST=github
GITHUB_TOKEN=<fine-grained token: Contents RW + Pull requests RW on the repos>
ANTHROPIC_API_KEY=<optional>
```

Load it before running commands: `set -a; source .env; set +a`. Docker Compose loads it for you.

## 4. Try it first without touching GitHub

Local mode works on local git repositories and writes the "PR" to a file, so you can see exactly what would happen.

```bash
export API_TOKEN=$(openssl rand -hex 16) GIT_HOST=local DATA_DIR=./data-trial
git clone --bare git@github.com:your-org/some-react18-app.git /tmp/trial/some-react18-app.git
echo "/tmp/trial/some-react18-app.git" >> repos.txt
node packages/service/dist/cli.js run
cat data-trial/local-prs/some-react18-app.md         # the PR description
open data-trial/reports/1/report.html                # side-by-side diff
git --git-dir /tmp/trial/some-react18-app.git log --oneline react-19-upgrade
```

Remove the trial line from `repos.txt` afterwards.

## 5. Manage the repository list (`repos.txt`)

`repos.txt` at the root of the repository is the list of everything the tool tracks. Add repositories one by one as you go:

```text
# --- Pilot ---
acme/web-app          # owner: team-frontend
acme/admin-portal

# --- Wave 1 ---
acme/marketing-site
# acme/legacy-checkout   ← commented out: not yet
```

Rules:

- One repository per line: `owner/name` (or a full `https://` URL on your GitHub host).
- `#` starts a comment. Use comments for owners, waves and notes.
- **Adding a line queues that repository once.** Repositories already processed are not re-run just because they are still in the file, so you can keep the whole history in it.
- To **pause** a repository, comment it out before it starts.
- **Removing a line** does not cancel a running job or close its PR.
- To **re-run** a repository (after fixing an install problem, say), use Retry (§7).

Commit `repos.txt` to git, so the history shows who added which repository and when.

## 6. Run it

Pick one of three ways.

**A. One-off, from your laptop or a CI runner.** This processes the new entries in `repos.txt`, then exits:

```bash
node packages/service/dist/cli.js run
```

**B. As a service.** It keeps running and watches `repos.txt`. Each new line is picked up within `REPOS_FILE_POLL_SEC` seconds (default 60):

```bash
node packages/service/dist/cli.js serve        # or: docker compose up -d
```

**C. Through the API**, from other tools. Repos queued this way don't have to be in `repos.txt`:

```bash
curl -X POST localhost:8080/api/jobs -H "Authorization: Bearer $API_TOKEN" \
     -H 'Content-Type: application/json' -d '{"repos": ["acme/web-app"]}'
```

## 7. Track progress

| Want to… | Do |
|---|---|
| See every repo in `repos.txt` with its status and PR link | `node packages/service/dist/cli.js list` |
| See totals | `node packages/service/dist/cli.js status` |
| Use the dashboard | Open `http://<host>:8080/?token=<API_TOKEN>` once (it sets a cookie), then `http://<host>:8080/` |
| Read the diff report or log for one repo | Dashboard → **report** / **log**, or `/jobs/<id>/report`, `/jobs/<id>/log` |
| Re-run a repo | `curl -X POST <host>:8080/api/jobs/<id>/retry -H "Authorization: Bearer $API_TOKEN"` |

Statuses:

| Status | Meaning |
|---|---|
| `queued` / `running` | Waiting / in progress (the dashboard shows the current step) |
| `pr_opened` | Done; a PR (normal or draft) is open |
| `no_changes` | Already on React 19, or no React dependency |
| `blocked` | The `react-19-upgrade` branch has commits from a person; the bot won't overwrite them |
| `failed` | Something broke (often install); the log says what. Fix it, then retry |

## 8. Review a PR

Each PR has two commits:

1. `chore(react-19): codemod and dependency upgrade`: deterministic recipe output plus `package.json` and lock file.
2. `fix(react-19): resolve flagged items`: Claude's edits. **Review this one line by line.**

The PR description lists what each step changed, the typecheck and test results before and after, and anything still to do. A checklist reminds the reviewer to start the app and check the main flows.

If you push your own fixes to the branch, the tool treats the branch as yours from then on. A later run reports `blocked` instead of overwriting it.

## 9. Recommended rollout

1. **Pilot:** add your 4 pilot repos to `repos.txt` and run. Have their owners review the PRs. Tune the recipes and agent prompt from what they find.
2. **Wave 1:** about 50 repositories across teams and package managers (npm, yarn, pnpm).
3. **Later waves:** 200–500 per wave, grouped with comment headers in `repos.txt`.
4. Work through draft PRs and failures using the dashboard filters.

Before rollout, turn on branch protection so a human approval is required ([DEPLOYMENT.md §3](DEPLOYMENT.md#3-require-human-review-on-the-target-repositories)).

## 10. Configuration you may want to change

All settings live in `.env`; `.env.example` documents each one. The common ones:

| Setting | Default | Why change it |
|---|---|---|
| `CONCURRENCY` | 2 | More repos in parallel (about 1 CPU and 2 GB RAM each) |
| `RUN_TESTS` | true | Turn off if test suites are slow or need services the worker doesn't have |
| `BRANCH_NAME`, `PR_TITLE`, `PR_LABELS` | `react-19-upgrade`, … | Match your conventions |
| `AGENT_ENABLED` | true | `false` for codemod-only mode even with a key |
| `AGENT_EFFORT` | high | `medium` costs less; `xhigh` for harder codebases |
| `AGENT_MESSAGE_THREADS` | true | **Set `false` if your organization uses zero data retention** |
| `REPOS_FILE_POLL_SEC` | 60 | How quickly `serve` notices edits to `repos.txt` |
