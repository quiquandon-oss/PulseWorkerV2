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


def test_join_takes_nearest_price_even_if_seconds_early():
    p = series()
    origin = p[150][0]
    target = origin + 24 * H
    k = sc.first_at_or_after(p, target)
    p = [(ts - 2000 if i == k else ts, px) for i, (ts, px) in enumerate(p)]   # at-target row lands 2 s early
    r = _enrich_one(row(origin=origin), p)
    assert r["join"] == "ok" and r["actual_price"] == p[k][1]
    assert r["join_offset_min"] == pytest.approx(-2 / 60)
    # the experiments' rule skips it and takes the next row, about 3 h later
    assert r["xjoin_lag_min"] == pytest.approx(180)


def test_no_price_within_tolerance():
    p = series()
    origin = p[150][0]
    target = origin + 24 * H
    tol = CFG["join_tolerance_minutes"] * 60_000
    gap = [(ts, px) for ts, px in p if abs(ts - target) > tol]
    r = _enrich_one(row(origin=origin), gap)
    assert r["join"] == "no_price_within_tolerance" and "actual_ret" not in r
    assert abs(r["join_offset_min"]) > CFG["join_tolerance_minutes"]


def test_not_due():
    p = series()
    r = _enrich_one(row(origin=p[-2][0]), p)
    assert r["join"] == "not_due"


# ---------------------------------------------------------------- populations

def test_population_precedence():
    p = series()
    o = p[150][0]
    retro = _enrich_one(row(origin=o, issued=o + 24 * H), p)
    stale = _enrich_one(row(origin=o, issued=o + 3 * H), p)
    live = _enrich_one(row(origin=o), p)
    assert retro["population"] == "retrospective"
    assert stale["population"] == "stale"
    assert live["population"] == "live"


def test_duplicate_origin_keeps_first_issued_only():
    p = series()
    o = p[150][0]
    late, early = row(rid="late", origin=o, issued=o + H), row(rid="early", origin=o, issued=o + 10 * 60_000)
    other = row(model="chronos", rid="c", origin=o)
    out = {r["id"]: r for r in sc.enrich([late, early, other], p, CFG, p[-1][0])}
    assert out["early"]["population"] == "live"
    assert out["late"]["population"] == "duplicate_origin"
    assert out["c"]["population"] == "live"     # same origin, other model: not a duplicate


# ---------------------------------------------------------------- statistics

def test_wilson_and_sign_test():
    lo, hi = sc.wilson(50, 100)
    assert lo < 0.5 < hi and abs((lo + hi) / 2 - 0.5) < 1e-6
    assert sc.wilson(0, 0) is None
    assert sc.sign_test([1] * 10)["p_two_sided"] == pytest.approx(2 / 1024, abs=1e-6)
    assert sc.sign_test([1, -1])["p_two_sided"] == 1.0
    assert sc.sign_test([0, 0, 1])["ties"] == 2


def test_cluster_signflip():
    # 4 days all positive: exact p = 2 / 16 (only all-plus and all-minus reach the observed |mean|)
    pairs = [(f"d{i}", 1.0) for i in range(4)]
    assert sc.cluster_signflip(pairs, 44) == {"clusters": 4, "method": "exact", "p_two_sided": 0.125}
    sym = [(f"d{i}", (-1) ** i) for i in range(10)]
    assert sc.cluster_signflip(sym, 44)["p_two_sided"] == 1.0


def test_paired_statistics_share_cohort():
    rs = []
    for i in range(12):
        r = row(rid=str(i), origin=T0 + i * DAY, pred=0.5)
        r.update(actual_price=60000 * (1 + (i % 3 - 1) / 100), actual_ret=(i % 3 - 1))
        rs.append(r)
    nc = [dict(r, pred_ret=0.0) for r in rs]
    out = sc.paired(rs, nc, CFG)
    st = out["sign_test"]
    assert out["n"] == 12 and st["pos"] + st["neg"] + st["ties"] == 12
    assert out["day_clusters"] == out["day_block_bootstrap"]["clusters"] == out["cluster_signflip_mean"]["clusters"] == 12


