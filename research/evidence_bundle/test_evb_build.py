"""End-to-end offline build on synthetic fixtures: determinism, manifest, tampering, secrets, absent inputs."""
import csv
import json
import os

import pytest

from evidence_bundle import adapters
from evidence_bundle.build import build, main
from evidence_bundle.manifest import SecretFound, verify_bundle
from evidence_bundle.schemas import SCOPES

BTS = "2026-12-07T12:00:00Z"
E1, E2, E3 = 1793361629390, 1793404829390, 1793448029390


def ledger_fc(fid, h, end, d, actual="UP", status="resolved"):
    return {"id": fid, "coin": "BTC", "model_version": "chronos-2", "horizon_hours": h, "input_end_ts": end,
            "issued_ts": end + 1000, "target_ts": end + h * 3600000, "direction": d, "forecast_median": 1.0,
            "forecast_q10": 0.9, "forecast_q90": 1.1, "resolution_price_ts": end + h * 3600000 if status ==
            "resolved" else None, "resolved_ts": end + h * 3600000 + 7000 if status == "resolved" else None, "actual_price": 1.0 if status == "resolved" else None,
            "actual_direction": actual if status == "resolved" else None, "status": status,
            "persistence_direction": "DOWN", "population": "post_seal_descriptive", "forecast_file": f"f/{fid}.json"}


def write_csv(path, header, rows):
    with open(path, "w", newline="", encoding="utf-8") as fh:
        w = csv.writer(fh, lineterminator="\n")
        w.writerow(header)
        w.writerows(rows)


@pytest.fixture
def inputs(tmp_path):
    d = tmp_path / "in"
    d.mkdir()
    led = {"format": "exp008-chronos-ledger-v1", "generated_ts": E3, "forecasts": [
        ledger_fc("c1", 12, E1, "UP"), ledger_fc("c2", 12, E2, "DOWN"), ledger_fc("c3", 24, E1, "UP"),
        ledger_fc("c4", 12, E3, "UP", status="pending")], "excluded_sealed": [{"id": "s"}], "skipped": []}
    (d / "ledger.json").write_text(json.dumps(led))
    tfm = []
    for fid, h, end, dr, res in (("t1", 12, E1, "UP", True), ("t2", 12, E2, "UP", True),
                                 ("t3", 12, E3, "UP", False), ("t9", 24, E2, "DOWN", True)):
        row = {c: "" for c in adapters.TIMESFM_CONTRACT_COLUMNS}
        row.update(id=fid, coin="BTC", horizon_hours=h, ts=end + 500, target_ts=end + h * 3600000,
                   input_end_ts=end, direction=dr, model_version="timesfm-2.5", forecast_price=1.0)
        if res:
            row.update(actual_direction="UP", resolved_ts=end + h * 3600000 + 1)
        tfm.append([row[c] for c in adapters.TIMESFM_CONTRACT_COLUMNS])
    write_csv(d / "timesfm.csv", adapters.TIMESFM_CONTRACT_COLUMNS, tfm)
    de = d / "data-exports"
    de.mkdir()
    write_csv(de / "btc_data.csv", ["id", "ts", "btc_price", "technical_score"], [[1, E1, 1, 0], [2, E2, 1, 0]])
    write_csv(de / "btc_predictions.csv", ["id", "ts", "p_up"], [[1, E1, 0.5], [2, "bad", 0.5]])
    (d / "runs.json").write_text(json.dumps({"total": 1, "runs": [
        {"id": 1, "event": "schedule", "conclusion": "success", "run_started_at": "2026-12-06T16:56:21Z",
         "updated_at": "2026-12-06T16:57:03Z", "head_sha": "abc", "html_url": "https://example.invalid/r/1"}]}))
    glm_cols = list(SCOPES["s4_glm_funnel"]["fields"])
    write_csv(d / "glm.csv", glm_cols, [
        ["run" if c == "record_kind" else "R1" if c in ("record_id", "run_id") else "BTC" if c == "asset" else ""
         for c in glm_cols],
        ["prediction" if c == "record_kind" else "P1" if c == "record_id" else "R1" if c == "run_id" else
         "BTC" if c == "asset" else "yes" if c == "stage_input" else "" for c in glm_cols]])
    sv_cols = list(SCOPES["s5_sentiment_v2_sources"]["fields"])
    vals = {"source_id": "rss1", "sentiment_version": "v2", "counter_kind": "lifetime", "attempts": 3,
            "successes": 2, "failures": 1}
    write_csv(d / "sv2.csv", sv_cols, [[vals.get(c, "") for c in sv_cols],
                                       [{**vals, "sentiment_version": "v1"}.get(c, "") for c in sv_cols]])
    return d


