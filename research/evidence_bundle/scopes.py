"""Scope logic on validated (normalised) rows. Descriptive only: no performance, promotion or 60% claim is made here.

Every output carries "descriptive_only": True. Timestamps compared here are the normalised form
YYYY-MM-DDTHH:MM:SS.mmmZ, so string order equals time order.
"""
import math
import re

DESCRIPTIVE = {"descriptive_only": True, "claims": "none"}


# ---------------------------------------------------------------- statistics (no external dependency)
def wilson_interval(k, n, z=1.959963984540054):
    if n <= 0:
        return None, None
    p = k / n
    den = 1 + z * z / n
    centre = (p + z * z / (2 * n)) / den
    half = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / den
    return max(0.0, centre - half), min(1.0, centre + half)


def mcnemar_exact(b, c):
    """Two-sided exact McNemar p-value on discordant counts b, c (binomial, p=0.5)."""
    n = b + c
    if n == 0:
        return 1.0
    k = min(b, c)
    tail = sum(math.comb(n, i) for i in range(k + 1)) / 2 ** n
    return min(1.0, 2 * tail)


# ---------------------------------------------------------------- scope 1: exact matching
def match_forecasts(rows_a, rows_b):
    """Match two model rows sets on (horizon_hours, input_end_ts_utc) exactly.

    A key that occurs more than once on one side is ambiguous: none of its rows is matched, all are reported.
    Pending and unresolvable rows are kept; they are matched like any other row.
    """
    def index(rows):
        idx = {}
        for r in rows:
            idx.setdefault((r["horizon_hours"], r["input_end_ts_utc"]), []).append(r)
        return idx

    ia, ib = index(rows_a), index(rows_b)
    matched, unmatched_a, unmatched_b, ambiguous = [], [], [], []
    for key in sorted(set(ia) | set(ib)):
        a, b = ia.get(key, []), ib.get(key, [])
        if len(a) > 1 or len(b) > 1:
            ambiguous.append({"horizon_hours": key[0], "input_end_ts_utc": key[1],
                              "a_ids": [r["forecast_id"] for r in a], "b_ids": [r["forecast_id"] for r in b]})
        elif a and b:
            matched.append({"horizon_hours": key[0], "input_end_ts_utc": key[1], "a": a[0], "b": b[0]})
        elif a:
            unmatched_a.append(a[0])
        else:
            unmatched_b.append(b[0])
    return {"matched": matched, "unmatched_a": unmatched_a, "unmatched_b": unmatched_b, "ambiguous": ambiguous}


PROSPECTIVE_POPULATIONS = ("prospective",)


def prospective_eligibility(rows):
    """Split rows into those eligible for a prospective scorecard and those that are not.

    A row is eligible only if all of these are evidenced in the row itself:
      - population is an explicit prospective label (chosen_variant is never used as a cohort);
      - origin_ts_utc is present;
      - issued_ts_utc <= origin_ts_utc and input_end_ts_utc <= origin_ts_utc.
    Nothing is inferred. An ineligible row is kept as descriptive/unverified, with its reasons.
    """
    eligible, ineligible, by_reason = [], [], {}
    for r in rows:
        reasons = []
        if not r.get("population"):
            reasons.append("population_missing")
        elif r["population"] not in PROSPECTIVE_POPULATIONS:
            reasons.append("population_not_prospective")
        if not r.get("origin_ts_utc"):
            reasons.append("origin_ts_missing")
        else:
            if r["issued_ts_utc"] > r["origin_ts_utc"]:
                reasons.append("issued_after_origin")
            if r["input_end_ts_utc"] > r["origin_ts_utc"]:
                reasons.append("input_after_origin")
        if reasons:
            ineligible.append({"forecast_id": r["forecast_id"], "model": r["model"], "reasons": reasons})
            for x in reasons:
                by_reason[x] = by_reason.get(x, 0) + 1
        else:
            eligible.append(r)
    return {"eligible": eligible, "ineligible": ineligible,
            "counts": {"input": len(rows), "eligible": len(eligible), "ineligible": len(ineligible),
                       "by_reason": dict(sorted(by_reason.items()))}}


