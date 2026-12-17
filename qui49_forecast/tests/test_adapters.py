import copy
import math
import unittest

from qui49_forecast import adapters as A

STEP = A.STEP_MS
T0 = 1_797_000_000_000 - (1_797_000_000_000 % STEP) + 5 * 60_000


def make_rows(n=200, *, gap_at=(), cov_missing_at=(), composite_from=0):
    rows = []
    for i in range(n):
        rows.append({
            "origin_ts": T0 + i * STEP,
            "btc_price": None if i in gap_at else 50_000.0 + 10 * i,
            "price_age_ms": 31_000,
            "composite": None if (i in cov_missing_at or i < composite_from) else 40.0 + (i % 7),
            "composite_weights_version": "2026-10-12-riskregime",
            "sv2_score": 50.0 + (i % 3),
            "evidence_count_24h": float(i % 11),
            "glm24_direction": [1, 0, -1][i % 3],
            "technical_score": 45.0,
        })
    return rows


class StubTimesFM:
    revision = "stub-timesfm"
    runtime = {"timesfm": "stub"}

    def __init__(self):
        self.calls = []

    def point(self, context, horizon):
        self.calls.append(("point", list(context), None, horizon))
        return [context[-1] + k for k in range(1, horizon + 1)]

    def point_with_xreg(self, context, dynamic, horizon):
        self.calls.append(("xreg", list(context), copy.deepcopy(dynamic), horizon))
        return [context[-1] - k for k in range(1, horizon + 1)]


class StubChronos:
    revision = "stub-chronos"
    runtime = {"chronos": "stub"}
    quantile_levels = list(A.CHRONOS_QUANTILE_LEVELS)

    def __init__(self):
        self.calls = []

    def quantiles(self, target, past_covariates, horizon):
        self.calls.append((list(target), copy.deepcopy(past_covariates), horizon))
        base = [v for v in target if not math.isnan(v)][-1]
        return [[base + k + q for q in self.quantile_levels] for k in range(1, horizon + 1)]


def rec(model, variant, rows, origin_idx, horizon=24, backend=None):
    backend = backend or (StubTimesFM() if model == A.TIMESFM_MODEL else StubChronos())
    r = A.forecast_record(model, variant, rows, rows[origin_idx]["origin_ts"], horizon, backend,
                          dataset_sha256="d" * 64, code_sha="c" * 40)
    return r, backend


class RecordShapeTests(unittest.TestCase):
    def test_all_four_variants_and_both_horizons(self):
        rows = make_rows()
        for model in A.MODELS:
            for variant in A.VARIANTS:
                for h, steps in A.HORIZON_STEPS.items():
                    r, _ = rec(model, variant, rows, 150, h)
                    self.assertEqual(r["horizon_steps"], steps)
                    self.assertEqual(len(r["point"]), steps)
                    self.assertEqual(r["target_ts"][0], r["origin_ts"] + STEP)
                    self.assertEqual(r["target_ts"][-1], r["origin_ts"] + steps * STEP)
                    self.assertEqual(r["context_length"], A.CONTEXT_STEPS)
                    self.assertEqual(r["context_start_ts"], r["origin_ts"] - (A.CONTEXT_STEPS - 1) * STEP)
                    self.assertLessEqual(r["input_end_ts"], r["origin_ts"])
                    if variant == "univariate":
                        self.assertEqual((r["covariates"], r["covariate_mode"]), ([], None))
                    if model == A.TIMESFM_MODEL:
                        self.assertIsNone(r["quantiles"])
                        self.assertIsNone(r["quantile_levels"])
                    else:
                        self.assertEqual(len(r["quantiles"]), steps)
                        self.assertEqual(r["point"], [s[r["quantile_levels"].index(0.5)] for s in r["quantiles"]])

    def test_no_probability_or_superiority_fields(self):
        r, _ = rec(A.CHRONOS_MODEL, "covariates", make_rows(), 150)
        for k in r:
            self.assertFalse(k.startswith("prob") or "confidence_pct" in k or "better" in k or "superior" in k, k)

    def test_absent_sources_disclosed_and_never_covariates(self):
        r, _ = rec(A.TIMESFM_MODEL, "covariates", make_rows(), 150)
        self.assertEqual(r["absent_sources"], ["etfflows", "global", "nasdaq", "sosovalue", "sp500", "yield10y"])
        self.assertAlmostEqual(r["absent_base_weight_share"], 0.297513, places=6)
        self.assertAlmostEqual(r["absent_effective_weight_share"], 0.325541, places=6)
        self.assertFalse(set(r["covariates"]) & set(A.ABSENT_SOURCES))