def full(d, out):
    return build(str(out), BTS, str(d / "ledger.json"), str(d / "data-exports"), str(d / "runs.json"),
                 str(d / "timesfm.csv"), str(d / "glm.csv"), str(d / "sv2.csv"), "deadbeef")


def tree(root):
    out = {}
    for dp, _dn, fns in os.walk(root):
        for fn in fns:
            p = os.path.join(dp, fn)
            out[os.path.relpath(p, root)] = open(p, "rb").read()
    return out


def test_full_build_is_deterministic_and_verified(inputs, tmp_path):
    m1, rep, avail = full(inputs, tmp_path / "b1")
    full(inputs, tmp_path / "b2")
    assert tree(tmp_path / "b1") == tree(tmp_path / "b2")
    assert verify_bundle(str(tmp_path / "b1")) == []
    assert m1["production_credentials_included"] is False and m1["production_access_used"] is False
    assert all(s["status"] != "OWNER-EXPORT-REQUIRED" for s in avail["s4_glm_funnel"] + avail["s5_sentiment_v2_sources"])
    # sources are byte-identical copies
    assert (tmp_path / "b1/sources/chronos_ledger.json").read_bytes() == (inputs / "ledger.json").read_bytes()


def test_full_build_scope_results(inputs, tmp_path):
    _m, rep, _a = full(inputs, tmp_path / "b")
    s1 = rep["scopes"]["s1_forecast_matched"]
    assert s1["descriptive_unverified_matched"] == 3       # 12h E1, 12h E2, 12h E3 (pending kept)
    assert s1["prospective_matched"] == 0                  # no origin, no prospective label: nothing eligible
    assert s1["unmatched_chronos"] == ["c3"] and s1["unmatched_timesfm"] == ["t9"]
    h12 = rep["scopes"]["s6_scorecard"]["descriptive_unverified_matched"]["horizons"]["12"]
    assert h12["scored_pairs"] == 2 and h12["pending_or_unresolved_pairs"] == 1
    assert rep["sources"]["chronos_ledger"]["excluded_sealed_records"] == 1
    assert rep["sources"]["data_exports"][1]["rows_with_bad_ts"] == 1
    assert rep["scopes"]["s4_glm_funnel"]["run_level"]["denominator_runs"] == 1
    assert rep["scopes"]["s4_glm_funnel"]["prediction_level"]["stages"]["stage_valid"]["not_recorded"] == 1
    assert rep["scopes"]["s5_sentiment_v2_sources"]["non_v2_rows_excluded"] == 1
    assert rep["scopes"]["s2_zone_path"]["rows"] == 0
    assert rep["descriptive_only"] is True and rep["claims"] == "none"


def test_absent_inputs_reported_as_blockers(inputs, tmp_path):
    os.remove(inputs / "data-exports" / "btc_predictions.csv")
    os.remove(inputs / "data-exports" / "btc_data.csv")              # no CSV left: both required files absent
    _m, rep, avail = build(str(tmp_path / "b"), BTS, str(inputs / "ledger.json"), str(inputs / "data-exports"),
                           None, None, None, None)
    assert "s1/s6 matched comparison: TimesFM owner export not supplied" in rep["blockers"]
    assert "s3: data-exports/btc_predictions.csv absent" in rep["blockers"]
    assert avail["s1_forecast_matched"][1]["status"] == "OWNER-EXPORT-REQUIRED"
    assert avail["s3_learning_export"][0]["status"] == "MISSING"            # no run metadata
    assert avail["s3_learning_export"][2]["status"] == "MISSING"            # artifacts never exist
    assert avail["s4_glm_funnel"][0]["status"] == "OWNER-EXPORT-REQUIRED"
    assert rep["scopes"]["s6_scorecard"]["matched"] is False


@pytest.mark.parametrize("target,mutate,problem", [
    ("sources/chronos_ledger.json", lambda b: b.replace(b'"UP"', b'"DN"', 1), "sha256_mismatch"),
    ("normalized/s1_forecast_matched.jsonl", lambda b: b + b"\n", "size_mismatch"),
])
def test_tampered_file_detected(inputs, tmp_path, target, mutate, problem):
    full(inputs, tmp_path / "b")
    p = tmp_path / "b" / target
    p.write_bytes(mutate(p.read_bytes()))
    assert problem in {x["problem"] for x in verify_bundle(str(tmp_path / "b"))}
    assert main(["--out", str(tmp_path / "b"), "--build-ts", BTS, "--verify-only"]) == 1


