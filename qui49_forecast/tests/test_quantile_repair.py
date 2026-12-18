"""Pre-registered monotone rearrangement of crossing Chronos-2 quantiles (owner decision 2026-12-18)."""
import copy
import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from qui49_forecast import adapters as A
from qui49_forecast import backtest as B
from qui49_forecast import contract
from qui49_forecast.contract import ContractError
from qui49_forecast.tests.test_adapters import StubChronos, make_rows
from qui49_forecast.tests.test_smoke import PINNED, PinnedChronos

LEVELS = [0.01, 0.05, 0.1, 0.15, 0.2, 0.25, 0.3, 0.35, 0.4, 0.45, 0.5,
          0.55, 0.6, 0.65, 0.7, 0.75, 0.8, 0.85, 0.9, 0.95, 0.99]
RAW = [44000.0, 44300.0, 44450.0, 44550.0, 44620.0, 44680.0, 44730.0,
       44790.0, 44770.0,                       # crossing: q0.35 = 44790 > q0.40 = 44770
       44800.0, 44830.0, 44860.0, 44890.0, 44920.0, 44960.0,
       45010.0, 45070.0, 45140.0, 45240.0, 45400.0, 45700.0]
MID = LEVELS.index(0.5)


def pinball(q, tau, y):
    return (tau - (y < q)) * (y - q)


def total(row, y):
    return sum(pinball(q, t, y) for q, t in zip(row, LEVELS))


class CrossingChronos(PinnedChronos):
    """Stub whose step-0 row crosses at 0.35/0.40, like the real pinned Chronos-2 on narrow forecasts."""
    swap = (7, 8)

    def quantiles(self, target, past_covariates, horizon):
        rows = super().quantiles(target, past_covariates, horizon)
        i, j = self.swap
        rows[0][i], rows[0][j] = rows[0][j] + 0.01, rows[0][i]
        return rows


class MedianCrossingChronos(CrossingChronos):
    swap = (9, 10)   # 0.45 / 0.50: sorting would move the median


def record(backend_cls=CrossingChronos, variant="univariate", horizon=24, rows=None):
    rows = rows or make_rows()
    return A.forecast_record(A.CHRONOS_MODEL, variant, rows, rows[150]["origin_ts"], horizon, backend_cls(),
                             dataset_sha256="d" * 64, code_sha="c" * 40)


class FixtureTests(unittest.TestCase):
    def test_fixture_sorted_median_kept_exact_pinball_gain(self):
        fixed, raw, repair = A.rearrange_quantiles([RAW], MID, 1)
        self.assertEqual(raw, [RAW])
        self.assertEqual(fixed[0][7:9], [44770.0, 44790.0])
        self.assertEqual(fixed[0][MID], RAW[MID])
        self.assertEqual((repair["crossed_pairs"], repair["crossed_steps"], repair["max_abs_adjustment"]),
                         (1, 1, 20.0))
        gain = (LEVELS[8] - LEVELS[7]) * (RAW[7] - RAW[8])
        for y in [43000.0 + 10 * k for k in range(301)]:       # any hypothetical outcome
            self.assertAlmostEqual(total(RAW, y) - total(fixed[0], y), gain, places=9)

    def test_clean_rows_unchanged_and_no_metadata(self):
        clean = [sorted(RAW)]
        fixed, raw, repair = A.rearrange_quantiles(clean, MID, 1)
        self.assertEqual((fixed, raw, repair), (clean, None, None))

    def test_median_crossing_is_refused_not_altered(self):
        row = list(RAW)
        row[7], row[8] = RAW[8], RAW[7]
        row[9], row[10] = RAW[10] + 5, RAW[9]                    # 0.45 above the median
        with self.assertRaisesRegex(A.AdapterError, "median_crossing"):
            A.rearrange_quantiles([row], MID, 1)
        self.assertEqual(B.classify_refusal(f"origin 1: median_crossing, rearrangement would move the 0.5 quantile"),
                         "median_crossing")


class AdapterRecordTests(unittest.TestCase):
    def test_crossing_record_is_repaired_and_valid(self):
        for variant in A.VARIANTS:
            r = record(variant=variant)
            self.assertIsNotNone(r["quantiles_raw"])
            self.assertEqual(r["quantile_repair"]["crossed_steps"], 1)
            self.assertEqual(r["quantiles"][0], sorted(r["quantiles_raw"][0]))
            self.assertEqual(r["quantiles"][1:], r["quantiles_raw"][1:])
            self.assertEqual(r["point"][0], r["quantiles_raw"][0][MID])
            contract.validate_forecast_record(r)

    def test_clean_record_has_no_repair_fields(self):
        r = record(PinnedChronos)
        self.assertEqual((r["quantiles_raw"], r["quantile_repair"]), (None, None))
        contract.validate_forecast_record(r)

    def test_median_crossing_record_refused(self):
        with self.assertRaisesRegex(A.AdapterError, "median_crossing"):
            record(MedianCrossingChronos)

    def test_timesfm_records_carry_no_repair_fields(self):
        rows = make_rows()
        r = A.forecast_record(A.TIMESFM_MODEL, "univariate", rows, rows[150]["origin_ts"], 24,
                              PINNED[A.TIMESFM_MODEL](), dataset_sha256="d" * 64, code_sha="c" * 40)
        self.assertEqual((r["quantiles_raw"], r["quantile_repair"]), (None, None))
        bad = dict(r, quantile_repair={"method": "monotone_rearrangement"})
        with self.assertRaisesRegex(ContractError, "TimesFM records carry no quantiles"):
            contract.validate_forecast_record(bad)


