"""QUI-11 evaluator — implements the frozen pre-registration (v1.5) exactly.

Read-only and deterministic: the only input is a snapshot dict (see qui11_run.py); the only external call is the
local Node process for S5 (the unchanged SV2F-1 k-NN). No network, no database, no clock, no secrets.

Section references (§n, An) are to research/qui11_eval/PREREGISTRATION.md.
"""
from __future__ import annotations

import json
import math
import subprocess
from pathlib import Path

import numpy as np

import qui11_protocol as P

HERE = Path(__file__).resolve().parent


# ---------------------------------------------------------------------------------------------------------------------
# Origins (§3, A20)
# ---------------------------------------------------------------------------------------------------------------------
def scheduled_origins(t0_ms: int = P.T0_MS) -> list[int]:
    """Origins from T0 to the last origin before T0 + 30 days: 00:00 and 12:00 UTC, at most 60."""
    end = t0_ms + P.TEST_DAYS * P.DAY_MS
    out, t = [], t0_ms
    while t < end:
        out.append(t)
        t += P.WINDOW_MS
    return out


# ---------------------------------------------------------------------------------------------------------------------
# Prices (A17): dedupe; entry / exit rows
# ---------------------------------------------------------------------------------------------------------------------
def dedupe_prices(rows: list[dict]) -> tuple[list[dict], set[int]]:
    """Same ts + same price = one row. Same ts + different prices -> that ts is conflicting."""
    by_ts: dict[int, set[float]] = {}
    for r in rows:
        if r.get("ts") is None or r.get("btc_price") is None:
            continue
        by_ts.setdefault(int(r["ts"]), set()).add(float(r["btc_price"]))
    conflicts = {ts for ts, ps in by_ts.items() if len(ps) > 1}
    clean = [{"ts": ts, "btc_price": next(iter(ps))} for ts, ps in sorted(by_ts.items()) if ts not in conflicts]
    return clean, conflicts


def first_row_in(prices: list[dict], conflicts: set[int], lo: int, hi: int):
    """First row with ts in [lo, hi]. Returns (row, reason). A conflicting ts that would be first -> conflict."""
    candidates = sorted([ts for ts in conflicts if lo <= ts <= hi] + [p["ts"] for p in prices if lo <= p["ts"] <= hi])
    if not candidates:
        return None, "missing"
    first = candidates[0]
    if first in conflicts:
        return None, "conflicting_prices"
    return next(p for p in prices if p["ts"] == first), None


# ---------------------------------------------------------------------------------------------------------------------
# Sentiment input (A7)
# ---------------------------------------------------------------------------------------------------------------------
def eligible_readings(readings: list[dict]) -> list[dict]:
    return sorted(
        [r for r in readings if r.get("asset", P.ASSET) == P.ASSET and r.get("calc_version") == P.CALC_VERSION
         and r.get("status") in P.INPUT_STATUSES],
        key=lambda r: (r["decision_ts"], r["created_ts"]))


def select_input(readings: list[dict], t: int):
    """Latest BTC sv2-1.1.0 row with created_ts <= t and decision_ts <= t, status OK/DEGRADED, decision_ts >= t - 3 h.
    Returns (row or None, duplicate_flag)."""
    avail = [r for r in eligible_readings(readings) if r["created_ts"] <= t and r["decision_ts"] <= t]
    if not avail:
        return None, False
    latest = max(r["decision_ts"] for r in avail)
    if latest < t - P.INPUT_MAX_AGE_MS:
        return None, False
    same = [r for r in avail if r["decision_ts"] == latest]
    return same[-1], len(same) > 1


def analogue_p(row) -> float | None:
    """S4 input: the 24 h analogue p_up stored in predictive_json (descriptive only)."""
    if row is None:
        return None
    try:
        pj = json.loads(row.get("predictive_json") or "{}")
    except (TypeError, ValueError):
        return None
    if not isinstance(pj, dict) or pj.get("status") != "ok" or pj.get("horizon_h") != 24:
        return None
    p = pj.get("p_up")
    return float(p) if isinstance(p, (int, float)) and math.isfinite(p) else None