def test_deleted_file_detected(inputs, tmp_path):
    full(inputs, tmp_path / "b")
    os.remove(tmp_path / "b" / "report.json")
    assert verify_bundle(str(tmp_path / "b")) == [{"path": "report.json", "problem": "missing_file"}]


def test_secret_in_source_rejects_build(inputs, tmp_path):
    with open(inputs / "glm.csv", "a", encoding="utf-8") as fh:
        fh.write("note,api_key=ABCDEFGHIJKLMNOPQRSTUVWX\n")
    with pytest.raises(SecretFound):
        full(inputs, tmp_path / "b")


def test_credentials_flag_tamper_detected(inputs, tmp_path):
    full(inputs, tmp_path / "b")
    mp = tmp_path / "b" / "manifest.json"
    m = json.loads(mp.read_text())
    m["production_credentials_included"] = True
    mp.write_text(json.dumps(m))
    assert {"path": "manifest.json", "problem": "credentials_flag_not_false"} in verify_bundle(str(tmp_path / "b"))


def test_refuses_non_empty_output_and_bad_build_ts(inputs, tmp_path):
    (tmp_path / "b").mkdir()
    (tmp_path / "b" / "x").write_text("x")
    with pytest.raises(SystemExit):
        full(inputs, tmp_path / "b")
    with pytest.raises(Exception):
        build(str(tmp_path / "c"), "2026-12-07 12:00", str(inputs / "ledger.json"))


def test_timesfm_contract_columns_checked(inputs, tmp_path):
    write_csv(inputs / "timesfm.csv", ["id", "coin", "ts", "extra_col"], [["t1", "BTC", E1, "z"]])
    _m, rep, _a = full(inputs, tmp_path / "b")
    meta = rep["sources"]["timesfm_export"]
    assert "input_end_ts" in meta["contract_columns_missing"] and meta["contract_columns_extra"] == ["extra_col"]
    assert rep["validation"]["s1_forecast_matched:timesfm"]["counts"]["rejected"] == 1


def _s1(out):
    return [json.loads(x) for x in open(out / "normalized/s1_forecast_matched.jsonl")]


def test_runs_classified_as_api_metadata_not_artifact(inputs, tmp_path):
    m, _r, _a = full(inputs, tmp_path / "b")
    kinds = {e["path"]: e["source_kind"] for e in m["files"]}
    assert kinds["sources/github_runs_export_learning_data.json"] == "github_actions_api_metadata"
    assert "existing_github_artifact" not in kinds.values()


def test_resolution_timestamps_keep_distinct_meanings(inputs, tmp_path):
    full(inputs, tmp_path / "b")
    rows = {r["forecast_id"]: r for r in _s1(tmp_path / "b")}
    c1 = rows["c1"]
    assert c1["realized_price_ts_utc"] == "2026-10-31T00:00:29.390Z"   # resolution_price_ts
    assert c1["resolved_ts_utc"] == "2026-10-31T00:00:36.390Z"         # resolved_ts, 7 s later
    assert rows["c4"]["resolved_ts_utc"] is None and rows["c4"]["realized_price_ts_utc"] is None
    t1 = rows["t1"]
    assert t1["resolved_ts_utc"] == "2026-10-31T00:00:29.391Z"         # TimesFM resolved_ts preserved
    assert t1["realized_price_ts_utc"] is None                          # not in table, not inferred
    assert rows["t3"]["resolved_ts_utc"] is None


def test_chosen_variant_is_not_population(inputs, tmp_path):
    p = inputs / "timesfm.csv"
    rows = list(csv.reader(open(p, encoding="utf-8")))
    i = rows[0].index("production_chosen_variant")
    for r in rows[1:]:
        r[i] = "timesfm_v3"
    write_csv(p, rows[0], rows[1:])
    full(inputs, tmp_path / "b")
    t = [r for r in _s1(tmp_path / "b") if r["model"] == "timesfm"]
    assert {r["chosen_variant"] for r in t} == {"timesfm_v3"}
    assert {r["population"] for r in t} == {None}


def test_unverified_rows_never_enter_prospective_denominator(inputs, tmp_path):
    _m, rep, _a = full(inputs, tmp_path / "b")
    el = rep["scopes"]["s1_prospective_eligibility"]
    assert el["chronos"]["counts"]["eligible"] == 0 and el["timesfm"]["counts"]["eligible"] == 0
    assert el["chronos"]["counts"]["by_reason"] == {"origin_ts_missing": 4, "population_not_prospective": 4}
    assert el["timesfm"]["counts"]["by_reason"] == {"origin_ts_missing": 4, "population_missing": 4}
    sp = rep["scopes"]["s6_scorecard"]["prospective_matched"]
    assert sp["horizons"] == {}
    assert any(b.startswith("s1/s6 prospective matched scorecard: no pair is eligible") for b in rep["blockers"])
    s6 = [json.loads(x) for x in open(tmp_path / "b/normalized/s6_scorecard.jsonl")]
    assert s6 and {r["matched_status"] for r in s6} == {"descriptive"}
    assert {r["cohort_id"] for r in s6} == {"descriptive_unverified_exact_input_end"}



