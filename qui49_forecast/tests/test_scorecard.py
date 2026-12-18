"""G4 scorecard: math units, claim rule, integrity checks and a stub end-to-end run."""
import json
import math
import random
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from qui49_forecast import adapters as A
from qui49_forecast import backtest as B
from qui49_forecast import scorecard as S
from qui49_forecast.tests.test_adapters import make_rows
from qui49_forecast.tests.test_quantile_repair import CrossingChronos
from qui49_forecast.tests.test_smoke import PINNED


class MathTests(unittest.TestCase):
    def test_pinball_and_riqs(self):
        self.assertAlmostEqual(S.pinball(1.0, 0.9, 2.0), 0.9)
        self.assertAlmostEqual(S.pinball(1.0, 0.9, 0.0), 0.1)
        self.assertEqual(S.riqs([5.0] * len(S.LEVELS), 5.0), 0.0)

    def test_trapezoid_weights_follow_unequal_spacing(self):
        w = S.RIQS_WEIGHTS
        self.assertEqual(len(w), 21)
        self.assertAlmostEqual(w[0], 0.02)                       # (0.05 - 0.01) / 2
        self.assertAlmostEqual(w[1], 0.045)                      # (0.10 - 0.01) / 2
        self.assertAlmostEqual(w[2], 0.05)
        self.assertAlmostEqual(w[10], 0.05)
        self.assertAlmostEqual(w[19], 0.045)
        self.assertAlmostEqual(w[20], 0.02)
        self.assertAlmostEqual(sum(w), 0.98)                     # [0.01, 0.99] only; tails not extrapolated

    def test_riqs_is_the_trapezoid_integral_not_the_arithmetic_mean(self):
        lq = [0.1 * t for t in S.LEVELS]
        y = 0.2
        expected = 0.0
        for j in range(20):                                       # integrate segment by segment
            t0, t1 = S.LEVELS[j], S.LEVELS[j + 1]
            expected += (t1 - t0) * (S.pinball(lq[j], t0, y) + S.pinball(lq[j + 1], t1, y)) / 2
        self.assertAlmostEqual(S.riqs(lq, y), 2 * expected)
        naive = 2 * sum(S.pinball(q, t, y) for q, t in zip(lq, S.LEVELS)) / 21
        self.assertNotAlmostEqual(S.riqs(lq, y), naive)

    def test_quantile_type7(self):
        xs = [1.0, 2.0, 3.0, 4.0, 5.0]
        self.assertEqual(S.quantile_type7(xs, 0.5), 3.0)
        self.assertAlmostEqual(S.quantile_type7(xs, 0.1), 1.4)
        self.assertEqual(S.quantile_type7(xs, 0.99), 4.96)

    def test_interval_score(self):
        self.assertEqual(S.interval_score(1.0, 3.0, 2.0, 0.2), 2.0)
        self.assertAlmostEqual(S.interval_score(1.0, 3.0, 4.0, 0.2), 2.0 + 10.0)

    def test_holm(self):
        adj = S.holm({"a": 0.01, "b": 0.04, "c": 0.03})
        self.assertAlmostEqual(adj["a"], 0.03)
        self.assertAlmostEqual(adj["c"], 0.06)
        self.assertAlmostEqual(adj["b"], 0.06)                   # monotone step-down

    def test_non_overlapping(self):
        self.assertEqual(S.non_overlapping([0, 1, 2, 4, 8, 9, 13], 4), [0, 3, 4, 6])
        self.assertEqual(S.non_overlapping([0, 1, 2, 4, 8, 9, 13], 4, offset=1), [1, 4, 6])

    def test_dm_zero_and_clear_difference(self):
        self.assertEqual(S.diebold_mariano([0.0] * 100, 4)["p"], 1.0)
        rng = random.Random(1)
        d = [-1.0 + rng.gauss(0, 0.5) for _ in range(400)]
        r = S.diebold_mariano(d, 4)
        self.assertLess(r["p"], 1e-6)
        self.assertLess(r["dm"], 0)

    def test_bootstrap_deterministic_and_brackets_mean(self):
        rng = random.Random(2)
        d = [rng.gauss(0.3, 1) for _ in range(300)]
        a, b = S.block_bootstrap_ci(d, 8, reps=2000), S.block_bootstrap_ci(d, 8, reps=2000)
        self.assertEqual(a, b)
        self.assertLess(a[0], S.mean(d))
        self.assertGreater(a[1], S.mean(d))


