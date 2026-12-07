"""Source adapters. Each maps one input format to raw scope rows; validation happens later in validate.py.

An adapter renames fields and records every derivation in `mapping_notes`. It never fills a missing value.
Returns dict(rows, columns, ts_units, meta).
"""
import csv
import json

from .timeutil import TimestampError, parse_utc

# ------------------------------------------------------------------ Chronos ledger (repository research output)
CHRONOS_MAP = {
    "asset": "coin", "model_version": "model_version", "forecast_id": "id", "horizon_hours": "horizon_hours",
    "input_end_ts_utc": "input_end_ts", "issued_ts_utc": "issued_ts", "target_ts_utc": "target_ts",
    "forecast_direction": "direction", "forecast_value": "forecast_median", "quantile_q10": "forecast_q10",
    "quantile_q90": "forecast_q90", "resolved_ts_utc": "resolved_ts", "realized_price_ts_utc": "resolution_price_ts",
    "realized_value": "actual_price",
    "realized_direction": "actual_direction", "outcome_status": "status",
    "persistence_direction": "persistence_direction", "population": "population", "source_file": "forecast_file",
}
EPOCH_FIELDS_S1 = {"input_end_ts_utc": "epoch_ms", "issued_ts_utc": "epoch_ms", "target_ts_utc": "epoch_ms",
                   "resolved_ts_utc": "epoch_ms", "realized_price_ts_utc": "epoch_ms"}


def chronos_ledger(path):
    with open(path, encoding="utf-8") as fh:
        doc = json.load(fh)
    rows = []
    for f in doc.get("forecasts", []):
        r = {dst: f.get(src) for dst, src in CHRONOS_MAP.items()}
        r["model"] = "chronos"
        r["origin_ts_utc"] = None  # the ledger has no origin field; it is not inferred
        rows.append(r)
    columns = list(CHRONOS_MAP) + ["model"]  # origin_ts_utc is absent from the source
    meta = {
        "format": doc.get("format"),
        "generated_ts": doc.get("generated_ts"),
        "prospective_start_ts": doc.get("prospective_start_ts"),
        "seal_end_ts": doc.get("seal_end_ts"),
        "forecast_records": len(doc.get("forecasts", [])),
        "excluded_sealed_records": len(doc.get("excluded_sealed") or []),
        "skipped_records": len(doc.get("skipped") or []),
        "mapping_notes": [
            "model='chronos' constant; model_version from ledger",
            "resolved_ts_utc <- resolved_ts (when the ledger resolved the row)",
            "realized_price_ts_utc <- resolution_price_ts (market timestamp of the realized price row)",
            "neither timestamp is inferred from the other",
            "origin_ts_utc absent in ledger: left null, not inferred",
            "excluded_sealed and skipped ledger records are counted here and not normalised",
        ],
    }
    return {"rows": rows, "columns": columns, "ts_units": dict(EPOCH_FIELDS_S1), "meta": meta}


# ------------------------------------------------------------------ TimesFM owner export (contract)
TIMESFM_CONTRACT_COLUMNS = [
    "id", "coin", "horizon_hours", "ts", "target_ts", "input_end_ts", "price_at_prediction", "forecast_price",
    "predicted_return_pct", "direction", "model_version", "checkpoint", "inference_backend", "context_length",
    "features_used", "production_chosen_variant", "actual_return_pct", "actual_direction", "correct",
    "absolute_error", "signed_error", "resolved_ts", "forecast_horizon_steps",
]


def _read_csv(path):
    with open(path, encoding="utf-8", newline="") as fh:
        rd = csv.DictReader(fh)
        return list(rd.fieldnames or []), list(rd)