def test_corr_ci_day_block():
    xs = [float(i % 7) for i in range(40)]
    ys = [x * 0.5 + (i % 3) for i, x in enumerate(xs)]
    days = [f"d{i // 4}" for i in range(40)]
    a = sc.corr_ci(xs, ys, days)
    assert a == sc.corr_ci(xs, ys, days) and a["clusters"] == 10
    lo, hi = a["ci95_day_block"]
    assert lo <= a["r"] <= hi
    assert sc.corr_ci(xs, ys)["ci95_day_block"] is None


def test_segment_marks_small_groups_insufficient():
    p = series()
    rs = []
    for i in range(5):
        r = _enrich_one(row(rid=str(i), origin=p[100 + i][0]), p)
        rs.append(r)
    assert sc.segment_metrics(rs)["status"].startswith("insufficient")


def test_day_bootstrap_deterministic():
    pairs = [(f"2026-11-{d:02d}", float(d % 3 - 1)) for d in range(1, 21)]
    a = sc.day_bootstrap(pairs, 500, 44)
    assert a == sc.day_bootstrap(pairs, 500, 44)
    assert a["ci95"][0] <= 0 <= a["ci95"][1]


def test_classify_edges():
    b = {"q1_max_z": 0.2, "q2_max_z": 0.5, "q3_max_z": 1.0}
    assert [sc.classify(z, b) for z in (0.2, 0.3, 1.0, 1.01, None)] == ["Q1_best", "Q2", "Q3", "Q4_worst", "unclassified_no_vol"]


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
        assert sum(c["stored_actual_matches"].values()) == c["records"]
        assert c["target_not_origin_plus_horizon"] == 0
        assert c["scored_primary"] == res["per_model"][key]["value"]["n"]
    assert len({r["id"] for r in rows}) == len(rows)


def test_primary_cohort_is_live_and_joined_within_tolerance(built):
    res, rows = built
    for r in rows:
        if r["join"] == "ok":
            assert abs(r["join_offset_min"]) <= CFG["join_tolerance_minutes"]
    for key, lane in res["per_model"].items():
        m, h = key.split("_")
        n = sum(r["model"] == m and f"{r['horizon']}h" == h and r["population"] == "live" and r["join"] == "ok" for r in rows)
        assert lane["value"]["n"] == n


def test_matched_cohort_is_one_to_one(built):
    res, rows = built
    scored = [r for r in rows if r["join"] == "ok" and r["population"] == "live"]
    keys = [(r["model"], r["horizon"], r["origin_ts"]) for r in scored]
    assert len(keys) == len(set(keys))
    for h in ("12h", "24h"):
        for coh in ("primary", "incl_stale", "experiment_join_rule"):
            m = res["matched"][h][coh]
            assert m["timesfm"]["n"] == m["chronos"]["n"] == m["cohort"]["matched"] == m["timesfm_vs_chronos"]["n"]


def test_bands_ignore_holdout_rows(built):
    res, rows = built
    scored = [r for r in rows if r["join"] == "ok" and r["population"] == "live"]
    cal_end = sc.parse_utc(res["bands"]["calibration_end_utc"])
    mutated = copy.deepcopy(scored)
    for r in mutated:
        if r["origin_ts"] >= cal_end:
            r["actual_ret"] *= 10
            r["pred_ret"] *= -3
    assert sc.freeze_bands(mutated, CFG) == res["bands"]


def test_committed_outputs_match(built):
    assert json.load(open(os.path.join(HERE, "out", "bands.json"))) == built[0]["bands"]
    committed = json.load(open(os.path.join(HERE, "out", "results.json")))
    assert committed["matched"] == json.loads(json.dumps(built[0]["matched"]))


