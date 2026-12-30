#!/bin/bash
# Exercises crypto-dashboard/resolve_data_conflict.py the way the workflows'
# commit steps use it, against scratch repos that reproduce a concurrent run
# pushing first. Covers:
#   A. this run's payload NEWER than upstream  -> this run wins, pair together
#   B. this run's payload OLDER than upstream  -> upstream kept, including the
#      pair member that did not itself conflict (an older scan must never
#      overwrite newer production data)
#   C. conflict on a non-approved file          -> no auto-resolution, step
#      fails, production left exactly as upstream pushed it
#   D. timestamp missing/unreadable on either side -> NO auto-resolution
#      (no regenerate-wins fallback): the step fails, flagging the conflict
#      for review, and the data already on main is preserved untouched
# Run from anywhere: bash crypto-dashboard/tests/check-resolve-conflict.sh
set -euo pipefail

RESOLVER=$(cd "$(dirname "$0")/.." && pwd)/resolve_data_conflict.py
ROOT=$(mktemp -d)
trap 'rm -rf "$ROOT"' EXIT
cd "$ROOT"

export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t

payload() { # $1 file  $2 timestamp-or-empty  $3 marker
  if [ -n "$2" ]; then
    printf '{"%s": "%s", "marker": "%s"}\n' "$4" "$2" "$3" > "$1"
  else
    printf '{"marker": "%s"}\n' "$3" > "$1"
  fi
}

# Mirrors the "Commit refreshed data" step of cycle.yml/screener.yml/stocks.yml
# (same shell flags GitHub uses). Keep in sync with the workflows.
commit_step() {
  bash --noprofile --norc -e -o pipefail -c '
    git config user.name  "screener-bot"
    git config user.email "actions@users.noreply.github.com"
    git add -A web/
    git diff --staged --quiet && echo "No change" || git commit -m "refresh"
    for i in 1 2 3; do
      if ! git pull --rebase origin main; then
        python3 "'"$RESOLVER"'" || { git rebase --abort; exit 1; }
        GIT_EDITOR=true git rebase --continue || git rebase --skip
      fi
      git push && break
      [ "$i" = 3 ] && exit 1
      sleep 1
    done
  '
}

new_fixture() { # $1 name -> origin + seeded main + two clones (up = concurrent winner, run = under test)
  rm -rf "$1"; mkdir "$1"; cd "$1"
  git init -q --bare -b main origin.git
  git clone -q origin.git seed 2>/dev/null
  ( cd seed && mkdir web
    payload web/cycle.json      "2026-01-01T00:00:00+00:00" base generated_at
    payload web/cycle_prev.json "2025-12-31T00:00:00+00:00" base generated_at
    echo base > web/index.html
    git add -A && git commit -qm init && git push -q origin main )
  git clone -q origin.git up
  git clone -q origin.git run
}

assert_json() { # $1 file-in-verify  $2 expected marker
  got=$(python3 -c "import json,sys; print(json.load(open(sys.argv[1]))['marker'])" "$1")
  [ "$got" = "$2" ] || { echo "FAIL: $1 marker '$got' != '$2'"; exit 1; }
}

cd "$ROOT"

echo "=== A: this run newer than upstream -> this run wins ==="
new_fixture caseA
( cd up
  payload web/cycle.json      "2026-01-02T10:00:00+00:00" up generated_at
  payload web/cycle_prev.json "2026-01-01T00:00:00+00:00" up generated_at
  echo up-edit > web/index.html
  git add -A && git commit -qm up && git push -q origin main )
( cd run
  payload web/cycle.json      "2026-01-02T11:00:00+00:00" run generated_at
  payload web/cycle_prev.json "2026-01-02T10:00:00+00:00" run generated_at
  commit_step )
git clone -q origin.git verifyA
assert_json verifyA/web/cycle.json run
assert_json verifyA/web/cycle_prev.json run
[ "$(cat verifyA/web/index.html)" = "up-edit" ] || { echo "FAIL: A lost upstream's unrelated change"; exit 1; }
echo "PASS A"