def timesfm_export(path):
    header, raw = _read_csv(path)
    rows = []
    for x in raw:
        resolved = bool((x.get("resolved_ts") or "").strip()) and bool((x.get("actual_direction") or "").strip())
        rows.append({
            "asset": x.get("coin"), "model": "timesfm", "model_version": x.get("model_version"),
            "forecast_id": x.get("id"), "horizon_hours": x.get("horizon_hours"), "origin_ts_utc": None,
            "input_end_ts_utc": x.get("input_end_ts"), "issued_ts_utc": x.get("ts"),
            "target_ts_utc": x.get("target_ts"), "forecast_direction": x.get("direction"),
            "forecast_value": x.get("forecast_price"), "quantile_q10": None, "quantile_q90": None,
            "resolved_ts_utc": x.get("resolved_ts") or None, "realized_price_ts_utc": None,
            "realized_value": None,
            "realized_direction": x.get("actual_direction") or None,
            "outcome_status": "resolved" if resolved else "pending",
            "persistence_direction": None, "population": None,
            "chosen_variant": x.get("production_chosen_variant") or None,
            "source_file": "owner_export:experiment_4_timesfm",
        })
    meta = {
        "contract_columns_missing": [c for c in TIMESFM_CONTRACT_COLUMNS if c not in header],
        "contract_columns_extra": [c for c in header if c not in TIMESFM_CONTRACT_COLUMNS],
        "mapping_notes": [
            "outcome_status derived: 'resolved' iff resolved_ts and actual_direction are both non-empty, else 'pending'",
            "issued_ts_utc <- ts; resolved_ts_utc <- resolved_ts",
            "realized_price_ts_utc, quantiles, realized price and persistence are not in the table: left null",
            "chosen_variant <- production_chosen_variant (provenance only, not a cohort); population left null",
        ],
    }
    columns = ["asset", "model", "model_version", "forecast_id", "horizon_hours", "input_end_ts_utc",
               "issued_ts_utc", "target_ts_utc", "forecast_direction", "forecast_value", "realized_direction",
               "outcome_status", "resolved_ts_utc", "chosen_variant", "source_file"]
    return {"rows": rows, "columns": columns, "ts_units": {k: "epoch_ms" for k in
            ("input_end_ts_utc", "issued_ts_utc", "target_ts_utc", "resolved_ts_utc")}, "meta": meta}


# ------------------------------------------------------------------ GitHub workflow run metadata
def github_runs(path, workflow):
    with open(path, encoding="utf-8") as fh:
        doc = json.load(fh)
    runs = doc["runs"] if isinstance(doc, dict) else doc
    rows = [{"record_kind": "run", "workflow": workflow, "run_id": r.get("id"), "event": r.get("event"),
             "run_started_ts_utc": r.get("run_started_at"), "run_updated_ts_utc": r.get("updated_at"),
             "conclusion": r.get("conclusion"), "commit_sha": r.get("head_sha"),
             "export_source": r.get("html_url") or "github_actions_api"} for r in runs]
    columns = ["record_kind", "workflow", "run_id", "event", "run_started_ts_utc", "run_updated_ts_utc",
               "conclusion", "commit_sha", "export_source"]
    meta = {"runs_in_file": len(rows), "total_count_reported": doc.get("total_count") if isinstance(doc, dict) else None,
            "mapping_notes": ["workflow run metadata only: the workflow uploads no artifact"]}
    return {"rows": rows, "columns": columns, "ts_units": {}, "meta": meta}


# ------------------------------------------------------------------ data-exports CSV file statistics
def csv_file_stats(path, rel_path, sha256, byte_size, commit_sha, workflow, ts_column="ts"):
    header, raw = _read_csv(path)
    good, bad = [], None
    if ts_column in header:
        bad = 0
        for x in raw:
            try:
                good.append(parse_utc(x.get(ts_column), "epoch_ms")[1])
            except TimestampError:
                bad += 1
    row = {"record_kind": "file", "workflow": workflow, "file_path": rel_path, "row_count": len(raw),
           "time_coverage_start_utc": min(good) if good else None,
           "time_coverage_end_utc": max(good) if good else None,
           "byte_size": byte_size, "sha256": sha256, "commit_sha": commit_sha,
           "schema_version": "header:" + ",".join(header), "export_source": "repository:" + rel_path}
    ids = [x.get("id") for x in raw] if "id" in header else []
    seen, dup = set(), 0
    for i in ids:
        dup += i in seen
        seen.add(i)
    ragged = sum(1 for x in raw if None in x or any(v is None for v in x.values()))
    ts_vals = [x.get(ts_column) for x in raw] if ts_column in header else []
    non_monotonic = sum(1 for a, b in zip(ts_vals, ts_vals[1:])
                        if a and b and a.isdigit() and b.isdigit() and int(b) < int(a))
    meta = {"file": rel_path, "ts_column": ts_column if ts_column in header else None,
            "rows_with_bad_ts": bad, "columns": header, "column_count": len(header),
            "duplicate_id_values": dup if ids else None, "ragged_rows": ragged,
            "ts_decreases_in_file_order": non_monotonic if ts_vals else None}
    return row, meta


# ------------------------------------------------------------------ owner exports that already use schema names
def owner_csv(path):
    """GLM and Sentiment V2 owner exports. Contract: column names = schema field names; timestamps ISO 8601 UTC."""
    header, raw = _read_csv(path)
    return {"rows": raw, "columns": header, "ts_units": {}, "meta": {"columns": header}}