def scorecard(match, name_a, name_b, eval_rule_version, cohort_id, matched_status="matched"):
    """Direction hit rates on identical matched origins, per horizon, with Wilson 95% and exact McNemar.

    A pair is scored only if both rows are resolved and both carry the same realized_direction. A pair with
    different realized directions is a resolution conflict: it is reported and not scored.
    Persistence baseline comes from row a; a pair where a and b disagree on persistence_direction is reported.
    Returns (summary, s6_rows) where s6_rows follow the s6_scorecard schema.
    """
    by_h = {}
    for m in match["matched"]:
        by_h.setdefault(m["horizon_hours"], []).append(m)
    summary, rows = {"cohort_id": cohort_id, "matched_status": matched_status,
                     "eval_rule_version": eval_rule_version, **DESCRIPTIVE, "horizons": {}}, []
    for h in sorted(by_h):
        pairs = by_h[h]
        scored, pending, conflicts, persist_mismatch = [], 0, [], 0
        for m in pairs:
            a, b = m["a"], m["b"]
            if a["outcome_status"] != "resolved" or b["outcome_status"] != "resolved":
                pending += 1
                continue
            if a["realized_direction"] is None or b["realized_direction"] is None:
                pending += 1
                continue
            if a["realized_direction"] != b["realized_direction"]:
                conflicts.append(m["input_end_ts_utc"])
                continue
            if (a.get("persistence_direction") and b.get("persistence_direction")
                    and a["persistence_direction"] != b["persistence_direction"]):
                persist_mismatch += 1
            scored.append(m)
        n = len(scored)
        hit_a = sum(1 for m in scored if m["a"]["forecast_direction"] == m["a"]["realized_direction"])
        hit_b = sum(1 for m in scored if m["b"]["forecast_direction"] == m["b"]["realized_direction"])
        persist = [m for m in scored if m["a"].get("persistence_direction")]
        hit_p = sum(1 for m in persist if m["a"]["persistence_direction"] == m["a"]["realized_direction"])
        b_only_a = sum(1 for m in scored if m["a"]["forecast_direction"] == m["a"]["realized_direction"]
                       and m["b"]["forecast_direction"] != m["b"]["realized_direction"])
        b_only_b = sum(1 for m in scored if m["b"]["forecast_direction"] == m["b"]["realized_direction"]
                       and m["a"]["forecast_direction"] != m["a"]["realized_direction"])
        hs = {"matched_pairs": len(pairs), "scored_pairs": n, "pending_or_unresolved_pairs": pending,
              "resolution_conflicts": conflicts, "persistence_mismatch_pairs": persist_mismatch,
              "mcnemar": {"a_only_correct": b_only_a, "b_only_correct": b_only_b,
                          "p_two_sided_exact": mcnemar_exact(b_only_a, b_only_b)}}
        for name, k, d, model_version in ((name_a, hit_a, n, None), (name_b, hit_b, n, None),
                                          ("persistence", hit_p, len(persist), None)):
            lo, hi = wilson_interval(k, d)
            hs[name] = {"hits": k, "n": d, "rate": (k / d) if d else None, "wilson95": [lo, hi]}
            rows.append({"cohort_id": cohort_id, "model": name, "model_version": model_version, "asset": "BTC",
                         "horizon_hours": h, "matched_status": matched_status, "metric_name": "direction_hit_rate",
                         "metric_value": (k / d) if d else None, "numerator": k, "denominator": d,
                         "uncertainty_method": "wilson_95", "interval_low": lo, "interval_high": hi,
                         "baseline_name": "persistence", "eval_rule_version": eval_rule_version,
                         "source_reference": "normalized/s1_forecast_matched.jsonl"})
        summary["horizons"][str(h)] = hs
    summary["unmatched_a"] = len(match["unmatched_a"])
    summary["unmatched_b"] = len(match["unmatched_b"])
    summary["ambiguous_keys"] = len(match["ambiguous"])
    return summary, rows


# ---------------------------------------------------------------- scope 2: zone / path guards
class ProtocolNotFrozen(RuntimeError):
    pass