def test_all_data_export_csvs_covered_with_integrity(inputs, tmp_path):
    write_csv(inputs / "data-exports" / "eth_data.csv", ["id", "ts", "eth_price"],
              [[1, E2, 1], [1, E1, 1], [2, E3]])                     # duplicate id, ts decrease, ragged row
    _m, rep, _a = full(inputs, tmp_path / "b")
    meta = {m["file"]: m for m in rep["sources"]["data_exports"]}
    assert sorted(meta) == ["data-exports/btc_data.csv", "data-exports/btc_predictions.csv",
                            "data-exports/eth_data.csv"]
    e = meta["data-exports/eth_data.csv"]
    assert (e["duplicate_id_values"], e["ts_decreases_in_file_order"], e["ragged_rows"]) == (1, 1, 1)
    assert meta["data-exports/btc_data.csv"]["duplicate_id_values"] == 0


# ---------------------------------------------------------------- authorised D1 export (raw API JSON)
def d1_file(path, rows):
    path.write_text(json.dumps({"success": True, "errors": [], "result": [
        {"results": rows, "success": True, "meta": {"rows_read": len(rows), "rows_written": 0}}]}))


@pytest.fixture
def d1dir(tmp_path):
    d = tmp_path / "d1"
    d.mkdir()
    (d / "EXPORT_RECORD.json").write_text(json.dumps({"format": "qui13-d1-readonly-export-v1"}))
    d1_file(d / "experiment_4_timesfm.json", [
        {"id": 1, "coin": "BTC", "horizon_hours": 12, "ts": E1 + 500, "target_ts": E1 + 43200000,
         "input_end_ts": E1, "direction": "UP", "model_version": "timesfm-2.5", "forecast_price": 1.0,
         "actual_direction": "UP", "resolved_ts": E1 + 43200001, "production_chosen_variant": "original"},
        {"id": 2, "coin": "BTC", "horizon_hours": 12, "ts": E1 + 600, "target_ts": E1 + 43200000,
         "input_end_ts": E1, "direction": "DOWN", "model_version": "timesfm-2.5", "forecast_price": 1.0,
         "actual_direction": "UP", "resolved_ts": E1 + 43200001, "production_chosen_variant": "experimental"}])
    d1_file(d / "glm_runs.json", [
        {"run_id": "R1", "asset": "BTC", "decision_cutoff_ts": E1, "status": "completed", "schema_version": "s",
         "input_version": "i", "prompt_version": "p", "rule_version": "r"},
        {"run_id": "R2", "asset": "BTC", "decision_cutoff_ts": E2, "status": "invalid_output",
         "schema_version": "s", "input_version": "i", "prompt_version": "p", "rule_version": "r"}])
    d1_file(d / "glm_adjustments.json", [
        {"coin": "BTC", "horizon_hours": 24, "prediction_ts": E1, "signal_status": "NO_SIGNAL", "would_apply": 0,
         "applied": -0.06, "reason": "applied", "rule_version": "glm-qual-0.5", "mode": "active"},
        {"coin": "BTC", "horizon_hours": 24, "prediction_ts": E2, "signal_status": "ELIGIBLE",
         "would_apply": -0.03, "applied": 0, "reason": "applied", "rule_version": "glm-qual-0.5", "mode": "active"},
        {"coin": "BTC", "horizon_hours": 24, "prediction_ts": E3, "signal_status": "CANDIDATE",
         "would_apply": -0.03, "applied": 0, "reason": "candidate_not_applied", "rule_version": "glm-qual-0.5",
         "mode": "active"}])
    adj = json.loads((d / "glm_adjustments.json").read_text())
    adj["result"][0]["results"].append(
        {"coin": "BTC", "horizon_hours": 24, "prediction_ts": E3 + 1, "signal_status": "CANDIDATE",
         "would_apply": -0.03, "applied": -0.06, "reason": "applied_no_flip_capped", "rule_version": "glm-qual-0.5",
         "mode": "active"})
    (d / "glm_adjustments.json").write_text(json.dumps(adj))
    d1_file(d / "glm_regime.json", [{"regime_version": "glm-regime-2", "origin": 1, "state": "directional"}])
    d1_file(d / "glm_decision_outcomes.json", [{"eligibility": "CANDIDATE", "outcome_status": "resolved"}])
    d1_file(d / "sv2_source_state.json", [
        {"source_id": "rss1", "ok_count": 5, "fail_count": 2, "last_status": "RATE_LIMITED",
         "last_success_ts": E1, "last_attempt_ts": E2, "last_new_items": 0}])
    return d


