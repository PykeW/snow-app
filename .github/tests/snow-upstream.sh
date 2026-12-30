#!/usr/bin/env bash
# Exercise the two privileged steps against disposable bare remotes, without GitHub credentials.
set -euo pipefail
script=$(realpath .github/scripts/snow-upstream.sh)
temp=$(mktemp -d)
trap 'rm -rf -- "$temp"' EXIT
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
export GITHUB_OUTPUT="$temp/outputs"
git init --bare -q -b main "$temp/origin"
git init --bare -q -b main "$temp/official"
git init -q -b main "$temp/work"
cd "$temp/work"
git config user.name fixture
git config user.email fixture@localhost
git remote add origin "$temp/origin"
git remote add official "$temp/official"
git config "url.file://$temp/official.insteadOf" https://github.com/MayDay-wpf/snow-app.git

tip() { git --git-dir="$temp/origin" rev-parse "refs/heads/$1"; }
commit_file() {
  mkdir -p "$(dirname "$1")"
  echo "$2" > "$1"
  git add -- "$1"
  git commit -qm "$2"
}
prepare() {
  : > "$GITHUB_OUTPUT"
  GITHUB_EVENT_NAME="$1" GITHUB_SHA="$2" bash "$script" prepare
}
promote() {
  BASE=$(sed -n 's/^base=//p' "$GITHUB_OUTPUT") \
  CANDIDATE=$(sed -n 's/^candidate=//p' "$GITHUB_OUTPUT") \
  SOURCE=$(sed -n 's/^source=//p' "$GITHUB_OUTPUT") bash "$script" promote
}
reject() {
  if "$@" >"$temp/failure" 2>&1; then
    echo "Expected failure: $*" >&2
    exit 1
  fi
  grep -q '::error::' "$temp/failure" || { cat "$temp/failure"; exit 1; }
}

commit_file app initial
git push -q official HEAD:main
git branch upstream-fixture
commit_file sync local
git push -q origin HEAD:main HEAD:feat/snow-sync
start=$(tip main)
prepare schedule "$start"
test ! -s "$GITHUB_OUTPUT"

# Installing the workflow fast-forwards main only after approval by the test job.
commit_file .github/workflows/snow-sync-beta.yml install
git push -q origin HEAD:feat/snow-sync
prepare push "$(tip feat/snow-sync)"
test "$(tip main)" = "$start"
promote
base=$(tip main)
test "$base" = "$(tip feat/snow-sync)"

git switch -q upstream-fixture
commit_file app update
git push -q official HEAD:main
upstream=$(git rev-parse HEAD)
prepare schedule "$base"
candidate=$(tip feat/snow-sync)
git merge-base --is-ancestor "$upstream" "$candidate"
test -z "$(git rev-list --merges "$upstream..$candidate")"
test "$(git show "$candidate:sync")" = local
test "$(git show "$candidate:app")" = update
test "$(tip backup/snow-sync-main)" = "$base"
test "$(tip main)" = "$base"

# A failed test omits promotion. A manual retry must reuse the exact candidate.
prepare schedule "$base"
test ! -s "$GITHUB_OUTPUT"
prepare workflow_dispatch "$base"
test "$candidate" = "$(tip feat/snow-sync)"

# Concurrent writers must never be overwritten by stale test results.
git --git-dir="$temp/origin" update-ref refs/heads/main "$start" "$base"
reject promote
test "$(tip main)" = "$start"
git --git-dir="$temp/origin" update-ref refs/heads/main "$base" "$start"
git --git-dir="$temp/origin" update-ref refs/heads/feat/snow-sync "$start" "$candidate"
reject promote
test "$(tip main)" = "$base"
git --git-dir="$temp/origin" update-ref refs/heads/feat/snow-sync "$candidate" "$start"

git switch -q upstream-fixture
commit_file another newer
git push -q official HEAD:main
reject promote
test "$(tip main)" = "$base"
prepare schedule "$base"
promote
stable=$(tip main)
test "$stable" = "$(tip feat/snow-sync)"
test "$(git show "$stable:another")" = newer

# An upstream conflict must leave both published refs unchanged.
git switch -q upstream-fixture
commit_file sync conflicting
git push -q official HEAD:main
reject prepare schedule "$stable"
test "$(tip main)" = "$stable"
test "$(tip feat/snow-sync)" = "$stable"
echo 'PASS bootstrap, idle, rebase, retry, concurrent updates, promotion and conflict'
