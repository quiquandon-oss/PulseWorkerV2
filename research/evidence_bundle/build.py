"""Deterministic, offline bundle build. No network, no D1, no credentials.

Usage (from research/):
  python3 -m evidence_bundle.build --out DIR --build-ts 2026-12-07T00:00:00Z \
      --chronos-ledger PATH --data-exports DIR --github-runs PATH \
      [--timesfm-export CSV] [--glm-export CSV] [--sentiment-export CSV] [--generator-commit SHA]

Output: sources/ (byte-identical copies), normalized/<scope>.jsonl, report.json, availability.json, manifest.json.
The same inputs and arguments give byte-identical output.
"""
import argparse
import json
import os
import shutil
import sys

from . import adapters, availability, scopes
from .manifest import build_manifest, file_entry, verify_bundle
from .schemas import SCOPES
from .timeutil import parse_utc
from .validate import validate_rows

EVAL_RULE = "qui13-s6-direction-v1"
EXPORT_WORKFLOW = "export-learning-data.yml"
DATA_EXPORT_FILES = ("btc_data.csv", "btc_predictions.csv")


def _dump(path, obj):
    with open(path, "w", encoding="utf-8", newline="\n") as fh:
        json.dump(obj, fh, sort_keys=True, indent=2, ensure_ascii=True)
        fh.write("\n")


def _write_jsonl(path, rows):
    with open(path, "w", encoding="utf-8", newline="\n") as fh:
        for r in rows:
            fh.write(json.dumps(r, sort_keys=True, ensure_ascii=True) + "\n")


def _strip(v):
    """Validation summary without the accepted rows (they go to normalized/*.jsonl)."""
    return {k: v[k] for k in v if k != "accepted"}


def _sorted(scope, rows):
    key = SCOPES[scope]["key"]
    return sorted(rows, key=lambda r: tuple("" if r.get(k) is None else str(r.get(k)) for k in key)
                  + (r["_row_index"],))


