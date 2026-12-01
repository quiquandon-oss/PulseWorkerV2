"""Tests for the QUI-11 evaluator (pre-registration §11 "Tests", A25, A26). Synthetic fixtures only: no live data."""
import hashlib
import json
import math
import shutil
import sys
from pathlib import Path

import pytest

# Some scheduled workflows run `pytest research/` without NumPy (they install pytest and pyyaml only). Skip these
# synthetic evaluator tests there instead of failing test collection; main CI installs NumPy and runs them.
np = pytest.importorskip("numpy")

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import qui11_evaluator as E  # noqa: E402
import qui11_protocol as P  # noqa: E402
import qui11_run as R  # noqa: E402

H = P.HOUR_MS
T0 = 1793491200000  # 2026-11-01T00:00:00Z — a past T0 for synthetic tests


# ---------------------------------------------------------------------------------------------------------------------
# Fixtures
# ---------------------------------------------------------------------------------------------------------------------
def make_snapshot(t0=T0, days=31, score=lambda i: 40.0, price=lambda k: 60000.0 * (1 + 0.001 * math.sin(k)),
                  drop_price_ts=(), calc=lambda ts: P.CALC_VERSION, snapshot_extra_h=48):
    """btc_data every 3 h at HH:01 (stored twice), Sentiment V2 readings at 10, 11, 22, 23 UTC (created +50 s)."""
    btc, sv2 = [], []
    start = t0 - 2 * P.DAY_MS
    k = 0
    for h3 in range(0, (days + 4) * 8):
        ts = start + h3 * 3 * H + 60_000
        if ts in drop_price_ts:
            continue
        p = price(k)
        btc += [{"ts": ts, "btc_price": p}, {"ts": ts, "btc_price": p}]
        k += 1
    i = 0
    for d in range(-2, days + 2):
        for hh in (10, 11, 22, 23):
            ts = t0 + d * P.DAY_MS + hh * H + 12_000
            sv2.append({"asset": "BTC", "decision_ts": ts, "created_ts": ts + 50_000, "calc_version": calc(ts),
                        "status": "OK", "sentiment_score": score(i), "evidence_coverage": 0.6,
                        "event_intensity": 0.5, "confidence": 0.4, "market_regime": "bearish",
                        "predictive_json": json.dumps({"status": "ok", "horizon_h": 24, "p_up": 0.3})})
            i += 1
    snap_ts = t0 + days * P.DAY_MS + snapshot_extra_h * H
    return {"snapshot_ts": snap_ts, "sentiment_v2_results": sv2, "btc_data": btc}


def fake_s5(status="ok", p_up=0.6):
    def fn(readings, prices, origins):
        out = {}
        for t in origins:
            row, _ = E.select_input(readings, t)
            out[t] = {"origin": t, "decision_ts": row["decision_ts"] if row else None,
                      "status": status if row else "no_input", "p_up": p_up if row else None, "n_train": 25}
        return out
    return fn


# ---------------------------------------------------------------------------------------------------------------------
# Protocol pin
# ---------------------------------------------------------------------------------------------------------------------
def test_preregistration_file_hash_is_frozen():
    assert hashlib.sha256((HERE / "PREREGISTRATION.md").read_bytes()).hexdigest() == P.PREREGISTRATION_SHA256


def test_t0_constant_is_2026_12_01_utc():
    assert R.parse_t0("2026-12-01T00:00:00Z") == P.T0_MS
    assert R.parse_t0("2026-11-01T00:00:00Z") == T0


def test_family_and_baselines():
    assert P.FAMILY == ("S1", "S2", "S3", "S5")
    assert "S4" not in P.FAMILY
    assert P.BASELINES_K == ("B1", "B2", "B3", "B4")       # A26: B5 is not a P&L baseline


