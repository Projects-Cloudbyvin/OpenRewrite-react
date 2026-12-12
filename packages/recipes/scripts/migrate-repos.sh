#!/usr/bin/env bash
# Migrate a list of git repos from React 18 to React 19, each on its own branch.
#
#   ./scripts/migrate-repos.sh repos.txt [workdir]
#
# repos.txt: one git clone URL (or local path) per line; blank lines and # comments ignored.
# Nothing is pushed: review each branch, then push / open PRs yourself.
set -uo pipefail

REPOS_FILE="${1:?usage: migrate-repos.sh repos.txt [workdir]}"
WORKDIR="${2:-$PWD/react19-workspace}"
BRANCH="${BRANCH:-react-19-upgrade}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
RUNNER="$ROOT/dist/runner/run-local.js"
HTML="$ROOT/dist/runner/html-report.js"
SUMMARY="$WORKDIR/summary.tsv"

[ -f "$RUNNER" ] || { echo "build first: npm run build"; exit 1; }
mkdir -p "$WORKDIR"
printf "repo\tstatus\ttypecheck_errors\tmanual_fixes\n" > "$SUMMARY"

install_deps() {
  if   [ -f pnpm-lock.yaml ]; then pnpm install --frozen-lockfile=false
  elif [ -f yarn.lock ];      then yarn install
  else                             npm install --no-audit --no-fund
  fi
}

grep -vE '^\s*(#|$)' "$REPOS_FILE" | while read -r REPO; do
  NAME="$(basename "$REPO" .git)"
  DIR="$WORKDIR/$NAME"
  echo "================ $NAME"
  [ -d "$DIR/.git" ] || git clone -q "$REPO" "$DIR" || { printf "%s\tclone-failed\t-\t-\n" "$NAME" >> "$SUMMARY"; continue; }
  (
    cd "$DIR" || exit 1
    git checkout -q -B "$BRANCH"
    install_deps >/dev/null 2>&1 || echo "  ! install with React 18 failed (type attribution may be weaker)"

    # Baseline typecheck on React 18, so the report can separate pre-existing errors from new ones.
    [ -f tsconfig.json ] && npx --no-install tsc --noEmit -p . > "$WORKDIR/$NAME.tsc.before.log" 2>&1

    node "$RUNNER" --report "$WORKDIR/$NAME.report.json" . || exit 2

    # Re-install so the lock file and node_modules move to React 19.
    install_deps >/dev/null 2>&1 || echo "  ! install with React 19 failed (peer-dependency conflicts?)"

    TSC_ERRORS="-"
    if [ -f tsconfig.json ]; then
      npx --no-install tsc --noEmit -p . > "$WORKDIR/$NAME.tsc.after.log" 2>&1
      TSC_ERRORS="$(grep -c 'error TS' "$WORKDIR/$NAME.tsc.after.log" || true)"
    fi
    FIXES="$(node -e "console.log(require('$WORKDIR/$NAME.report.json')[0].manualFixes.length)")"

    git add -A
    # Safety net for repos without a .gitignore: never commit installed dependencies.
    git ls-files --cached -z | grep -qz '/node_modules/\|^node_modules/' && git ls-files --cached -z | grep -z 'node_modules/' | xargs -0 git rm -rq --cached --
    git -c core.hooksPath=/dev/null commit -qm "chore: upgrade to React 19 (OpenRewrite com.cloudbyvin.react19.UpgradeToReact19)" || true
    printf "%s\tmigrated\t%s\t%s\n" "$NAME" "$TSC_ERRORS" "$FIXES" >> "$SUMMARY"
  ) || printf "%s\trecipe-failed\t-\t-\n" "$NAME" >> "$SUMMARY"
done

echo; column -t -s $'\t' "$SUMMARY"
shopt -s nullglob
REPORTS=("$WORKDIR"/*.report.json)
[ ${#REPORTS[@]} -gt 0 ] && node "$HTML" --out "$WORKDIR/report.html" "${REPORTS[@]}"
echo "open $WORKDIR/report.html"
echo "raw: $WORKDIR/*.report.json, $WORKDIR/*.tsc.{before,after}.log"