def build(out, build_ts, chronos_ledger=None, data_exports=None, github_runs=None, timesfm_export=None,
          glm_export=None, sentiment_export=None, generator_commit="unknown", d1_export_dir=None):
    parse_utc(build_ts, "iso")  # build_ts must be a valid UTC timestamp
    if os.path.exists(out) and os.listdir(out):
        raise SystemExit(f"output directory {out} is not empty")
    os.makedirs(os.path.join(out, "sources"), exist_ok=True)
    os.makedirs(os.path.join(out, "normalized"), exist_ok=True)

    entries, copies = [], {}

    def copy(src, name, kind, provenance):
        rel = f"sources/{name}"
        shutil.copyfile(src, os.path.join(out, rel))
        entries.append(file_entry(out, rel, kind, provenance))
        copies[name] = os.path.join(out, rel)
        return copies[name], entries[-1]

    report = {"build_ts_utc": build_ts, "eval_rule_version": EVAL_RULE, **scopes.DESCRIPTIVE,
              "validation": {}, "sources": {}, "scopes": {}, "blockers": []}
    normalized = {s: [] for s in SCOPES}

    # ---- scope 1 / 6: forecasts
    s1_parts = {}
    if chronos_ledger:
        p, _ = copy(chronos_ledger, "chronos_ledger.json", "repository_research_output",
                    "research-data/exp008-chronos:exp008_chronos/derived/ledger.json")
        a = adapters.chronos_ledger(p)
        report["sources"]["chronos_ledger"] = a["meta"]
        s1_parts["chronos"] = validate_rows("s1_forecast_matched", a["rows"], a["columns"], a["ts_units"])
    if d1_export_dir and (timesfm_export or glm_export or sentiment_export):
        raise SystemExit("give either --d1-export-dir or the owner-export CSVs, not both")
    d1 = {}
    if d1_export_dir:
        prov = "one-time read-only D1 export authorised by Olivier in session, 7 Dec 2026 (QUI-13 cdded840)"
        rec = os.path.join(d1_export_dir, "EXPORT_RECORD.json")
        if os.path.isfile(rec):
            copy(rec, "d1_EXPORT_RECORD.json", "authorised_d1_readonly_export", prov)
        else:
            report["blockers"].append("d1 export: EXPORT_RECORD.json absent")
        for t in adapters.D1_TABLES:
            src = os.path.join(d1_export_dir, f"{t}.json")
            if not os.path.isfile(src):
                report["blockers"].append(f"d1 export: {t}.json absent")
                continue
            p, e = copy(src, f"d1_{t}.json", "authorised_d1_readonly_export", prov + f"; table {t}")
            d1[t], _meta = adapters.d1_rows(p)
            e["row_count"] = len(d1[t])
    if "experiment_4_timesfm" in d1:
        a = adapters.d1_timesfm(d1["experiment_4_timesfm"])
        report["sources"]["timesfm_d1_export"] = a["meta"]
        s1_parts["timesfm"] = validate_rows("s1_forecast_matched", a["rows"], a["columns"], a["ts_units"])
    if timesfm_export:
        p, _ = copy(timesfm_export, "timesfm_owner_export.csv", "owner_supplied_export",
                    "owner export of D1 experiment_4_timesfm")
        a = adapters.timesfm_export(p)
        report["sources"]["timesfm_export"] = a["meta"]
        s1_parts["timesfm"] = validate_rows("s1_forecast_matched", a["rows"], a["columns"], a["ts_units"])
    for name, v in s1_parts.items():
        report["validation"][f"s1_forecast_matched:{name}"] = _strip(v)
        normalized["s1_forecast_matched"] += v["accepted"]

    elig = {n: scopes.prospective_eligibility(v["accepted"]) for n, v in s1_parts.items()}
    report["scopes"]["s1_prospective_eligibility"] = {n: {"counts": e["counts"], "ineligible": e["ineligible"]}
                                                      for n, e in elig.items()}
    if "chronos" in s1_parts and "timesfm" in s1_parts:
        # Prospective: eligible rows only (cohort label + origin + as-of evidenced on both sides), then exact matching.
        mp = scopes.match_forecasts(elig["chronos"]["eligible"], elig["timesfm"]["eligible"])
        sp, s6p = scopes.scorecard(mp, "chronos", "timesfm", EVAL_RULE, "prospective_matched_exact_input_end",
                                   matched_status="matched")
        # Descriptive: all accepted rows, labelled unverified. Never a prospective denominator.
        md = scopes.match_forecasts(s1_parts["chronos"]["accepted"], s1_parts["timesfm"]["accepted"])
        sd, s6d = scopes.scorecard(md, "chronos", "timesfm", EVAL_RULE, "descriptive_unverified_exact_input_end",
                                   matched_status="descriptive")
        s6 = s6p + s6d
        report["scopes"]["s1_forecast_matched"] = {
            "prospective_matched": len(mp["matched"]),
            "descriptive_unverified_matched": len(md["matched"]),
            "unmatched_chronos": [r["forecast_id"] for r in md["unmatched_a"]],
            "unmatched_timesfm": [r["forecast_id"] for r in md["unmatched_b"]], "ambiguous": md["ambiguous"]}
        report["scopes"]["s6_scorecard"] = {"prospective_matched": sp, "descriptive_unverified_matched": sd}
        if not mp["matched"]:
            report["blockers"].append("s1/s6 prospective matched scorecard: no pair is eligible "
                                      "(see s1_prospective_eligibility reasons)")
    else:
        s6 = []
        if "chronos" in s1_parts:
            s6 = scopes.single_model_descriptive(s1_parts["chronos"]["accepted"], "chronos", EVAL_RULE,
                                                 "chronos_only_descriptive")
        report["blockers"].append("s1/s6 matched comparison: TimesFM owner export not supplied")
        report["scopes"]["s6_scorecard"] = {**scopes.DESCRIPTIVE, "matched": False,
                                            "note": "Chronos vs persistence on Chronos rows only; not a matched "
                                                    "model comparison"}
    v6 = validate_rows("s6_scorecard", s6, list(SCOPES["s6_scorecard"]["fields"]))
    report["validation"]["s6_scorecard"] = _strip(v6)
    normalized["s6_scorecard"] = v6["accepted"]

    # ---- scope 2: zone/path (guards only)
    report["scopes"]["s2_zone_path"] = {
        "inference": "blocked: no frozen, reviewed zone/path protocol",
        "rows": 0, "note": "No source carries an explicit origin_ts; no zone rows are built and origin is not inferred."}
    report["blockers"].append("s2 zone/path: protocol not frozen; origin_ts definition missing")

    # ---- scope 3: learning export
    s3_raw, s3_file_meta = [], []
    if github_runs:
        p, e = copy(github_runs, "github_runs_export_learning_data.json", "github_actions_api_metadata",
                    "GitHub Actions API: workflows/export-learning-data.yml/runs (metadata, not an artifact)")
        a = adapters.github_runs(p, EXPORT_WORKFLOW)
        e["row_count"] = len(a["rows"])
        report["sources"]["github_runs"] = a["meta"]
        vr = validate_rows("s3_learning_export", a["rows"], a["columns"],
                           {"run_started_ts_utc": "iso", "run_updated_ts_utc": "iso"})
        report["validation"]["s3_learning_export:runs"] = _strip(vr)
        s3_raw += vr["accepted"]
    if data_exports:
        found = {f for f in os.listdir(data_exports) if f.endswith(".csv")} if os.path.isdir(data_exports) else set()
        for fname in sorted(found | set(DATA_EXPORT_FILES)):  # required files always checked; extra files included
            src = os.path.join(data_exports, fname)
            if not os.path.isfile(src):
                report["blockers"].append(f"s3: data-exports/{fname} absent")
                continue
            p, e = copy(src, f"data_exports_{fname}", "repository_research_output", f"main:data-exports/{fname}")
            row, meta = adapters.csv_file_stats(p, f"data-exports/{fname}", e["sha256"], e["byte_size"],
                                                generator_commit, EXPORT_WORKFLOW)
            e["row_count"] = row["row_count"]
            s3_file_meta.append(meta)
            vf = validate_rows("s3_learning_export", [row], None,
                               {"time_coverage_start_utc": "epoch_ms", "time_coverage_end_utc": "epoch_ms"})
            report["validation"][f"s3_learning_export:{fname}"] = _strip(vf)
            s3_raw += vf["accepted"]
    report["sources"]["data_exports"] = s3_file_meta
    normalized["s3_learning_export"] = s3_raw
    report["scopes"]["s3_learning_export"] = scopes.learning_export_summary(s3_raw)

    # ---- scope 4 / 5: owner exports
    glm_tables = ("glm_runs", "glm_adjustments", "glm_regime", "glm_decision_outcomes")
    if all(t in d1 for t in glm_tables):
        a = adapters.d1_glm(*(d1[t] for t in glm_tables))
        report["sources"]["glm_d1_export"] = a["meta"]
        v = validate_rows("s4_glm_funnel", a["rows"], a["columns"], a["ts_units"])
        report["validation"]["s4_glm_funnel"] = _strip(v)
        normalized["s4_glm_funnel"] = v["accepted"]
        report["scopes"]["s4_glm_funnel"] = {**scopes.glm_funnel(v["accepted"]),
                                             "descriptive_breakdowns": a["meta"]}
    if "sv2_source_state" in d1:
        a = adapters.d1_sv2(d1["sv2_source_state"])
        report["sources"]["sv2_d1_export"] = a["meta"]
        v = validate_rows("s5_sentiment_v2_sources", a["rows"], a["columns"], a["ts_units"])
        report["validation"]["s5_sentiment_v2_sources"] = _strip(v)
        normalized["s5_sentiment_v2_sources"] = v["accepted"]
        report["scopes"]["s5_sentiment_v2_sources"] = scopes.sentiment_v2(v["accepted"])
        report["blockers"].append("s5 window counters: not recorded in sv2_source_state (lifetime only)")
    for scope, arg, name, fn in (("s4_glm_funnel", glm_export, "glm_owner_export.csv", scopes.glm_funnel),
                                 ("s5_sentiment_v2_sources", sentiment_export, "sentiment_v2_owner_export.csv",
                                  scopes.sentiment_v2)):
        if scope in report["scopes"]:
            continue
        if not arg:
            report["blockers"].append(f"{scope}: owner export not supplied")
            report["scopes"][scope] = {"status": availability.OWNER}
            continue
        p, e = copy(arg, name, "owner_supplied_export", f"owner export for {scope}")
        a = adapters.owner_csv(p)
        e["row_count"] = len(a["rows"])
        v = validate_rows(scope, a["rows"], a["columns"])
        report["validation"][scope] = _strip(v)
        normalized[scope] = v["accepted"]
        report["scopes"][scope] = fn(v["accepted"])

    if "chronos" in s1_parts:
        entries[[e["path"] for e in entries].index("sources/chronos_ledger.json")]["row_count"] = \
            report["sources"]["chronos_ledger"]["forecast_records"]

    # ---- write normalised rows, report, availability, manifest
    for scope, rows in normalized.items():
        rel = f"normalized/{scope}.jsonl"
        _write_jsonl(os.path.join(out, rel), _sorted(scope, rows))
        entries.append(file_entry(out, rel, "derived_by_bundle", "validate.py", len(rows), role="normalized"))
    avail = availability.matrix({"chronos": bool(chronos_ledger),
                                 "timesfm": bool(timesfm_export) or "experiment_4_timesfm" in d1,
                                 "data_exports": bool(data_exports), "github_runs": bool(github_runs),
                                 "glm": bool(glm_export) or all(t in d1 for t in glm_tables),
                                 "sentiment": bool(sentiment_export) or "sv2_source_state" in d1})
    _dump(os.path.join(out, "availability.json"), avail)
    _dump(os.path.join(out, "report.json"), report)
    for rel in ("availability.json", "report.json"):
        entries.append(file_entry(out, rel, "derived_by_bundle", "build.py", None, role="report"))
    manifest = build_manifest(entries, build_ts, generator_commit, notes=[
        "Offline build. No D1 or production access; no credentials.",
        "Descriptive only: no performance, promotion or 60% claim.",
        "Duplicates and rejected rows are reported, never removed from sources/.",
    ])
    _dump(os.path.join(out, "manifest.json"), manifest)
    problems = verify_bundle(out, manifest)
    if problems:
        raise SystemExit(f"bundle verification failed: {problems}")
    return manifest, report, avail


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--out", required=True)
    ap.add_argument("--build-ts", required=True, help="ISO 8601 UTC; recorded, never read from the clock")
    ap.add_argument("--chronos-ledger")
    ap.add_argument("--data-exports")
    ap.add_argument("--github-runs")
    ap.add_argument("--timesfm-export")
    ap.add_argument("--glm-export")
    ap.add_argument("--sentiment-export")
    ap.add_argument("--generator-commit", default="unknown")
    ap.add_argument("--d1-export-dir", help="folder with the authorised one-time D1 export (raw API JSON per table)")
    ap.add_argument("--verify-only", action="store_true", help="re-verify an existing bundle in --out")
    a = ap.parse_args(argv)
    if a.verify_only:
        problems = verify_bundle(a.out)
        print(json.dumps({"verified": not problems, "problems": problems}, indent=2))
        return 0 if not problems else 1
    manifest, report, avail = build(a.out, a.build_ts, a.chronos_ledger, a.data_exports, a.github_runs,
                                    a.timesfm_export, a.glm_export, a.sentiment_export, a.generator_commit,
                                    a.d1_export_dir)
    print(json.dumps({"files": len(manifest["files"]), "blockers": report["blockers"],
                      "availability": {s: [i["status"] for i in v] for s, v in avail.items()}}, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
