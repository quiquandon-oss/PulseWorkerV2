"""QUI-44 scorecard tests: leakage / chronology controls, joins, record accounting, frozen bands, extract integrity."""
import copy
import json
import os
import sys

import pytest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import scorecard as sc  # noqa: E402

CFG = json.load(open(os.path.join(HERE, "config.json")))
H, DAY = sc.H, sc.DAY
T0 = sc.parse_utc("2026-10-01T00:00:00Z")


def series(n=400, step=3 * H, start=T0, base=60000.0):
    return [(start + i * step, base * (1 + 0.01 * ((i * 7) % 5 - 2))) for i in range(n)]


def row(model="timesfm", rid="a", origin=None, issued=None, horizon=24, pred=1.0):
    origin = origin if origin is not None else T0 + 20 * DAY
    return {"model": model, "id": rid, "asset": "BTC", "horizon": horizon, "origin_ts": origin,
            "issued_ts": issued if issued is not None else origin + 10 * 60_000, "target_ts": origin + horizon * H,
            "p0": 60000.0, "pred_price": 60000.0 * (1 + pred / 100), "pred_ret": pred, "q10": None, "q90": None,
            "model_version": "x", "stored_actual_ret": None, "stored_status": "resolved", "population_tag": None}


# ---------------------------------------------------------------- point-in-time features

def test_vol_and_trend_ignore_future_prices():
    p = series()
    origin = p[200][0]
    v, t, pr = sc.horizon_vol(p, origin, 24, CFG), sc.trend_ret(p, origin, CFG), sc.prior_ret(p, origin, 24)
    mutated = p[:201] + [(ts, px * 3) for ts, px in p[201:]]
    assert v is not None and t is not None and pr is not None
    assert sc.horizon_vol(mutated, origin, 24, CFG) == v
    assert sc.trend_ret(mutated, origin, CFG) == t
    assert sc.prior_ret(mutated, origin, 24) == pr


def test_vol_needs_min_points():
    p = series(n=10)
    assert sc.horizon_vol(p, p[-1][0], 24, CFG) is None


# ---------------------------------------------------------------- join rule

def _enrich_one(r, p, cutoff=None):
    return sc.enrich([r], p, CFG, cutoff if cutoff is not None else p[-1][0])[0]


def test_join_ok_takes_first_price_at_or_after_target():
    p = series()
    r = _enrich_one(row(origin=p[150][0] - 30 * 60_000), p)
    target = r["target_ts"]
    j = sc.first_at_or_after(p, target)
    assert r["join"] == "ok" and r["actual_price"] == p[j][1] and p[j][0] >= target
    assert r["join_lag_min"] <= CFG["join_tolerance_minutes"]


def test_join_late_beyond_tolerance():
    p = series()
    origin = p[150][0]
    target = origin + 24 * H
    gap = [(ts, px) for ts, px in p if not (target - 1 < ts < target + (CFG["join_tolerance_minutes"] + 30) * 60_000)]
    r = _enrich_one(row(origin=origin), gap)
    assert r["join"] == "join_late" and "actual_ret" not in r


def test_not_due_and_no_price():
    p = series()
    r = _enrich_one(row(origin=p[-2][0]), p)
    assert r["join"] == "not_due"
    r2 = _enrich_one(row(origin=p[-2][0]), p, cutoff=p[-1][0] + 10 * DAY)
    assert r2["join"] == "no_price_after_target"


# ---------------------------------------------------------------- populations

def test_retrospective_and_stale():
    p = series()
    o = p[150][0]
    retro = _enrich_one(row(origin=o, issued=o + 24 * H), p)
    stale = _enrich_one(row(origin=o, issued=o + 3 * H), p)
    fresh = _enrich_one(row(origin=o), p)
    assert retro["population"] == "retrospective"
    assert stale["population"] == "out_of_sample" and stale["stale"]
    assert fresh["population"] == "out_of_sample" and not fresh["stale"]


def test_duplicate_origin_keeps_first_issued_only():
    p = series()
    o = p[150][0]
    late, early = row(rid="late", origin=o, issued=o + H), row(rid="early", origin=o, issued=o + 10 * 60_000)
    other = row(model="chronos", rid="c", origin=o)
    out = {r["id"]: r for r in sc.enrich([late, early, other], p, CFG, p[-1][0])}
    assert out["early"]["population"] == "out_of_sample"
    assert out["late"]["population"] == "duplicate_origin"
    assert out["c"]["population"] == "out_of_sample"     # same origin, other model: not a duplicate


# ---------------------------------------------------------------- statistics

def test_wilson_and_sign_test():
    lo, hi = sc.wilson(50, 100)
    assert lo < 0.5 < hi and abs((lo + hi) / 2 - 0.5) < 1e-6
    assert sc.wilson(0, 0) is None
    assert sc.sign_test([1] * 10)["p_two_sided"] == pytest.approx(2 / 1024, abs=1e-6)
    assert sc.sign_test([1, -1])["p_two_sided"] == 1.0
    assert sc.sign_test([0, 0, 1])["ties"] == 2


def test_day_bootstrap_deterministic():
    pairs = [(f"2026-11-{d:02d}", float(d % 3 - 1)) for d in range(1, 21)]
    a = sc.day_bootstrap(pairs, 500, 44)
    assert a == sc.day_bootstrap(pairs, 500, 44)
    assert a["ci95"][0] <= 0 <= a["ci95"][1]


def test_classify_edges():
    b = {"excellent_max_z": 0.2, "good_max_z": 0.5, "middle_max_z": 1.0}
    assert [sc.classify(z, b) for z in (0.2, 0.3, 1.0, 1.01, None)] == ["Excellent", "Good", "Middle", "Poor", "unclassified_no_vol"]


# ---------------------------------------------------------------- end-to-end on the frozen extract

@pytest.fixture(scope="module")
def built():
    return sc.build()


def test_extract_hashes_match_sha256sums(built):
    sums = {}
    for line in open(os.path.join(HERE, "SHA256SUMS")):
        h, name = line.split()
        sums[name] = h
    for f, h in built[0]["extract_sha256"].items():
        assert sums[f"extract/{f}"] == h


def test_every_record_classified_once(built):
    res, rows = built
    for key, c in res["coverage"].items():
        assert sum(c["join"].values()) == c["records"]
        assert sum(c["population"].values()) == c["records"]
        assert c["target_not_origin_plus_horizon"] == 0
    assert len({r["id"] for r in rows}) == len(rows)


def test_matched_cohort_is_one_to_one(built):
    res, rows = built
    scored = [r for r in rows if r["join"] == "ok" and r["population"] == "out_of_sample"]
    keys = [(r["model"], r["horizon"], r["origin_ts"]) for r in scored]
    assert len(keys) == len(set(keys))
    for h in ("12h", "24h"):
        m = res["matched"][h]
        assert m["timesfm"]["n"] == m["chronos"]["n"] == m["cohort"]["matched"] == m["timesfm_vs_chronos"]["n"]


def test_bands_ignore_holdout_rows(built):
    res, rows = built
    scored = [r for r in rows if r["join"] == "ok" and r["population"] == "out_of_sample" and r["model"] == "timesfm"]
    cal_end = sc.parse_utc(res["bands"]["calibration_end_utc"])
    mutated = copy.deepcopy(scored)
    for r in mutated:
        if r["origin_ts"] >= cal_end:
            r["actual_ret"] *= 10
    assert sc.freeze_bands(mutated, CFG) == res["bands"]


def test_committed_bands_match(built):
    assert json.load(open(os.path.join(HERE, "out", "bands.json"))) == built[0]["bands"]