echo "=== B: this run OLDER than upstream -> upstream kept, pair reverted together ==="
new_fixture caseB
( cd up
  # upstream changes only cycle.json (newer run already published)
  payload web/cycle.json "2026-01-03T00:00:00+00:00" up generated_at
  git add -A && git commit -qm up && git push -q origin main )
( cd run
  # stale run: older payload, touches BOTH pair files; only cycle.json conflicts
  payload web/cycle.json      "2026-01-02T00:00:00+00:00" stale generated_at
  payload web/cycle_prev.json "2026-01-01T12:00:00+00:00" stale generated_at
  commit_step )
git clone -q origin.git verifyB
assert_json verifyB/web/cycle.json up
assert_json verifyB/web/cycle_prev.json base   # reverted with its pair, not left stale
echo "PASS B"

echo "=== C: conflict on a non-approved file -> step fails, production untouched ==="
new_fixture caseC
( cd up
  echo up-page > web/index.html
  git add -A && git commit -qm up && git push -q origin main )
up_sha=$(git --git-dir=origin.git rev-parse main)
set +e
( cd run
  echo run-page > web/index.html
  payload web/cycle.json "2026-01-04T00:00:00+00:00" run generated_at
  commit_step )
rc=$?
set -e
[ "$rc" -ne 0 ] || { echo "FAIL: C step should have failed"; exit 1; }
[ "$(git --git-dir=origin.git rev-parse main)" = "$up_sha" ] || { echo "FAIL: C pushed anyway"; exit 1; }
git clone -q origin.git verifyC
[ "$(cat verifyC/web/index.html)" = "up-page" ] || { echo "FAIL: C production changed"; exit 1; }
( cd run && [ ! -d .git/rebase-merge ] && [ ! -d .git/rebase-apply ] ) || { echo "FAIL: C rebase not aborted"; exit 1; }
echo "PASS C"

echo "=== D: upstream timestamp missing -> step fails, production preserved ==="
new_fixture caseD
( cd up
  payload web/cycle.json "" up generated_at   # upstream payload lost its timestamp
  git add -A && git commit -qm up && git push -q origin main )
upD_sha=$(git --git-dir=origin.git rev-parse main)
set +e
( cd run
  payload web/cycle.json "2026-01-02T00:00:00+00:00" run generated_at
  commit_step )
rcD=$?
set -e
[ "$rcD" -ne 0 ] || { echo "FAIL: D step should have failed (flag for review)"; exit 1; }
[ "$(git --git-dir=origin.git rev-parse main)" = "$upD_sha" ] || { echo "FAIL: D pushed anyway"; exit 1; }
git clone -q origin.git verifyD
assert_json verifyD/web/cycle.json up   # production data untouched
( cd run && [ ! -d .git/rebase-merge ] && [ ! -d .git/rebase-apply ] ) || { echo "FAIL: D rebase not aborted"; exit 1; }
echo "PASS D"

echo "=== D2: this run's timestamp unreadable -> step fails, production preserved ==="
new_fixture caseD2
( cd up
  payload web/cycle.json "2026-01-03T00:00:00+00:00" up generated_at
  git add -A && git commit -qm up && git push -q origin main )
upD2_sha=$(git --git-dir=origin.git rev-parse main)
set +e
( cd run
  printf '{"generated_at": "not a date", "marker": "run"}\n' > web/cycle.json
  commit_step )
rcD2=$?
set -e
[ "$rcD2" -ne 0 ] || { echo "FAIL: D2 step should have failed (flag for review)"; exit 1; }
[ "$(git --git-dir=origin.git rev-parse main)" = "$upD2_sha" ] || { echo "FAIL: D2 pushed anyway"; exit 1; }
git clone -q origin.git verifyD2
assert_json verifyD2/web/cycle.json up
echo "PASS D2"

echo "=== E: no race -> normal commit path unchanged; rerun with no change exits 0 ==="
new_fixture caseE
( cd run
  payload web/cycle.json "2026-01-05T00:00:00+00:00" run generated_at
  commit_step
  commit_step )   # second pass: nothing staged -> "No change", push is a no-op
git clone -q origin.git verifyE
assert_json verifyE/web/cycle.json run
echo "PASS E"

echo
echo "ALL RESOLVE-CONFLICT CHECKS PASS"
