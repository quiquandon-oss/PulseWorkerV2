"""G3 batch runner: exact-once coverage, refusal classification, aggregation and determinism (stub models)."""
import json
import math
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from qui49_forecast import adapters as A
from qui49_forecast import backtest as B
from qui49_forecast.tests.test_adapters import make_rows
from qui49_forecast.tests.test_smoke import PINNED

SHA = "c" * 40
N_ROWS = 140   # 127 too-early origins + 13 usable on univariate paths


def rows_with_gap():
    rows = make_rows(N_ROWS, gap_at=(135,))   # one usable origin without an anchor price
    return rows


class BacktestTestCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dir = Path(self.tmp.name)
        self.rows = rows_with_gap()
        self.dataset = self.dir / "dataset_3h.jsonl"
        self.dataset.write_text("".join(json.dumps(r) + "\n" for r in self.rows))
        p = mock.patch.object(A, "load_backend", side_effect=lambda m: PINNED[m])
        p.start()
        self.addCleanup(p.stop)

    def run_chunk(self, name, *extra):
        with mock.patch("builtins.print"):
            return B.main(["run", str(self.dataset), "--code-sha", SHA, "--out", str(self.dir / name), *extra])

    def agg(self, *names, out="agg"):
        with mock.patch("builtins.print"), mock.patch("sys.stderr"):
            return B.main(["aggregate", str(self.dataset), *[str(self.dir / n) for n in names],
                           "--out", str(self.dir / out)])

    def manifest(self, name, file="chunk_manifest.json"):
        return json.loads((self.dir / name / file).read_text())

    def lines(self, name, file):
        return [json.loads(x) for x in (self.dir / name / file).read_text().splitlines()]


class RunChunkTests(BacktestTestCase):
    def test_every_key_is_one_record_or_one_refusal(self):
        self.assertEqual(self.run_chunk("all"), 0)
        m = self.manifest("all")
        self.assertEqual(m["expected_keys"], N_ROWS * 8)   # 2 models x 2 variants x 2 horizons
        self.assertEqual(m["records"] + m["refusals"], m["expected_keys"])
        self.assertEqual((m["missing_keys"], m["duplicated_keys"], m["invalid_records"]), ([], [], []))
        self.assertEqual(set(m["refusals_by_reason"]), {"insufficient_context", "no_anchor_price"})

    def test_output_order_is_fixed(self):
        self.run_chunk("all")
        keys = [B.record_key(r) for r in self.lines("all", "forecast_records.jsonl")]
        self.assertEqual(keys, sorted(keys))

    def test_rerun_is_byte_identical(self):
        self.run_chunk("a")
        self.run_chunk("b")
        for f in ("forecast_records.jsonl", "refusals.jsonl"):
            self.assertEqual((self.dir / "a" / f).read_bytes(), (self.dir / "b" / f).read_bytes())

    def test_unknown_refusal_fails_the_chunk(self):
        def boom(*a, **k):
            raise A.AdapterError("something nobody registered")
        with mock.patch.object(A, "forecast_record", side_effect=boom):
            self.assertEqual(self.run_chunk("x"), 1)
        self.assertTrue(self.manifest("x")["unknown_refusals"])

    def test_invalid_record_fails_the_chunk(self):
        real = A.forecast_record

        def bad(*a, **k):
            r = real(*a, **k)
            r["price_unit"] = "EUR/BTC"
            return r
        with mock.patch.object(A, "forecast_record", side_effect=bad):
            self.assertEqual(self.run_chunk("x"), 1)
        self.assertTrue(self.manifest("x")["invalid_records"])

    def test_refusal_reasons_are_registered(self):
        for msg, reason in [("origin 1: only 3 of 128 context steps available", "insufficient_context"),
                            ("origin 1 has no BTC price: no anchor, no forecast", "no_anchor_price"),
                            ("origin 1: no covariate observed in the window", "no_covariate_in_window"),
                            ("origin 1: no covariate observed in the context", "no_covariate_in_window"),
                            ("origin 1: context is not a contiguous 3-hour grid", None)]:
            self.assertEqual(B.classify_refusal(msg), reason, msg)

    def test_code_sha_must_be_full(self):
        with self.assertRaises(SystemExit):
            B.main(["run", str(self.dataset), "--code-sha", "wip", "--out", str(self.dir / "x")])

    def test_point_in_time_batch_cutoff(self):
        """A record is identical when the dataset is cut off right after its origin."""
        self.run_chunk("all")
        full = {B.record_key(r): r for r in self.lines("all", "forecast_records.jsonl")}
        origin = self.rows[130]["origin_ts"]
        cut = self.dir / "cut.jsonl"
        cut.write_text("".join(json.dumps(r) + "\n" for r in self.rows if r["origin_ts"] <= origin))
        with mock.patch("builtins.print"):
            B.main(["run", str(cut), "--code-sha", SHA, "--out", str(self.dir / "cut"),
                    "--origins", str(origin)])
        for r in self.lines("cut", "forecast_records.jsonl"):
            other = dict(full[B.record_key(r)])
            other["dataset_sha256"] = r["dataset_sha256"]   # the only field that must differ
            self.assertEqual(r, other)


