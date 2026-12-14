#!/usr/bin/env python3
"""QUI-45: export the minimum read-only data the CryptoPulse V2 BTC forecast chart needs, generated mechanically from
the frozen QUI-44 scorecard outputs (out/results.json, out/rows.csv, config.json). No metric is hand-edited.

Usage: python3 export_chart_summary.py --outputs-commit <full sha of the scorecard outputs> [--out FILE]
Stdlib only.
"""
import argparse
import csv
import hashlib
import json
import os
from datetime import datetime, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
SCHEMA_VERSION = "qui44-chart-summary-1"
MIN_N = 20                      # below this a model/horizon shows "not enough eligible forecasts"
BAND_MIN_N = 60                 # interval hit rate is "too few to judge" below this or while the Wilson CI contains the nominal


def sha256(path):
    with open(path, "rb") as f:
        return hashlib.sha256(f.read()).hexdigest()


def num(x):
    return None if x in (None, "") else float(x)


def established(c):
    """Dual rule (owner decision on QUI-45): day-bootstrap mean CI excludes 0 AND cluster sign-flip p < 0.05."""
    ci = c["day_block_bootstrap"].get("ci95")
    p = c["cluster_signflip_mean"]["p_two_sided"]
    return bool(ci and (ci[0] > 0 or ci[1] < 0) and p is not None and p < 0.05)


def comparison(c):
    return {"n": c["n"], "day_clusters": c["day_clusters"], "mean_diff_pp": c["mean_diff_pp"], "median_diff_pp": c["median_diff_pp"],
            "mean_ci95": c["day_block_bootstrap"].get("ci95"), "signflip_p": c["cluster_signflip_mean"]["p_two_sided"],
            "share_a_worse": c["effect"]["share_a_worse"], "established": established(c),
            "direction": "a_worse" if c["mean_diff_pp"] > 0 else "a_better"}


def matched(m):
    return {"n": m["cohort"]["matched"], "window_utc": m["cohort"]["window"],
            "comparisons": {k: comparison(m[k]) for k in ("timesfm_vs_no_change", "chronos_vs_no_change", "timesfm_vs_chronos")}}


