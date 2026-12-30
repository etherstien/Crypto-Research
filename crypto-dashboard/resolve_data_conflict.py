#!/usr/bin/env python3
"""Conflict resolver for the workflows' commit steps (cycle / screener / stocks).

Invoked when `git pull --rebase origin main` stops on a conflict: a concurrent
run (or an out-of-band push) already committed some of the same generated data
files. This decides which side to keep, with three guarantees:

1. An older scan never overwrites newer production data: each payload carries
   its own generation timestamp, and the side with the NEWER timestamp wins.
   Both timestamps must be present and readable; if either is missing or
   unreadable the conflict is NOT auto-resolved — this exits non-zero, the
   workflow aborts the rebase (production data stays exactly as pushed) and
   the failed step flags the conflict for human review. There is no
   regenerate-wins fallback.
2. Snapshot pairs stay consistent: files written by one run as a unit
   (cycle.json + cycle_prev.json, data.json + data_prev.json) are resolved to
   the same side as a group, decided by the primary file's timestamp, so a
   payload and its "previous" snapshot can never mix two runs. If the group's
   winner is upstream, the pair member is reverted to upstream even when it
   did not itself conflict.
3. Only the approved generated data files below are ever auto-resolved. A
   conflict on any other path (code, workflow, page) makes this exit non-zero;
   the workflow then aborts the rebase and the step fails loudly for a human.

Git context: this runs while the rebase is stopped, where HEAD is the
upstream tip being rebased onto and REBASE_HEAD is this run's replayed
commit. `git checkout <ref> -- <path>` both resolves the conflict and stages
the chosen version.

Exit codes: 0 resolved; 2 unapproved path or no conflict to resolve; 3 git
error; 4 timestamp missing or unreadable. Non-zero means: abort the rebase,
fail the step, keep production as it is.
"""

import json
import subprocess
import sys
from datetime import datetime, timezone

UPSTREAM_REF = "HEAD"         # the tip we are rebasing onto
LOCAL_REF = "REBASE_HEAD"     # this run's replayed commit

# (files resolved together, primary file whose timestamp decides, timestamp key)
GROUPS = [
    (("web/cycle.json", "web/cycle_prev.json"), "web/cycle.json", "generated_at"),
    (("web/data.json", "web/data_prev.json"), "web/data.json", "generated_at"),
    (("web/stocks.json",), "web/stocks.json", "_generated_at"),
    (("web/rotation.json",), "web/rotation.json", "generated_at"),
    (("web/bluechip/scan.json",), "web/bluechip/scan.json", "generated_utc"),
    (("web/btc-daily.json",), "web/btc-daily.json", "generated_at"),
]


def _git(*args, check=True):
    return subprocess.run(["git", *args], capture_output=True, text=False, check=check)


def _show(ref, path):
    """Bytes of ref:path, or None when the file doesn't exist there."""
    r = _git("show", f"{ref}:{path}", check=False)
    return r.stdout if r.returncode == 0 else None


def _timestamp(blob, key):
    """Parse the payload's generation timestamp; None when absent/unreadable."""
    if blob is None:
        return None
    try:
        value = json.loads(blob).get(key)
        ts = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
        if ts.tzinfo is None:
            ts = ts.replace(tzinfo=timezone.utc)
        return ts
    except (ValueError, TypeError, json.JSONDecodeError):
        return None


def main():
    try:
        out = _git("diff", "--name-only", "--diff-filter=U", "-z").stdout
    except subprocess.CalledProcessError as e:
        print(f"resolve_data_conflict: git failed: {e}", file=sys.stderr)
        return 3
    conflicted = [p.decode() for p in out.split(b"\0") if p]

    if not conflicted:
        print("resolve_data_conflict: rebase stopped without content conflicts; "
              "not auto-resolving", file=sys.stderr)
        return 2

    by_file = {f: g for g in GROUPS for f in g[0]}
    unapproved = [p for p in conflicted if p not in by_file]
    if unapproved:
        print("resolve_data_conflict: conflict outside the approved generated "
              f"data files: {', '.join(sorted(unapproved))} — refusing to "
              "auto-resolve", file=sys.stderr)
        return 2

    for files, primary, key in {by_file[p]: None for p in conflicted}:  # unique groups, order kept
        ts_local = _timestamp(_show(LOCAL_REF, primary), key)
        ts_upstream = _timestamp(_show(UPSTREAM_REF, primary), key)

        if ts_local is None or ts_upstream is None:
            side = 'local' if ts_local is None else 'upstream'
            # ::error:: surfaces in the Actions run summary as the flag for
            # review; the non-zero exit makes the workflow abort the rebase,
            # so the data already on main is preserved untouched.
            print(f"::error title=Data conflict needs review::{primary}[{key}] "
                  f"is missing or unreadable on the {side} side; refusing to "
                  "auto-resolve. Production data preserved; review the "
                  "conflicting commits by hand.")
            print(f"resolve_data_conflict: FLAGGED FOR REVIEW - {primary}[{key}] "
                  f"unreadable on {side} side; production data preserved",
                  file=sys.stderr)
            return 4

        winner = UPSTREAM_REF if ts_upstream > ts_local else LOCAL_REF
        reason = (f"{primary}[{key}] local={ts_local.isoformat()} "
                  f"upstream={ts_upstream.isoformat()}")

        print(f"resolve_data_conflict: {' + '.join(files)} -> "
              f"{'upstream' if winner == UPSTREAM_REF else 'this run'} ({reason})")

        for path in files:
            ref = winner if _show(winner, path) is not None else (
                LOCAL_REF if winner == UPSTREAM_REF else UPSTREAM_REF)
            if _show(ref, path) is None:
                continue  # exists on neither side; nothing to restore
            try:
                _git("checkout", ref, "--", path)
            except subprocess.CalledProcessError as e:
                print(f"resolve_data_conflict: checkout {ref} -- {path} failed: "
                      f"{e.stderr.decode(errors='replace')}", file=sys.stderr)
                return 3

    return 0


if __name__ == "__main__":
    sys.exit(main())