class PointInTimeTests(unittest.TestCase):
    def test_future_rows_never_reach_any_backend(self):
        rows = make_rows()
        poisoned = copy.deepcopy(rows)
        for r in poisoned[151:]:
            r.update(btc_price=-1.0, composite=-999.0, sv2_score=-999.0, technical_score=-999.0)
        for model in A.MODELS:
            for variant in A.VARIANTS:
                a, ba = rec(model, variant, rows, 150)
                b, bb = rec(model, variant, poisoned, 150)
                self.assertEqual(a, b)
                self.assertEqual(ba.calls, bb.calls)

    def test_timesfm_covariates_are_lagged_by_the_horizon(self):
        rows = make_rows()
        r, b = rec(A.TIMESFM_MODEL, "covariates", rows, 150, 24)
        _, ctx, dynamic, h = b.calls[0]
        self.assertEqual(r["covariate_mode"], "lagged_known_future")
        self.assertEqual(len(dynamic["sv2_score"]), A.CONTEXT_STEPS + h)
        expected = [rows[i]["sv2_score"] for i in range(150 - (A.CONTEXT_STEPS + h) + 1, 151)]
        self.assertEqual(dynamic["sv2_score"], expected)
        self.assertEqual(dynamic["sv2_score"][-1], rows[150]["sv2_score"])  # last "future" slot = value at the origin

    def test_chronos_covariates_are_past_only(self):
        r, b = rec(A.CHRONOS_MODEL, "covariates", make_rows(), 150)
        target, past, _ = b.calls[0]
        self.assertEqual(r["covariate_mode"], "past_only")
        self.assertTrue(all(len(v) == len(target) == A.CONTEXT_STEPS for v in past.values()))

    def test_origin_must_be_a_dataset_origin_with_full_contiguous_context(self):
        rows = make_rows()
        with self.assertRaises(A.AdapterError):
            A.forecast_record(A.CHRONOS_MODEL, "univariate", rows, rows[150]["origin_ts"] + 1, 24, StubChronos(),
                              dataset_sha256="d", code_sha="c")
        with self.assertRaises(A.AdapterError):
            rec(A.CHRONOS_MODEL, "univariate", rows, 50)
        holed = rows[:100] + rows[101:]
        with self.assertRaises(A.AdapterError):
            rec(A.CHRONOS_MODEL, "univariate", holed, 149)

    def test_no_price_at_origin_means_no_forecast(self):
        rows = make_rows(gap_at={150})
        for model in A.MODELS:
            with self.assertRaises(A.AdapterError):
                rec(model, "univariate", rows, 150)


class MissingValueTests(unittest.TestCase):
    def test_price_gaps_are_passed_as_nan_and_counted(self):
        r, b = rec(A.CHRONOS_MODEL, "univariate", make_rows(gap_at={140, 141}), 150)
        self.assertEqual(r["missing_inputs"]["btc_price"], 2)
        self.assertEqual(sum(math.isnan(v) for v in b.calls[0][0]), 2)

    def test_chronos_keeps_missing_covariates_as_nan(self):
        r, b = rec(A.CHRONOS_MODEL, "covariates", make_rows(cov_missing_at={145, 146}), 150)
        self.assertEqual(r["missing_inputs"]["composite"], 2)
        self.assertEqual(sum(math.isnan(v) for v in b.calls[0][1]["composite"]), 2)
        self.assertFalse(any(v == 0.0 for v in b.calls[0][1]["composite"]))

    def test_timesfm_fills_with_window_mean_plus_indicator_never_zero(self):
        rows = make_rows(cov_missing_at={145, 146})
        r, b = rec(A.TIMESFM_MODEL, "covariates", rows, 150, 24)
        dyn = b.calls[0][2]
        self.assertEqual(r["covariates_filled"], {"composite": 2})
        self.assertEqual(sum(dyn["composite__missing"]), 2)
        self.assertFalse(any(math.isnan(v) for v in dyn["composite"]))
        observed = [rows[i]["composite"] for i in range(150 - 135, 151) if rows[i]["composite"] is not None]
        fill = sum(observed) / len(observed)
        self.assertTrue(all(abs(v - fill) < 1e-12 for v, m in zip(dyn["composite"], dyn["composite__missing"]) if m))
        self.assertNotIn("sv2_score__missing", dyn)

    def test_covariate_never_observed_in_window_is_dropped_and_listed(self):
        rows = make_rows(composite_from=10_000)
        for model in A.MODELS:
            r, _ = rec(model, "covariates", rows, 150)
            self.assertNotIn("composite", r["covariates"])
            self.assertIn("composite", r["covariates_dropped"])
            self.assertIsNone(r["composite_weights_version"])

    def test_composite_weights_version_travels_with_the_record(self):
        rows = make_rows()
        rows[150]["composite_weights_version"] = "2026-12-17-btc-30d-reweight"
        r, _ = rec(A.CHRONOS_MODEL, "covariates", rows, 150)
        self.assertEqual(r["composite_weights_version"], "2026-12-17-btc-30d-reweight")


if __name__ == "__main__":
    unittest.main()
