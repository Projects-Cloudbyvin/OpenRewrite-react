# React 18 → 19 OpenRewrite recipes

Custom OpenRewrite recipes (TypeScript, `@openrewrite/rewrite`) that migrate React 18 code to React 19.
They use type-attributed matching, so `ReactDOM.render`, `import * as ReactDOM`, and `import { render }` are
all recognized, and an unrelated `render()` function is left alone.

## Recipes

| Recipe | Kind | What it does |
|---|---|---|
| `com.cloudbyvin.react19.UpgradeToReact19` | composite | Runs everything below + bumps `react`, `react-dom`, `@types/react(-dom)`, `react-test-renderer` to `^19` |
| `com.cloudbyvin.react19.ReplaceReactDomRender` | rewrite | `ReactDOM.render(el, c)` → `createRoot(c).render(el)`, `hydrate(el, c)` → `hydrateRoot(c, el)`; adds `!` to `getElementById`/`querySelector` containers in TS files; removes the now-unused `react-dom` import |
| built-in `ChangeImport` ×2 | rewrite | `act` from `react-dom/test-utils` → `react`; `useFormState` (react-dom) → `useActionState` (react) |
| `com.cloudbyvin.react19.UseRefRequiredArgument` | rewrite | `useRef()` → `useRef(undefined)`; `useRef<HTMLXElement>()` → `useRef<HTMLXElement>(null)` |
| `com.cloudbyvin.react19.FindReact19BreakingApis` | search | Flags what can't be fixed mechanically: string refs, `findDOMNode`, `unmountComponentAtNode`, `render` callback, `propTypes`, `defaultProps`, legacy context, `createFactory` |

## Develop

```bash
npm install
npm test          # builds + runs Jest; recipes run in-process, no CLI/licence needed
```

Each test is a before/after pair (`test/*.test.ts`). The usual loop is: find a pattern in a real repo,
add it as a test, then make the recipe pass.

## Run on repos: two options

### A. Local runner (no Moderne licence)

```bash
npm run build
node dist/runner/run-local.js --dry-run /path/to/repo           # print diffs only
node dist/runner/run-local.js --report out.json /path/to/repo   # apply + write manual-fix report
./scripts/migrate-repos.sh repos.txt ./workspace                # batch: clone → branch → migrate → reinstall → tsc → commit (no push)
```

Add `--html report.html` to the runner, or use the batch script, which writes `report.html` for all repos: a summary table,
then per repo the manual-fix list, type errors the migration *introduced* (typecheck before vs after), and side-by-side diffs.
Regenerate it from saved JSON any time: `node dist/runner/html-report.js --out report.html workdir/*.report.json`.

The repo must have `node_modules` installed (React 18) before running, so types resolve; the batch script does this.
The runner bumps `package.json` itself. Re-install afterwards to refresh the lock file (the batch script does that too).

### B. Moderne CLI (the official way; needs a licence for private repos)

```bash
brew install moderneinc/moderne/mod openjdk@21
mod config recipes npm install "$PWD/dist"      # absolute path to dist/
cd /folder/containing/repos && mod build . && mod run . --recipe com.cloudbyvin.react19.UpgradeToReact19
mod git apply . --last-recipe-run               # or: mod git checkout/commit/push ... for PRs at scale
```

Without a licence, `mod run` refuses private repos with "A valid license is required: this repository is not an open source repository".
With a licence, the CLI adds what the local runner lacks: LSTs cached per repo, parallel runs, lock-file regeneration through
the npm dependency recipes, data tables, and PR/commit automation for thousands of repos.

## Licensing note

`@openrewrite/rewrite` is published under the **Moderne Source Available License** (not Apache-2.0). Have legal
confirm that internal use through the local runner is permitted before rolling it out widely.