# ------------------------------------------------------------------ authorised one-time D1 read-only export (raw API JSON)
D1_TABLES = ("experiment_4_timesfm", "glm_runs", "glm_adjustments", "glm_regime", "glm_decision_outcomes",
             "sv2_source_state")


def d1_rows(path):
    """Rows of one raw D1 API response file. The file must be a successful single-statement result."""
    with open(path, encoding="utf-8") as fh:
        doc = json.load(fh)
    if not doc.get("success") or len(doc.get("result") or []) != 1:
        raise ValueError(f"{path}: not a successful single-result D1 response")
    res = doc["result"][0]
    return res["results"], res.get("meta", {})


def _count(rows, *keys):
    c = {}
    for r in rows:
        k = "|".join("null" if r.get(x) is None else str(r.get(x)) for x in keys)
        c[k] = c.get(k, 0) + 1
    return dict(sorted(c.items()))


def d1_timesfm(rows):
    """experiment_4_timesfm rows -> s1 rows (same mapping as the owner-export contract)."""
    out = []
    for x in rows:
        resolved = x.get("resolved_ts") is not None and bool(x.get("actual_direction"))
        out.append({
            "asset": x.get("coin"), "model": "timesfm", "model_version": x.get("model_version"),
            "forecast_id": str(x.get("id")), "horizon_hours": x.get("horizon_hours"), "origin_ts_utc": None,
            "input_end_ts_utc": x.get("input_end_ts"), "issued_ts_utc": x.get("ts"),
            "target_ts_utc": x.get("target_ts"), "forecast_direction": x.get("direction"),
            "forecast_value": x.get("forecast_price"), "quantile_q10": None, "quantile_q90": None,
            "resolved_ts_utc": x.get("resolved_ts"), "realized_price_ts_utc": None, "realized_value": None,
            "realized_direction": x.get("actual_direction") or None,
            "outcome_status": "resolved" if resolved else "pending", "persistence_direction": None,
            "population": None, "chosen_variant": x.get("production_chosen_variant") or None,
            "source_file": "d1_export:experiment_4_timesfm",
        })
    columns = ["asset", "model", "model_version", "forecast_id", "horizon_hours", "input_end_ts_utc",
               "issued_ts_utc", "target_ts_utc", "forecast_direction", "forecast_value", "realized_direction",
               "outcome_status", "resolved_ts_utc", "chosen_variant", "source_file"]
    ts = {k: "epoch_ms" for k in ("input_end_ts_utc", "issued_ts_utc", "target_ts_utc", "resolved_ts_utc")}
    meta = {"rows": len(rows), "by_horizon_variant": _count(rows, "horizon_hours", "production_chosen_variant"),
            "mapping_notes": ["same mapping as timesfm_export(); outcome_status 'resolved' iff resolved_ts and "
                              "actual_direction are both present", "chosen_variant is provenance, not a cohort"]}
    return {"rows": out, "columns": columns, "ts_units": ts, "meta": meta}


# Exact reason values only. Any other value (for example 'applied_no_flip_capped') stays not_recorded and is listed.
APPLIED_REASON_MAP = {"applied": "yes", "no_signal": "no", "candidate_not_applied": "no"}