def asof_check(rows):
    """Leakage guard. A row is admitted only if issued_ts <= origin_ts and input_end_ts <= origin_ts."""
    admitted, leaked = [], []
    for r in rows:
        reasons = []
        if r["issued_ts_utc"] > r["origin_ts_utc"]:
            reasons.append("issued_after_origin")
        if r["input_end_ts_utc"] > r["origin_ts_utc"]:
            reasons.append("input_after_origin")
        (leaked if reasons else admitted).append({**r, "_leakage": reasons} if reasons else r)
    return {"admitted": admitted, "leaked": leaked,
            "counts": {"admitted": len(admitted), "leaked": len(leaked)}}


def zone_inference(rows, protocol=None):
    """Inferential zone/path computation. Blocked: no protocol is frozen and reviewed for it (QUI-13 section 7)."""
    if not protocol or protocol.get("status") != "frozen" or not protocol.get("review_ref"):
        raise ProtocolNotFrozen("zone/path inference needs a frozen, reviewed protocol; none is supplied")
    raise ProtocolNotFrozen("zone/path inference is outside this build even with a frozen protocol; "
                            "it needs its own reviewed implementation")


# ---------------------------------------------------------------- scope 4: GLM funnel
STAGES = ("stage_input", "stage_valid", "stage_eligible", "stage_applied", "stage_resolved")


def glm_funnel(rows):
    """Run-level and prediction-level denominators are kept apart. A missing stage is 'not_recorded'; it is never
    inferred from a later stage. A later 'yes' after an earlier explicit 'no' is reported as an inconsistency."""
    runs = [r for r in rows if r["record_kind"] == "run"]
    preds = [r for r in rows if r["record_kind"] == "prediction"]
    run_status = {}
    for r in runs:
        run_status[r["run_status"] or "not_recorded"] = run_status.get(r["run_status"] or "not_recorded", 0) + 1
    stages = {}
    for s in STAGES:
        c = {"yes": 0, "no": 0, "not_recorded": 0}
        for r in preds:
            c[r[s] or "not_recorded"] += 1
        stages[s] = c
    inconsistent = []
    for r in preds:
        seen_no = None
        for s in STAGES:
            if r[s] == "no":
                seen_no = seen_no or s
            elif r[s] == "yes" and seen_no:
                inconsistent.append({"record_id": r["record_id"], "yes_stage": s, "after_no_stage": seen_no})
                break
    run_ids = {r["run_id"] or r["record_id"] for r in runs}
    orphans = sorted(r["record_id"] for r in preds if r["run_id"] and r["run_id"] not in run_ids)
    exclusions = {}
    for r in preds:
        if r["exclusion_reason"]:
            exclusions[r["exclusion_reason"]] = exclusions.get(r["exclusion_reason"], 0) + 1
    reason_counts = {"yes": 0, "no": 0, "not_recorded": 0}
    shift = {"reason_yes_nonzero_shift": 0, "reason_yes_zero_shift": 0, "reason_yes_shift_missing": 0,
             "reason_no_nonzero_shift": 0}
    for r in preds:
        ra = r.get("recorded_reason_applied")
        reason_counts[ra or "not_recorded"] += 1
        sh = r.get("recorded_applied_shift")
        if ra == "yes":
            key = "reason_yes_shift_missing" if sh is None else (
                "reason_yes_nonzero_shift" if sh != 0 else "reason_yes_zero_shift")
            shift[key] += 1
        elif ra == "no" and sh not in (None, 0):
            shift["reason_no_nonzero_shift"] += 1
    return {**DESCRIPTIVE,
            "recorded_reason_applied": {
                "meaning": "recorded reason == 'applied' only; not proof of a non-zero served adjustment",
                "counts": reason_counts, "shift_breakdown": shift},
            "run_level": {"denominator_runs": len(runs), "by_run_status": dict(sorted(run_status.items()))},
            "prediction_level": {"denominator_predictions": len(preds), "stages": stages,
                                 "exclusion_reasons": dict(sorted(exclusions.items()))},
            "stage_inconsistencies": inconsistent,
            "predictions_without_run_record": orphans}


