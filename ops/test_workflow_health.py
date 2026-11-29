import datetime as dt
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import workflow_health as wh  # noqa: E402

NOW = dt.datetime(2026, 11, 13, 12, 0, tzinfo=dt.timezone.utc)


def _run(hours_ago, conclusion="success", status="completed"):
    return {"created_at": (NOW - dt.timedelta(hours=hours_ago)).isoformat().replace("+00:00", "Z"), "status": status, "conclusion": conclusion}


def test_recent_successes_are_healthy():
    assert wh.assess("w", [_run(i) for i in range(1, 30)], NOW, 3, 20) == []


def test_old_last_success_is_reported():
    assert "last success 5.0 h ago" in wh.assess("w", [_run(5), _run(6)], NOW, 3, None)[0]


def test_no_success_is_reported():
    assert "no successful run" in wh.assess("w", [_run(1, "failure")], NOW, 3, None)[0]
    assert "no successful run" in wh.assess("w", [], NOW, 3, None)[0]


def test_repeated_failures_are_reported_even_with_an_older_success():
    p = wh.assess("w", [_run(1, "failure"), _run(2, "failure"), _run(3, "cancelled"), _run(4)], NOW, 40, None)
    assert p == ["w: the latest 3 completed runs all failed"]


def test_running_runs_are_ignored_and_one_failure_is_tolerated():
    assert wh.assess("w", [_run(0, None, "in_progress"), _run(1, "failure"), _run(2)], NOW, 3, None) == []


def test_gaps_in_an_hourly_job_are_reported():
    runs = [_run(i) for i in range(1, 25, 2)]      # every second hour: 12 in 24 h
    assert wh.assess("w", runs, NOW, 3, 20) == ["w: 12 successful runs in the last 24 h (minimum 20)"]


def test_every_expected_workflow_file_exists():
    root = Path(__file__).resolve().parents[1] / ".github" / "workflows"
    assert all((root / wf).exists() for wf in wh.EXPECTED)


# --- paused workflows and the repository-wide scheduler stall (issue #165) ---

ACTIVE = "on:\n  schedule:\n    - cron: '0 8 * * *'\n  workflow_dispatch: {}\n"
PAUSED = "on:\n  # PAUSED (owner decision). To resume, restore:\n  #   schedule:\n  #     - cron: '17 * * * *'\n  workflow_dispatch: {}\n"


def _iso(hours_ago):
    return (NOW - dt.timedelta(hours=hours_ago)).isoformat().replace("+00:00", "Z")


def _tree(tmp_path, files):
    for name, text in files.items():
        (tmp_path / name).write_text(text)
    return tmp_path


def test_commented_out_schedule_is_paused_and_active_schedule_is_not():
    assert wh.is_scheduled(ACTIVE) and not wh.is_scheduled(PAUSED)


def test_the_two_exp023_workflows_are_paused_in_this_repository():
    # Owner decision 2026-11-17 (commit fd3a0c3): both schedules removed; manual dispatch kept.
    assert wh.is_paused("research-funding-intraday-schedule.yml")
    assert wh.is_paused("exp23-forward-evaluation.yml")


def test_active_workflows_in_this_repository_are_still_checked():
    for wf in ("event-detection-schedule.yml", "live-evidence-collection.yml", "research-forward-schedule.yml",
               "export-learning-data.yml"):
        assert not wh.is_paused(wf), wf


def _check(tmp_path, files, runs, latest, owner_paused=("p.yml",)):
    root = _tree(tmp_path, files)
    old, old_paused = wh.EXPECTED, wh.OWNER_PAUSED
    wh.EXPECTED = {name: (3, None) for name in files}
    wh.OWNER_PAUSED = {name: "test" for name in owner_paused}
    try:
        return wh.check("o/r", None, NOW, fetch_runs=lambda _r, wf, _t: runs[wf], fetch_latest=lambda *_: latest, root=root)
    finally:
        wh.EXPECTED, wh.OWNER_PAUSED = old, old_paused


def test_paused_workflow_is_a_note_not_a_problem(tmp_path):
    found, notes = _check(tmp_path, {"a.yml": ACTIVE, "p.yml": PAUSED}, {"a.yml": [_run(1)], "p.yml": [_run(300)]}, _iso(1))
    assert found == []
    assert notes == ["paused (no schedule, manual only): p.yml"]


def test_resumed_workflow_is_checked_again(tmp_path):
    found, notes = _check(tmp_path, {"p.yml": ACTIVE}, {"p.yml": [_run(300)]}, _iso(1))
    assert found == ["p.yml: last success 300.0 h ago (limit 3 h)"] and notes == []


def test_scheduler_stall_is_one_extra_finding_and_hides_nothing(tmp_path):
    found, _ = _check(tmp_path, {"a.yml": ACTIVE}, {"a.yml": [_run(25)]}, _iso(25))
    assert found[0].startswith("GitHub scheduler: no scheduled run of any workflow for 25.0 h")
    assert found[1] == "a.yml: last success 25.0 h ago (limit 3 h)"


def test_scheduler_within_limit_is_quiet():
    assert wh.scheduler_stall(_iso(wh.SCHEDULER_STALL_H - 1), NOW) == []
    assert len(wh.scheduler_stall(_iso(wh.SCHEDULER_STALL_H + 1), NOW)) == 1
    assert len(wh.scheduler_stall(None, NOW)) == 1


def test_missing_workflow_file_is_reported_not_skipped(tmp_path):
    root = _tree(tmp_path, {})
    old = wh.EXPECTED
    wh.EXPECTED = {"gone.yml": (3, None)}
    try:
        found, _ = wh.check("o/r", None, NOW, fetch_runs=lambda *a: [_run(1)], fetch_latest=lambda *_: _iso(1), root=root)
    finally:
        wh.EXPECTED = old
    assert found == ["gone.yml: could not read runs or file (FileNotFoundError)"]


def test_unreadable_scheduler_history_is_reported(tmp_path):
    root = _tree(tmp_path, {"a.yml": ACTIVE})
    old = wh.EXPECTED
    wh.EXPECTED = {"a.yml": (3, None)}
    try:
        found, _ = wh.check("o/r", None, NOW, fetch_runs=lambda *a: [_run(1)],
                            fetch_latest=lambda *_: (_ for _ in ()).throw(OSError("down")), root=root)
    finally:
        wh.EXPECTED = old
    assert found == ["GitHub scheduler: could not read scheduled runs (OSError)"]


def test_accidental_schedule_removal_is_a_finding(tmp_path):
    # Review finding on PR #222: only an owner-approved pause may suppress the check.
    found, notes = _check(tmp_path, {"a.yml": PAUSED}, {"a.yml": [_run(1)]}, _iso(1), owner_paused=())
    assert found == ["a.yml: no active schedule in the workflow file, and it is not an owner-approved pause"]
    assert notes == []


def test_owner_paused_list_is_exactly_the_two_exp023_workflows():
    assert set(wh.OWNER_PAUSED) == {"research-funding-intraday-schedule.yml", "exp23-forward-evaluation.yml"}
    assert set(wh.OWNER_PAUSED) <= set(wh.EXPECTED)


def test_scheduler_gap_evidence_is_reproducible():
    import scheduler_gaps
    g = scheduler_gaps.gaps([_iso(0), _iso(10), _iso(1), _iso(4)])
    assert [round(x, 1) for x in g] == [6.0, 3.0, 1.0]
    assert g[0] < wh.SCHEDULER_STALL_H   # the documented limit must stay above the longest observed gap