class AggregateTests(BacktestTestCase):
    def test_model_chunks_aggregate_to_the_full_set(self):
        self.run_chunk("t", "--models", A.TIMESFM_MODEL)
        self.run_chunk("c", "--models", A.CHRONOS_MODEL)
        self.assertEqual(self.agg("t", "c"), 0)
        m = self.manifest("agg", "run_manifest.json")["reconciliation"]
        self.assertEqual(m["dataset_origins"], N_ROWS)
        self.assertEqual(m["expected_keys"], N_ROWS * 8)
        self.assertEqual(m["records"] + m["refusals"], m["expected_keys"])

    def test_chunked_equals_unchunked(self):
        self.run_chunk("all")
        for k in range(3):
            self.run_chunk(f"s{k}", "--shard", f"{k}/3")
        self.assertEqual(self.agg("all", out="one"), 0)
        self.assertEqual(self.agg("s0", "s1", "s2", out="three"), 0)
        for f in ("forecast_records.jsonl", "refusals.jsonl"):
            self.assertEqual((self.dir / "one" / f).read_bytes(), (self.dir / "three" / f).read_bytes())

    def test_missing_chunk_fails(self):
        self.run_chunk("t", "--models", A.TIMESFM_MODEL)
        self.assertEqual(self.agg("t"), 1)
        self.assertTrue((self.dir / "agg" / "AGGREGATE_FAILED.json").exists())
        self.assertFalse((self.dir / "agg" / "run_manifest.json").exists())

    def test_overlapping_chunks_fail(self):
        self.run_chunk("all")
        self.run_chunk("t", "--models", A.TIMESFM_MODEL)
        self.assertEqual(self.agg("all", "t"), 1)

    def test_tampered_chunk_fails(self):
        self.run_chunk("all")
        p = self.dir / "all" / "forecast_records.jsonl"
        lines = p.read_text().splitlines()
        p.write_text("\n".join(lines[1:]) + "\n")
        self.assertEqual(self.agg("all"), 1)

    def test_subset_chunk_cannot_be_aggregated(self):
        self.run_chunk("all")
        self.run_chunk("sub", "--origins", str(self.rows[-1]["origin_ts"]))
        self.assertEqual(self.agg("sub"), 1)

    def test_manifest_reconciles_per_path(self):
        self.run_chunk("all")
        self.agg("all")
        m = self.manifest("agg", "run_manifest.json")
        self.assertEqual(len(m["per_path"]), 8)
        for path in m["per_path"].values():
            self.assertEqual(path["total"], N_ROWS)
        self.assertEqual(sum(p["records"] for p in m["per_path"].values()), m["reconciliation"]["records"])