def build(outputs_commit, out_dir=os.path.join(HERE, "out"), cfg_path=os.path.join(HERE, "config.json"), now=None):
    res_p, rows_p = os.path.join(out_dir, "results.json"), os.path.join(out_dir, "rows.csv")
    res = json.load(open(res_p))
    cfg = json.load(open(cfg_path))
    rows = list(csv.DictReader(open(rows_p)))
    horizons = {}
    for h in (12, 24):
        models = {}
        for m in ("timesfm", "chronos"):
            lane = res["per_model"][f"{m}_{h}h"]
            v, b = lane["value"], lane["baseline_no_change"]
            elig = [r for r in rows if r["model"] == m and int(r["horizon"]) == h and r["population"] == "live" and r["join"] == "ok"]
            o = [int(r["origin_ts"]) for r in elig]
            entry = {"eligible_n": v["n"], "sufficient": v["n"] >= MIN_N,
                     "window_utc": [datetime.fromtimestamp(min(o) / 1000, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
                                    datetime.fromtimestamp(max(o) / 1000, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")] if o else None,
                     "ape_median_pct": v["ape_pct"]["median"], "ape_p90_pct": v["ape_pct"]["p90"],
                     "no_change_ape_median_pct": b["ape_pct"]["median"],
                     "segments": {k: {"n": s["n"], "ape_median_pct": s.get("ape_pct", {}).get("median"), "status": s["status"]}
                                  for k, s in lane["by_configuration_segment"].items()}}
            if m == "chronos":
                iv = lane["interval"]
                w = iv["coverage_wilson95"]
                entry["interval_q10_q90"] = {"n": iv["n"], "hit_rate": iv["q10_q90_coverage"], "wilson95": w, "nominal": iv["nominal"],
                                             "judgement": "too_few_to_judge" if iv["n"] < BAND_MIN_N or (w[0] <= iv["nominal"] <= w[1]) else
                                             ("below_nominal" if w[1] < iv["nominal"] else "above_nominal")}
            models[m] = entry
        mh = res["matched"][f"{h}h"]
        horizons[str(h)] = {"models": models, "matched": matched(mh["primary"]),
                            "matched_sensitivities": {k: matched(mh[k]) for k in ("timesfm_label_original_only", "chronos_pinned_revision_only")}}
    out_rows = []
    for r in rows:
        ap = num(r["actual_price"])
        pred, p0 = num(r["pred_price"]), num(r["p0"])
        q10, q90 = num(r["q10"]), num(r["q90"])
        out_rows.append({"model": r["model"], "horizon": int(r["horizon"]), "origin_ts": int(r["origin_ts"]), "issued_ts": int(r["issued_ts"]),
                         "target_ts": int(r["target_ts"]), "source_id": r["id"], "population": r["population"], "join": r["join"],
                         "join_offset_min": num(r["join_offset_min"]), "actual_price": ap,
                         "ape_pct": round(abs(pred - ap) / ap * 100, 6) if ap and pred else None,
                         "no_change_ape_pct": round(abs(p0 - ap) / ap * 100, 6) if ap else None,
                         "q10_q90_hit": (q10 <= ap <= q90) if ap and q10 is not None and q90 is not None else None,
                         "chronos_revision": r["chronos_revision"] or None})
    out_rows.sort(key=lambda x: (x["model"], x["horizon"], x["origin_ts"], x["issued_ts"]))
    return {
        "schema_version": SCHEMA_VERSION,
        "label": "CryptoPulse V2 research (EXP-004 TimesFM 2.5, EXP-008 Chronos-2), BTC. Not CryptoPredict X; not production-model accuracy. Informational, not financial advice.",
        "generated_utc": (now or datetime.now(timezone.utc)).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "source": {"repository": "quiquandon-oss/PulseWorkerV2", "branch": "ccr-8eb66a3a-kz2m0v", "path": "research/qui44_scorecard",
                   "scorecard_outputs_commit": outputs_commit, "scorecard_version": res["version"], "config_version": res["config_version"],
                   "results_sha256": sha256(res_p), "rows_sha256": sha256(rows_p), "config_sha256": sha256(cfg_path),
                   "extract_sha256": res["extract_sha256"]},
        "snapshot": {"price_series_last_utc": res["price_series"]["last"], "evaluation_cutoff_utc": res["price_series"]["evaluation_cutoff"]},
        "rules": {"actual": cfg["actual_rule"], "join_tolerance_minutes": cfg["join_tolerance_minutes"], "stale_issue_lag_hours": cfg["stale_issue_lag_hours"],
                  "primary_cohort": "live (issued <= 2 h after origin, not retrospective, not a duplicate) and joined within +/- 5 min",
                  "decision_rule": "established only if the day-block bootstrap mean CI excludes 0 AND the cluster sign-flip p < 0.05",
                  "min_eligible_n": MIN_N, "interval_min_n": BAND_MIN_N},
        "timing": {"status": res["timing"]["status"], "reason": res["timing"]["reason"]},
        "not_evaluable": res["not_evaluable"],
        "relative_buckets": {"warning": "relative to a small pooled calibration sample; not a quality grade; never shown as a badge",
                             "cutoffs_z": {h: {k: v for k, v in res["bands"]["by_horizon"][h].items() if k.endswith("_max_z")} for h in res["bands"]["by_horizon"]}},
        "horizons": horizons,
        "rows": out_rows,
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--outputs-commit", required=True)
    ap.add_argument("--out", default=os.path.join(HERE, "out", "chart_summary.json"))
    a = ap.parse_args()
    s = build(a.outputs_commit)
    with open(a.out, "w") as f:
        json.dump(s, f, indent=1, sort_keys=True)
        f.write("\n")
    print(a.out, sha256(a.out))


if __name__ == "__main__":
    main()
