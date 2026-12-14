#!/usr/bin/env python3
"""QUI-44: historical accuracy scorecard for the CryptoPulse V2 research challengers.

Models: EXP-004 TimesFM 2.5 (timesfm-2.5-200m) and EXP-008 Chronos-2 (amazon/chronos-2).
Scope: BTC, 12 h and 24 h, every stored forecast from the first one. Research only: reads the frozen
extract in ./extract, writes ./out. No network, no database, no production change.

Usage: python3 scorecard.py [--extract DIR] [--out DIR]
Stdlib only, so the CI `pytest research/` job runs it without extra packages.
"""
import argparse
import csv
import hashlib
import json
import math
import os
import random
import statistics as st
from datetime import datetime, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
SCORECARD_VERSION = "qui44-scorecard-3"
H = 3600_000
DAY = 24 * H
MODELS = ("timesfm", "chronos")
BASELINE = "no_change"


def iso(t):
    return datetime.fromtimestamp(t / 1000, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ") if t is not None else None


def parse_utc(s):
    return int(datetime.strptime(s, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc).timestamp() * 1000)


def sha256(path):
    with open(path, "rb") as f:
        return hashlib.sha256(f.read()).hexdigest()


def r6(x):
    return None if x is None or (isinstance(x, float) and math.isnan(x)) else round(x, 6)


# ---------------------------------------------------------------- loading

def load_prices(path):
    """btc_data rows, sorted, with near-duplicates (same price within 60 s; each run writes two rows) removed."""
    rows = []
    with open(path) as f:
        for r in csv.DictReader(f):
            try:
                ts, p = int(float(r["ts"])), float(r["btc_price"])
            except (KeyError, ValueError):
                continue
            if p > 0:
                rows.append((ts, p))
    rows.sort()
    out = []
    for ts, p in rows:
        if out and ts - out[-1][0] <= 60_000 and p == out[-1][1]:
            continue
        out.append((ts, p))
    return out


def load_forecasts(extract):
    """Common row shape for both models. Nothing is dropped here: every stored record is returned."""
    out = []
    for h in (12, 24):
        d = json.load(open(os.path.join(extract, f"timesfm_{h}h.json")))
        for x in d["forecasts"]:
            out.append({
                "model": "timesfm", "id": f"timesfm_{x['id']}", "asset": x["coin"], "horizon": x["horizon_hours"],
                "origin_ts": x["input_end_ts"], "issued_ts": x["ts"], "target_ts": x["target_ts"],
                "p0": x["price_at_prediction"], "pred_price": x["forecast_price"], "pred_ret": x["predicted_return_pct"],
                "q10": None, "q90": None, "model_version": x["model_version"],
                "stored_actual_ret": x["actual_return_pct"], "stored_status": "resolved" if x["resolved_ts"] else "pending",
                "population_tag": None,
                "production_variant_label": x.get("production_chosen_variant"),
                "config_key": "|".join(str(x.get(k)) for k in ("checkpoint", "inference_backend", "context_length", "forecast_horizon_steps")),
                "lineage": {k: x.get(k) for k in ("checkpoint", "inference_backend", "context_length", "forecast_horizon_steps", "features_used",
                                                  "production_chosen_variant")},
            })
    led = json.load(open(os.path.join(extract, "chronos_ledger.json")))
    for x in led["forecasts"]:
        out.append({
            "model": "chronos", "id": "chronos_" + x["id"], "asset": x["coin"], "horizon": x["horizon_hours"],
            "origin_ts": x["input_end_ts"], "issued_ts": x["issued_ts"], "target_ts": x["target_ts"],
            "p0": x["price_at_prediction"], "pred_price": x["forecast_median"], "pred_ret": x["predicted_return_pct"],
            "q10": x.get("forecast_q10"), "q90": x.get("forecast_q90"), "model_version": x.get("model_version"),
            "stored_actual_ret": x.get("actual_return_pct"), "stored_status": x.get("status"),
            "population_tag": x.get("population"),
            "production_variant_label": None,
            "chronos_revision": "pinned" if x.get("model_revision") and len(str(x.get("model_revision"))) == 40 else "unpinned",
            "config_key": "|".join(str(x.get(k)) for k in ("model_id", "model_revision", "inference_backend", "context_length", "forecast_horizon_steps", "quantile_levels")),
            "lineage": {k: x.get(k) for k in ("model_id", "model_revision", "code_sha", "context_sha256", "quantile_levels", "context_length",
                                              "forecast_horizon_steps", "inference_backend", "resolution_price_ts", "forecast_file", "resolution_file")},
        })
    return out, {"chronos_excluded_sealed": led.get("excluded_sealed"), "chronos_skipped": led.get("skipped"),
                 "chronos_ledger_generated": iso(led.get("generated_ts")) if isinstance(led.get("generated_ts"), int) else led.get("generated_ts")}


# ---------------------------------------------------------------- joins and point-in-time features

def first_at_or_after(prices, ts, lo=0):
    a, b = lo, len(prices)
    while a < b:
        m = (a + b) // 2
        if prices[m][0] < ts:
            a = m + 1
        else:
            b = m
    return a


def horizon_vol(prices, origin_ts, horizon_h, cfg):
    """Point-in-time: only prices with ts <= origin_ts are read."""
    end = first_at_or_after(prices, origin_ts + 1)          # index after the last price <= origin
    start = first_at_or_after(prices, origin_ts - cfg["volatility"]["lookback_days"] * DAY + 1)
    pts = prices[start:end]
    if len(pts) < cfg["volatility"]["min_points"]:
        return None
    lr = [math.log(b[1] / a[1]) for a, b in zip(pts, pts[1:])]
    spacing_h = (pts[-1][0] - pts[0][0]) / H / (len(pts) - 1)
    if spacing_h <= 0 or len(lr) < 2:
        return None
    return st.pstdev(lr) * math.sqrt(horizon_h / spacing_h) * 100    # percent


def trend_ret(prices, origin_ts, cfg):
    end = first_at_or_after(prices, origin_ts + 1)
    if end == 0:
        return None
    i = first_at_or_after(prices, origin_ts - cfg["regime"]["trend_lookback_days"] * DAY)
    if i >= end or prices[i][0] > origin_ts - cfg["regime"]["trend_lookback_days"] * DAY + 6 * H:
        return None
    return (prices[end - 1][1] / prices[i][1] - 1) * 100


def prior_ret(prices, origin_ts, hours):
    end = first_at_or_after(prices, origin_ts + 1)
    i = first_at_or_after(prices, origin_ts - hours * H)
    if end == 0 or i >= end:
        return None
    return (prices[end - 1][1] / prices[i][1] - 1) * 100


def nearest(prices, ts):
    """Index of the price closest in time to ts (ties: the earlier one)."""
    j = first_at_or_after(prices, ts)
    cands = [k for k in (j - 1, j) if 0 <= k < len(prices)]
    return min(cands, key=lambda k: (abs(prices[k][0] - ts), prices[k][0])) if cands else None


def enrich(rows, prices, cfg, cutoff_ts):
    tol = cfg["join_tolerance_minutes"] * 60_000
    xtol = cfg["experiment_join_rule"]["tolerance_minutes"] * 60_000
    first_issue = {}
    for r in sorted(rows, key=lambda r: (r["issued_ts"], r["id"])):
        first_issue.setdefault((r["model"], r["horizon"], r["origin_ts"]), r["id"])
    for r in rows:
        r["issue_lag_h"] = (r["issued_ts"] - r["origin_ts"]) / H
        r["target_offset_h"] = (r["target_ts"] - r["origin_ts"]) / H - r["horizon"]
        r["stale"] = r["issue_lag_h"] > cfg["stale_issue_lag_hours"]
        # precedence: duplicate_origin > retrospective > stale > live (config population_precedence)
        if first_issue[(r["model"], r["horizon"], r["origin_ts"])] != r["id"]:
            r["population"] = "duplicate_origin"
        elif r["issued_ts"] >= r["target_ts"]:
            r["population"] = "retrospective"
        elif r["stale"]:
            r["population"] = "stale"
        else:
            r["population"] = "live"
        r["plan_period"] = "prospective_plan" if r["origin_ts"] >= parse_utc(cfg["prospective_plan_start_utc"]) else "pre_plan"
        r["vol"] = horizon_vol(prices, r["origin_ts"], r["horizon"], cfg)
        r["trend7d"] = trend_ret(prices, r["origin_ts"], cfg)
        r["prior24h"] = prior_ret(prices, r["origin_ts"], 24)
        # primary join: nearest price within +/- tol
        if r["target_ts"] + tol > cutoff_ts:
            r["join"] = "not_due"
        else:
            k = nearest(prices, r["target_ts"])
            off = prices[k][0] - r["target_ts"]
            r["join_offset_min"] = off / 60_000
            if abs(off) > tol:
                r["join"] = "no_price_within_tolerance"
            else:
                r["join"] = "ok"
                r["actual_price"] = prices[k][1]
                r["actual_ret"] = (prices[k][1] / r["p0"] - 1) * 100
        # experiments' own rule (sensitivity): first price >= target, up to 185 min later
        j = first_at_or_after(prices, r["target_ts"])
        if r["target_ts"] <= cutoff_ts and j < len(prices) and prices[j][0] - r["target_ts"] <= xtol:
            r["xjoin_lag_min"] = (prices[j][0] - r["target_ts"]) / 60_000
            r["x_actual_price"] = prices[j][1]
            r["x_actual_ret"] = (prices[j][1] / r["p0"] - 1) * 100
        # which rule the stored actual matches
        if r["stored_actual_ret"] is None:
            r["stored_actual_matches"] = "no_stored_actual"
        else:
            mp = "actual_ret" in r and abs(r["actual_ret"] - r["stored_actual_ret"]) <= 0.005
            mx = "x_actual_ret" in r and abs(r["x_actual_ret"] - r["stored_actual_ret"]) <= 0.005
            r["stored_actual_matches"] = ("both_rules_same_row" if mp and mx and r.get("xjoin_lag_min", 1e9) <= cfg["join_tolerance_minutes"]
                                          else "both_rules_same_price" if mp and mx else "at_target_row" if mp
                                          else "row_about_3h_after_target" if mx else "neither")
            if "actual_ret" in r:
                r["stored_vs_recomputed_pp"] = r["actual_ret"] - r["stored_actual_ret"]
        r["trend"] = None if r["trend7d"] is None else ("down" if r["trend7d"] < -cfg["regime"]["trend_threshold_pct"]
                                                         else "up" if r["trend7d"] > cfg["regime"]["trend_threshold_pct"] else "range")
    return rows


def with_experiment_join(rows):
    """Copies of rows re-resolved with the experiments' own rule (sensitivity only)."""
    out = []
    for r in rows:
        if "x_actual_ret" in r:
            out.append(dict(r, actual_price=r["x_actual_price"], actual_ret=r["x_actual_ret"]))
    return out


# ---------------------------------------------------------------- metrics

def wilson(k, n, z=1.959964):
    if not n:
        return None
    p = k / n
    d = 1 + z * z / n
    c = (p + z * z / (2 * n)) / d
    h = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d
    return [r6(max(0, c - h)), r6(min(1, c + h))]


def pct(xs, q):
    xs = sorted(xs)
    if not xs:
        return None
    k = (len(xs) - 1) * q
    f = math.floor(k)
    return xs[f] + (xs[min(f + 1, len(xs) - 1)] - xs[f]) * (k - f)


def value_metrics(rows, pred_key="pred_ret"):
    """rows: scored rows. Errors use prices: APE = |pred_price - actual| / actual * 100."""
    if not rows:
        return {"n": 0}
    ape, usd, sgn, z, hit = [], [], [], [], 0
    for r in rows:
        pred_ret = r[pred_key]
        pred_price = r["p0"] * (1 + pred_ret / 100)
        ape.append(abs(pred_price - r["actual_price"]) / r["actual_price"] * 100)
        usd.append(abs(pred_price - r["actual_price"]))
        sgn.append((pred_price - r["actual_price"]) / r["actual_price"] * 100)
        if r["vol"]:
            z.append(abs(r["actual_ret"] - pred_ret) / r["vol"])
        hit += (pred_ret > 0) == (r["actual_ret"] > 0)
    n = len(rows)
    return {"n": n,
            "ape_pct": {"mean": r6(st.mean(ape)), "median": r6(st.median(ape)), "p90": r6(pct(ape, 0.9)), "max": r6(max(ape))},
            "abs_error_usd": {"mean": r6(st.mean(usd)), "median": r6(st.median(usd)), "p90": r6(pct(usd, 0.9)), "max": r6(max(usd))},
            "signed_bias_pct": {"mean": r6(st.mean(sgn)), "median": r6(st.median(sgn)), "note": "(predicted - actual) / actual; positive = over-prediction"},
            "vol_normalised_error": {"n": len(z), "mean": r6(st.mean(z)) if z else None, "median": r6(st.median(z)) if z else None,
                                     "p90": r6(pct(z, 0.9)) if z else None},
            "direction": {"hits": hit, "rate": r6(hit / n), "wilson95": wilson(hit, n), "rule": "UP if predicted return > 0 (both experiments)"},
            "amplitude": {"median_abs_pred_ret": r6(st.median(abs(r[pred_key]) for r in rows)),
                          "median_abs_actual_ret": r6(st.median(abs(r["actual_ret"]) for r in rows))}}


def interval_metrics(rows):
    rs = [r for r in rows if r["q10"] is not None and r["q90"] is not None]
    if not rs:
        return {"n": 0, "note": "no stored quantiles"}
    inside = sum(r["q10"] <= r["actual_price"] <= r["q90"] for r in rs)
    below = sum(r["actual_price"] < r["q10"] for r in rs)
    above = sum(r["actual_price"] > r["q90"] for r in rs)
    width = [(r["q90"] - r["q10"]) / r["p0"] * 100 for r in rs]
    return {"n": len(rs), "q10_q90_coverage": r6(inside / len(rs)), "coverage_wilson95": wilson(inside, len(rs)), "nominal": 0.8,
            "below_q10": below, "above_q90": above, "width_pct": {"median": r6(st.median(width)), "mean": r6(st.mean(width))}}


def baseline_rows(rows):
    return [dict(r, pred_ret_baseline=0.0) for r in rows]


def day_bootstrap(pairs, B, seed):
    """pairs: (day, diff). Cluster bootstrap: resample whole UTC days with replacement, recompute the pooled mean and
    median diff; percentile 2.5 / 97.5 CI. Returns the number of day clusters."""
    by = {}
    for d, x in pairs:
        by.setdefault(d, []).append(x)
    days = list(by.values())
    if len(days) < 2:
        return {"clusters": len(days), "unavailable": "fewer than 2 days"}
    rnd = random.Random(seed)
    means, meds = [], []
    for _ in range(B):
        xs = []
        for _ in days:
            xs.extend(days[rnd.randrange(len(days))])
        means.append(sum(xs) / len(xs))
        meds.append(st.median(xs))
    means.sort()
    meds.sort()
    lo, hi = int(0.025 * (B - 1)), math.ceil(0.975 * (B - 1))
    return {"clusters": len(days), "B": B, "seed": seed, "ci95": [r6(means[lo]), r6(means[hi])],
            "median_ci95": [r6(meds[lo]), r6(meds[hi])]}


def sign_test(diffs):
    """Exact two-sided binomial test of P(diff > 0) = 0.5 among non-zero diffs. Tests the median / share-worse,
    not the mean, and treats every pair as independent."""
    pos = sum(d > 0 for d in diffs)
    neg = sum(d < 0 for d in diffs)
    n = pos + neg
    if not n:
        return {"pos": 0, "neg": 0, "ties": len(diffs), "p_two_sided": None}
    k = min(pos, neg)
    p = min(1.0, 2 * sum(math.comb(n, i) for i in range(k + 1)) / 2 ** n)
    return {"pos": pos, "neg": neg, "ties": len(diffs) - n, "p_two_sided": r6(p)}


def cluster_signflip(pairs, seed, draws=20000, exact_max=16):
    """H0: diffs are symmetric around 0 within the day structure. Statistic: pooled mean diff. Each day's diffs are
    sign-flipped together. Exact over all 2^k flips when k <= exact_max, otherwise Monte Carlo."""
    by = {}
    for d, x in pairs:
        by.setdefault(d, []).append(x)
    sums = [sum(v) for v in by.values()]
    n = sum(len(v) for v in by.values())
    obs = abs(sum(sums)) / n
    k = len(sums)
    if k <= exact_max:
        tot = ge = 0
        for mask in range(2 ** k):
            t = abs(sum(s if mask >> i & 1 else -s for i, s in enumerate(sums))) / n
            ge += t >= obs - 1e-12
            tot += 1
        return {"clusters": k, "method": "exact", "p_two_sided": r6(ge / tot)}
    rnd = random.Random(seed)
    ge = 0
    for _ in range(draws):
        t = abs(sum(s if rnd.random() < 0.5 else -s for s in sums)) / n
        ge += t >= obs - 1e-12
    return {"clusters": k, "method": f"monte_carlo_{draws}", "seed": seed, "p_two_sided": r6((ge + 1) / (draws + 1))}


def corr_ci(xs, ys, days=None, B=2000, seed=44):
    """Pearson r. ci95_fisher treats pairs as independent (indicative only: 3 h origins and overlapping targets are
    serially dependent). ci95_day_block resamples whole UTC days (same scheme as the paired tests) and leads."""
    r = corr(xs, ys)
    n = len(xs)
    out = {"r": r, "n": n, "ci95_fisher_indicative": None, "ci95_day_block": None, "clusters": None}
    if r is None or n < 5 or abs(r) >= 1:
        return out
    z, se = math.atanh(r), 1 / math.sqrt(n - 3)
    out["ci95_fisher_indicative"] = [r6(math.tanh(z - 1.959964 * se)), r6(math.tanh(z + 1.959964 * se))]
    if days is not None:
        by = {}
        for d, x, y in zip(days, xs, ys):
            by.setdefault(d, []).append((x, y))
        groups = list(by.values())
        out["clusters"] = len(groups)
        if len(groups) >= 5:
            rnd = random.Random(seed)
            rs = []
            for _ in range(B):
                pts = [p for _ in groups for p in groups[rnd.randrange(len(groups))]]
                c = corr([p[0] for p in pts], [p[1] for p in pts])
                if c is not None:
                    rs.append(c)
            rs.sort()
            out["ci95_day_block"] = [r6(rs[int(0.025 * (len(rs) - 1))]), r6(rs[math.ceil(0.975 * (len(rs) - 1))])]
    return out


def day_of(r):
    return iso(r["origin_ts"])[:10]


def ape_of(r, key="pred_ret"):
    return abs(r["p0"] * (1 + r[key] / 100) - r["actual_price"]) / r["actual_price"] * 100


def paired(a_rows, b_rows, cfg, key_a="pred_ret", key_b="pred_ret", label=("a", "b")):
    """Paired absolute-error comparison on identical (horizon, origin). diff = APE(a) - APE(b) (negative = a better).
    All statistics below use this same cohort and this same diff."""
    bmap = {(r["horizon"], r["origin_ts"]): r for r in b_rows}
    pairs = []
    for r in a_rows:
        o = bmap.get((r["horizon"], r["origin_ts"]))
        if o is None:
            continue
        da = (r[key_a] > 0) == (r["actual_ret"] > 0)
        db = (o[key_b] > 0) == (o["actual_ret"] > 0)
        pairs.append((iso(r["origin_ts"])[:10], ape_of(r, key_a) - ape_of(o, key_b), da, db))
    if not pairs:
        return {"n": 0}
    diffs = [p[1] for p in pairs]
    bs = cfg["bootstrap"]
    sd = st.stdev(diffs) if len(diffs) > 1 else None
    days = {}
    for p in pairs:
        days.setdefault(p[0], []).append(p[1])
    day_means = [st.mean(v) for v in days.values()]
    dp = [(p[0], p[1]) for p in pairs]
    return {"n": len(pairs), "label": f"diff = APE({label[0]}) - APE({label[1]}), percentage points; negative = {label[0]} better",
            "effect": {"mean_diff_pp": r6(st.mean(diffs)), "median_diff_pp": r6(st.median(diffs)), "sd_pp": r6(sd),
                       "standardised_dz": r6(st.mean(diffs) / sd) if sd else None,
                       "share_a_worse": r6(sum(d > 0 for d in diffs) / len(diffs))},
            "mean_diff_pp": r6(st.mean(diffs)), "median_diff_pp": r6(st.median(diffs)),
            "day_clusters": len(days),
            "day_block_bootstrap": day_bootstrap(dp, bs["B"], bs["seed"]),
            "cluster_signflip_mean": cluster_signflip(dp, bs["seed"]),
            "sign_test": sign_test(diffs),
            "sign_test_day_means": sign_test(day_means),
            "direction": {f"{label[0]}_hits": sum(p[2] for p in pairs), f"{label[1]}_hits": sum(p[3] for p in pairs),
                          "discordant_a_only": sum(p[2] and not p[3] for p in pairs), "discordant_b_only": sum(p[3] and not p[2] for p in pairs)}}


# ---------------------------------------------------------------- quality bands (frozen on the calibration window)

def cal_end_ts(cfg):
    return parse_utc(cfg["quality_bands"]["calibration_window"].split("before ")[1].split(" ")[0])


def freeze_bands(rows, cfg):
    """Per horizon, cut-offs = 25/50/75th percentiles of the MODEL z (all models pooled) on calibration rows ONLY.
    rows: scored live rows of all models. Holdout rows are never read (test enforced)."""
    cal_end = cal_end_ts(cfg)
    cal = [r for r in rows if r["origin_ts"] < cal_end and r["vol"]]
    out = {"version": cfg["quality_bands"]["version"], "calibration_end_utc": iso(cal_end), "by_horizon": {}}
    for h in sorted({r["horizon"] for r in cal}):
        rs = [r for r in cal if r["horizon"] == h]
        z = sorted(abs(r["actual_ret"] - r["pred_ret"]) / r["vol"] for r in rs)
        if len(z) < 20:
            raise ValueError(f"calibration window too small to freeze {h}h bands")
        nc = sorted({r["origin_ts"]: abs(r["actual_ret"]) / r["vol"] for r in rs}.values())
        med_vol = st.median(r["vol"] for r in rs)
        cuts = {"q1_max_z": pct(z, 0.25), "q2_max_z": pct(z, 0.5), "q3_max_z": pct(z, 0.75)}
        out["by_horizon"][f"{h}h"] = {
            "n_calibration": len(z), "n_by_model": {m: sum(r["model"] == m for r in rs) for m in MODELS},
            **{k: r6(v) for k, v in cuts.items()},
            "no_change_z_quartiles": [r6(pct(nc, q)) for q in (0.25, 0.5, 0.75)],
            "calibration_median_vol_pct": r6(med_vol),
            "ape_equivalent_at_median_vol_pct": {k: r6(v * med_vol) for k, v in cuts.items()},
            "no_change_share_by_band": class_dist([dict(r, pred_ret=0.0) for r in {r["origin_ts"]: r for r in rs}.values()],
                                                  {k: r6(v) for k, v in cuts.items()})["share"],
            "sha_input": hashlib.sha256(json.dumps([r6(x) for x in z]).encode()).hexdigest()}
    return out


def bands_for(bands, h):
    return bands["by_horizon"][f"{h}h"]


def classify(z, bands):
    if z is None:
        return "unclassified_no_vol"
    if z <= bands["q1_max_z"]:
        return "Q1_best"
    if z <= bands["q2_max_z"]:
        return "Q2"
    if z <= bands["q3_max_z"]:
        return "Q3"
    return "Q4_worst"


def class_dist(rows, bands, key="pred_ret"):
    out = {"Q1_best": 0, "Q2": 0, "Q3": 0, "Q4_worst": 0, "unclassified_no_vol": 0}
    for r in rows:
        z = abs(r["actual_ret"] - r[key]) / r["vol"] if r["vol"] else None
        out[classify(z, bands)] += 1
    n = sum(out.values())
    return {"n": n, "counts": out, "share": {k: r6(v / n) if n else None for k, v in out.items()}}


# ---------------------------------------------------------------- error patterns

def corr(xs, ys):
    if len(xs) < 3:
        return None
    mx, my = st.mean(xs), st.mean(ys)
    sx = math.sqrt(sum((x - mx) ** 2 for x in xs))
    sy = math.sqrt(sum((y - my) ** 2 for y in ys))
    return r6(sum((x - mx) * (y - my) for x, y in zip(xs, ys)) / (sx * sy)) if sx and sy else None


def patterns(rows):
    """Evidence for each error-pattern hypothesis, with its definition, n and the no-change comparison."""
    if not rows:
        return None
    rs = [r for r in rows if r["prior24h"] is not None]
    sig = [r["pred_ret"] - r["actual_ret"] for r in rs]
    big = [r for r in rs if abs(r["prior24h"]) >= 5]
    weeks = {}
    for r in rows:
        w = datetime.fromtimestamp(r["origin_ts"] / 1000, timezone.utc).strftime("%G-W%V")
        weeks.setdefault(w, []).append(r)
    trend = {}
    for t in ("down", "range", "up"):
        tr = [r for r in rows if r["trend"] == t]
        trend[t] = {"n": len(tr), "model_ape_median": r6(st.median(ape_of(r) for r in tr)) if tr else None,
                    "no_change_ape_median": r6(st.median(ape_of(dict(r, pred_ret=0.0)) for r in tr)) if tr else None,
                    "model_bias_mean_pct": r6(st.mean((r["p0"] * (1 + r["pred_ret"] / 100) - r["actual_price"]) / r["actual_price"] * 100 for r in tr)) if tr else None,
                    "mean_actual_ret_pct": r6(st.mean(r["actual_ret"] for r in tr)) if tr else None,
                    "mean_pred_ret_pct": r6(st.mean(r["pred_ret"] for r in tr)) if tr else None}
    return {
        "lag_after_moves": {
            "definition": "Pearson r between signed error (predicted - actual return, pp) and the BTC return over the 24 h before the origin",
            "model": corr_ci([r["prior24h"] for r in rs], sig, [day_of(r) for r in rs]),
            "no_change": corr_ci([r["prior24h"] for r in rs], [-r["actual_ret"] for r in rs], [day_of(r) for r in rs]),
            "after_abs_move_ge_5pct": {"n": len(big), "model_ape_median": r6(st.median(ape_of(r) for r in big)) if big else None,
                                       "no_change_ape_median": r6(st.median(ape_of(dict(r, pred_ret=0.0)) for r in big)) if big else None},
            "reading": "negative r = after a move the price kept going further than forecast. The no-change r is what a forecast that ignores the move shows; a model r more negative than it means the model leans against the move (see response_to_prior_move)."},
        "response_to_prior_move": {
            "definition": "Pearson r of predicted return, and of actual return, with the BTC return over the 24 h before the origin",
            "predicted": corr_ci([r["prior24h"] for r in rs], [r["pred_ret"] for r in rs], [day_of(r) for r in rs]),
            "actual": corr_ci([r["prior24h"] for r in rs], [r["actual_ret"] for r in rs], [day_of(r) for r in rs]),
            "reading": "predicted r < 0 = the model forecasts a reversal of the prior move; > 0 = it extends the move. Compare with the actual r (what BTC did)."},
        "amplitude": {"definition": "median |predicted return| / median |actual return|", "n": len(rows),
                      "ratio": r6(st.median(abs(r["pred_ret"]) for r in rows) / st.median(abs(r["actual_ret"]) for r in rows)),
                      "no_change_ratio": 0.0},
        "return_correlation": {"definition": "Pearson r between predicted and actual return", **corr_ci([r["pred_ret"] for r in rows], [r["actual_ret"] for r in rows], [day_of(r) for r in rows])},
        "status": "exploratory: many pattern statistics are reported; no multiplicity adjustment; day-block CIs lead, Fisher CIs are indicative only",
        "by_trend_7d": trend,
        "weekly": {w: {"n": len(v), "model_ape_median": r6(st.median(ape_of(r) for r in v)),
                       "no_change_ape_median": r6(st.median(ape_of(dict(r, pred_ret=0.0)) for r in v))} for w, v in sorted(weeks.items())},
        "largest_errors": [{"origin": iso(r["origin_ts"]), "pred_ret": r6(r["pred_ret"]), "actual_ret": r6(r["actual_ret"]), "ape": r6(ape_of(r)),
                            "prior24h": r6(r["prior24h"]), "trend": r["trend"]} for r in sorted(rows, key=ape_of, reverse=True)[:5]],
    }


def interval_by_trend(rows):
    return {t: interval_metrics([r for r in rows if r["trend"] == t]) for t in ("down", "range", "up")}


# ---------------------------------------------------------------- plots (stdlib SVG)

def svg_scatter(panels, path, xlab, ylab):
    """panels: list of (title, [(x, y)], [(x, y)] no-change). One small-multiple scatter per panel."""
    W, Hh, P = 300, 240, 40
    out = [f'<svg xmlns="http://www.w3.org/2000/svg" width="{W * len(panels)}" height="{Hh + 30}" font-family="sans-serif" font-size="10">',
           '<rect width="100%" height="100%" fill="#ffffff"/>']
    allp = [p for _, a, b in panels for p in a + b]
    xmax = max(abs(p[0]) for p in allp) or 1
    ymax = max(abs(p[1]) for p in allp) or 1
    for i, (title, pts, base) in enumerate(panels):
        ox = i * W
        sx = lambda x: ox + P + (x + xmax) / (2 * xmax) * (W - 2 * P)
        sy = lambda y: P / 2 + (ymax - y) / (2 * ymax) * (Hh - P)
        out.append(f'<text x="{ox + W / 2}" y="12" text-anchor="middle" font-weight="bold">{title}</text>')
        out.append(f'<line x1="{sx(-xmax)}" y1="{sy(0)}" x2="{sx(xmax)}" y2="{sy(0)}" stroke="#999"/>')
        out.append(f'<line x1="{sx(0)}" y1="{sy(-ymax)}" x2="{sx(0)}" y2="{sy(ymax)}" stroke="#999"/>')
        for x, y in base:
            out.append(f'<circle cx="{sx(x):.1f}" cy="{sy(y):.1f}" r="2" fill="none" stroke="#9ca3af"/>')
        for x, y in pts:
            out.append(f'<circle cx="{sx(x):.1f}" cy="{sy(y):.1f}" r="2.5" fill="#7c3aed" fill-opacity="0.7"/>')
        out.append(f'<text x="{ox + W / 2}" y="{Hh + 5}" text-anchor="middle">{xlab} (±{xmax:.1f})</text>')
        out.append(f'<text x="{ox + 8}" y="{Hh / 2}" transform="rotate(-90 {ox + 8} {Hh / 2})" text-anchor="middle">{ylab} (±{ymax:.1f})</text>')
    out.append(f'<text x="6" y="{Hh + 22}">purple = model, grey ring = no-change</text></svg>')
    open(path, "w").write("\n".join(out))


def svg_bars(groups, path, title):
    """groups: list of (label, model_value, no_change_value)."""
    W, Hh, P = 80 * len(groups) + 80, 220, 30
    vmax = max(max(g[1] or 0, g[2] or 0) for g in groups) or 1
    out = [f'<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{Hh + 60}" font-family="sans-serif" font-size="10">',
           '<rect width="100%" height="100%" fill="#ffffff"/>', f'<text x="{W / 2}" y="14" text-anchor="middle" font-weight="bold">{title}</text>']
    for i, (lab, a, b) in enumerate(groups):
        x = P + 20 + i * 80
        for j, (v, col) in enumerate(((a, "#7c3aed"), (b, "#9ca3af"))):
            if v is None:
                continue
            h = v / vmax * (Hh - 40)
            out.append(f'<rect x="{x + j * 22}" y="{Hh - h}" width="20" height="{h:.1f}" fill="{col}"/>')
            out.append(f'<text x="{x + j * 22 + 10}" y="{Hh - h - 3}" text-anchor="middle">{v:.2f}</text>')
        l1, l2 = lab.rsplit(" ", 1)
        out.append(f'<text x="{x + 21}" y="{Hh + 14}" text-anchor="middle">{l1}</text><text x="{x + 21}" y="{Hh + 26}" text-anchor="middle">{l2}</text>')
    out.append(f'<text x="6" y="{Hh + 46}">median APE %, purple = model, grey = no-change</text></svg>')
    open(path, "w").write("\n".join(out))


# ---------------------------------------------------------------- driver

POPULATIONS = ("live", "stale", "retrospective", "duplicate_origin")
MIN_SEGMENT_N = 20


def segment_metrics(rs):
    """Value metrics for a configuration subgroup; below MIN_SEGMENT_N it is marked insufficient (descriptive only)."""
    v = value_metrics(rs)
    v["status"] = "estimate" if len(rs) >= MIN_SEGMENT_N else f"insufficient (n < {MIN_SEGMENT_N}): descriptive only"
    return v


def segment_key(r):
    """TimesFM: the production_chosen_variant LABEL (not a TimesFM setting; see config.configuration_lineage).
    Chronos: pinned vs unpinned model revision (a real configuration difference)."""
    if r["model"] == "timesfm":
        return "label_original" if r["production_variant_label"] == "original" else "label_non_original"
    return "revision_" + r["chronos_revision"]
JOINS = ("ok", "no_price_within_tolerance", "not_due")


def lane_metrics(rs, bands, cal_end, h):
    b = bands_for(bands, h)
    return {
        "value": value_metrics(rs), "interval": interval_metrics(rs),
        "baseline_no_change": value_metrics([dict(r, pred_ret=0.0) for r in rs]),
        "always_up_direction": {"hits": sum(r["actual_ret"] > 0 for r in rs), "n": len(rs)},
        "bands_holdout": class_dist([r for r in rs if r["origin_ts"] >= cal_end], b),
        "bands_calibration": class_dist([r for r in rs if r["origin_ts"] < cal_end], b),
        "baseline_bands_holdout": class_dist([dict(r, pred_ret=0.0) for r in rs if r["origin_ts"] >= cal_end], b),
    }


def matched_block(tf_all, ch_all, h, cfg, with_patterns=False):
    tf = [r for r in tf_all if r["horizon"] == h]
    ch = [r for r in ch_all if r["horizon"] == h]
    keys = {r["origin_ts"] for r in tf} & {r["origin_ts"] for r in ch}
    tfm = sorted([r for r in tf if r["origin_ts"] in keys], key=lambda r: r["origin_ts"])
    chm = sorted([r for r in ch if r["origin_ts"] in keys], key=lambda r: r["origin_ts"])
    nc = [dict(r, pred_ret=0.0) for r in tfm]
    out = {"cohort": {"timesfm_scored": len(tf), "chronos_scored": len(ch), "matched": len(keys),
                      "timesfm_only": len(tf) - len(tfm), "chronos_only": len(ch) - len(chm),
                      "window": [iso(min(keys)) if keys else None, iso(max(keys)) if keys else None]},
           "timesfm": value_metrics(tfm), "chronos": value_metrics(chm), "no_change": value_metrics(nc),
           "chronos_interval": interval_metrics(chm),
           "timesfm_vs_chronos": paired(tfm, chm, cfg, label=("timesfm", "chronos")),
           "timesfm_vs_no_change": paired(tfm, nc, cfg, label=("timesfm", "no_change")),
           "chronos_vs_no_change": paired(chm, [dict(r, pred_ret=0.0) for r in chm], cfg, label=("chronos", "no_change"))}
    if with_patterns:
        out["patterns"] = {"timesfm": patterns(tfm), "chronos": patterns(chm)}
        out["chronos_interval_by_trend"] = interval_by_trend(chm)
    return out


def build(extract=os.path.join(HERE, "extract"), cfg_path=os.path.join(HERE, "config.json")):
    cfg = json.load(open(cfg_path))
    prices = load_prices(os.path.join(extract, "btc_data.csv"))
    cutoff = prices[-1][0]
    rows, meta = load_forecasts(extract)
    enrich(rows, prices, cfg, cutoff)
    hashes = {f: sha256(os.path.join(extract, f)) for f in sorted(os.listdir(extract))}

    coverage = {}
    for m in MODELS:
        for h in (12, 24):
            rs = [r for r in rows if r["model"] == m and r["horizon"] == h]
            offs = [r["join_offset_min"] for r in rs if r["join"] == "ok"]
            coverage[f"{m}_{h}h"] = {
                "records": len(rs), "first_origin": iso(min(r["origin_ts"] for r in rs)), "last_origin": iso(max(r["origin_ts"] for r in rs)),
                "population": {k: sum(r["population"] == k for r in rs) for k in POPULATIONS},
                "join": {k: sum(r["join"] == k for r in rs) for k in JOINS},
                "scored_primary": sum(r["population"] == "live" and r["join"] == "ok" for r in rs),
                "join_offset_min": {"min": r6(min(offs)), "max": r6(max(offs)), "median_abs": r6(st.median(abs(x) for x in offs)),
                                    "p99_abs": r6(pct([abs(x) for x in offs], 0.99))} if offs else None,
                "unmatched": [{"id": r["id"], "origin": iso(r["origin_ts"]), "target": iso(r["target_ts"]), "join": r["join"],
                               "nearest_offset_min": r6(r.get("join_offset_min"))} for r in rs if r["join"] != "ok"],
                "excluded_records": [{"id": r["id"], "origin": iso(r["origin_ts"]), "issued": iso(r["issued_ts"]), "population": r["population"],
                                      "issue_lag_h": r6(r["issue_lag_h"])} for r in rs if r["population"] in ("retrospective", "duplicate_origin")],
                "duplicate_audit": [{"origin": iso(r["origin_ts"]), "records": [{"id": x["id"], "issued": iso(x["issued_ts"]), "population": x["population"],
                                                                                 "pred_ret": r6(x["pred_ret"])} for x in sorted(rs, key=lambda x: x["issued_ts"]) if x["origin_ts"] == r["origin_ts"]]}
                                    for r in rs if r["population"] == "duplicate_origin"],
                "stale_issue_lag_h": sorted(r6(r["issue_lag_h"]) for r in rs if r["population"] == "stale"),
                "plan_period": {k: sum(r["plan_period"] == k for r in rs) for k in ("pre_plan", "prospective_plan")},
                "config_keys": {k: {"records": sum(r["config_key"] == k for r in rs),
                                    "scored_primary": sum(r["config_key"] == k and r["population"] == "live" and r["join"] == "ok" for r in rs),
                                    "first_origin": iso(min(r["origin_ts"] for r in rs if r["config_key"] == k)),
                                    "last_origin": iso(max(r["origin_ts"] for r in rs if r["config_key"] == k))}
                                for k in sorted({r["config_key"] for r in rs})},
                "production_variant_label": {str(k): {"records": sum(r["production_variant_label"] == k for r in rs),
                                                      "scored_primary": sum(r["production_variant_label"] == k and r["population"] == "live" and r["join"] == "ok" for r in rs)}
                                             for k in sorted({r["production_variant_label"] for r in rs}, key=str)} if m == "timesfm" else None,
                "join_offset_audit": (lambda o: {"n": len(o), "before_target": sum(x < 0 for x in o), "at_or_after_target": sum(x >= 0 for x in o),
                                                 "median_abs_min": r6(st.median(abs(x) for x in o)), "p90_abs_min": r6(pct([abs(x) for x in o], 0.9)),
                                                 "max_abs_min": r6(max(abs(x) for x in o))} if o else None)(
                    [r["join_offset_min"] for r in rs if r["join"] == "ok"]),
                "stored_actual_matches": {k: sum(r["stored_actual_matches"] == k for r in rs) for k in
                                          ("both_rules_same_row", "both_rules_same_price", "at_target_row", "row_about_3h_after_target", "neither", "no_stored_actual")},
                "stored_actual_neither": [{"id": r["id"], "origin": iso(r["origin_ts"]), "stored_actual_ret": r6(r["stored_actual_ret"]),
                                           "recomputed": r6(r.get("actual_ret")), "experiment_rule": r6(r.get("x_actual_ret"))} for r in rs if r["stored_actual_matches"] == "neither"],
                "target_not_origin_plus_horizon": sum(abs(r["target_offset_h"]) > 0.01 for r in rs),
                "no_vol": sum(r["vol"] is None for r in rs),
                "issue_lag_h": {"median": r6(st.median(r["issue_lag_h"] for r in rs)), "max": r6(max(r["issue_lag_h"] for r in rs))},
            }

    primary = [r for r in rows if r["join"] == "ok" and r["population"] == "live"]
    incl_stale = [r for r in rows if r["join"] == "ok" and r["population"] in ("live", "stale")]
    exp_join = with_experiment_join([r for r in rows if r["population"] == "live"])
    bands = freeze_bands(primary, cfg)
    cal_end = cal_end_ts(cfg)

    per_model = {}
    for m in MODELS:
        for h in (12, 24):
            rs = [r for r in primary if r["model"] == m and r["horizon"] == h]
            lane = lane_metrics(rs, bands, cal_end, h)
            lane["by_trend"] = {t: value_metrics([r for r in rs if r["trend"] == t]) for t in ("down", "range", "up")} | {"no_trend_data": value_metrics([r for r in rs if r["trend"] is None])}
            lane["patterns"] = patterns(rs)
            lane["interval_by_trend"] = interval_by_trend(rs) if m == "chronos" else None
            lane["sensitivity"] = {
                "incl_stale": value_metrics([r for r in incl_stale if r["model"] == m and r["horizon"] == h]),
                "incl_stale_baseline_no_change": value_metrics([dict(r, pred_ret=0.0) for r in incl_stale if r["model"] == m and r["horizon"] == h]),
                "stale_only": value_metrics([r for r in incl_stale if r["model"] == m and r["horizon"] == h and r["population"] == "stale"]),
                "experiment_join_rule": value_metrics([r for r in exp_join if r["model"] == m and r["horizon"] == h]),
                "experiment_join_rule_baseline_no_change": value_metrics([dict(r, pred_ret=0.0) for r in exp_join if r["model"] == m and r["horizon"] == h]),
                "prospective_plan_period_only": value_metrics([r for r in rs if r["plan_period"] == "prospective_plan"]),
            }
            lane["by_configuration_segment"] = {k: segment_metrics([r for r in rs if segment_key(r) == k])
                                                for k in sorted({segment_key(r) for r in rs})}
            lane["sensitivity_patterns_incl_stale"] = patterns([r for r in incl_stale if r["model"] == m and r["horizon"] == h])
            per_model[f"{m}_{h}h"] = lane

    def split(rs):
        return [r for r in rs if r["model"] == "timesfm"], [r for r in rs if r["model"] == "chronos"]

    matched = {}
    for h in (12, 24):
        matched[f"{h}h"] = {"primary": matched_block(*split(primary), h, cfg, with_patterns=True),
                            "incl_stale": matched_block(*split(incl_stale), h, cfg),
                            "experiment_join_rule": matched_block(*split(exp_join), h, cfg),
                            "timesfm_label_original_only": matched_block([r for r in primary if r["model"] == "timesfm" and r["production_variant_label"] == "original"],
                                                                         [r for r in primary if r["model"] == "chronos"], h, cfg),
                            "chronos_pinned_revision_only": matched_block([r for r in primary if r["model"] == "timesfm"],
                                                                          [r for r in primary if r["model"] == "chronos" and r["chronos_revision"] == "pinned"], h, cfg)}

    return {"version": SCORECARD_VERSION, "config_version": cfg["config_version"], "evidence_label": cfg["evidence_label"],
            "extract_sha256": hashes,
            "price_series": {"rows_after_dedup": len(prices), "first": iso(prices[0][0]), "last": iso(prices[-1][0]), "evaluation_cutoff": iso(cutoff)},
            "meta": meta, "coverage": coverage, "bands": bands, "per_model": per_model, "matched": matched,
            "timing": {"status": "not measurable", "reason": cfg["timing"],
                       "required_to_measure": [
                           "forecast path: for every origin, the full per-step forecast (one value per price-series step up to the horizon) with the timestamp of each step, written at issue time and immutable",
                           "per-step quantiles q10 / q50 / q90 (Chronos-2 returns them; TimesFM 2.5 has a quantile head)",
                           "actual path: the btc_data rows (or exchange bars) for the same steps, joined with the same +/- 5 min rule",
                           "a pre-registered event definition, frozen before scoring: e.g. first crossing of +/- k x horizon_vol from the origin price, or the time of the local high / low over the horizon",
                           "a pre-registered timing tolerance (e.g. +/- one 3 h step) and a no-event class, so a missed or false event is scored too"]},
            "not_evaluable": {"assets": ["LINK", "ETH", "SOL", "HYPE"], "horizons_h": [1, 4],
                              "reason": "no TimesFM 2.5 or Chronos-2 forecast was ever stored for them in CryptoPulse V2"}}, rows


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--extract", default=os.path.join(HERE, "extract"))
    ap.add_argument("--out", default=os.path.join(HERE, "out"))
    a = ap.parse_args()
    res, rows = build(a.extract)
    os.makedirs(a.out, exist_ok=True)
    json.dump(res, open(os.path.join(a.out, "results.json"), "w"), indent=1, sort_keys=True)
    json.dump(res["bands"], open(os.path.join(a.out, "bands.json"), "w"), indent=1, sort_keys=True)
    with open(os.path.join(a.out, "lineage.jsonl"), "w") as f:
        for r in sorted(rows, key=lambda r: (r["model"], r["horizon"], r["origin_ts"], r["issued_ts"])):
            f.write(json.dumps({"id": r["id"], "model": r["model"], "horizon": r["horizon"], "origin": iso(r["origin_ts"]),
                                "model_version": r["model_version"], **r["lineage"]}, sort_keys=True) + "\n")
    keys = ["model", "id", "horizon", "origin_ts", "issued_ts", "target_ts", "population", "join", "join_offset_min", "p0", "pred_price", "pred_ret",
            "q10", "q90", "actual_price", "actual_ret", "stored_actual_ret", "stored_actual_matches", "x_actual_ret", "xjoin_lag_min",
            "vol", "trend", "trend7d", "prior24h", "issue_lag_h", "production_variant_label", "chronos_revision", "config_key"]
    with open(os.path.join(a.out, "rows.csv"), "w", newline="") as f:
        w = csv.DictWriter(f, fieldnames=keys, extrasaction="ignore")
        w.writeheader()
        for r in sorted(rows, key=lambda r: (r["model"], r["horizon"], r["origin_ts"], r["issued_ts"])):
            w.writerow(r)
    prim = [r for r in rows if r["join"] == "ok" and r["population"] == "live" and r["prior24h"] is not None]
    panels = [(f"{m} {h}h", [(r["prior24h"], r["pred_ret"] - r["actual_ret"]) for r in prim if r["model"] == m and r["horizon"] == h],
               [(r["prior24h"], -r["actual_ret"]) for r in prim if r["model"] == m and r["horizon"] == h]) for m in MODELS for h in (12, 24)]
    svg_scatter(panels, os.path.join(a.out, "signed_error_vs_prior24h.svg"), "prior 24 h return %", "signed error pp")
    groups = []
    for m in MODELS:
        for h in (12, 24):
            bt = res["per_model"][f"{m}_{h}h"]["patterns"]["by_trend_7d"]
            for t in ("down", "range"):
                groups.append((f"{m} {h}h {t}", bt[t]["model_ape_median"], bt[t]["no_change_ape_median"]))
    svg_bars(groups, os.path.join(a.out, "ape_by_trend.svg"), "Median APE by 7-day trend (live forecasts)")
    print(json.dumps({k: {"pop": v["population"], "join": v["join"], "scored": v["scored_primary"]} for k, v in res["coverage"].items()}, indent=1))


if __name__ == "__main__":
    main()