class VerdictTests(unittest.TestCase):
    def comp(self, **kw):
        c = {"id": "P1", "n_eff": 99, "mean_d_bps": -5.0, "ci95_bps": [-8.0, -2.0], "mean_d_non_overlapping_bps": -4.0}
        c.update(kw)
        return c

    def test_claim_requires_every_condition(self):
        cases = [
            ({}, 0.001, "lower_loss_a"),
            ({"n_eff": 59}, 0.001, "descriptive_only_n_eff_below_60"),
            ({}, 0.2, "no_detectable_difference"),
            ({"ci95_bps": [-8.0, 1.0]}, 0.001, "no_detectable_difference"),
            ({"mean_d_non_overlapping_bps": 1.0}, 0.001, "no_detectable_difference"),
            ({"mean_d_bps": 5.0, "ci95_bps": [2.0, 8.0], "mean_d_non_overlapping_bps": 4.0}, 0.001, "lower_loss_b"),
        ]
        for kw, p, expected in cases:
            c = self.comp(**kw)
            S.verdicts([c], {"P1": p})
            self.assertEqual(c["verdict"], expected, kw)


def run_g3(tmp: Path, n_rows: int = 200, chronos=CrossingChronos) -> tuple[Path, Path]:
    rows = make_rows(n_rows)
    for i, r in enumerate(rows):                        # a wiggly price so losses differ between paths
        if r["btc_price"] is not None:
            r["btc_price"] = 50_000.0 + 10 * i + 300 * math.sin(i / 3.0)
    ds = tmp / "ds.jsonl"
    ds.write_text("".join(json.dumps(r) + "\n" for r in rows))
    backends = {A.TIMESFM_MODEL: PINNED[A.TIMESFM_MODEL], A.CHRONOS_MODEL: chronos}
    with mock.patch.object(A, "load_backend", side_effect=lambda m: backends[m]), mock.patch("builtins.print"):
        assert B.main(["run", str(ds), "--code-sha", "c" * 40, "--out", str(tmp / "chunk")]) == 0
        assert B.main(["aggregate", str(ds), str(tmp / "chunk"), "--out", str(tmp / "g3")]) == 0
    return ds, tmp / "g3"