# ---------------------------------------------------------------------------------------------------------------------
# Origins (A20)
# ---------------------------------------------------------------------------------------------------------------------
def test_sixty_origins_at_00_and_12_utc():
    o = E.scheduled_origins(T0)
    assert len(o) == 60 and o[0] == T0 and o[-1] == T0 + 30 * P.DAY_MS - 12 * H
    assert all(((t // H) % 24) in (0, 12) for t in o)


# ---------------------------------------------------------------------------------------------------------------------
# Prices (A17)
# ---------------------------------------------------------------------------------------------------------------------
def test_dedupe_and_conflicts():
    rows = [{"ts": 1, "btc_price": 10}, {"ts": 1, "btc_price": 10}, {"ts": 2, "btc_price": 10}, {"ts": 2, "btc_price": 11}]
    clean, conf = E.dedupe_prices(rows)
    assert clean == [{"ts": 1, "btc_price": 10.0}] and conf == {2}


def test_first_row_in_interval_and_conflict():
    prices = [{"ts": 100, "btc_price": 1.0}, {"ts": 200, "btc_price": 2.0}]
    assert E.first_row_in(prices, set(), 100, 150)[0]["ts"] == 100
    assert E.first_row_in(prices, set(), 101, 199) == (None, "missing")
    assert E.first_row_in(prices, {150}, 120, 250) == (None, "conflicting_prices")


def test_entry_and_exit_rows_are_origin_anchored():
    snap = make_snapshot()
    w = E.build_windows(snap, T0, fake_s5())["windows"][0]
    assert w["status"] == "ok"
    assert w["entry_ts"] == T0 + 60_000 and w["exit_ts"] == T0 + 12 * H + 60_000
    assert w["entry_offset_ms"] == 60_000 and w["exit_offset_ms"] == 60_000 and w["holding_ms"] == 12 * H


def test_missing_entry_or_exit_compromises_the_window():
    snap = make_snapshot(drop_price_ts={T0 + 60_000, T0 + 24 * H + 12 * H + 60_000})
    ws = E.build_windows(snap, T0, fake_s5())["windows"]
    assert ws[0]["status"] == "compromised" and "entry_missing" in ws[0]["reasons"]
    # The T0+36 h row is window 2's exit and window 3's entry: both are compromised.
    assert ws[2]["status"] == "compromised" and "exit_missing" in ws[2]["reasons"]
    assert ws[3]["status"] == "compromised" and "entry_missing" in ws[3]["reasons"]


def test_conflicting_duplicate_price_compromises():
    snap = make_snapshot()
    snap["btc_data"].append({"ts": T0 + 60_000, "btc_price": 1.0})
    w = E.build_windows(snap, T0, fake_s5())["windows"][0]
    assert w["status"] == "compromised" and "entry_conflicting_prices" in w["reasons"]


# ---------------------------------------------------------------------------------------------------------------------
# Input cutoff (A7)
# ---------------------------------------------------------------------------------------------------------------------
def _row(dts, cts, status="OK", calc=P.CALC_VERSION, s=50.0):
    return {"asset": "BTC", "decision_ts": dts, "created_ts": cts, "status": status, "calc_version": calc,
            "sentiment_score": s}


def test_input_cutoff_inclusive_and_created_ts():
    t = T0
    assert E.select_input([_row(t, t)], t)[0] is not None                 # both inclusive
    assert E.select_input([_row(t - H, t + 1)], t)[0] is None              # stored after t
    assert E.select_input([_row(t + 1, t + 2)], t)[0] is None              # decided after t


def test_input_age_three_hours_inclusive():
    t = T0
    assert E.select_input([_row(t - 3 * H, t - 3 * H)], t)[0] is not None
    assert E.select_input([_row(t - 3 * H - 1, t - 3 * H)], t)[0] is None


def test_input_status_and_version_filters():
    t = T0
    assert E.select_input([_row(t - H, t - H, status="FAILED")], t)[0] is None
    assert E.select_input([_row(t - H, t - H, status="DEGRADED")], t)[0] is not None
    assert E.select_input([_row(t - H, t - H, calc="sv2-1.0.0")], t)[0] is None


def test_duplicate_input_decision_ts_compromises():
    snap = make_snapshot()
    snap["sentiment_v2_results"].append(dict(snap["sentiment_v2_results"][7]))   # day -1 23:00 duplicated
    w = E.build_windows(snap, T0, fake_s5())["windows"][0]
    assert w["status"] == "compromised" and "duplicate_input_decision_ts" in w["reasons"]


# ---------------------------------------------------------------------------------------------------------------------
# Positions (§7)
# ---------------------------------------------------------------------------------------------------------------------
def test_candidate_mappings():
    assert [E.pos_s1(x) for x in (55.0, 55.01, 45.0, 44.99, None)] == [0, 1, 0, -1, 0]
    assert all(E.pos_s2(x) == -E.pos_s1(x) for x in (30, 50, 70))
    assert [E.pos_s3(x) for x in (44.99, 45.0, None)] == [1, 0, 0]
    assert [E.pos_s4(x) for x in (0.60, 0.59, 0.40, 0.41, None)] == [1, 0, -1, 0, 0]
    assert [E.pos_s5(p, "ok") for p in (0.51, 0.5, 0.49)] == [1, 0, -1]
    assert E.pos_s5(0.9, "insufficient_history") == 0


# ---------------------------------------------------------------------------------------------------------------------
# Costs (§5, A18, A24)
# ---------------------------------------------------------------------------------------------------------------------
def test_legs_and_primary_costs():
    net, gross, legs = E.pnl_series([1, -1, -1, 0], [0.01, -0.01, 0.0, 0.02], "primary")
    assert legs == 1 + 2 + 0 + 1
    assert np.allclose(gross, [1.0, 1.0, 0.0, 0.0])
    assert np.allclose(net, [1.0 - 0.05, 1.0 - 0.10 - 0.015, 0.0 - 0.015, -0.05])


def test_stress_b_is_total_per_window_cost():
    net, _, _ = E.pnl_series([1, -1, 0], [0.0, 0.0, 0.0], "stress_b")
    assert np.allclose(net, [-0.10, -0.10 - 0.03, 0.0])                   # no leg charge, no reversal extra


def test_stress_a_and_c():
    a, _, _ = E.pnl_series([-1], [0.0], "stress_a")
    c, _, _ = E.pnl_series([-1], [0.0], "stress_c")
    assert np.allclose(a, [-0.10 - 0.03]) and np.allclose(c, [-0.20 - 0.05])


def test_s1_plus_s2_never_positive():
    rng = np.random.default_rng(1)
    s = rng.uniform(20, 80, 60)
    r = rng.normal(0, 0.013, 60)
    p1 = [E.pos_s1(x) for x in s]
    n1, _, _ = E.pnl_series(p1, list(r), "primary")
    n2, _, _ = E.pnl_series([-x for x in p1], list(r), "primary")
    assert np.all(n1 + n2 <= 1e-12)


# ---------------------------------------------------------------------------------------------------------------------
# Bootstrap, IUT, Holm (§9, A25)
# ---------------------------------------------------------------------------------------------------------------------
def test_bootstrap_upper_tail_and_plus_one_correction():
    B = 999
    pos = E.block_bootstrap_p(np.full(60, 0.2), B=B)
    assert pos["p"] == pytest.approx(1 / (B + 1))                         # m > 0, centred m* = 0 < m: no exceedance
    zero = E.block_bootstrap_p(np.zeros(60), B=B)
    assert zero["p"] == pytest.approx(1.0)                                # m* = 0 >= m = 0 for all b


def test_bootstrap_detects_direction():
    rng = np.random.default_rng(3)
    good = rng.normal(0.5, 1.0, 60)
    bad = rng.normal(-0.5, 1.0, 60)
    assert E.block_bootstrap_p(good, B=999)["p"] < 0.05
    assert E.block_bootstrap_p(bad, B=999)["p"] > 0.5


def test_bootstrap_deterministic_with_frozen_seed():
    d = np.random.default_rng(9).normal(0, 1, 57)
    assert E.block_bootstrap_p(d, B=500) == E.block_bootstrap_p(d, B=500)


def test_holm_step_down():
    assert E.holm({"S1": 0.010, "S2": 0.016, "S3": 0.03, "S5": 0.5}) == {"S1": True, "S2": True, "S3": False, "S5": False}
    assert E.holm({"S1": 0.02, "S2": 0.001, "S3": 0.9, "S5": 0.9}) == {"S2": True, "S1": False, "S3": False, "S5": False}


# ---------------------------------------------------------------------------------------------------------------------
# Baseline chronology (A26)
# ---------------------------------------------------------------------------------------------------------------------
def test_b4_uses_only_entry_prices_and_is_zero_in_first_window():
    snap = make_snapshot(price=lambda k: 60000.0 + 10 * k)                # rising prices
    ws = E.build_windows(snap, T0, fake_s5())["windows"]
    assert ws[0]["positions"]["B4"] == 0 and ws[1]["positions"]["B4"] == 1
    # Changing the current window's exit price must not change its B4.
    snap2 = make_snapshot(price=lambda k: 60000.0 + 10 * k)
    exit_ts = T0 + 12 * H + 12 * H + 60_000
    for r in snap2["btc_data"]:
        if r["ts"] == exit_ts:
            r["btc_price"] = 1.0
    assert E.build_windows(snap2, T0, fake_s5())["windows"][1]["positions"]["B4"] == 1


def test_b5_uses_only_windows_resolved_before_origin():
    rep = E.evaluate(make_snapshot(price=lambda k: 60000.0 + 10 * k), T0, fake_s5(), B=200)
    assert rep["probability"]["B5_12h"]["n"] == rep["counts"]["M"]
    # First window has no resolved prior window, so B5 = 0.5 there; with rising prices later windows approach 1.
    built = E.build_windows(make_snapshot(), T0, fake_s5())
    M = [w for w in built["windows"] if w["status"] == "ok"]
    assert not [x for x in M if x["exit_ts"] <= M[0]["origin"]]


# ---------------------------------------------------------------------------------------------------------------------
# M accounting, A12, labels (A23, A28)
# ---------------------------------------------------------------------------------------------------------------------
def _drop_entries(n):
    return {T0 + i * 12 * H + 60_000 for i in range(n)}


def test_m_50_is_sufficient_and_49_is_inconclusive():
    rep50 = E.evaluate(make_snapshot(drop_price_ts=_drop_entries(10)), T0, fake_s5(), B=200)
    assert rep50["counts"]["M"] == 50
    assert all(v["label"] != "Inconclusive" for v in rep50["labels"].values())
    rep49 = E.evaluate(make_snapshot(drop_price_ts=_drop_entries(11)), T0, fake_s5(), B=200)
    assert rep49["counts"]["M"] < 50
    assert all(v["label"] == "Inconclusive" for v in rep49["labels"].values())


def test_counts_are_separate():
    rep = E.evaluate(make_snapshot(drop_price_ts=_drop_entries(3)), T0, fake_s5(), B=200)
    c = rep["counts"]
    assert c["scheduled"] == 60 and c["compromised"] == 3 and c["M"] == 57 and c["pending"] == 0
    assert {w["reasons"][0] for w in rep["compromised_windows"]} == {"entry_missing"}


def test_a12_version_change_ends_test():
    change = T0 + 10 * P.DAY_MS
    snap = make_snapshot(calc=lambda ts: P.CALC_VERSION if ts < change else "sv2-1.2.0")
    rep = E.evaluate(snap, T0, fake_s5(), B=200)
    assert rep["counts"]["a12_end"] is not None and rep["counts"]["scheduled"] == 21
    assert all(v["label"] == "Inconclusive" for v in rep["labels"].values())


def test_insufficient_when_few_positions():
    rep = E.evaluate(make_snapshot(score=lambda i: 50.0), T0, fake_s5(), B=200)   # S1/S2/S3 always flat
    assert rep["labels"]["S1"]["label"] == "Insufficient"
    assert rep["labels"]["S3"]["label"] == "Insufficient"


def test_supported_requires_holm_stress_a_and_coverage():
    # S3 long-only on a steadily rising market: beats flat, short and momentum? Momentum is also long -> not all four.
    rep = E.evaluate(make_snapshot(price=lambda k: 60000.0 * (1.004 ** k)), T0, fake_s5(), B=500)
    s3 = rep["labels"]["S3"]
    assert s3["label"] in ("Supported", "Not supported")
    if s3["label"] == "Supported":
        assert s3["holm_reject"] and s3["coverage"] >= 0.70


def test_missing_input_is_abstention_kept_in_m():
    snap = make_snapshot()
    snap["sentiment_v2_results"] = [r for r in snap["sentiment_v2_results"]
                                    if not (T0 - 3 * H <= r["decision_ts"] <= T0)]
    rep = E.evaluate(snap, T0, fake_s5(), B=200)
    assert rep["counts"]["M"] == 60 and rep["labels"]["S1"]["abstentions"] >= 1


# ---------------------------------------------------------------------------------------------------------------------
# Interim guard (§11, A27)
# ---------------------------------------------------------------------------------------------------------------------
def test_final_mode_refused_while_windows_pending():
    snap = make_snapshot(snapshot_extra_h=-24 * 10)                       # snapshot 10 days before the end
    with pytest.raises(SystemExit):
        R.run(snap, "final", T0, B=100, s5_fn=fake_s5())


def test_retrospective_mode_refused_for_live_t0():
    with pytest.raises(SystemExit):
        R.run(make_snapshot(t0=P.T0_MS), "retrospective", P.T0_MS, B=100, s5_fn=fake_s5())


def test_retrospective_label():
    rep = R.run(make_snapshot(), "retrospective", T0, B=100, s5_fn=fake_s5())
    assert rep["label"] == "retrospective software validation, not evidence"


def test_manifest_hash_checked(tmp_path):
    snap = tmp_path / "s.json"
    snap.write_text(json.dumps(make_snapshot()))
    man = tmp_path / "m.json"
    man.write_text(json.dumps({"snapshot_sha256": "0" * 64}))
    with pytest.raises(SystemExit):
        R.load_snapshot(snap, man)


# ---------------------------------------------------------------------------------------------------------------------
# S5 through the unchanged SV2F-1 module (Node)
# ---------------------------------------------------------------------------------------------------------------------
@pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")
def test_s5_uses_unchanged_sv2f1_and_no_future_rows():
    snap = make_snapshot(score=lambda i: 30.0 + (i * 7) % 40)
    prices, _ = E.dedupe_prices(snap["btc_data"])
    origins = E.scheduled_origins(T0)[:6]
    late = dict(snap["sentiment_v2_results"][0])
    late.update({"decision_ts": origins[0] - 1000, "created_ts": origins[0] + 1000})   # stored after t: must be ignored
    out = E.run_s5(snap["sentiment_v2_results"] + [late], prices, origins)
    for t in origins:
        assert out[t]["decision_ts"] is None or out[t]["decision_ts"] <= t
        assert out[t]["decision_ts"] != late["decision_ts"]
        assert out[t]["status"] in ("ok", "insufficient_history", "no_input")


@pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")
def test_end_to_end_with_real_s5():
    rep = E.evaluate(make_snapshot(score=lambda i: 30.0 + (i * 7) % 40), T0, B=200)
    assert rep["counts"]["M"] == 60
    assert set(rep["labels"]) == set(P.FAMILY)
    assert rep["s5_n_train"] and max(rep["s5_n_train"]) >= 20


# ---------------------------------------------------------------------------------------------------------------------
# ChatGPT review of PR #226 (30 Nov): final-mode guard, S4 horizon, B5 chronology
# ---------------------------------------------------------------------------------------------------------------------
def test_final_mode_refuses_a_past_t0_even_if_fully_resolved():
    snap = make_snapshot()                                                # fully resolved, T0 = 1 Nov
    with pytest.raises(SystemExit):
        R.run(snap, "final", T0, B=100, s5_fn=fake_s5())


def test_final_mode_refuses_an_off_grid_t0():
    with pytest.raises(SystemExit):
        R.run(make_snapshot(t0=P.T0_MS), "final", P.T0_MS + 3 * H, B=100, s5_fn=fake_s5())


def test_final_mode_accepts_frozen_t0_when_resolved():
    rep = R.run(make_snapshot(t0=P.T0_MS), "final", P.T0_MS, B=100, s5_fn=fake_s5())
    assert rep["label"] == "QUI-11 primary reading" and rep["t0_record"] == "frozen T0 (§19)"


def test_final_mode_moved_t0_needs_a_recorded_move(monkeypatch):
    moved = P.T0_MS + 12 * H
    with pytest.raises(SystemExit):                                       # not recorded: refused
        R.run(make_snapshot(t0=moved), "final", moved, B=100, s5_fn=fake_s5())
    monkeypatch.setattr(P, "T0_MOVES", {moved: "QUI-11 comment test: condition 5 FAIL"})
    with pytest.raises(SystemExit):                                       # recorded move, but the gate is for the frozen T0
        R.run(make_snapshot(t0=moved), "final", moved, B=100, s5_fn=fake_s5())
    monkeypatch.setattr(P, "T0_GATE", gate_for(moved, t0_move_record="QUI-11 comment test: condition 5 FAIL"))
    rep = R.run(make_snapshot(t0=moved), "final", moved, B=100, s5_fn=fake_s5())
    assert rep["counts"]["M"] == 60 and rep["t0_record"].startswith("QUI-11 comment")
    monkeypatch.setattr(P, "T0_MOVES", {P.T0_MS - 12 * H: "earlier"})   # a recorded move cannot go back
    with pytest.raises(SystemExit):
        R.run(make_snapshot(), "final", P.T0_MS - 12 * H, B=100, s5_fn=fake_s5())


def test_no_t0_move_recorded_at_freeze():
    assert P.T0_MOVES == {}


def test_s4_analogue_scored_against_24h_outcome():
    rep = E.evaluate(make_snapshot(price=lambda k: 60000.0 + 10 * k), T0, fake_s5(), B=100)
    prob = rep["probability"]
    assert "S4_24h_analogue_vs_24h_outcome" in prob and "S4_24h_analogue" not in prob
    # a = 0.3 everywhere and every 24 h outcome is up in a rising market: Brier = (0.3 - 1)^2.
    assert prob["S4_24h_analogue_vs_24h_outcome"]["brier"] == pytest.approx(0.49)


def test_b5_excludes_a_window_until_its_exit_is_resolved():
    base = make_snapshot()
    M = [w for w in E.build_windows(base, T0, fake_s5())["windows"] if w["status"] == "ok"]
    b5 = E.b5_values(M)
    j = 10
    # Window j's exit (origin_j + 12 h + 1 min) is after origin_(j+1) = origin_j + 12 h: B5 at j+1 must not see it.
    assert M[j]["exit_ts"] > M[j + 1]["origin"] and M[j]["exit_ts"] <= M[j + 2]["origin"]
    flipped = [dict(w) for w in M]
    flipped[j]["r"] = -flipped[j]["r"] if flipped[j]["r"] != 0 else 0.01
    b5f = E.b5_values(flipped)
    assert b5f[: j + 2] == b5[: j + 2]                                    # unchanged up to and including origin j+1
    assert b5f[j + 2] != b5[j + 2]                                        # eligible once resolved


# ---------------------------------------------------------------------------------------------------------------------
# §12 start gate (ChatGPT gate review, 1 Dec 2026): final mode needs a valid owner GO + complete §12 PASS record
# ---------------------------------------------------------------------------------------------------------------------
import copy  # noqa: E402
import re  # noqa: E402

import qui11_gate as G  # noqa: E402


def gate_for(t0_ms=P.T0_MS, **over):
    g = copy.deepcopy(P.T0_GATE)
    g["t0_ms"] = t0_ms
    g.update(over)
    return g


def _with(path, value):
    g = copy.deepcopy(P.T0_GATE)
    cur = g
    for k in path[:-1]:
        cur = cur[k]
    if value is KeyError:
        del cur[path[-1]]
    else:
        cur[path[-1]] = value
    return g


def test_pinned_gate_is_valid_for_the_frozen_t0():
    assert G.validate_gate(P.T0_GATE, P.T0_MS) == ("valid", None)
    assert P.T0_GATE["go"]["comment_id"].startswith("737410c9") and P.T0_GATE["checkpoint"]["comment_id"].startswith("e20e0b24")


@pytest.mark.parametrize("gate", [{}, None])
def test_missing_gate_record(gate):
    assert G.validate_gate(gate, P.T0_MS)[0] == "missing"


@pytest.mark.parametrize("path,value", [
    (("go",), KeyError),                                       # no GO
    (("checkpoint",), KeyError),                               # no checkpoint
    (("go", "comment_id"), "737410c9"),                        # abbreviated id
    (("checkpoint", "comment_id"), KeyError),                  # missing checkpoint id
    (("go", "owner"), "ChatGPT"),                              # non-owner GO
    (("checkpoint", "result"), "FAIL"),                        # failed checkpoint
    (("checkpoint", "conditions", "4"), "FAIL"),               # failed condition
    (("checkpoint", "conditions", "5"), "UNKNOWN"),            # unknown condition
    (("checkpoint", "conditions", "7"), KeyError),             # incomplete checkpoint
    (("preregistration_sha256",), "42932e94"),                 # abbreviated hash
    (("preregistration_sha256",), "0" * 64),                   # wrong full hash
    (("t0_ms",), P.T0_MS + 12 * H),                            # wrong T0
    (("t0_move_record",), "x"),                                # frozen T0 with a move record
    (("checkpoint", "condition_checks", "4", "evidence_last_ts_ms"), P.T0_MS + 1),   # evidence after T0
    (("checkpoint", "ts_ms"), 1796080622492 - 1),              # checkpoint record before the check it reports
    (("checkpoint", "condition_checks"), KeyError),            # no check times
    (("checkpoint", "condition_checks", "5"), KeyError),       # condition 5 check time missing
    (("checkpoint", "condition_checks", "4", "checked_at_ms"), KeyError),
    (("checkpoint", "condition_checks", "4", "source"), ""),   # check time without evidence source
    (("checkpoint", "condition_checks", "4", "checked_at_ms"), 1796079654000 - 1),  # before the last row (23:00:54)
    (("checkpoint", "condition_checks", "5", "checked_at_ms"), 1796040058472 - 1),  # before the last row (12:00:58)
    (("checkpoint", "condition_checks", "4", "checked_at_ms"), P.T0_MS),            # check at T0
    (("checkpoint", "condition_checks", "5", "checked_at_ms"), P.T0_MS + H),        # check after T0
    (("checkpoint", "owner_timing_acceptance"), KeyError),     # owner acceptance of the check times missing
    (("checkpoint", "owner_timing_acceptance", "owner"), "ChatGPT"),
    (("checkpoint", "owner_timing_acceptance", "comment_id"), "bc4d0e10"),
    (("go", "ts_ms"), P.T0_MS + H),                            # GO after T0
    (("go", "ts_ms"), 1796048360385 + 1),                      # GO after the condition 5 check
])
def test_invalid_gate_records(path, value):
    status, reason = G.validate_gate(_with(path, value), P.T0_MS)
    assert status == "invalid" and reason


def test_contradictory_checkpoint_is_invalid():
    g = _with(("checkpoint", "conditions", "3"), "FAIL")      # result says PASS, a condition says FAIL
    assert g["checkpoint"]["result"] == "PASS" and G.validate_gate(g, P.T0_MS)[0] == "invalid"


def test_moved_t0_needs_its_move_record_in_both_places():
    moved, rec = P.T0_MS + 12 * H, "QUI-11 comment m: condition 5 FAIL"
    assert G.validate_gate(gate_for(moved, t0_move_record=rec), moved, {moved: rec}) == ("valid", None)
    assert G.validate_gate(gate_for(moved, t0_move_record=rec), moved, {})[0] == "invalid"           # no T0_MOVES entry
    assert G.validate_gate(gate_for(moved), moved, {moved: rec})[0] == "invalid"                     # no gate move record
    assert G.validate_gate(gate_for(moved, t0_move_record="other"), moved, {moved: rec})[0] == "invalid"


@pytest.mark.parametrize("gate", [{}, None])
def test_final_mode_refuses_without_gate(monkeypatch, gate):
    monkeypatch.setattr(P, "T0_GATE", gate)
    with pytest.raises(SystemExit, match="gate missing"):
        R.run(make_snapshot(t0=P.T0_MS), "final", P.T0_MS, B=100, s5_fn=fake_s5())


def test_final_mode_refuses_an_invalid_gate(monkeypatch):
    monkeypatch.setattr(P, "T0_GATE", _with(("checkpoint", "conditions", "4"), "FAIL"))
    with pytest.raises(SystemExit, match="gate invalid"):
        R.run(make_snapshot(t0=P.T0_MS), "final", P.T0_MS, B=100, s5_fn=fake_s5())


def test_final_report_carries_the_gate_record():
    rep = R.run(make_snapshot(t0=P.T0_MS), "final", P.T0_MS, B=100, s5_fn=fake_s5())
    assert rep["t0_gate"]["checkpoint"]["comment_id"] == P.T0_GATE["checkpoint"]["comment_id"]


def test_retrospective_mode_does_not_need_the_gate(monkeypatch):
    monkeypatch.setattr(P, "T0_GATE", {})
    assert R.run(make_snapshot(), "retrospective", T0, B=100, s5_fn=fake_s5())["label"].startswith("retrospective")


def _block(text, comment):
    m = re.search(rf"{comment} BEGIN T0_GATE\n(.*?){comment} END T0_GATE", text, re.S)
    return m.group(1)


def test_gate_record_parity_with_the_worker_mirror():
    js = (HERE.parent.parent / "qui11" / "status.js").read_text()
    assert json.loads(_block(js, "//")) == P.T0_GATE


def test_check_time_window_boundaries():
    c4 = P.T0_GATE["checkpoint"]["condition_checks"]["4"]
    assert G.validate_gate(_with(("checkpoint", "condition_checks", "4", "checked_at_ms"), c4["evidence_last_ts_ms"]), P.T0_MS)[0] == "valid"
    assert G.validate_gate(_with(("checkpoint", "condition_checks", "4", "checked_at_ms"), P.T0_MS - 1), P.T0_MS)[0] == "valid"
    assert c4["checked_at_ms"] == 1796080622492                                                  # 30 Nov 23:17:02.492 UTC
    assert P.T0_GATE["checkpoint"]["condition_checks"]["5"]["checked_at_ms"] == 1796048360385     # 30 Nov 14:19:20.385 UTC
