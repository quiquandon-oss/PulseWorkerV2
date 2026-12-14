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
SCORECARD_VERSION = "qui44-scorecard-1"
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


def enrich(rows, prices, cfg, cutoff_ts):
    tol = cfg["join_tolerance_minutes"] * 60_000
    first_issue = {}
    for r in sorted(rows, key=lambda r: r["issued_ts"]):
        first_issue.setdefault((r["model"], r["horizon"], r["origin_ts"]), r["id"])
    for r in rows:
        r["issue_lag_h"] = (r["issued_ts"] - r["origin_ts"]) / H
        r["target_offset_h"] = (r["target_ts"] - r["origin_ts"]) / H - r["horizon"]
        # Out-of-sample by information: the context ends at origin_ts by construction (both experiments).
        # retrospective = written at or after its own target time (a backfill): excluded from scoring.
        # stale = written more than 2 h after origin: still out-of-sample, but late for a live user (reported separately).
        r["population"] = ("duplicate_origin" if first_issue[(r["model"], r["horizon"], r["origin_ts"])] != r["id"]
                           else "retrospective" if r["issued_ts"] >= r["target_ts"] else "out_of_sample")
        r["stale"] = r["issue_lag_h"] > cfg["stale_issue_lag_hours"]
        r["plan_period"] = "prospective_plan" if r["origin_ts"] >= parse_utc(cfg["prospective_plan_start_utc"]) else "pre_plan"
        r["vol"] = horizon_vol(prices, r["origin_ts"], r["horizon"], cfg)
        r["trend7d"] = trend_ret(prices, r["origin_ts"], cfg)
        r["prior24h"] = prior_ret(prices, r["origin_ts"], 24)
        j = first_at_or_after(prices, r["target_ts"])
        if r["target_ts"] > cutoff_ts:
            r["join"] = "not_due"
        elif j >= len(prices):
            r["join"] = "no_price_after_target"
        elif prices[j][0] - r["target_ts"] > tol:
            r["join"] = "join_late"
            r["join_lag_min"] = (prices[j][0] - r["target_ts"]) / 60_000
        else:
            r["join"] = "ok"
            r["join_lag_min"] = (prices[j][0] - r["target_ts"]) / 60_000
            r["actual_price"] = prices[j][1]
            r["actual_ret"] = (prices[j][1] / r["p0"] - 1) * 100
            if r["stored_actual_ret"] is not None:
                r["stored_vs_recomputed_pp"] = r["actual_ret"] - r["stored_actual_ret"]
        r["trend"] = None if r["trend7d"] is None else ("down" if r["trend7d"] < -cfg["regime"]["trend_threshold_pct"]
                                                         else "up" if r["trend7d"] > cfg["regime"]["trend_threshold_pct"] else "range")
    return rows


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
    """pairs: (day, diff). Percentile CI of the mean diff, resampling UTC days."""
    by = {}
    for d, x in pairs:
        by.setdefault(d, []).append(x)
    days = list(by.values())
    if len(days) < 2:
        return {"clusters": len(days), "unavailable": "fewer than 2 days"}
    rnd = random.Random(seed)
    means = []
    for _ in range(B):
        s = n = 0
        for _ in days:
            c = days[rnd.randrange(len(days))]
            s += sum(c)
            n += len(c)
        means.append(s / n)
    means.sort()
    return {"clusters": len(days), "ci95": [r6(means[int(0.025 * (B - 1))]), r6(means[math.ceil(0.975 * (B - 1))])]}


def sign_test(diffs):
    pos = sum(d > 0 for d in diffs)
    neg = sum(d < 0 for d in diffs)
    n = pos + neg
    if not n:
        return {"pos": 0, "neg": 0, "p_two_sided": None}
    k = min(pos, neg)
    p = min(1.0, 2 * sum(math.comb(n, i) for i in range(k + 1)) / 2 ** n)
    return {"pos": pos, "neg": neg, "ties": len(diffs) - n, "p_two_sided": r6(p)}