def d1_glm(runs, adjustments, regime, decisions):
    """GLM tables -> s4 rows + descriptive breakdowns.

    Only explicitly recorded facts become funnel stages:
      - run rows (glm_runs): run_status = status; origin = decision_cutoff_ts.
      - prediction rows (glm_adjustments): stage_applied stays null. The exact reason value goes to
        recorded_reason_applied (APPLIED_REASON_MAP; unknown values stay null and are listed in unmapped_reasons) and
        the numeric shift to recorded_applied_shift. Neither is proof that a non-zero shift reached the served value. glm_adjustments.applied is a probability shift, not a flag; it goes to adjustment_outcome.
        stage_input / stage_valid / stage_eligible / stage_resolved are not recorded in this table: left null.
    signal_status, glm_regime and glm_decision_outcomes are reported as descriptive breakdowns only; they are not
    mapped to funnel stages because they describe different lanes and units.
    """
    rows = []
    for r in runs:
        rows.append({"record_kind": "run", "record_id": r.get("run_id"), "run_id": r.get("run_id"),
                     "asset": r.get("asset"), "horizon_hours": None, "package_ts_utc": None,
                     "origin_ts_utc": r.get("decision_cutoff_ts"), "contract_version": r.get("schema_version"),
                     "input_version": r.get("input_version"), "prompt_version": r.get("prompt_version"),
                     "signal_version": r.get("rule_version"), "runtime_source": "d1:glm_runs",
                     "run_status": r.get("status")})
    for a in adjustments:
        reason = a.get("reason")
        rows.append({"record_kind": "prediction",
                     "record_id": f"adj:{a.get('coin')}:{a.get('horizon_hours')}:{a.get('prediction_ts')}",
                     "run_id": None, "asset": a.get("coin"), "horizon_hours": a.get("horizon_hours"),
                     "package_ts_utc": None, "origin_ts_utc": a.get("prediction_ts"),
                     "signal_version": a.get("rule_version"), "runtime_source": "d1:glm_adjustments:" + str(a.get("mode")),
                     "stage_applied": None,
                     "recorded_reason_applied": APPLIED_REASON_MAP.get(reason),
                     "recorded_applied_shift": a.get("applied"),
                     "adjustment_outcome": f"reason={reason};signal_status={a.get('signal_status')};"
                                           f"would_apply={a.get('would_apply')};applied_shift={a.get('applied')}"})
    columns = list(rows[0].keys()) if rows else []
    for r in rows:
        for k in r:
            if k not in columns:
                columns.append(k)
    applied_zero = sum(1 for a in adjustments if a.get("reason") == "applied" and not a.get("applied"))
    meta = {
        "glm_runs": {"rows": len(runs), "by_status": _count(runs, "status")},
        "glm_adjustments": {"rows": len(adjustments), "by_rule_version": _count(adjustments, "rule_version"),
                            "by_reason_signal_status": _count(adjustments, "reason", "signal_status"),
                            "reason_applied_with_zero_shift": applied_zero,
                            "unmapped_reasons": sorted({str(a.get("reason")) for a in adjustments
                                                        if a.get("reason") not in APPLIED_REASON_MAP})},
        "glm_regime": {"rows": len(regime), "by_version_origin_state": _count(regime, "regime_version", "origin",
                                                                             "state")},
        "glm_decision_outcomes": {"rows": len(decisions),
                                  "by_eligibility_outcome": _count(decisions, "eligibility", "outcome_status")},
        "mapping_notes": [
            "run rows: run_status <- glm_runs.status; origin_ts_utc <- decision_cutoff_ts",
            "prediction rows: stage_applied is NOT filled. recorded_reason_applied <- exact reason value (applied=yes; "
            "no_signal, candidate_not_applied=no; other values null, listed in unmapped_reasons). "
            "recorded_applied_shift <- glm_adjustments.applied (a probability shift). recorded_reason_applied=yes is "
            "not proof of a non-zero served adjustment; the final served effect is not inferred",
            "stage_input, stage_valid, stage_eligible, stage_applied, stage_resolved: not recorded as stages, left null",
            "signal_status, glm_regime and glm_decision_outcomes: descriptive breakdowns only, not funnel stages",
            "run-level (glm_runs) and prediction-level (glm_adjustments) rows have no recorded link: run_id null",
        ],
    }
    return {"rows": rows, "columns": columns, "ts_units": {"origin_ts_utc": "epoch_ms"}, "meta": meta}


def d1_sv2(rows):
    """sv2_source_state -> s5 lifetime rows. The table has no window counters and no attempt counter."""
    out = [{"source_id": r.get("source_id"), "family": None, "sentiment_version": "sv2",
            "counter_kind": "lifetime", "window_start_utc": None, "window_end_utc": None,
            "attempts": (r.get("ok_count") or 0) + (r.get("fail_count") or 0)
            if r.get("ok_count") is not None and r.get("fail_count") is not None else None,
            "successes": r.get("ok_count"), "failures": r.get("fail_count"), "status_class": r.get("last_status"),
            "last_success_ts_utc": r.get("last_success_ts"), "last_attempt_ts_utc": r.get("last_attempt_ts"),
            "freshness_age_h": None, "collector_version": None, "item_count": r.get("last_new_items")} for r in rows]
    columns = list(out[0].keys()) if out else []
    meta = {"rows": len(rows), "mapping_notes": [
        "sentiment_version = 'sv2' from the table name sv2_source_state (the table has no version column)",
        "attempts derived as ok_count + fail_count (the table records no attempt counter)",
        "counter_kind = lifetime; the table has no window counters, so window evidence is MISSING",
        "freshness_age_h left null: the bundle reads no clock"]}
    return {"rows": out, "columns": columns, "ts_units": {"last_success_ts_utc": "epoch_ms",
                                                          "last_attempt_ts_utc": "epoch_ms"}, "meta": meta}
