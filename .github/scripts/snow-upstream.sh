#!/usr/bin/env bash
# Run from a full checkout of the workflow's original commit, never from a build job.
set -euo pipefail
upstream=https://github.com/MayDay-wpf/snow-app.git
feature=refs/heads/feat/snow-sync
main=refs/heads/main
backup=refs/heads/backup/snow-sync-main

fail() { echo "::error::$*" >&2; exit 1; }
remote_head() {
  git ls-remote --exit-code --refs "$1" "$2" | cut -f1
}
check_heads() {
  [[ $(remote_head origin "$main") == "$1" ]] || fail "main moved; refusing to overwrite it"
  [[ $(remote_head origin "$feature") == "$2" ]] || fail "feat/snow-sync moved; rerun on the new head"
  [[ $(remote_head "$upstream" "$main") == "$3" ]] || fail "Upstream advanced; try again with the new revision"
}

prepare() {
  git fetch --no-tags origin "+$main:refs/remotes/origin/main" "+$feature:refs/remotes/origin/feat/snow-sync"
  local base before source candidate previous
  base=$(git rev-parse origin/main)
  before=$(git rev-parse origin/feat/snow-sync)
  if [[ $GITHUB_EVENT_NAME == push ]]; then
    [[ $GITHUB_SHA == "$before" ]] || fail "Stale feature push"
  else
    [[ $GITHUB_SHA == "$base" ]] || fail "Stale main workflow; dispatch again from main"
  fi
  git fetch --no-tags "$upstream" "$main"
  source=$(git rev-parse FETCH_HEAD)
  echo "main=$base feature=$before upstream=$source"

  # No periodic rebuild loop for an unchanged or previously failed candidate.
  if [[ $GITHUB_EVENT_NAME == schedule ]] && git merge-base --is-ancestor "$source" "$before"; then
    echo "No new upstream commits. Use workflow_dispatch to retry a failed build."
    return
  fi

  previous=$(git ls-remote --refs origin "$backup" | cut -f1)
  # A failed check can leave the rebased branch ahead on a different lineage.
  # Only retry it while main still matches the saved pre-rebase tip.
  if ! git merge-base --is-ancestor "$base" "$before" && [[ $base != "$previous" ]]; then
    fail "Independent changes on main; reconcile both branches manually"
  fi
  candidate=$before
  if ! git merge-base --is-ancestor "$source" "$before"; then
    git merge-base "$source" "$before" >/dev/null || fail "Unrelated upstream history"
    [[ -z $(git rev-list --merges -1 "$source..$before") ]] || fail "Resolve fork merge commits before rebasing"
    git switch --detach "$before"
    git -c user.name='github-actions[bot]' \
        -c user.email='41898282+github-actions[bot]@users.noreply.github.com' \
        rebase --no-fork-point "$source" || fail "Rebase conflict; neither remote branch was changed"
    candidate=$(git rev-parse HEAD)
    git diff --quiet "$before" "$candidate" -- .github/workflows .github/scripts/snow-upstream.sh ||
      fail "Upstream changes automation files; review them manually"
    check_heads "$base" "$before" "$source"
    git push --atomic --force-with-lease="$feature:$before" --force-with-lease="$backup:$previous" \
      origin "$candidate:$feature" "$base:$backup"
  fi
  {
    echo "base=$base"
    echo "candidate=$candidate"
    echo "source=$source"
  } >> "$GITHUB_OUTPUT"
}

promote() {
  # A fresh runner receives only the three captured object IDs from prepare.
  : "${BASE:?}" "${CANDIDATE:?}" "${SOURCE:?}"
  local oid
  for oid in "$BASE" "$CANDIDATE" "$SOURCE"; do
    [[ $oid =~ ^[a-f0-9]{40}$ ]] || fail "Missing or invalid commit"
  done
  git merge-base --is-ancestor "$SOURCE" "$CANDIDATE" || fail "Candidate missing upstream"
  check_heads "$BASE" "$CANDIDATE" "$SOURCE"
  if [[ $BASE != "$CANDIDATE" ]]; then
    git push --atomic --force-with-lease="$main:$BASE" --force-with-lease="$feature:$CANDIDATE" \
      origin "$CANDIDATE:$main" "$CANDIDATE:$feature"
  fi
  [[ $(remote_head origin "$main") == "$CANDIDATE" ]] || fail "main verification failed"
  [[ $(remote_head origin "$feature") == "$CANDIDATE" ]] || fail "Feature changed during promotion"
  echo "Both branches verified at $CANDIDATE"
}

case ${1:-} in
  prepare) prepare ;;
  promote) promote ;;
  *) fail "Expected prepare or promote" ;;
esac