def paired(a_rows, b_rows, cfg, key_a="pred_ret", key_b="pred_ret", label=("a", "b")):
    """Paired absolute-error comparison on identical (horizon, origin). diff = |err_a| - |err_b| (negative = a better)."""
    bmap = {(r["horizon"], r["origin_ts"]): r for r in b_rows}
    pairs = []
    for r in a_rows:
        o = bmap.get((r["horizon"], r["origin_ts"]))
        if o is None:
            continue
        ea = abs(r["p0"] * (1 + r[key_a] / 100) - r["actual_price"]) / r["actual_price"] * 100
        eb = abs(o["p0"] * (1 + o[key_b] / 100) - o["actual_price"]) / o["actual_price"] * 100
        da = (r[key_a] > 0) == (r["actual_ret"] > 0)
        db = (o[key_b] > 0) == (o["actual_ret"] > 0)
        pairs.append((iso(r["origin_ts"])[:10], ea - eb, da, db))
    if not pairs:
        return {"n": 0}
    diffs = [p[1] for p in pairs]
    bs = cfg["bootstrap"]
    return {"n": len(pairs), "label": f"diff = APE({label[0]}) - APE({label[1]}), percentage points; negative = {label[0]} better",
            "mean_diff_pp": r6(st.mean(diffs)), "median_diff_pp": r6(st.median(diffs)),
            "day_block_bootstrap": day_bootstrap([(p[0], p[1]) for p in pairs], bs["B"], bs["seed"]),
            "sign_test": sign_test(diffs),
            "direction": {f"{label[0]}_hits": sum(p[2] for p in pairs), f"{label[1]}_hits": sum(p[3] for p in pairs),
                          "discordant_a_only": sum(p[2] and not p[3] for p in pairs), "discordant_b_only": sum(p[3] and not p[2] for p in pairs)}}


# ---------------------------------------------------------------- quality bands (frozen on the calibration window)

def freeze_bands(rows, cfg):
    """Cut-offs from the no-change baseline z in the calibration window ONLY. Holdout rows are never read."""
    cal_end = parse_utc(cfg["quality_bands"]["calibration_window"].split("before ")[1].split(" ")[0])
    z = [abs(r["actual_ret"]) / r["vol"] for r in rows if r["origin_ts"] < cal_end and r["vol"]]
    if len(z) < 20:
        raise ValueError("calibration window too small to freeze bands")
    return {"version": cfg["quality_bands"]["version"], "calibration_end_utc": iso(cal_end), "n_calibration": len(z),
            "excellent_max_z": r6(pct(z, 0.25)), "good_max_z": r6(pct(z, 0.5)), "middle_max_z": r6(pct(z, 0.75)),
            "source": "no-change baseline z, pooled horizons, unique origins", "sha_input": hashlib.sha256(json.dumps(sorted(z)).encode()).hexdigest()}


def classify(z, bands):
    if z is None:
        return "unclassified_no_vol"
    if z <= bands["excellent_max_z"]:
        return "Excellent"
    if z <= bands["good_max_z"]:
        return "Good"
    if z <= bands["middle_max_z"]:
        return "Middle"
    return "Poor"


def class_dist(rows, bands, key="pred_ret"):
    out = {"Excellent": 0, "Good": 0, "Middle": 0, "Poor": 0, "unclassified_no_vol": 0}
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
    rs = [r for r in rows if r["prior24h"] is not None]
    sig = [r["pred_ret"] - r["actual_ret"] for r in rs]
    big = [r for r in rs if abs(r["prior24h"]) >= 5]
    weeks = {}
    for r in rows:
        w = datetime.fromtimestamp(r["origin_ts"] / 1000, timezone.utc).strftime("%G-W%V")
        weeks.setdefault(w, []).append(abs(r["pred_ret"] - r["actual_ret"]))
    return {
        "lag_after_moves": {"corr_signed_error_vs_prior24h_return": corr([r["prior24h"] for r in rs], sig), "n": len(rs),
                            "after_abs_move_ge_5pct": {"n": len(big), "median_abs_error_pp": r6(st.median([abs(r["pred_ret"] - r["actual_ret"]) for r in big])) if big else None},
                            "reading": "signed error = predicted - actual return. Negative corr = after a move the price kept going further than forecast (forecasts under-react / lag); positive = forecasts over-extrapolate the prior move"},
        "amplitude_ratio": r6(st.median(abs(r["pred_ret"]) for r in rows) / st.median(abs(r["actual_ret"]) for r in rows)) if rows else None,
        "amplitude_reading": "median |predicted return| / median |actual return|; far below 1 = near no-change forecasts",
        "corr_pred_vs_actual_return": corr([r["pred_ret"] for r in rows], [r["actual_ret"] for r in rows]),
        "weekly_median_abs_error_pp": {w: {"n": len(v), "median": r6(st.median(v))} for w, v in sorted(weeks.items())},
    }