class ContractNegativeTests(unittest.TestCase):
    def setUp(self):
        self.r = record()

    def bad(self, mutate, pattern):
        r = copy.deepcopy(self.r)
        mutate(r)
        with self.assertRaisesRegex(ContractError, pattern):
            contract.validate_forecast_record(r)

    def test_incorrect_sorting(self):
        def m(r):                                   # still monotone, but not the sorted raw row
            r["quantiles"][0][0] -= 1.0
        self.bad(m, "sorted raw row")

    def test_unsorted_repaired_row(self):
        def m(r):
            r["quantiles"][0] = list(r["quantiles_raw"][0])
        self.bad(m, "non-decreasing")

    def test_missing_raw(self):
        self.bad(lambda r: r.update(quantiles_raw=None), "both be null or both be present")

    def test_missing_repair_metadata(self):
        self.bad(lambda r: r.update(quantile_repair=None), "both be null or both be present")

    def test_corrupt_raw_value(self):
        def m(r):
            r["quantiles_raw"][0][3] += 1.0
        self.bad(m, "sorted raw row")

    def test_raw_row_count(self):
        self.bad(lambda r: r["quantiles_raw"].pop(), "one raw quantile row per horizon step")

    def test_wrong_pair_count(self):
        self.bad(lambda r: r["quantile_repair"].update(crossed_pairs=2), "crossed_pairs")

    def test_wrong_step_count(self):
        self.bad(lambda r: r["quantile_repair"].update(crossed_steps=0), "crossed_steps")

    def test_wrong_adjustment(self):
        self.bad(lambda r: r["quantile_repair"].update(max_abs_adjustment=1.0), "max_abs_adjustment")

    def test_wrong_method_or_version(self):
        self.bad(lambda r: r["quantile_repair"].update(method="isotonic"), "method/version")
        self.bad(lambda r: r["quantile_repair"].update(version=2), "method/version")

    def test_raw_without_crossing(self):
        def m(r):
            r["quantiles_raw"] = copy.deepcopy(r["quantiles"])
        self.bad(m, "must be null when no raw row crosses")

    def test_median_moved(self):
        def m(r):
            row = r["quantiles_raw"][0]
            row[9], row[10] = row[10] + 50, row[9]
            r["quantiles"][0] = sorted(row)
            r["point"][0] = r["quantiles"][0][MID]
        self.bad(m, "0.5 quantile")


class BatchDisclosureTests(unittest.TestCase):
    def test_aggregate_reports_repairs_and_compare_covers_raw(self):
        with tempfile.TemporaryDirectory() as tmp:
            d = Path(tmp)
            rows = make_rows(140)
            ds = d / "ds.jsonl"
            ds.write_text("".join(json.dumps(r) + "\n" for r in rows))
            backends = {A.TIMESFM_MODEL: PINNED[A.TIMESFM_MODEL], A.CHRONOS_MODEL: CrossingChronos}
            with mock.patch.object(A, "load_backend", side_effect=lambda m: backends[m]), \
                    mock.patch("builtins.print"):
                self.assertEqual(B.main(["run", str(ds), "--code-sha", "c" * 40, "--out", str(d / "a")]), 0)
                self.assertEqual(B.main(["aggregate", str(ds), str(d / "a"), "--out", str(d / "g")]), 0)
            m = json.loads((d / "g" / "run_manifest.json").read_text())
            usable = 140 - 127
            self.assertEqual(m["quantile_repair"]["records_repaired"], usable * 4)   # every Chronos record
            self.assertEqual(m["quantile_repair"]["levels_moved"], {"0.35": usable * 4, "0.4": usable * 4})
            self.assertEqual(m["per_path"]["chronos-2/univariate/12h"]["quantile_repaired"], usable)
            self.assertEqual(m["per_path"]["timesfm-2.5-200m/univariate/12h"]["quantile_repaired"], 0)
            # a change only in quantiles_raw must fail the determinism compare
            lines = [json.loads(x) for x in (d / "g" / "forecast_records.jsonl").read_text().splitlines()]
            for r in lines:
                if r["quantiles_raw"]:
                    r["quantiles_raw"][0][0] += 1.0
                    break
            (d / "b.jsonl").write_text("".join(B.canonical(r) + "\n" for r in lines))
            with mock.patch("builtins.print"):
                self.assertEqual(B.main(["compare", str(d / "g" / "forecast_records.jsonl"), str(d / "b.jsonl")]), 1)


if __name__ == "__main__":
    unittest.main()
