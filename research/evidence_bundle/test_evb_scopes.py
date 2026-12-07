"""Scope logic: matching, scorecard, leakage guard, inference guard, GLM funnel, Sentiment V2, statistics."""
import pytest

from evidence_bundle import scopes
from evidence_bundle.validate import validate_rows


def f(model, fid, h, end, fdir, real="UP", status="resolved", persist="DOWN"):
    return {"asset": "BTC", "model": model, "model_version": "v", "forecast_id": fid, "horizon_hours": h,
            "origin_ts_utc": None, "input_end_ts_utc": end, "issued_ts_utc": end, "target_ts_utc": end,
            "forecast_direction": fdir, "realized_direction": real if status == "resolved" else None,
            "outcome_status": status, "persistence_direction": persist, "source_file": "x"}


T1, T2, T3, T4 = ("2026-11-0%dT00:00:00.000Z" % d for d in (1, 2, 3, 4))


def test_exact_matching_keeps_unmatched_pending_and_ambiguous():
    a = [f("c", "a1", 12, T1, "UP"), f("c", "a2", 12, T2, "UP", status="pending"), f("c", "a3", 12, T3, "UP"),
         f("c", "a4", 12, T4, "UP"), f("c", "a5", 12, T4, "DOWN")]
    b = [f("t", "b1", 12, T1, "DOWN"), f("t", "b2", 12, T2, "UP"), f("t", "b3", 24, T3, "UP"),
         f("t", "b4", 12, T4, "UP")]
    m = scopes.match_forecasts(a, b)
    assert [(x["a"]["forecast_id"], x["b"]["forecast_id"]) for x in m["matched"]] == [("a1", "b1"), ("a2", "b2")]
    assert [r["forecast_id"] for r in m["unmatched_a"]] == ["a3"]   # horizon differs: no match
    assert [r["forecast_id"] for r in m["unmatched_b"]] == ["b3"]
    assert m["ambiguous"][0]["a_ids"] == ["a4", "a5"]               # duplicate key: no pair formed


def test_scorecard_pending_and_conflict_not_scored():
    a = [f("c", "a1", 12, T1, "UP"), f("c", "a2", 12, T2, "UP", status="pending"), f("c", "a3", 12, T3, "UP")]
    b = [f("t", "b1", 12, T1, "DOWN"), f("t", "b2", 12, T2, "UP"), f("t", "b3", 12, T3, "UP", real="DOWN")]
    summary, rows = scopes.scorecard(scopes.match_forecasts(a, b), "c", "t", "r1", "k")
    h = summary["horizons"]["12"]
    assert h["matched_pairs"] == 3 and h["scored_pairs"] == 1
    assert h["pending_or_unresolved_pairs"] == 1
    assert h["resolution_conflicts"] == [T3]
    assert h["c"]["hits"] == 1 and h["t"]["hits"] == 0 and h["persistence"]["hits"] == 0
    assert h["mcnemar"] == {"a_only_correct": 1, "b_only_correct": 0, "p_two_sided_exact": 1.0}
    assert summary["descriptive_only"] is True
    v = validate_rows("s6_scorecard", rows)
    assert v["counts"]["rejected"] == 0 and {r["denominator"] for r in rows} == {1}


def test_statistics_reference_values():
    lo, hi = scopes.wilson_interval(17, 34)
    assert round(lo, 2) == 0.34 and round(hi, 2) == 0.66
    assert scopes.wilson_interval(0, 0) == (None, None)
    assert scopes.mcnemar_exact(6, 6) == 1.0
    assert round(scopes.mcnemar_exact(7, 5), 2) == 0.77
    assert round(scopes.mcnemar_exact(0, 6), 4) == 0.0312


def zone(issued, end, origin="2026-12-07T09:00:00.000Z"):
    return {"forecast_id": issued, "issued_ts_utc": issued, "input_end_ts_utc": end, "origin_ts_utc": origin}


def test_post_origin_leakage_rejected():
    rows = [zone("2026-12-07T09:00:00.000Z", "2026-12-07T08:45:00.000Z"),   # at origin: admitted
            zone("2026-12-07T09:00:00.001Z", "2026-12-07T08:45:00.000Z"),   # issued 1 ms late
            zone("2026-12-07T08:59:00.000Z", "2026-12-07T09:05:00.000Z")]   # input after origin
    r = scopes.asof_check(rows)
    assert r["counts"] == {"admitted": 1, "leaked": 2}
    assert [x["_leakage"] for x in r["leaked"]] == [["issued_after_origin"], ["input_after_origin"]]


def test_zone_inference_blocked():
    with pytest.raises(scopes.ProtocolNotFrozen):
        scopes.zone_inference([])
    with pytest.raises(scopes.ProtocolNotFrozen):
        scopes.zone_inference([], {"status": "draft"})
    with pytest.raises(scopes.ProtocolNotFrozen):
        scopes.zone_inference([], {"status": "frozen", "review_ref": "x"})


def g(kind, rid, run=None, **stages):
    r = {"record_kind": kind, "record_id": rid, "run_id": run, "run_status": stages.pop("run_status", None),
         "exclusion_reason": stages.pop("exclusion_reason", None)}
    for s in scopes.STAGES:
        r[s] = stages.get(s)
    return r