class CompareTests(BacktestTestCase):
    def test_identical_runs_are_bit_identical(self):
        self.run_chunk("a")
        self.run_chunk("b")
        with mock.patch("builtins.print"):
            self.assertEqual(B.main(["compare", str(self.dir / "a/forecast_records.jsonl"),
                                     str(self.dir / "b/forecast_records.jsonl"), "--out", str(self.dir / "c.json")]), 0)
        rep = json.loads((self.dir / "c.json").read_text())
        self.assertTrue(rep["bit_identical"])

    def test_repeat_subset_compares_against_full_run(self):
        self.run_chunk("full")
        last = ",".join(str(r["origin_ts"]) for r in self.rows[-5:])
        self.run_chunk("rep", "--origins", last)
        with mock.patch("builtins.print"):
            self.assertEqual(B.main(["compare", str(self.dir / "full/forecast_records.jsonl"),
                                     str(self.dir / "rep/forecast_records.jsonl"), "--a-subset",
                                     "--out", str(self.dir / "c.json")]), 0)
        rep = json.loads((self.dir / "c.json").read_text())
        self.assertTrue(rep["bit_identical"])
        self.assertEqual(rep["records_a"], rep["records_b"])
        self.assertGreater(rep["records_b"], 0)

    def _perturb(self, field, delta):
        self.run_chunk("a")
        lines = self.lines("a", "forecast_records.jsonl")
        for r in lines:
            if r.get(field):
                v = r[field][0]
                if isinstance(v, list):
                    v[0] += delta
                else:
                    r[field][0] = v + delta
        (self.dir / "b.jsonl").write_text("".join(B.canonical(r) + "\n" for r in lines))
        with mock.patch("builtins.print"):
            return B.main(["compare", str(self.dir / "a/forecast_records.jsonl"), str(self.dir / "b.jsonl")])

    def test_price_difference_within_tolerance_passes(self):
        self.assertEqual(self._perturb("point", 1e-5), 0)     # 1e-5 USD << 1e-6 * 50,000

    def test_price_difference_beyond_tolerance_fails(self):
        self.assertEqual(self._perturb("point", 1.0), 1)

    def test_log_return_difference_beyond_tolerance_fails(self):
        self.assertEqual(self._perturb("predicted_log_returns", 1e-8), 1)

    def test_metadata_difference_fails(self):
        self.run_chunk("a")
        lines = self.lines("a", "forecast_records.jsonl")
        lines[0]["model_input_length"] -= 1
        (self.dir / "b.jsonl").write_text("".join(B.canonical(r) + "\n" for r in lines))
        with mock.patch("builtins.print"):
            self.assertEqual(B.main(["compare", str(self.dir / "a/forecast_records.jsonl"),
                                     str(self.dir / "b.jsonl")]), 1)


class Step1MoveDiagnosticsTests(unittest.TestCase):
    def test_outcome_free_diagnostic_flags_cross_path_step1_outlier(self):
        records = []
        path_values = {
            (A.TIMESFM_MODEL, "univariate"): [0.12, 0.13, 0.14, 0.15],
            (A.TIMESFM_MODEL, "covariates"): [0.001, 0.002, 0.001, 0.002],
            (A.CHRONOS_MODEL, "univariate"): [0.002, 0.003, 0.002, 0.003],
            (A.CHRONOS_MODEL, "covariates"): [0.001, 0.002, 0.001, 0.002],
        }
        for (model, variant), moves in path_values.items():
            for move in moves:
                records.append({
                    "model": model, "variant": variant, "horizon_steps": 4,
                    "price_at_origin": 50_000.0, "point": [50_000.0 * math.exp(move)],
                })
        diagnostic = B.step1_move_diagnostics(records)
        horizon = diagnostic["by_horizon"]["4"]
        flagged = [name for name, stats in horizon["paths"].items() if stats["cross_path_review_flag"]]
        self.assertEqual(flagged, [f"{A.TIMESFM_MODEL}/univariate"])
        self.assertEqual(horizon["paths"][flagged[0]]["records"], 4)
        self.assertGreater(horizon["paths"][flagged[0]]["median_absolute_move_bps"], 1_000)

    def test_diagnostic_is_separate_by_horizon_and_does_not_mutate_records(self):
        records = [
            {"model": A.TIMESFM_MODEL, "variant": "univariate", "horizon_steps": 4,
             "price_at_origin": 100.0, "point": [101.0]},
            {"model": A.TIMESFM_MODEL, "variant": "univariate", "horizon_steps": 8,
             "price_at_origin": 100.0, "point": [99.0]},
        ]
        before = json.dumps(records, sort_keys=True)
        diagnostic = B.step1_move_diagnostics(records)
        self.assertEqual(set(diagnostic["by_horizon"]), {"4", "8"})
        self.assertEqual(json.dumps(records, sort_keys=True), before)


if __name__ == "__main__":
    unittest.main()
