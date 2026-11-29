"""Reproduces the evidence behind workflow_health.SCHEDULER_STALL_H: the longest gap between two consecutive
scheduled runs of any workflow in the repository, over a window. Read-only (GitHub Actions run list).

  GITHUB_TOKEN=... python3 ops/scheduler_gaps.py quiquandon-oss/PulseWorkerV2 2026-10-30 2026-11-28T14:54:23Z

Result recorded on 2026-11-29 for that window: 473 scheduled runs, longest gap 9.1 h (limit set to 12 h).
"""
import datetime as dt
import sys

import workflow_health as wh


def gaps(created_at):
    """created_at: ISO timestamps of scheduled runs, any order. Returns gaps in hours, longest first."""
    t = sorted(wh._ts(s) for s in created_at)
    return sorted(((b - a).total_seconds() / 3600 for a, b in zip(t, t[1:])), reverse=True)


def fetch(repo, token, start, end, pages=10):
    out = []
    for page in range(1, pages + 1):
        runs = wh._get(f"https://api.github.com/repos/{repo}/actions/runs?event=schedule&per_page=100&page={page}", token).get("workflow_runs", [])
        out += [r["created_at"] for r in runs if start <= wh._ts(r["created_at"]) <= end]
        if not runs or wh._ts(runs[-1]["created_at"]) < start:
            break
    return out


def main(argv=None):
    import os
    argv = sys.argv[1:] if argv is None else argv
    def parse(s):   # a date or an ISO time; no zone means UTC
        d = dt.datetime.fromisoformat(s.replace("Z", "+00:00"))
        return d if d.tzinfo else d.replace(tzinfo=dt.timezone.utc)
    repo, start, end = argv[0], parse(argv[1]), parse(argv[2])
    runs = fetch(repo, os.environ.get("GITHUB_TOKEN"), start, end)
    g = gaps(runs)
    print(f"{len(runs)} scheduled runs; longest gaps (h): {[round(x, 1) for x in g[:5]]}; limit {wh.SCHEDULER_STALL_H} h")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
