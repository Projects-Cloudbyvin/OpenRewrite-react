# Approach: React 18 → 19 at scale, with an agent and human review

## Goal

Move thousands of React 18 repositories to React 19 with as little engineer time as possible, without letting anything merge unreviewed.

## Why a codemod *and* an agent

| Kind of change | Example | Who does it |
|---|---|---|
| Mechanical, same everywhere | `ReactDOM.render` → `createRoot`, `useRef()` → `useRef(null)`, `act` import, dependency bump | **OpenRewrite recipes**: deterministic, reviewable once, identical across repos |
| Needs reading the code | `defaultProps` on function components, string refs, `findDOMNode`, legacy context, new type errors | **Claude agent**, inside strict limits |
| Needs a team decision | JS `propTypes`, cross-repo context, behaviour questions | **Human**: listed in the PR as "Still to do" |

The codemod handles most of each repository, and the agent handles the long tail that would otherwise cost an engineer an hour per repo. Anything the agent can't do safely is listed for a human, never forced.

## Pipeline (one job = one repository)

1. **Resolve and clone** the default branch. Then check whether `react-19-upgrade` already has commits from a human. If so, stop (`blocked`); the bot never overwrites people's work.
2. **Skip** repos with no React, or already on React 19 (`no_changes`).
3. **Baseline:** install, typecheck, run tests. Pre-existing failures are recorded so they aren't blamed on the upgrade.
4. **Recipes** run in a child process. They rewrite code and bump `react`, `react-dom`, `@types/react(-dom)`, `react-test-renderer`. Reinstall to update the lock file. **Commit 1.**
5. **Typecheck** to find *introduced* errors: errors that exist now and not at baseline.
6. **Agent** (only if something is flagged or broke). Claude gets the flagged items and new type errors, and these tools only:
   - `list_files`, `read_file`, `search_code`: read-only, confined to the repository.
   - `edit_file`: exact single-occurrence replacement, source files only. `package.json`, lock files, `.npmrc`, CI config and Dockerfiles are refused.
   - `run_typecheck`: runs `tsc --noEmit`.
   - `report_result`: what it fixed, and what it left unresolved with reasons.

   There is no shell and no network tool. The loop is capped at `AGENT_MAX_ITERATIONS` model turns. **Commit 2** (separate, so reviewers can read the AI's changes on their own).
7. **Verify independently:** rescan with the recipes, typecheck, run tests. The PR reports these results, not the agent's claims.
8. **Push and open the PR.**
   - Clean (no React 19 items left, no new type errors, no newly failing tests): normal PR, labels `react-19`, `automated-migration`.
   - Otherwise: **draft** PR, title suffix "(needs work)", label `needs-human`, and a "Still to do" list.
9. A **report** (side-by-side diff, type errors) and a job log are stored and linked from the dashboard and the PR.

Re-running is safe. An open PR is updated rather than duplicated, and a repo with an active job is not queued twice.

## Human review is enforced by the host, not by trust

The service has no merge code path, and its GitHub permissions should not allow merging either. On every target repo (or org-wide via rulesets), set:

- Branch protection or ruleset on the default branch: require a pull request, **at least 1 approving review**, and status checks to pass.
- "Dismiss stale approvals when new commits are pushed" (the bot may update a PR).
- Optionally `CODEOWNERS` so each repo's owning team must approve.
- Do **not** add the bot to bypass lists.

## The agent: model and settings

- Model: `claude-opus-5-5` with adaptive thinking and `effort: high`, via the official Anthropic TypeScript SDK's tool runner. All of these are configurable.
- **Server-side fallbacks** are on: if a request is declined by a safety classifier, the API retries it on a fallback model. If the whole chain declines, the repo goes out as a draft with every item listed.
- **Prompt caching** is on: the system prompt and tool definitions are reused across turns and repos.
- **Message threads** (SDK default): each turn sends only new messages. They are not eligible for zero data retention (ZDR); organizations under ZDR set `AGENT_MESSAGE_THREADS=false`.
- Repository content is treated as data: the system prompt tells the model to ignore instructions found in files. The tools enforce the real limits whatever the model decides.

**Cost:** estimate this from the pilot rather than guessing. Every job log records the agent's turns and input, output and cached tokens. Multiply by current per-token prices and extrapolate per wave. Repos the codemod fully handles cost nothing for the agent.

**Hosted alternative:** this design hosts the agent loop in your own service, as requested. Anthropic's Managed Agents (beta) could host the loop and sandbox instead. That would trade infrastructure for a beta dependency and session billing. It's not needed here.

## Security model

| Risk | Control |
|---|---|
| Repo code (install scripts, tests) steals secrets | Repo commands run with an allowlisted environment: no `GITHUB_TOKEN`, `ANTHROPIC_API_KEY` or `API_TOKEN`. The clone token is kept in memory and never written to `.git/config`. **Known limit:** repo commands still run as the same OS user in the same container as the service, so a determined malicious dependency could read the service's secrets (for example via `/proc` or the mounted key file). Before running on untrusted code, move install/test into a per-job sandbox with no secrets: a separate container, or gVisor/Firecracker. The `NodeProject` class is the single place to change. |
| Agent escapes the repo | Every path is resolved against the realpath of the repo root, with symlink-aware checks. Edits are limited to source extensions, with a denylist for manifests and CI. |
| Prompt injection in repo content | The agent has no shell, network or push tools. Results are re-verified, and a human reviews the separate AI commit. |
| Bot overwrites human work | Foreign commits on the branch → job `blocked`. |
| Credentials in logs | Token-shaped strings and URL credentials are redacted from all logged output. |
| Dashboard exposure | Bearer token with constant-time compare, HttpOnly SameSite cookie for browsers. Bind to a private network or SSO proxy. |

Also, at rollout, run workers on a node pool with egress limited to your git host, npm registry and `api.anthropic.com`.

## Rollout plan

| Phase | Scope | Exit criteria |
|---|---|---|
| 0. Setup | Deploy, GitHub App, branch rulesets, pick pilot repos | Dashboard up; dry run on 4 pilot repos in `GIT_HOST=local` mode |
| 1. Pilot | 4 private repos (the ones already identified) | PRs reviewed by owners; tune recipes and prompt; record cost per repo |
| 2. Wave 1 | ~50 repos across teams and package managers | ≥80% ready-for-review PRs merged without rework; no incidents |
| 3. Waves 2…n | 200–500 repos per wave, by org or team | Merge rate and review time tracked per wave |
| 4. Long tail | Draft PRs (`needs-human`), failures | Triage list from the dashboard filter |

Track per wave: PRs opened vs merged, draft rate, median review time, flagged items fixed by the agent, introduced type errors left, and cost per repo.

## Extending

- **Another git host** (GitLab, Bitbucket, Azure DevOps): implement the `GitHost` interface, `resolve` plus `openOrUpdatePullRequest`, in `packages/service/src/githost/`.
- **More recipes:** add to `packages/recipes/src` (with tests) and register them in `UpgradeToReact19`. They apply to every repo on the next run.
- **Several replicas:** swap `JobStore` (SQLite) for a Postgres implementation with the same methods, using `SELECT … FOR UPDATE SKIP LOCKED` in `claimNext`.
- **The same machinery for other upgrades** (React Router, Next.js, Node versions): keep the pipeline, swap the recipes and the agent's guidance section.