# ---------------------------------------------------------------------------------------------------------------------
# Candidate positions (§7)
# ---------------------------------------------------------------------------------------------------------------------
def pos_s1(s):
    if s is None:
        return 0
    return 1 if s > P.FOLLOW_UP else (-1 if s < P.FOLLOW_DOWN else 0)


def pos_s2(s):
    return -pos_s1(s)


def pos_s3(s):
    return 1 if (s is not None and s < P.FOLLOW_DOWN) else 0


def pos_s4(a):
    if a is None:
        return 0
    return 1 if a >= P.S4_UP else (-1 if a <= P.S4_DOWN else 0)


def pos_s5(p_up, status):
    if status != "ok" or p_up is None:
        return 0
    return 1 if p_up > 0.5 else (-1 if p_up < 0.5 else 0)


def run_s5(readings: list[dict], prices: list[dict], origins: list[int]) -> dict[int, dict]:
    """S5 via the unchanged SV2F-1 module (Node). Readings: BTC, sv2-1.1.0, status != FAILED (as SV2F-1 reads them)."""
    rs = [r for r in readings if r.get("asset", P.ASSET) == P.ASSET and r.get("calc_version") == P.CALC_VERSION
          and r.get("status") != "FAILED"]
    payload = json.dumps({"readings": rs, "prices": prices, "origins": origins})
    proc = subprocess.run(["node", str(HERE / "s5_knn.mjs")], input=payload, capture_output=True, text=True, check=True)
    out = json.loads(proc.stdout)
    if out.get("model_version") != "sv2-knn-0.1" or out.get("horizon_hours") != P.S5_HORIZON_H:
        raise RuntimeError("S5 helper returned an unexpected model version or horizon")
    return {r["origin"]: r for r in out["results"]}