def d1build(inputs, d1dir, out):
    return build(str(out), BTS, str(inputs / "ledger.json"), str(inputs / "data-exports"), str(inputs / "runs.json"),
                 generator_commit="deadbeef", d1_export_dir=str(d1dir))


def test_d1_export_build(inputs, d1dir, tmp_path):
    m, rep, avail = d1build(inputs, d1dir, tmp_path / "b")
    kinds = {e["path"]: e["source_kind"] for e in m["files"]}
    assert kinds["sources/d1_glm_runs.json"] == "authorised_d1_readonly_export"
    assert kinds["sources/d1_EXPORT_RECORD.json"] == "authorised_d1_readonly_export"
    assert verify_bundle(str(tmp_path / "b")) == []
    # TimesFM: two variants on one origin are ambiguous, never matched
    assert rep["scopes"]["s1_forecast_matched"]["ambiguous"][0]["b_ids"] == ["1", "2"]
    # GLM: no funnel stage is filled; the recorded reason and the numeric shift are separate fields
    g = rep["scopes"]["s4_glm_funnel"]
    assert g["run_level"] == {"denominator_runs": 2, "by_run_status": {"completed": 1, "invalid_output": 1}}
    st = g["prediction_level"]["stages"]
    for s in ("stage_input", "stage_valid", "stage_eligible", "stage_applied", "stage_resolved"):
        assert st[s] == {"yes": 0, "no": 0, "not_recorded": 4}             # no funnel stage is filled
    ra = g["recorded_reason_applied"]
    assert ra["counts"] == {"yes": 2, "no": 1, "not_recorded": 1}          # unknown reason not guessed
    assert ra["shift_breakdown"] == {"reason_yes_nonzero_shift": 1, "reason_yes_zero_shift": 1,
                                     "reason_yes_shift_missing": 0, "reason_no_nonzero_shift": 0}
    assert "not proof" in ra["meaning"]
    assert g["descriptive_breakdowns"]["glm_adjustments"]["unmapped_reasons"] == ["applied_no_flip_capped"]
    assert g["descriptive_breakdowns"]["glm_adjustments"]["reason_applied_with_zero_shift"] == 1
    # Sentiment: lifetime only; window evidence missing
    s5 = rep["scopes"]["s5_sentiment_v2_sources"]
    assert s5["lifetime"]["rss1"][0]["attempts"] == 7 and s5["window"] == {}
    assert "s5 window counters: not recorded in sv2_source_state (lifetime only)" in rep["blockers"]
    assert [i["status"] for i in avail["s5_sentiment_v2_sources"]] == ["PRESENT", "MISSING"]
    assert avail["s4_glm_funnel"][0]["status"] == "PRESENT"
    assert avail["s1_forecast_matched"][1]["status"] == "PRESENT"


def test_d1_export_and_owner_csv_are_exclusive(inputs, d1dir, tmp_path):
    with pytest.raises(SystemExit):
        build(str(tmp_path / "b"), BTS, timesfm_export=str(inputs / "timesfm.csv"), d1_export_dir=str(d1dir))


def test_d1_missing_table_reported(inputs, d1dir, tmp_path):
    os.remove(d1dir / "glm_regime.json")
    _m, rep, avail = d1build(inputs, d1dir, tmp_path / "b")
    assert "d1 export: glm_regime.json absent" in rep["blockers"]
    assert avail["s4_glm_funnel"][0]["status"] == "OWNER-EXPORT-REQUIRED"


def test_partial_missing_required_csv_reported(inputs, tmp_path):
    os.remove(inputs / "data-exports" / "btc_predictions.csv")       # one required file missing, others remain
    write_csv(inputs / "data-exports" / "eth_data.csv", ["id", "ts", "eth_price"], [[1, E1, 1]])
    _m, rep, _a = full(inputs, tmp_path / "b")
    assert "s3: data-exports/btc_predictions.csv absent" in rep["blockers"]
    assert sorted(m["file"] for m in rep["sources"]["data_exports"]) == ["data-exports/btc_data.csv",
                                                                         "data-exports/eth_data.csv"]
