"""QUI-49 G4 matched scorecard, pre-registered version 1. Research only.

Scores the accepted G3 aggregate (``forecast_records.jsonl`` + ``run_manifest.json``) against the frozen G1
dataset's own point-in-time BTC price at each forecast target timestamp. Every rule in this module (cohort,
losses, baselines, tests, claim rule, sensitivities) was fixed in code before any outcome-based number was
computed. Output is numeric only; nothing here reads production data, writes anywhere but ``--out``, or
changes a model, schedule or active forecast.

Claim rule (all must hold, per horizon and comparison): n_eff >= 60 non-overlapping origins, Holm-adjusted
Diebold-Mariano p < 0.05 within the horizon's pre-registered family, the moving-block bootstrap 95% CI of the
mean loss difference excludes 0, and the non-overlapping subsample's mean difference has the same sign.
Anything else is reported as descriptive. A passing comparison supports only "lower loss on this matched
cohort and window", never general superiority, calibration or production readiness.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import random
import sys
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any

from . import adapters as A
from .backtest import record_key

SCORECARD_VERSION = "qui49-scorecard-1"
ACCEPTED_RECORD_VERSION = "qui49-forecast-4"
HORIZON_STEPS = dict(A.HORIZON_STEPS)          # {12: 4, 24: 8}
TFM, CHR = A.TIMESFM_MODEL, A.CHRONOS_MODEL
PATHS = ((TFM, "univariate"), (TFM, "covariates"), (CHR, "univariate"), (CHR, "covariates"))
RW = "random_walk"                     # point = price at origin, every step
EMP = "empirical_quantiles"            # quantiles of trailing k-step log returns, scaled to price at origin
EMP_WINDOW_ROWS = 128                  # same span as the model context
EMP_MIN_SAMPLES = 30
LEVELS = tuple(A.CHRONOS_QUANTILE_LEVELS)
INTERVALS = ((0.01, 0.99), (0.05, 0.95), (0.10, 0.90), (0.25, 0.75))
BOOT_REPS = 10_000
BOOT_SEED = 49
ALPHA = 0.05
MIN_N_EFF = 60
PRIMARY_POINT_METRIC = "abs_log_error_final_step"       # sole inferential point loss (DM, Holm, claim rule)
PRIMARY_PROB_METRIC = "riqs_001_099_final_step"         # sole inferential probabilistic loss
SECONDARY_DESCRIPTIVE = ("rmse_final", "mae_all_steps", "direction_final", "riqs_all_steps", "per_level_pinball",
                         "interval_coverage", "interval_score")
NEFF_OFFSET = 0
BPS = 1e4

POINT_FAMILY = (  # (label, A, B): d = loss(A) - loss(B); negative favours A
    ("P1", (TFM, "univariate"), RW), ("P2", (TFM, "covariates"), RW),
    ("P3", (CHR, "univariate"), RW), ("P4", (CHR, "covariates"), RW),
    ("P5", (TFM, "univariate"), (CHR, "univariate")), ("P6", (TFM, "covariates"), (CHR, "covariates")),
    ("P7", (TFM, "covariates"), (TFM, "univariate")), ("P8", (CHR, "covariates"), (CHR, "univariate")),
)
PROB_FAMILY = (
    ("Q1", (CHR, "univariate"), EMP), ("Q2", (CHR, "covariates"), EMP),
    ("Q3", (CHR, "covariates"), (CHR, "univariate")),
)


class ScorecardError(RuntimeError):
    pass


def _name(p: Any) -> str:
    return p if isinstance(p, str) else f"{p[0]}/{p[1]}"


# ----------------------------------------------------------------------------------------------- math
def pinball(q: float, tau: float, y: float) -> float:
    return (tau - (y < q)) * (y - q)


def trapezoid_weights(levels: tuple[float, ...]) -> tuple[float, ...]:
    """Trapezoid-rule weights over the registered (unequally spaced) levels: w_j = (tau_(j+1) - tau_(j-1)) / 2,
    and half the adjacent gap at each end. They sum to tau_max - tau_min = 0.98; nothing is extrapolated
    into the tails (0, 0.01) and (0.99, 1)."""
    n = len(levels)
    return tuple(((levels[min(j + 1, n - 1)] - levels[max(j - 1, 0)]) / 2) for j in range(n))


RIQS_WEIGHTS = trapezoid_weights(LEVELS)


def riqs(log_q: list[float], log_y: float) -> float:
    """Restricted integrated quantile score on ln(price): 2 x the trapezoid integral of the pinball loss over
    tau in [0.01, 0.99] (the registered levels and RIQS_WEIGHTS). It is NOT the full CRPS: the tails below 0.01
    and above 0.99 are excluded, not extrapolated. Applied identically to raw Chronos, repaired Chronos and the
    empirical baseline."""
    return 2.0 * sum(w * pinball(q, t, log_y) for q, t, w in zip(log_q, LEVELS, RIQS_WEIGHTS))


def quantile_type7(sorted_xs: list[float], tau: float) -> float:
    h = (len(sorted_xs) - 1) * tau
    lo = math.floor(h)
    hi = min(lo + 1, len(sorted_xs) - 1)
    return sorted_xs[lo] + (h - lo) * (sorted_xs[hi] - sorted_xs[lo])


def interval_score(lo: float, hi: float, y: float, alpha: float) -> float:
    return (hi - lo) + (2 / alpha) * max(lo - y, 0.0) + (2 / alpha) * max(y - hi, 0.0)


def mean(xs: list[float]) -> float:
    return sum(xs) / len(xs) if xs else float("nan")


def median(xs: list[float]) -> float:
    s = sorted(xs)
    if not s:
        return float("nan")
    m = len(s) // 2
    return s[m] if len(s) % 2 else (s[m - 1] + s[m]) / 2


def norm_sf(z: float) -> float:
    return 0.5 * math.erfc(z / math.sqrt(2))


def diebold_mariano(d: list[float], h: int) -> dict[str, float]:
    """Two-sided DM test, Newey-West (Bartlett) variance with lag h, Harvey-Leybourne-Newbold correction.
    p uses the normal reference (n >= 300 here; stated in the methodology)."""
    n = len(d)
    if n < 2:
        return {"mean_d": mean(d), "dm": float("nan"), "p": 1.0}
    m = mean(d)
    dev = [x - m for x in d]
    gamma0 = sum(x * x for x in dev) / n
    var = gamma0
    for k in range(1, h + 1):
        g = sum(dev[i] * dev[i - k] for i in range(k, n)) / n
        var += 2 * (1 - k / (h + 1)) * g
    if var <= 0:
        return {"mean_d": m, "dm": 0.0, "p": 1.0}
    dm = m / math.sqrt(var / n)
    hln = math.sqrt(max((n + 1 - 2 * h + h * (h - 1) / n) / n, 0.0))
    stat = dm * hln
    return {"mean_d": m, "dm": stat, "p": min(1.0, 2 * norm_sf(abs(stat)))}


def block_bootstrap_ci(d: list[float], block: int, reps: int = BOOT_REPS, seed: int = BOOT_SEED) -> list[float]:
    """Moving-block bootstrap percentile 95% CI of the mean (deterministic seed)."""
    n = len(d)
    if n == 0:
        return [float("nan"), float("nan")]
    block = max(1, min(block, n))
    prefix = [0.0]
    for x in d:
        prefix.append(prefix[-1] + x)
    starts = n - block + 1
    k = math.ceil(n / block)
    rng = random.Random(seed)
    means = []
    for _ in range(reps):
        total = 0.0
        for _ in range(k):
            s = rng.randrange(starts)
            total += prefix[s + block] - prefix[s]
        means.append(total / (k * block))
    means.sort()
    return [means[int(0.025 * reps)], means[int(0.975 * reps) - 1]]


def holm(pvals: dict[str, float]) -> dict[str, float]:
    order = sorted(pvals, key=lambda k: (pvals[k], k))
    m = len(order)
    adj, running = {}, 0.0
    for i, k in enumerate(order):
        running = max(running, min(1.0, (m - i) * pvals[k]))
        adj[k] = running
    return adj


def non_overlapping(indices: list[int], step: int, offset: int = 0) -> list[int]:
    """Effective-sample selection (registered). ``indices`` are the cohort's dataset row indices, ascending.
    Greedy scan: take the first cohort origin at or after row ``indices[0] + offset``; then repeatedly take the
    next cohort origin whose row is >= the last taken row + ``step`` (step = horizon steps, so no two selected
    target windows overlap). The primary selection uses offset 0; offsets 1..step-1 are the registered
    sensitivity. Returns positions into ``indices``."""
    out, nxt = [], (indices[0] + offset) if indices else 0
    for pos, i in enumerate(indices):
        if i >= nxt:
            out.append(pos)
            nxt = i + step
    return out


# ------------------------------------------------------------------------------------------ inputs
def sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def load_inputs(dataset: Path, g3_dir: Path) -> tuple[list[dict], list[dict], dict]:
    manifest = json.loads((g3_dir / "run_manifest.json").read_text())
    rec_path = g3_dir / "forecast_records.jsonl"
    problems = []
    if sha256_file(rec_path) != manifest["records_sha256"]:
        problems.append("forecast_records.jsonl does not match run_manifest records_sha256")
    if sha256_file(dataset) != manifest["dataset_sha256"]:
        problems.append("dataset sha256 does not match run_manifest dataset_sha256")
    if manifest.get("record_version") != ACCEPTED_RECORD_VERSION:
        problems.append(f"record_version {manifest.get('record_version')!r} is not {ACCEPTED_RECORD_VERSION}")
    records = [json.loads(line) for line in rec_path.read_text().splitlines() if line.strip()]
    if len(records) != manifest["reconciliation"]["records"]:
        problems.append("record count differs from run_manifest reconciliation")
    if any(r.get("record_version") != ACCEPTED_RECORD_VERSION for r in records):
        problems.append("a record has an unexpected record_version")
    if problems:
        raise ScorecardError("; ".join(problems))
    rows = [json.loads(line) for line in dataset.read_text().splitlines() if line.strip()]
    return rows, records, manifest


# ----------------------------------------------------------------------------------------- scoring
def empirical_log_quantiles(prices: list[float | None], i: int, k: int) -> list[float] | None:
    lo = max(0, i - EMP_WINDOW_ROWS + 1)
    rets = sorted(math.log(prices[j + k] / prices[j]) for j in range(lo, i - k + 1)
                  if prices[j] is not None and prices[j + k] is not None)
    if len(rets) < EMP_MIN_SAMPLES:
        return None
    return [quantile_type7(rets, t) for t in LEVELS]


def build_cases(rows: list[dict], records: list[dict]) -> dict[int, list[dict]]:
    """One case per (horizon, origin) in the matched cohort: all four paths present, every target step has a
    realised dataset price, and the empirical baseline exists."""
    idx = {r["origin_ts"]: i for i, r in enumerate(rows)}
    prices = [r["btc_price"] for r in rows]
    by = defaultdict(dict)
    for r in records:
        model, variant, origin, hours = record_key(r)
        by[(hours, origin)][(model, variant)] = r
    cases: dict[int, list[dict]] = {h: [] for h in HORIZON_STEPS}
    for (hours, origin), paths in sorted(by.items()):
        if set(paths) != set(PATHS):
            continue
        k_steps = HORIZON_STEPS[hours]
        ref = paths[(CHR, "univariate")]
        anchors = {p["price_at_origin"] for p in paths.values()}
        targets = {tuple(p["target_ts"]) for p in paths.values()}
        if len(anchors) != 1 or len(targets) != 1:
            raise ScorecardError(f"origin {origin} {hours}h: paths disagree on anchor price or targets")
        ys = []
        for t in ref["target_ts"]:
            j = idx.get(t)
            ys.append(prices[j] if j is not None else None)
        if any(y is None for y in ys):
            continue
        i = idx[origin]
        emp = [empirical_log_quantiles(prices, i, k) for k in range(1, k_steps + 1)]
        if any(e is None for e in emp):
            continue
        p0 = ref["price_at_origin"]
        cases[hours].append({"origin_ts": origin, "row": i, "p0": p0, "y": ys, "paths": paths,
                             "emp_log_q": [[math.log(p0) + q for q in e] for e in emp]})
    return cases


def point_path(case: dict, p: Any) -> list[float]:
    return [case["p0"]] * len(case["y"]) if p == RW else case["paths"][p]["point"]


def log_quantiles(case: dict, p: Any, raw: bool = False) -> list[list[float]]:
    if p == EMP:
        return case["emp_log_q"]
    r = case["paths"][p]
    rows = r["quantiles_raw"] if raw and r.get("quantiles_raw") else r["quantiles"]
    return [[math.log(v) for v in row] for row in rows]


def point_losses(case: dict, p: Any) -> dict[str, float]:
    pt, ys = point_path(case, p), case["y"]
    e = [math.log(a) - math.log(y) for a, y in zip(pt, ys)]
    return {"abs_final": abs(e[-1]), "sq_final": e[-1] ** 2, "abs_mean_steps": mean([abs(x) for x in e])}


def prob_losses(case: dict, p: Any, raw: bool = False) -> dict[str, float]:
    lq = log_quantiles(case, p, raw)
    ly = [math.log(y) for y in case["y"]]
    return {"riqs_final": riqs(lq[-1], ly[-1]),
            "riqs_mean_steps": mean([riqs(q, y) for q, y in zip(lq, ly)])}


def summarize_point(cases: list[dict], p: Any) -> dict[str, Any]:
    losses = [point_losses(c, p) for c in cases]
    out = {"n": len(cases),
           "mae_final_bps": mean([x["abs_final"] for x in losses]) * BPS,
           "rmse_final_bps": math.sqrt(mean([x["sq_final"] for x in losses])) * BPS if losses else float("nan"),
           "mae_all_steps_bps": mean([x["abs_mean_steps"] for x in losses]) * BPS}
    if p != RW:
        hits = [(pt[-1] - c["p0"]) * (c["y"][-1] - c["p0"]) for c in cases for pt in [point_path(c, p)]]
        decided = [h for h in hits if h != 0]
        out["direction_final"] = {"agree": sum(1 for h in decided if h > 0), "decided": len(decided),
                                  "undecided": len(hits) - len(decided)}
    return out


def summarize_prob(cases: list[dict], p: Any, raw: bool = False) -> dict[str, Any]:
    out: dict[str, Any] = {"n": len(cases)}
    pl = [prob_losses(c, p, raw) for c in cases]
    out["riqs_final_bps"] = mean([x["riqs_final"] for x in pl]) * BPS
    out["riqs_all_steps_bps"] = mean([x["riqs_mean_steps"] for x in pl]) * BPS
    per_level = []
    for j, t in enumerate(LEVELS):
        losses = [pinball(log_quantiles(c, p, raw)[-1][j], t, math.log(c["y"][-1])) for c in cases]
        below = sum(1 for c in cases if math.log(c["y"][-1]) <= log_quantiles(c, p, raw)[-1][j])
        per_level.append({"level": t, "pinball_final_bps": mean(losses) * BPS, "y_at_or_below": below})
    out["per_level_final"] = per_level
    if not raw:
        cov = []
        for lo_t, hi_t in INTERVALS:
            jl, jh = LEVELS.index(lo_t), LEVELS.index(hi_t)
            alpha = 1 - (hi_t - lo_t)
            inside_final, inside_all, steps_all, iscore, width = 0, 0, 0, [], []
            for c in cases:
                lq, ly = log_quantiles(c, p), [math.log(y) for y in c["y"]]
                for s, (q, y) in enumerate(zip(lq, ly)):
                    hit = q[jl] <= y <= q[jh]
                    inside_all += hit
                    steps_all += 1
                    if s == len(ly) - 1:
                        inside_final += hit
                        iscore.append(interval_score(q[jl], q[jh], y, alpha))
                        width.append(q[jh] - q[jl])
            cov.append({"interval": [lo_t, hi_t], "nominal": round(hi_t - lo_t, 2),
                        "inside_final": inside_final, "n_final": len(cases),
                        "inside_all_steps": inside_all, "n_all_steps": steps_all,
                        "interval_score_final_bps": mean(iscore) * BPS, "median_width_final_bps": median(width) * BPS})
        out["intervals"] = cov
    return out


def compare(cases: list[dict], family: tuple, kind: str, k_steps: int) -> tuple[list[dict], dict[str, float]]:
    rows_idx = [c["row"] for c in cases]
    nov = non_overlapping(rows_idx, k_steps, NEFF_OFFSET)
    out, pvals = [], {}
    for label, a, b in family:
        if kind == "point":
            d = [point_losses(c, a)["abs_final"] - point_losses(c, b)["abs_final"] for c in cases]
        else:
            d = [prob_losses(c, a)["riqs_final"] - prob_losses(c, b)["riqs_final"] for c in cases]
        dm = diebold_mariano(d, k_steps)
        ci = block_bootstrap_ci(d, 2 * k_steps)
        nov_d = [d[i] for i in nov]
        offsets = [{"offset": off, "n_eff": len(sel), "mean_d_bps": mean([d[i] for i in sel]) * BPS}
                   for off in range(k_steps) for sel in [non_overlapping(rows_idx, k_steps, off)]]
        pvals[label] = dm["p"]
        out.append({"id": label, "a": _name(a), "b": _name(b),
                    "loss": PRIMARY_POINT_METRIC if kind == "point" else PRIMARY_PROB_METRIC,
                    "n": len(d), "n_eff": len(nov), "mean_d_bps": dm["mean_d"] * BPS, "dm": dm["dm"], "p": dm["p"],
                    "ci95_bps": [x * BPS for x in ci], "mean_d_non_overlapping_bps": mean(nov_d) * BPS,
                    "offset_sensitivity": offsets,
                    "mean_d_offsets_range_bps": [min(o["mean_d_bps"] for o in offsets),
                                                 max(o["mean_d_bps"] for o in offsets)] if d else None,
                    "first_half_bps": mean(d[: len(d) // 2]) * BPS, "second_half_bps": mean(d[len(d) // 2:]) * BPS})
    return out, pvals


def verdicts(comparisons: list[dict], pvals: dict[str, float]) -> None:
    adj = holm(pvals)
    for c in comparisons:
        c["p_holm"] = adj[c["id"]]
        if c["n_eff"] < MIN_N_EFF:
            c["verdict"] = "descriptive_only_n_eff_below_60"
            continue
        lo, hi = c["ci95_bps"]
        same_sign = (c["mean_d_non_overlapping_bps"] < 0) == (c["mean_d_bps"] < 0)
        if c["p_holm"] < ALPHA and (hi < 0 or lo > 0) and same_sign:
            c["verdict"] = "lower_loss_a" if c["mean_d_bps"] < 0 else "lower_loss_b"
        else:
            c["verdict"] = "no_detectable_difference"


def score_cohort(cases_by_h: dict[int, list[dict]]) -> dict[str, Any]:
    out = {}
    for hours, cases in cases_by_h.items():
        k = HORIZON_STEPS[hours]
        point = {_name(p): summarize_point(cases, p) for p in (*PATHS, RW)}
        prob = {_name(p): summarize_prob(cases, p) for p in (*PATHS[2:], EMP)}
        pc, pp = compare(cases, POINT_FAMILY, "point", k)
        qc, qp = compare(cases, PROB_FAMILY, "prob", k)
        comps = pc + qc
        verdicts(comps, {**pp, **qp})
        sel = non_overlapping([c["row"] for c in cases], k, NEFF_OFFSET)
        out[f"{hours}h"] = {"n": len(cases), "n_eff": len(sel),
                            "n_eff_origin_ts": [cases[i]["origin_ts"] for i in sel],
                            "first_origin_ts": cases[0]["origin_ts"] if cases else None,
                            "last_origin_ts": cases[-1]["origin_ts"] if cases else None,
                            "point": point, "probabilistic_repaired": prob, "comparisons": comps}
    return out


def repair_disclosure(records: list[dict]) -> dict[str, Any]:
    chr_recs = [r for r in records if r["model"] == CHR]
    per_path = {}
    for variant in A.VARIANTS:
        for hours in HORIZON_STEPS:
            rs = [r for r in chr_recs if record_key(r)[1] == variant and record_key(r)[3] == hours]
            per_path[f"{CHR}/{variant}/{hours}h"] = {"records": len(rs),
                                                    "repaired": sum(1 for r in rs if r.get("quantile_repair"))}
    j10, j90 = LEVELS.index(0.1), LEVELS.index(0.9)

    def width0(r):
        row = r["quantiles"][0]
        return (row[j90] - row[j10]) / r["price_at_origin"]
    rep = [r for r in chr_recs if r.get("quantile_repair")]
    clean = [r for r in chr_recs if not r.get("quantile_repair")]
    adjustments = sorted(max(abs(a - b) for a, b in zip(raw, row))
                         for r in rep for raw, row in zip(r["quantiles_raw"], r["quantiles"]) if raw != row)
    levels = Counter(LEVELS[j] for r in rep for raw, row in zip(r["quantiles_raw"], r["quantiles"])
                     for j, (a, b) in enumerate(zip(raw, row)) if a != b)
    return {"per_path": per_path, "records_repaired": len(rep), "records_chronos": len(chr_recs),
            "origins_affected": len({r["origin_ts"] for r in rep}),
            "crossed_pairs": sum(r["quantile_repair"]["crossed_pairs"] for r in rep),
            "crossed_steps": sum(r["quantile_repair"]["crossed_steps"] for r in rep),
            "levels_moved": {str(k): v for k, v in sorted(levels.items())},
            "adjustment_usd_median": median(adjustments) if adjustments else None,
            "adjustment_usd_max": adjustments[-1] if adjustments else None,
            "median_rel_width_10_90_step0": {"repaired": median([width0(r) for r in rep]),
                                             "clean": median([width0(r) for r in clean])}}


def raw_vs_repaired(cases_by_h: dict[int, list[dict]]) -> dict[str, Any]:
    out = {}
    for hours, cases in cases_by_h.items():
        for p in PATHS[2:]:
            rep_cases = [c for c in cases if c["paths"][p].get("quantile_repair")]
            out[f"{_name(p)}/{hours}h"] = {
                "all_cases_raw": summarize_prob(cases, p, raw=True),
                "repaired_cases": len(rep_cases),
                "repaired_cases_riqs_final_bps": {
                    "raw": mean([prob_losses(c, p, True)["riqs_final"] for c in rep_cases]) * BPS,
                    "repaired": mean([prob_losses(c, p)["riqs_final"] for c in rep_cases]) * BPS}}
    return out


def build_scorecard(rows: list[dict], records: list[dict], manifest: dict, code_sha: str) -> dict[str, Any]:
    cases = build_cases(rows, records)
    repaired_origins = {r["origin_ts"] for r in records if r.get("quantile_repair")}
    excl = {h: [c for c in cs if c["origin_ts"] not in repaired_origins] for h, cs in cases.items()}
    return {
        "scorecard_version": SCORECARD_VERSION, "code_sha": code_sha,
        "inputs": {"dataset_sha256": manifest["dataset_sha256"], "g3_records_sha256": manifest["records_sha256"],
                   "g3_code_sha": manifest["code_sha"], "record_version": manifest["record_version"],
                   "model_revisions": manifest["model_revisions"]},
        "registered": {"primary_point_metric": PRIMARY_POINT_METRIC,
                       "primary_probabilistic_metric": PRIMARY_PROB_METRIC,
                       "secondary_descriptive": list(SECONDARY_DESCRIPTIVE),
                       "riqs": {"range": [LEVELS[0], LEVELS[-1]], "rule": "trapezoid", "weights": list(RIQS_WEIGHTS),
                                "tails": "excluded, not extrapolated; not the full CRPS"},
                       "n_eff": {"rule": "greedy non-overlapping, next row >= last + horizon steps",
                                 "offset": NEFF_OFFSET, "sensitivity_offsets": "0..horizon_steps-1"},
                       "levels": list(LEVELS), "intervals": [list(i) for i in INTERVALS],
                       "emp_window_rows": EMP_WINDOW_ROWS, "boot_reps": BOOT_REPS, "boot_seed": BOOT_SEED,
                       "boot_block": "2 x horizon steps", "dm_lag": "horizon steps", "alpha": ALPHA,
                       "min_n_eff": MIN_N_EFF, "families": {"point": [f[0] for f in POINT_FAMILY],
                                                            "probabilistic": [f[0] for f in PROB_FAMILY]}},
        "cohort_exclusions": {f"{h}h": {"matched": len(cs)} for h, cs in cases.items()},
        "primary": score_cohort(cases),
        "sensitivity_excluding_repaired_origins": {"origins_excluded": len(repaired_origins),
                                                   "result": score_cohort(excl)},
        "sensitivity_raw_quantiles": raw_vs_repaired(cases),
        "repair_disclosure": repair_disclosure(records),
    }


def _fmt(x: Any) -> str:
    return "n/a" if x is None or (isinstance(x, float) and math.isnan(x)) else f"{x:.1f}"


def render_markdown(sc: dict[str, Any]) -> str:
    lines = [f"# QUI-49 G4 scorecard ({sc['scorecard_version']})", "",
             "Research only. Losses in basis points of ln(price). d = loss(A) - loss(B); negative favours A.", ""]
    for hk, res in sc["primary"].items():
        lines += [f"## {hk}: n = {res['n']}, n_eff = {res['n_eff']}", "",
                  "| path | MAE final | RMSE final | MAE all steps | direction agree/decided |", "|---|---|---|---|---|"]
        for p, s in res["point"].items():
            dirn = s.get("direction_final")
            lines.append(f"| {p} | {_fmt(s['mae_final_bps'])} | {_fmt(s['rmse_final_bps'])} | "
                         f"{_fmt(s['mae_all_steps_bps'])} | {dirn['agree']}/{dirn['decided']} |" if dirn else
                         f"| {p} | {_fmt(s['mae_final_bps'])} | {_fmt(s['rmse_final_bps'])} | "
                         f"{_fmt(s['mae_all_steps_bps'])} | - |")
        lines += ["", "| path | rIQS final | 80% inside final | 90% inside final | IS80 final |", "|---|---|---|---|---|"]
        for p, s in res["probabilistic_repaired"].items():
            iv = {tuple(x["interval"]): x for x in s["intervals"]}
            i80, i90 = iv[(0.1, 0.9)], iv[(0.05, 0.95)]
            lines.append(f"| {p} | {_fmt(s['riqs_final_bps'])} | {i80['inside_final']}/{i80['n_final']} | "
                         f"{i90['inside_final']}/{i90['n_final']} | {_fmt(i80['interval_score_final_bps'])} |")
        lines += ["", "| id | A | B | mean d | 95% CI | p Holm | verdict |", "|---|---|---|---|---|---|---|"]
        for c in res["comparisons"]:
            lines.append(f"| {c['id']} | {c['a']} | {c['b']} | {_fmt(c['mean_d_bps'])} | "
                         f"[{_fmt(c['ci95_bps'][0])}, {_fmt(c['ci95_bps'][1])}] | {c['p_holm']:.3f} | {c['verdict']} |")
        lines.append("")
    sens = sc["sensitivity_excluding_repaired_origins"]
    lines += [f"## Sensitivity: {sens['origins_excluded']} repaired origins excluded from every path", "",
              "| horizon | id | mean d | 95% CI | p Holm | verdict |", "|---|---|---|---|---|---|"]
    for hk, res in sens["result"].items():
        for c in res["comparisons"]:
            lines.append(f"| {hk} (n={res['n']}, n_eff={res['n_eff']}) | {c['id']} | {_fmt(c['mean_d_bps'])} | "
                         f"[{_fmt(c['ci95_bps'][0])}, {_fmt(c['ci95_bps'][1])}] | {c['p_holm']:.3f} | {c['verdict']} |")
    lines += ["", "## Sensitivity: raw vs repaired Chronos quantiles", "",
              "| path | rIQS final, raw, all cases | repaired cases | rIQS raw | rIQS repaired |", "|---|---|---|---|---|"]
    for k, v in sc["sensitivity_raw_quantiles"].items():
        rc = v["repaired_cases_riqs_final_bps"]
        lines.append(f"| {k} | {_fmt(v['all_cases_raw']['riqs_final_bps'])} | {v['repaired_cases']} | "
                     f"{_fmt(rc['raw'])} | {_fmt(rc['repaired'])} |")
    return "\n".join(lines) + "\n"


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("dataset", type=Path)
    ap.add_argument("g3_dir", type=Path, help="directory holding the accepted G3 aggregate")
    ap.add_argument("--code-sha", required=True)
    ap.add_argument("--out", type=Path, required=True)
    args = ap.parse_args(argv)
    try:
        rows, records, manifest = load_inputs(args.dataset, args.g3_dir)
        sc = build_scorecard(rows, records, manifest, args.code_sha)
    except ScorecardError as e:
        print(f"scorecard FAILED: {e}", file=sys.stderr)
        return 1
    args.out.mkdir(parents=True, exist_ok=True)
    (args.out / "scorecard.json").write_text(json.dumps(sc, indent=1, sort_keys=True) + "\n")
    (args.out / "scorecard.md").write_text(render_markdown(sc))
    print(json.dumps({h: {"n": r["n"], "n_eff": r["n_eff"]} for h, r in sc["primary"].items()}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
