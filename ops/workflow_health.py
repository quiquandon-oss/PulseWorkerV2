"""Checks that the scheduled collection and evaluation workflows are actually running.

For each workflow: the newest successful run must be recent enough, the newest completed runs must not all have
failed, and (where a minimum is set) enough runs must have succeeded in the last 24 hours. Read-only: it lists
workflow runs through the GitHub API. Used by .github/workflows/prediction-staleness-alert.yml.

Paused workflows: only the workflows in OWNER_PAUSED (each an explicit owner decision) are reported as paused, and
only while their file has no active `schedule:` trigger. Restoring the schedule restores the check. Any other
expected workflow whose file has no active schedule is a finding: a schedule removed by mistake is never hidden.

Scheduler stall: when no scheduled run of any workflow in the repository has started for SCHEDULER_STALL_H hours,
one common-cause finding is added. The per-workflow findings stay; nothing is hidden.

  GITHUB_TOKEN=... python3 ops/workflow_health.py quiquandon-oss/PulseWorkerV2
"""
import datetime as dt
import json
import os
import re
import sys
import urllib.request
from pathlib import Path

# workflow file -> (max hours since the last success, minimum successful runs in the last 24 h or None)
EXPECTED = {
    "research-funding-intraday-schedule.yml": (3, 20),     # hourly, started by the Worker cron
    "event-detection-schedule.yml": (14, None),            # fallback trigger; GitHub starts about 5 a day
    "live-evidence-collection.yml": (16, None),            # every 6 h, often late
    "research-forward-schedule.yml": (40, None),           # daily
    "research-archive-feed.yml": (40, None),               # daily
    "exp23-forward-evaluation.yml": (40, None),            # daily
    "export-learning-data.yml": (40, None),                # daily
    "exp004-timesfm.yml": (40, None),                      # daily
    "exp008-chronos.yml": (40, None),                      # daily
    "pev1p-candle-archive.yml": (9 * 24, None),            # weekly
    "pev1p-counts.yml": (9 * 24, None),                    # weekly
}
REPEATED_FAILURES = 3
# Owner-approved pauses. Adding a workflow here is an owner decision; record it with its date and commit.
OWNER_PAUSED = {
    "research-funding-intraday-schedule.yml": "EXP-023 pause, owner decision 2026-11-17 (commit fd3a0c3)",
    "exp23-forward-evaluation.yml": "EXP-023 pause, owner decision 2026-11-17 (commit fd3a0c3)",
}
# Longest gap between two scheduled runs of any workflow in this repository, 2026-10-30 to 2026-11-28: 9.1 h
# (473 runs). 12 h is above every gap seen in that period.
SCHEDULER_STALL_H = 12
WORKFLOW_DIR = Path(__file__).resolve().parents[1] / ".github" / "workflows"
_SCHEDULE = re.compile(r"^\s*schedule\s*:", re.M)


def is_scheduled(text):
    """True if the workflow file has an active `schedule:` trigger. A commented-out one (`#   schedule:`) does not
    match, because only white space may come before the key."""
    return bool(_SCHEDULE.search(text))


def is_paused(workflow, root=WORKFLOW_DIR):
    """Paused = the file has no active schedule. An unreadable file raises, so it is reported, never skipped."""
    return not is_scheduled((Path(root) / workflow).read_text(encoding="utf-8"))


def _ts(s):
    return dt.datetime.fromisoformat(s.replace("Z", "+00:00"))


def assess(name, runs, now, max_age_h, min_24h):
    """runs: newest first, each with created_at, status, conclusion. Returns a list of problems."""
    out = []
    done = [r for r in runs if r.get("status") == "completed"]
    ok = [r for r in done if r.get("conclusion") == "success"]
    if not ok:
        return [f"{name}: no successful run among the latest {len(runs)}"]
    age = (now - _ts(ok[0]["created_at"])).total_seconds() / 3600
    if age > max_age_h:
        out.append(f"{name}: last success {age:.1f} h ago (limit {max_age_h} h)")
    latest = done[:REPEATED_FAILURES]
    if len(latest) == REPEATED_FAILURES and all(r.get("conclusion") != "success" for r in latest):
        out.append(f"{name}: the latest {REPEATED_FAILURES} completed runs all failed")
    if min_24h is not None:
        n = sum(1 for r in ok if (now - _ts(r["created_at"])).total_seconds() <= 24 * 3600)
        if n < min_24h:
            out.append(f"{name}: {n} successful runs in the last 24 h (minimum {min_24h})")
    return out


def scheduler_stall(latest_scheduled, now, limit_h=SCHEDULER_STALL_H):
    """latest_scheduled: created_at of the newest scheduled run in the repository, or None."""
    if latest_scheduled is None:
        return [f"GitHub scheduler: no scheduled run found in this repository"]
    age = (now - _ts(latest_scheduled)).total_seconds() / 3600
    if age > limit_h:
        return [f"GitHub scheduler: no scheduled run of any workflow for {age:.1f} h (limit {limit_h} h); "
                "the late workflows below probably share this cause"]
    return []


def _get(url, token):
    req = urllib.request.Request(url, headers={"Accept": "application/vnd.github+json", "User-Agent": "pulseworker-v2-workflow-health",
                                               **({"Authorization": f"Bearer {token}"} if token else {})})
    with urllib.request.urlopen(req, timeout=30) as res:
        return json.load(res)


def fetch_latest_scheduled(repo, token):
    runs = _get(f"https://api.github.com/repos/{repo}/actions/runs?event=schedule&per_page=1", token).get("workflow_runs", [])
    return runs[0]["created_at"] if runs else None


def check(repo, token, now, fetch_runs=None, fetch_latest=None, root=WORKFLOW_DIR):
    """Returns (problems, notes). Paused workflows go to notes; everything else that is wrong is a problem."""
    fetch_runs, fetch_latest = fetch_runs or globals()["fetch_runs"], fetch_latest or fetch_latest_scheduled
    found, paused = [], []
    try:
        found += scheduler_stall(fetch_latest(repo, token), now)
    except Exception as e:
        found.append(f"GitHub scheduler: could not read scheduled runs ({type(e).__name__})")
    for wf, (max_age_h, min_24h) in EXPECTED.items():
        try:
            if is_paused(wf, root):
                if wf in OWNER_PAUSED:
                    paused.append(wf)
                    continue
                found.append(f"{wf}: no active schedule in the workflow file, and it is not an owner-approved pause")
            found += assess(wf, fetch_runs(repo, wf, token), now, max_age_h, min_24h)
        except Exception as e:  # an unreadable workflow is itself a problem to show, not to hide
            found.append(f"{wf}: could not read runs or file ({type(e).__name__})")
    notes = [f"paused (no schedule, manual only): {', '.join(paused)}"] if paused else []
    return found, notes


def fetch_runs(repo, workflow, token):
    return _get(f"https://api.github.com/repos/{repo}/actions/workflows/{workflow}/runs?per_page=40", token).get("workflow_runs", [])


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    repo, token, now = argv[0], os.environ.get("GITHUB_TOKEN"), dt.datetime.now(dt.timezone.utc)
    found, notes = check(repo, token, now)
    for n in notes:
        print(n)
    for p in found:
        print(f"- {p}")
    print("scheduled workflows: " + ("PROBLEMS FOUND" if found else "all active workflows healthy"))
    return 1 if found else 0


if __name__ == "__main__":
    raise SystemExit(main())