def test_lineage_kept_for_every_record(built):
    res, rows = built
    for r in rows:
        assert r["config_key"] and r["lineage"]
        if r["model"] == "timesfm":
            assert set(r["lineage"]) >= {"checkpoint", "context_length", "forecast_horizon_steps", "production_chosen_variant"}
        else:
            assert set(r["lineage"]) >= {"model_revision", "code_sha", "context_sha256", "quantile_levels", "resolution_price_ts"}
    for key, c in res["coverage"].items():
        assert sum(v["records"] for v in c["config_keys"].values()) == c["records"]
        assert sum(v["scored_primary"] for v in c["config_keys"].values()) == c["scored_primary"]
    # TimesFM model configuration is constant; only the production label varies
    assert len(res["coverage"]["timesfm_12h"]["config_keys"]) == 1 and len(res["coverage"]["timesfm_24h"]["config_keys"]) == 1


# ---------------------------------------------------------------- QUI-45 chart summary export

import export_chart_summary as ecs  # noqa: E402

SHA = "586aee4e71a2407012843ab7544b58dfc0229159"


@pytest.fixture(scope="module")
def summary():
    return ecs.build(SHA)


def test_summary_values_are_copied_from_results(summary):
    res = json.load(open(os.path.join(HERE, "out", "results.json")))
    for h in ("12", "24"):
        for m in ("timesfm", "chronos"):
            lane, s = res["per_model"][f"{m}_{h}h"], summary["horizons"][h]["models"][m]
            assert s["eligible_n"] == lane["value"]["n"]
            assert s["ape_median_pct"] == lane["value"]["ape_pct"]["median"] and s["ape_p90_pct"] == lane["value"]["ape_pct"]["p90"]
            assert s["no_change_ape_median_pct"] == lane["baseline_no_change"]["ape_pct"]["median"]
        mp = res["matched"][f"{h}h"]["primary"]
        sm = summary["horizons"][h]["matched"]
        assert sm["n"] == mp["cohort"]["matched"]
        for k, c in sm["comparisons"].items():
            assert c["mean_diff_pp"] == mp[k]["mean_diff_pp"] and c["mean_ci95"] == mp[k]["day_block_bootstrap"]["ci95"]
            assert c["n"] == sm["n"]
    assert summary["source"]["scorecard_outputs_commit"] == SHA and summary["timing"]["status"] == "not measurable"


def test_summary_dual_rule(summary):
    c24 = summary["horizons"]["24"]
    assert c24["matched"]["comparisons"]["timesfm_vs_no_change"]["established"] is True
    assert c24["matched"]["comparisons"]["chronos_vs_no_change"]["established"] is False
    assert c24["matched"]["comparisons"]["timesfm_vs_chronos"]["established"] is False
    # owner-confirmed: the 24h original-label-only sensitivity is NOT established (CI excludes 0, p = 0.069)
    o = c24["matched_sensitivities"]["timesfm_label_original_only"]["comparisons"]["timesfm_vs_no_change"]
    assert o["mean_ci95"][0] > 0 and o["signflip_p"] >= 0.05 and o["established"] is False
    fake = {"day_block_bootstrap": {"ci95": [-0.1, 0.5]}, "cluster_signflip_mean": {"p_two_sided": 0.01}}
    assert ecs.established(fake) is False


def test_summary_rows_cover_every_record_and_match_rows_csv(summary):
    rows = list(csv_rows())
    assert len(summary["rows"]) == len(rows)
    keys = {(r["model"], r["horizon"], r["origin_ts"], r["issued_ts"]) for r in summary["rows"]}
    assert len(keys) == len(rows)
    live = [r for r in summary["rows"] if r["population"] == "live" and r["join"] == "ok"]
    for h in (12, 24):
        for m in ("timesfm", "chronos"):
            assert sum(r["model"] == m and r["horizon"] == h for r in live) == summary["horizons"][str(h)]["models"][m]["eligible_n"]
    for r in summary["rows"]:
        assert (r["actual_price"] is None) == (r["join"] != "ok")
        if r["model"] == "timesfm":
            assert r["q10_q90_hit"] is None


def test_summary_has_no_raw_extract_fields(summary):
    text = json.dumps(summary)
    for banned in ("code_sha", "context_sha256", "forecast_file", "btc_price", "technical_score", "token", "secret"):
        assert banned not in text


def csv_rows():
    import csv as _csv
    return _csv.DictReader(open(os.path.join(HERE, "out", "rows.csv")))