# ---------------------------------------------------------------------------------------------------------------------
# Windows (§3, §8, A12, A23)
# ---------------------------------------------------------------------------------------------------------------------
def build_windows(snapshot: dict, t0_ms: int = P.T0_MS, s5_fn=run_s5) -> dict:
    readings = snapshot.get("sentiment_v2_results", [])
    prices, conflicts = dedupe_prices(snapshot.get("btc_data", []))
    snap_ts = int(snapshot["snapshot_ts"])
    scheduled = scheduled_origins(t0_ms)

    # A12: a calc_version change after T0 ends the test on that date.
    changes = sorted(r["decision_ts"] for r in readings
                     if r.get("asset", P.ASSET) == P.ASSET and r.get("calc_version") != P.CALC_VERSION
                     and r["decision_ts"] >= t0_ms)
    a12_end = changes[0] if changes else None
    if a12_end is not None:
        scheduled = [t for t in scheduled if t < a12_end]

    s5 = s5_fn(readings, prices, scheduled) if scheduled else {}
    windows = []
    for t in scheduled:
        w = {"origin": t, "session": "00" if (t // P.HOUR_MS) % 24 == 0 else "12", "reasons": []}
        if t + P.WINDOW_MS + P.ROW_SLACK_MS > snap_ts:
            w["status"] = "pending"
            windows.append(w)
            continue
        entry, er = first_row_in(prices, conflicts, t, t + P.ROW_SLACK_MS)
        exit_, xr = first_row_in(prices, conflicts, t + P.WINDOW_MS, t + P.WINDOW_MS + P.ROW_SLACK_MS)
        row, dup = select_input(readings, t)
        if er:
            w["reasons"].append(f"entry_{er}")
        if xr:
            w["reasons"].append(f"exit_{xr}")
        if dup:
            w["reasons"].append("duplicate_input_decision_ts")
        w["status"] = "compromised" if w["reasons"] else "ok"
        if w["status"] == "ok":
            w["entry_ts"], w["entry_price"] = entry["ts"], entry["btc_price"]
            w["exit_ts"], w["exit_price"] = exit_["ts"], exit_["btc_price"]
            w["r"] = exit_["btc_price"] / entry["btc_price"] - 1.0
            w["entry_offset_ms"] = entry["ts"] - t
            w["exit_offset_ms"] = exit_["ts"] - (t + P.WINDOW_MS)
            w["holding_ms"] = exit_["ts"] - entry["ts"]
            d24, _ = first_row_in(prices, conflicts, t + P.DESCRIPTIVE_MS, t + P.DESCRIPTIVE_MS + P.ROW_SLACK_MS)
            w["r24"] = (d24["btc_price"] / entry["btc_price"] - 1.0) if (d24 and d24["ts"] <= snap_ts) else None
        s = float(row["sentiment_score"]) if (row is not None and row.get("sentiment_score") is not None) else None
        k = s5.get(t, {"status": "no_input", "p_up": None, "n_train": 0})
        knn_ok = row is not None and k.get("status") == "ok" and k.get("decision_ts") == row["decision_ts"]
        w["input"] = None if row is None else {
            "decision_ts": row["decision_ts"], "created_ts": row["created_ts"], "status": row["status"],
            "score": s, "market_regime": row.get("market_regime")}
        a = analogue_p(row)
        w["a"] = a
        w["s5"] = {"status": k.get("status") if row is not None else "no_input",
                   "p_up": k.get("p_up") if knn_ok else None, "n_train": k.get("n_train", 0)}
        w["positions"] = {
            "S1": pos_s1(s), "S2": pos_s2(s), "S3": pos_s3(s), "S4": pos_s4(a),
            "S5": pos_s5(k.get("p_up"), k.get("status")) if knn_ok else 0,
        }
        w["has_input"] = {"S1": s is not None, "S2": s is not None, "S3": s is not None,
                          "S4": a is not None, "S5": bool(knn_ok)}
        windows.append(w)

    # B4 (§6, A26): sign of entry_i / entry_(i-1) - 1, the previous scheduled origin's entry row (12 h earlier).
    entry_by_origin = {}
    for t in scheduled:
        e, er = first_row_in(prices, conflicts, t, t + P.ROW_SLACK_MS)
        entry_by_origin[t] = None if er else e
    for w in windows:
        if w["status"] != "ok":
            continue
        prev = entry_by_origin.get(w["origin"] - P.WINDOW_MS)
        cur = entry_by_origin.get(w["origin"])
        if prev is None or cur is None or w["origin"] == scheduled[0]:
            b4 = 0
        else:
            ratio = cur["btc_price"] / prev["btc_price"]
            b4 = 0 if ratio == 1 else (1 if ratio > 1 else -1)
        w["positions"].update({"B1": 0, "B2": 1, "B3": -1, "B4": b4})

    return {"scheduled": scheduled, "windows": windows, "a12_end": a12_end,
            "price_conflict_ts": sorted(conflicts)}


# ---------------------------------------------------------------------------------------------------------------------
# P&L and costs (§4, §5, A18, A24)
# ---------------------------------------------------------------------------------------------------------------------
def pnl_series(positions: list[int], returns: list[float], case: str) -> tuple[np.ndarray, np.ndarray, int]:
    """Net P&L % per window, gross P&L % per window, legs. Start position 0 (§5)."""
    c = P.COSTS[case]
    prev, legs_total = 0, 0
    net, gross = [], []
    for p, r in zip(positions, returns):
        legs = abs(p - prev)                       # 0->±1 = 1, ±1->0 = 1, reversal = 2
        legs_total += legs
        g = p * r * 100.0
        cost = c["per_leg"] * legs + (c["per_position_window"] if p != 0 else 0.0) + (c["short"] if p == -1 else 0.0)
        gross.append(g)
        net.append(g - cost)
        prev = p
    return np.array(net), np.array(gross), legs_total


# ---------------------------------------------------------------------------------------------------------------------
# Inference (§9, A25)
# ---------------------------------------------------------------------------------------------------------------------
def block_bootstrap_p(d: np.ndarray, L: int = P.BLOCK_L, B: int = P.BOOTSTRAP_B, seed: int = P.SEED) -> dict:
    """Null-centred circular block bootstrap, upper tail, +1 correction. A fresh default_rng(seed) per call, so every
    pair is reproducible independently of evaluation order."""
    n = len(d)
    m = float(d.mean())
    e = d - m
    rng = np.random.default_rng(seed)
    nb = math.ceil(n / L)
    starts = rng.integers(0, n, size=(B, nb))                  # start index drawn first for each block
    idx = (starts[:, :, None] + np.arange(L)[None, None, :]) % n
    idx = idx.reshape(B, nb * L)[:, :n]
    mstar = e[idx].mean(axis=1)
    p = (1 + int(np.sum(mstar >= m))) / (B + 1)
    return {"m": m, "p": p, "lower": m - float(np.quantile(mstar, 0.95))}


def holm(pvals: dict[str, float], alpha: float = P.ALPHA) -> dict[str, bool]:
    order = sorted(pvals, key=lambda c: (pvals[c], c))
    F = len(order)
    out = {c: False for c in order}
    for j, c in enumerate(order, start=1):
        if pvals[c] <= alpha / (F - j + 1):
            out[c] = True
        else:
            break
    return out


# ---------------------------------------------------------------------------------------------------------------------
# Descriptive helpers (§10)
# ---------------------------------------------------------------------------------------------------------------------
def _risk(net: np.ndarray) -> dict:
    if len(net) == 0:
        return {"max_drawdown": None, "downside_dev": None, "worst": None}
    cum = np.cumsum(net)
    peak = np.maximum.accumulate(np.concatenate([[0.0], cum]))[1:]
    neg = np.minimum(net, 0.0)
    return {"max_drawdown": float(np.max(peak - cum)), "downside_dev": float(np.sqrt(np.mean(neg ** 2))),
            "worst": float(np.min(net)), "note": "unstable at n ≈ 60"}


def _hits(pos: list[int], ret: list[float]) -> dict:
    hit = sum(1 for p, r in zip(pos, ret) if p != 0 and r != 0 and (p > 0) == (r > 0))
    miss = sum(1 for p, r in zip(pos, ret) if p != 0 and r != 0 and (p > 0) != (r > 0))
    wins = [abs(r) for p, r in zip(pos, ret) if p != 0 and r != 0 and (p > 0) == (r > 0)]
    losses = [abs(r) for p, r in zip(pos, ret) if p != 0 and r != 0 and (p > 0) != (r > 0)]
    payoff = (float(np.mean(wins)) / float(np.mean(losses))) if wins and losses else None
    return {"hits": hit, "misses": miss, "hit_rate": (hit / (hit + miss)) if hit + miss else None, "payoff_ratio": payoff}


def _prob_metrics(ps: list, ups: list) -> dict:
    pairs = [(p, u) for p, u in zip(ps, ups) if p is not None]
    if not pairs:
        return {"n": 0, "brier": None, "log_loss": None}
    p = np.clip(np.array([x for x, _ in pairs], dtype=float), 1e-6, 1 - 1e-6)
    u = np.array([y for _, y in pairs], dtype=float)
    return {"n": len(pairs), "brier": float(np.mean((p - u) ** 2)),
            "log_loss": float(-np.mean(u * np.log(p) + (1 - u) * np.log(1 - p)))}


def b5_values(M: list[dict]) -> list[float]:
    """B5 (§6, A26): (U+1)/(N+2) over earlier windows in M whose exit row is at or before the current origin."""
    out = []
    for w in M:
        prior = [x for x in M if x["exit_ts"] <= w["origin"]]
        U = sum(1 for x in prior if x["r"] > 0)
        out.append((U + 1) / (len(prior) + 2))
    return out


# ---------------------------------------------------------------------------------------------------------------------
# Full evaluation
# ---------------------------------------------------------------------------------------------------------------------
def evaluate(snapshot: dict, t0_ms: int = P.T0_MS, s5_fn=run_s5, B: int = P.BOOTSTRAP_B) -> dict:
    built = build_windows(snapshot, t0_ms, s5_fn)
    wins = built["windows"]
    M = [w for w in wins if w["status"] == "ok"]
    compromised = [w for w in wins if w["status"] == "compromised"]
    pending = [w for w in wins if w["status"] == "pending"]
    n = len(M)
    ret = [w["r"] for w in M]
    counts = {"scheduled": len(built["scheduled"]), "compromised": len(compromised), "pending": len(pending),
              "M": n, "a12_end": built["a12_end"]}

    cands = list(P.FAMILY) + list(P.DESCRIPTIVE)
    pos = {c: [w["positions"][c] for w in M] for c in cands + list(P.BASELINES_K)}
    cov = {c: (sum(1 for w in M if w["has_input"][c]) / n if n else 0.0) for c in cands}
    abst = {c: sum(1 for w in M if not w["has_input"][c]) for c in cands}

    pnl = {case: {c: pnl_series(pos[c], ret, case) for c in pos} for case in P.COSTS}

    inference, pvals = {}, {}
    if n >= 2:
        for c in P.FAMILY:
            res = {}
            for k in P.BASELINES_K:
                d = pnl["primary"][c][0] - pnl["primary"][k][0]
                main = block_bootstrap_p(d, P.BLOCK_L, B)
                sens = {f"L{L}": block_bootstrap_p(d, L, B)["p"] for L in P.SENSITIVITY_L}
                stress_a_m = float(np.mean(pnl["stress_a"][c][0] - pnl["stress_a"][k][0]))
                res[k] = {**main, "p_sensitivity": sens, "m_stress_a": stress_a_m}
            pvals[c] = max(res[k]["p"] for k in P.BASELINES_K)    # intersection-union
            inference[c] = {"vs": res, "p": pvals[c]}
        rejected = holm(pvals)
    else:
        rejected = {c: False for c in P.FAMILY}

    labels = {}
    for c in P.FAMILY:
        npos = sum(1 for p in pos[c] if p != 0)
        inf = inference.get(c, {"vs": {}})
        all_primary = n >= 2 and all(inf["vs"][k]["m"] > 0 for k in P.BASELINES_K)
        all_stress_a = n >= 2 and all(inf["vs"][k]["m_stress_a"] > 0 for k in P.BASELINES_K)
        if n < P.M_MIN:
            label = "Inconclusive"
        elif npos < P.MIN_POSITION_WINDOWS or cov[c] < P.COVERAGE_MIN:
            label = "Insufficient"
        elif rejected.get(c) and all_stress_a and cov[c] >= P.COVERAGE_SUPPORTED:
            label = "Supported"
        else:
            label = "Not supported"
        promising = (label not in ("Inconclusive", "Insufficient") and all_primary and all_stress_a
                     and cov[c] >= P.COVERAGE_SUPPORTED)
        labels[c] = {"label": label, "promising": bool(promising), "holm_reject": bool(rejected.get(c)),
                     "position_windows": npos, "coverage": cov[c], "abstentions": abst[c]}

    ups = [1 if r > 0 else 0 for r in ret]
    b5 = b5_values(M)

    secondary = {}
    for c in cands:
        per_case = {}
        for case in P.COSTS:
            net, gross, legs = pnl[case][c]
            per_case[case] = {"net_sum": float(net.sum()), "net_mean": float(net.mean()) if n else None,
                              "gross_sum": float(gross.sum()), "legs": legs}
        r24 = [w["r24"] for w in M]
        pos24 = [p for p, x in zip(pos[c], r24) if x is not None]
        g24 = [p * x * 100.0 for p, x in zip(pos[c], r24) if x is not None]
        secondary[c] = {
            "time_in_market": (sum(1 for p in pos[c] if p != 0) / n) if n else None,
            "costs": per_case, **_hits(pos[c], ret), **_risk(pnl["primary"][c][0]),
            "gross_24h_mean": float(np.mean(g24)) if g24 else None, "n_24h": len(pos24),
            "sessions": {s: float(sum(pnl["primary"][c][0][i] for i, w in enumerate(M) if w["session"] == s))
                         for s in ("00", "12")},
        }
    tim = {c: secondary[c]["time_in_market"] for c in cands}
    exposure_long = {c: (float(sum((tim[c] or 0) * r * 100.0 for r in ret) - 2 * 0.05 * (tim[c] or 0)) if n else None)
                     for c in cands}
    bands = {}
    for name, (lo, hi) in {"50/50": (50, 50), "40/60": (40, 60)}.items():
        s1 = [0 if w["input"] is None or w["input"]["score"] is None else
              (1 if w["input"]["score"] > hi else (-1 if w["input"]["score"] < lo else 0)) for w in M]
        bands[f"S1_{name}"] = float(pnl_series(s1, ret, "primary")[0].sum()) if n else None
        bands[f"S2_{name}"] = float(pnl_series([-x for x in s1], ret, "primary")[0].sum()) if n else None
    s3_40 = [1 if (w["input"] and w["input"]["score"] is not None and w["input"]["score"] < 40) else 0 for w in M]
    bands["S3_lt40"] = float(pnl_series(s3_40, ret, "primary")[0].sum()) if n else None
    regimes = {}
    for w, r in zip(M, ret):
        reg = (w["input"] or {}).get("market_regime") or "unknown"
        regimes.setdefault(reg, {"n": 0})
        regimes[reg]["n"] += 1

    return {
        "protocol_sha256": P.PREREGISTRATION_SHA256, "pinned_commit": P.PINNED_COMMIT, "t0_ms": t0_ms,
        "counts": counts, "labels": labels, "inference": inference,
        "secondary": secondary, "exposure_matched_long": exposure_long, "sensitivity_bands": bands,
        "regimes": regimes,
        "probability": {"S5_12h": _prob_metrics([w["s5"]["p_up"] for w in M], ups),
                        # S4's analogue is a 24 h forecast: scored against the 24 h outcome (r24), descriptive only.
                        "S4_24h_analogue_vs_24h_outcome": _prob_metrics(
                            [w["a"] for w in M if w.get("r24") is not None],
                            [1 if w["r24"] > 0 else 0 for w in M if w.get("r24") is not None]),
                        "B5_12h": _prob_metrics(b5, ups)},
        "s4_equals_b3_share": (sum(1 for p in pos["S4"] if p == -1) / n) if n else None,
        "degraded_inputs": sum(1 for w in M if w["input"] and w["input"]["status"] == "DEGRADED"),
        "s5_n_train": [w["s5"]["n_train"] for w in M],
        "timing": {"entry_offset_ms": [w["entry_offset_ms"] for w in M],
                   "exit_offset_ms": [w["exit_offset_ms"] for w in M],
                   "holding_ms": [w["holding_ms"] for w in M]},
        "compromised_windows": [{"origin": w["origin"], "session": w["session"], "reasons": w["reasons"]}
                                for w in compromised],
        "notes": ["Not supported = no evidence found, not evidence of no effect.",
                  "Promising is non-confirmatory and only allows a new pre-registration.",
                  "Short costs use an assumed proxy, not observed funding.",
                  "Power figures in the protocol are planning approximations; windows are not independent."],
    }