def test_glm_denominators_separate_and_missing_stages_not_inferred():
    rows = [g("run", "R1", run_status="ok"), g("run", "R2"),
            g("prediction", "P1", "R1", stage_input="yes", stage_valid="yes", stage_eligible="yes",
              stage_applied="yes"),
            g("prediction", "P2", "R1", stage_input="yes", stage_applied="yes"),          # valid/eligible missing
            g("prediction", "P3", "R1", stage_input="yes", stage_eligible="no", stage_applied="yes"),
            g("prediction", "P4", "R9", stage_input="no", exclusion_reason="no_package")]
    out = scopes.glm_funnel(rows)
    assert out["run_level"] == {"denominator_runs": 2, "by_run_status": {"not_recorded": 1, "ok": 1}}
    assert out["prediction_level"]["denominator_predictions"] == 4
    assert out["prediction_level"]["stages"]["stage_valid"] == {"yes": 1, "no": 0, "not_recorded": 3}
    assert out["prediction_level"]["stages"]["stage_applied"] == {"yes": 3, "no": 0, "not_recorded": 1}
    assert out["stage_inconsistencies"] == [{"record_id": "P3", "yes_stage": "stage_applied",
                                             "after_no_stage": "stage_eligible"}]
    assert out["predictions_without_run_record"] == ["P4"]
    assert out["prediction_level"]["exclusion_reasons"] == {"no_package": 1}


def sv(src, ver, kind, a, s, fl, ws=None, we=None):
    return {"source_id": src, "sentiment_version": ver, "counter_kind": kind, "attempts": a, "successes": s,
            "failures": fl, "status_class": None, "last_success_ts_utc": None, "last_attempt_ts_utc": None,
            "freshness_age_h": None, "window_start_utc": ws, "window_end_utc": we}


def test_sentiment_v2_only_and_counters_kept_apart():
    rows = [sv("rss1", "v2.1", "lifetime", 100, 90, 10),
            sv("rss1", "v2.1", "window", 10, 9, 1, "2026-12-06T00:00:00.000Z", "2026-12-07T00:00:00.000Z"),
            sv("rss1", "v1", "lifetime", 500, 400, 100),
            sv("fng", "legacy", "window", 5, 5, 0),
            sv("x", "v20", "lifetime", 1, 1, 0),                 # 'v20' is not V2
            sv("bad", "sv2", "window", 5, 3, 1)]                  # counts do not add up; no window bounds
    out = scopes.sentiment_v2(rows)
    assert out["v2_rows"] == 3 and out["non_v2_rows_excluded"] == 3
    assert out["non_v2_versions_seen"] == ["legacy", "v1", "v20"]
    assert out["lifetime"]["rss1"][0]["attempts"] == 100
    assert out["window"]["rss1"][0]["attempts"] == 10              # not 110: never summed
    assert {p["problem"] for p in out["consistency_problems"]} == {"attempts_ne_successes_plus_failures",
                                                                  "window_bounds_missing"}


def p(model, fid, end, origin, issued=None, pop="prospective", fdir="UP"):
    r = f(model, fid, 24, end, fdir)
    r.update(origin_ts_utc=origin, issued_ts_utc=issued or end, population=pop)
    return r


O = "2026-11-05T00:00:00.000Z"


def test_prospective_eligibility_reasons():
    rows = [p("c", "ok", T1, O),
            p("c", "seal", T1, O, pop="post_seal_descriptive"),
            p("c", "nopop", T1, O, pop=None),
            p("c", "noorigin", T1, None),
            p("c", "late", T1, O, issued="2026-11-05T00:00:00.001Z"),
            p("c", "leak", "2026-11-06T00:00:00.000Z", O)]
    e = scopes.prospective_eligibility(rows)
    assert [r["forecast_id"] for r in e["eligible"]] == ["ok"]
    assert {x["forecast_id"]: x["reasons"] for x in e["ineligible"]} == {
        "seal": ["population_not_prospective"], "nopop": ["population_missing"],
        "noorigin": ["origin_ts_missing"], "late": ["issued_after_origin"],
        "leak": ["issued_after_origin", "input_after_origin"]}


def test_prospective_denominator_only_eligible_pairs():
    a = [p("c", "a1", T1, O), p("c", "a2", T2, O, pop="post_seal_descriptive"), p("c", "a3", T3, None)]
    b = [p("t", "b1", T1, O), p("t", "b2", T2, O), p("t", "b3", T3, O)]
    ea, eb = scopes.prospective_eligibility(a), scopes.prospective_eligibility(b)
    sp, rows = scopes.scorecard(scopes.match_forecasts(ea["eligible"], eb["eligible"]), "c", "t", "r", "pro")
    assert sp["horizons"]["24"]["scored_pairs"] == 1                       # a2 (sealed) and a3 (no origin) excluded
    assert {r["matched_status"] for r in rows} == {"matched"}
    sd, rows_d = scopes.scorecard(scopes.match_forecasts(a, b), "c", "t", "r", "desc", matched_status="descriptive")
    assert sd["horizons"]["24"]["scored_pairs"] == 3 and {r["matched_status"] for r in rows_d} == {"descriptive"}