class EndToEndTests(unittest.TestCase):
    def test_scorecard_runs_and_is_deterministic(self):
        with tempfile.TemporaryDirectory() as t:
            tmp = Path(t)
            ds, g3 = run_g3(tmp)
            with mock.patch("builtins.print"):
                self.assertEqual(S.main([str(ds), str(g3), "--code-sha", "e" * 40, "--out", str(tmp / "a")]), 0)
                self.assertEqual(S.main([str(ds), str(g3), "--code-sha", "e" * 40, "--out", str(tmp / "b")]), 0)
            a = (tmp / "a" / "scorecard.json").read_bytes()
            self.assertEqual(a, (tmp / "b" / "scorecard.json").read_bytes())
            sc = json.loads(a)
            rows = [json.loads(x) for x in ds.read_text().splitlines()]
            # cohort: all four paths present and every target has a realised price
            # TimesFM covariates needs 128 + horizon rows, so it starts at row 127 + steps - 1;
            # the last origins lack realised targets (200 - steps)
            for hours, steps in ((12, 4), (24, 8)):
                n = (200 - steps) - (127 + steps - 1)
                self.assertEqual(sc["primary"][f"{hours}h"]["n"], n)
                self.assertEqual(sc["primary"][f"{hours}h"]["n_eff"], math.ceil(n / steps))
            reg = sc["registered"]
            self.assertEqual(reg["primary_point_metric"], "abs_log_error_final_step")
            self.assertEqual(reg["primary_probabilistic_metric"], "riqs_001_099_final_step")
            self.assertEqual(reg["n_eff"]["offset"], 0)
            for hk, steps in (("12h", 4), ("24h", 8)):
                res = sc["primary"][hk]
                self.assertEqual(len(res["n_eff_origin_ts"]), res["n_eff"])
                for c in res["comparisons"]:
                    self.assertEqual([o["offset"] for o in c["offset_sensitivity"]], list(range(steps)))
                    self.assertEqual(c["offset_sensitivity"][0]["n_eff"], c["n_eff"])
                    self.assertIn(c["loss"], (reg["primary_point_metric"], reg["primary_probabilistic_metric"]))
            for res in sc["primary"].values():
                self.assertEqual(len(res["comparisons"]), 11)
                self.assertTrue(all(c["verdict"] == "descriptive_only_n_eff_below_60" for c in res["comparisons"]))
                self.assertEqual(set(res["point"]), {"timesfm-2.5-200m/univariate", "timesfm-2.5-200m/covariates",
                                                      "chronos-2/univariate", "chronos-2/covariates", "random_walk"})
            # every stub Chronos record crosses at step 0, so excluding repaired origins empties the cohort
            self.assertEqual(sc["sensitivity_excluding_repaired_origins"]["result"]["12h"]["n"], 0)
            disc = sc["repair_disclosure"]
            self.assertEqual(disc["records_repaired"], disc["records_chronos"])
            self.assertEqual(disc["levels_moved"], {"0.35": disc["records_repaired"], "0.4": disc["records_repaired"]})
            raw = sc["sensitivity_raw_quantiles"]["chronos-2/univariate/12h"]
            self.assertLessEqual(raw["repaired_cases_riqs_final_bps"]["repaired"],
                                 raw["repaired_cases_riqs_final_bps"]["raw"])
            self.assertIn("## 12h", (tmp / "a" / "scorecard.md").read_text())
            self.assertEqual(len(rows), 200)

    def test_rw_baseline_loss_matches_hand_computation(self):
        with tempfile.TemporaryDirectory() as t:
            ds, g3 = run_g3(Path(t))
            rows, records, manifest = S.load_inputs(ds, g3)
            case = S.build_cases(rows, records)[12][0]
            expected = abs(math.log(case["p0"]) - math.log(case["y"][-1]))
            self.assertAlmostEqual(S.point_losses(case, S.RW)["abs_final"], expected)
            self.assertEqual(case["y"][-1], rows[case["row"] + 4]["btc_price"])

    def test_missing_outcome_drops_origin_from_cohort(self):
        with tempfile.TemporaryDirectory() as t:
            ds, g3 = run_g3(Path(t))
            rows, records, manifest = S.load_inputs(ds, g3)
            n = len(S.build_cases(rows, records)[12])
            rows[150]["btc_price"] = None                    # a target price for origins 146..149
            self.assertEqual(len(S.build_cases(rows, records)[12]), n - 4)

    def test_tampered_inputs_fail_closed(self):
        with tempfile.TemporaryDirectory() as t:
            tmp = Path(t)
            ds, g3 = run_g3(tmp)
            recs = g3 / "forecast_records.jsonl"
            recs.write_text(recs.read_text().replace('"point":[', '"point":[1.0,', 1))
            with mock.patch("builtins.print"):
                self.assertEqual(S.main([str(ds), str(g3), "--code-sha", "e" * 40, "--out", str(tmp / "x")]), 1)
            self.assertFalse((tmp / "x" / "scorecard.json").exists())

    def test_wrong_dataset_fails_closed(self):
        with tempfile.TemporaryDirectory() as t:
            tmp = Path(t)
            ds, g3 = run_g3(tmp)
            ds.write_text(ds.read_text() + "\n")
            with self.assertRaisesRegex(S.ScorecardError, "dataset sha256"):
                S.load_inputs(ds, g3)


if __name__ == "__main__":
    unittest.main()