# ---------------------------------------------------------------- scope 5: Sentiment V2 sources
_V2 = re.compile(r"^(?:v2|sv2|sentiment[_-]?v2)(?:$|[._-])", re.IGNORECASE)


def is_v2(version):
    return bool(version) and bool(_V2.match(version))


def sentiment_v2(rows):
    """Keep V2 rows only. Lifetime and window counters stay in separate sections and are never added together."""
    v2 = [r for r in rows if is_v2(r["sentiment_version"])]
    excluded = sorted({r["sentiment_version"] for r in rows if not is_v2(r["sentiment_version"])})
    out = {"lifetime": {}, "window": {}}
    problems = []
    for r in v2:
        if r["attempts"] != r["successes"] + r["failures"]:
            problems.append({"source_id": r["source_id"], "counter_kind": r["counter_kind"],
                             "problem": "attempts_ne_successes_plus_failures"})
        if r["counter_kind"] == "window" and (not r["window_start_utc"] or not r["window_end_utc"]):
            problems.append({"source_id": r["source_id"], "counter_kind": "window", "problem": "window_bounds_missing"})
        entry = {k: r[k] for k in ("attempts", "successes", "failures", "status_class", "last_success_ts_utc",
                                   "last_attempt_ts_utc", "freshness_age_h", "window_start_utc", "window_end_utc")}
        out[r["counter_kind"]].setdefault(r["source_id"], []).append(entry)
    return {**DESCRIPTIVE, "v2_rows": len(v2), "non_v2_rows_excluded": len(rows) - len(v2),
            "non_v2_versions_seen": excluded, "lifetime": out["lifetime"], "window": out["window"],
            "consistency_problems": problems}


# ---------------------------------------------------------------- scope 3: learning export
def learning_export_summary(rows):
    runs = [r for r in rows if r["record_kind"] == "run"]
    files = [r for r in rows if r["record_kind"] == "file"]
    by_conc = {}
    for r in runs:
        by_conc[r["conclusion"] or "not_recorded"] = by_conc.get(r["conclusion"] or "not_recorded", 0) + 1
    started = sorted(r["run_started_ts_utc"] for r in runs if r["run_started_ts_utc"])
    return {**DESCRIPTIVE,
            "runs": {"count": len(runs), "by_conclusion": dict(sorted(by_conc.items())),
                     "first_started_utc": started[0] if started else None,
                     "last_started_utc": started[-1] if started else None,
                     "artifacts_uploaded_by_workflow": False},
            "files": [{k: f[k] for k in ("file_path", "row_count", "time_coverage_start_utc",
                                         "time_coverage_end_utc", "byte_size", "sha256", "commit_sha")}
                      for f in sorted(files, key=lambda x: x["file_path"])]}


def single_model_descriptive(rows, name, eval_rule_version, cohort_id):
    """One model against persistence on the same resolved rows of that model. Not a matched comparison."""
    out = []
    for h in sorted({r["horizon_hours"] for r in rows}):
        res = [r for r in rows if r["horizon_hours"] == h and r["outcome_status"] == "resolved"
               and r["realized_direction"]]
        per = [r for r in res if r.get("persistence_direction")]
        for model, k, d in ((name, sum(r["forecast_direction"] == r["realized_direction"] for r in res), len(res)),
                            ("persistence", sum(r["persistence_direction"] == r["realized_direction"] for r in per),
                             len(per))):
            lo, hi = wilson_interval(k, d)
            out.append({"cohort_id": cohort_id, "model": model, "model_version": None, "asset": "BTC",
                        "horizon_hours": h, "matched_status": "descriptive", "metric_name": "direction_hit_rate",
                        "metric_value": (k / d) if d else None, "numerator": k, "denominator": d,
                        "uncertainty_method": "wilson_95", "interval_low": lo, "interval_high": hi,
                        "baseline_name": "persistence", "eval_rule_version": eval_rule_version,
                        "source_reference": "normalized/s1_forecast_matched.jsonl"})
    return out
