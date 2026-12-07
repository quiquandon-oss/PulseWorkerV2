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
    good, bad = [], 0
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
    meta = {"file": rel_path, "ts_column": ts_column if ts_column in header else None,
            "rows_with_bad_ts": bad, "columns": header}
    return row, meta


# ------------------------------------------------------------------ owner exports that already use schema names
def owner_csv(path):
    """GLM and Sentiment V2 owner exports. Contract: column names = schema field names; timestamps ISO 8601 UTC."""
    header, raw = _read_csv(path)
    return {"rows": raw, "columns": header, "ts_units": {}, "meta": {"columns": header}}