# ---------------------------------------------------------------- driver

def build(extract=os.path.join(HERE, "extract"), cfg_path=os.path.join(HERE, "config.json")):
    cfg = json.load(open(cfg_path))
    prices = load_prices(os.path.join(extract, "btc_data.csv"))
    cutoff = prices[-1][0]
    rows, meta = load_forecasts(extract)
    enrich(rows, prices, cfg, cutoff)
    hashes = {f: sha256(os.path.join(extract, f)) for f in sorted(os.listdir(extract))}

    # coverage: every stored record appears in exactly one join class and one population
    coverage = {}
    for m in MODELS:
        for h in (12, 24):
            rs = [r for r in rows if r["model"] == m and r["horizon"] == h]
            coverage[f"{m}_{h}h"] = {
                "records": len(rs), "first_origin": iso(min(r["origin_ts"] for r in rs)), "last_origin": iso(max(r["origin_ts"] for r in rs)),
                "join": {k: sum(r["join"] == k for r in rs) for k in ("ok", "join_late", "not_due", "no_price_after_target")},
                "population": {k: sum(r["population"] == k for r in rs) for k in ("out_of_sample", "retrospective", "duplicate_origin")},
                "stale_issue_gt_2h": sum(r["stale"] for r in rs),
                "plan_period": {k: sum(r["plan_period"] == k for r in rs) for k in ("pre_plan", "prospective_plan")},
                "stored_vs_recomputed_mismatch_gt_0_005pp": [{"origin": iso(r["origin_ts"]), "target": iso(r["target_ts"]), "diff_pp": r6(r["stored_vs_recomputed_pp"])}
                                                             for r in rs if abs(r.get("stored_vs_recomputed_pp", 0)) > 0.005],
                "stored_status": {k: sum(r["stored_status"] == k for r in rs) for k in sorted({r["stored_status"] for r in rs})},
                "target_not_origin_plus_horizon": sum(abs(r["target_offset_h"]) > 0.01 for r in rs),
                "no_vol": sum(r["vol"] is None for r in rs),
                "stored_vs_recomputed_actual_max_abs_pp": r6(max((abs(r["stored_vs_recomputed_pp"]) for r in rs if "stored_vs_recomputed_pp" in r), default=None)),
                "issue_lag_h": {"median": r6(st.median(r["issue_lag_h"] for r in rs)), "max": r6(max(r["issue_lag_h"] for r in rs))},
            }

    scored = [r for r in rows if r["join"] == "ok" and r["population"] == "out_of_sample"]
    bands = freeze_bands([r for r in scored if r["model"] == "timesfm"], cfg)   # unique origins: one row per origin/horizon
    cal_end = parse_utc(bands["calibration_end_utc"])

    per_model = {}
    for m in MODELS:
        for h in (12, 24):
            rs = [r for r in scored if r["model"] == m and r["horizon"] == h]
            per_model[f"{m}_{h}h"] = {
                "value": value_metrics(rs), "interval": interval_metrics(rs),
                "baseline_no_change": value_metrics([dict(r, pred_ret=0.0) for r in rs]),
                "always_up_direction": {"hits": sum(r["actual_ret"] > 0 for r in rs), "n": len(rs)},
                "sensitivity": {"fresh_issue_only": value_metrics([r for r in rs if not r["stale"]]),
                                "prospective_plan_period_only": value_metrics([r for r in rs if r["plan_period"] == "prospective_plan"]),
                                "excluding_stored_actual_mismatch": value_metrics([r for r in rs if abs(r.get("stored_vs_recomputed_pp", 0)) <= 0.005])},
                "by_trend": {t: value_metrics([r for r in rs if r["trend"] == t]) for t in ("down", "range", "up")} | {"no_trend_data": value_metrics([r for r in rs if r["trend"] is None])},
                "bands_holdout": class_dist([r for r in rs if r["origin_ts"] >= cal_end], bands),
                "bands_calibration": class_dist([r for r in rs if r["origin_ts"] < cal_end], bands),
                "baseline_bands_holdout": class_dist([dict(r, pred_ret=0.0) for r in rs if r["origin_ts"] >= cal_end], bands),
                "patterns": patterns(rs) if rs else None,
            }

    matched = {}
    for h in (12, 24):
        tf = [r for r in scored if r["model"] == "timesfm" and r["horizon"] == h]
        ch = [r for r in scored if r["model"] == "chronos" and r["horizon"] == h]
        chk = {r["origin_ts"] for r in ch}
        tfm = [r for r in tf if r["origin_ts"] in chk]
        chm = [r for r in ch if r["origin_ts"] in {r["origin_ts"] for r in tfm}]
        matched[f"{h}h"] = {
            "cohort": {"timesfm_scored": len(tf), "chronos_scored": len(ch), "matched": len(tfm),
                       "timesfm_only": len(tf) - len(tfm), "chronos_only": len(ch) - len(chm),
                       "window": [iso(min((r["origin_ts"] for r in tfm), default=None)), iso(max((r["origin_ts"] for r in tfm), default=None))]},
            "timesfm": value_metrics(tfm), "chronos": value_metrics(chm), "no_change": value_metrics([dict(r, pred_ret=0.0) for r in tfm]),
            "chronos_interval": interval_metrics(chm),
            "timesfm_vs_chronos": paired(tfm, chm, cfg, label=("timesfm", "chronos")),
            "timesfm_vs_no_change": paired(tfm, [dict(r, pred_ret=0.0) for r in tfm], cfg, label=("timesfm", "no_change")),
            "chronos_vs_no_change": paired(chm, [dict(r, pred_ret=0.0) for r in chm], cfg, label=("chronos", "no_change")),
        }

    return {"version": SCORECARD_VERSION, "config_version": cfg["config_version"], "extract_sha256": hashes, "provenance_project": "CryptoPulse V2",
            "price_series": {"rows_after_dedup": len(prices), "first": iso(prices[0][0]), "last": iso(prices[-1][0]), "evaluation_cutoff": iso(cutoff)},
            "meta": meta, "coverage": coverage, "bands": bands, "per_model": per_model, "matched": matched,
            "timing": {"status": "not measurable", "reason": cfg["timing"],
                       "minimum_instrumentation": ["store the full per-step forecast path (every step to the horizon) with its timestamps",
                                                   "store per-step quantiles (q10/q50/q90) for Chronos-2 and TimesFM's quantile head",
                                                   "pre-register an event definition (e.g. first crossing of +/-k x horizon_vol, or local high/low over the horizon) and a match tolerance before scoring"]},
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
    keys = ["model", "id", "horizon", "origin_ts", "issued_ts", "target_ts", "population", "join", "join_lag_min", "p0", "pred_price", "pred_ret",
            "q10", "q90", "actual_price", "actual_ret", "vol", "trend", "trend7d", "prior24h", "issue_lag_h"]
    with open(os.path.join(a.out, "rows.csv"), "w", newline="") as f:
        w = csv.DictWriter(f, fieldnames=keys, extrasaction="ignore")
        w.writeheader()
        for r in sorted(rows, key=lambda r: (r["model"], r["horizon"], r["origin_ts"])):
            w.writerow(r)
    print(json.dumps({"coverage": res["coverage"], "bands": res["bands"]}, indent=1))


if __name__ == "__main__":
    main()
