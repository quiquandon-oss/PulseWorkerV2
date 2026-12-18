"""QUI-49 forecast contract conformance tests; all model execution is stubbed."""
import copy
import unittest

from qui49_forecast import adapters as A
import functools

from qui49_forecast import contract
from qui49_forecast.contract import ContractError

# Stub backends carry "stub-" revisions, so these tests opt in explicitly; the default stays strict.
validate_forecast_record = functools.partial(contract.validate_forecast_record, allow_test_stub=True)
from qui49_forecast.tests.test_adapters import StubChronos, StubTimesFM, make_rows


def make_record(model, variant, horizon=24):
    rows = make_rows()
    backend = StubTimesFM() if model == A.TIMESFM_MODEL else StubChronos()
    return A.forecast_record(model, variant, rows, rows[150]["origin_ts"], horizon, backend,
                             dataset_sha256="d" * 64, code_sha="c" * 40)


class ContractConformanceTests(unittest.TestCase):
    def test_all_four_paths_and_both_horizons(self):
        for model in A.MODELS:
            for variant in A.VARIANTS:
                for horizon in (12, 24):
                    with self.subTest(model=model, variant=variant, horizon=horizon):
                        record = make_record(model, variant, horizon)
                        self.assertIsNone(validate_forecast_record(record))

    def test_missing_required_provenance_fails(self):
        record = make_record(A.CHRONOS_MODEL, "univariate")
        del record["model_revision"]
        with self.assertRaisesRegex(ContractError, "model_revision"):
            validate_forecast_record(record)

    def test_unpinned_real_model_revision_fails_closed(self):
        record = make_record(A.TIMESFM_MODEL, "univariate")
        record["model_revision"] = "unresolved"
        with self.assertRaisesRegex(ContractError, "full 40-character"):
            validate_forecast_record(record)

    def test_future_target_timestamp_is_rejected(self):
        record = make_record(A.CHRONOS_MODEL, "univariate")
        record["target_ts"][0] += A.STEP_MS
        with self.assertRaisesRegex(ContractError, "target_ts"):
            validate_forecast_record(record)

    def test_quantile_crossing_is_rejected(self):
        record = make_record(A.CHRONOS_MODEL, "univariate")
        record["quantiles"][0][10] = record["quantiles"][0][9] - 1
        with self.assertRaisesRegex(ContractError, "non-decreasing"):
            validate_forecast_record(record)

    def test_point_must_equal_median_quantile(self):
        record = make_record(A.CHRONOS_MODEL, "univariate")
        record["point"][0] += 1
        with self.assertRaisesRegex(ContractError, "0.5 quantile"):
            validate_forecast_record(record)

    def test_timesfm_point_output_does_not_claim_quantiles(self):
        record = make_record(A.TIMESFM_MODEL, "univariate")
        record["quantile_levels"] = [0.1, 0.5, 0.9]
        with self.assertRaisesRegex(ContractError, "must not claim quantile"):
            validate_forecast_record(record)

    def test_six_absent_streams_cannot_be_covariates(self):
        record = make_record(A.CHRONOS_MODEL, "covariates")
        record["covariates"].append("global")
        with self.assertRaisesRegex(ContractError, "six unavailable"):
            validate_forecast_record(record)

    def test_timesfm_covariate_path_must_declare_return_transform(self):
        record = make_record(A.TIMESFM_MODEL, "covariates")
        record["target_transform"] = "price"
        with self.assertRaisesRegex(ContractError, "3-hour log returns"):
            validate_forecast_record(record)

    def test_non_positive_forecast_is_rejected(self):
        record = make_record(A.CHRONOS_MODEL, "univariate")
        record["point"][0] = 0
        with self.assertRaisesRegex(ContractError, "must be positive"):
            validate_forecast_record(record)

    def test_input_cutoff_cannot_follow_origin(self):
        record = make_record(A.CHRONOS_MODEL, "univariate")
        record["input_end_ts"] = record["origin_ts"] + 1
        with self.assertRaisesRegex(ContractError, "input_end_ts"):
            validate_forecast_record(record)

    def test_stub_revision_rejected_by_default(self):
        record = make_record(A.CHRONOS_MODEL, "univariate")
        self.assertTrue(record["model_revision"].startswith("stub-"))
        with self.assertRaisesRegex(ContractError, "full 40-character"):
            contract.validate_forecast_record(record)

    def test_pinned_sha_passes_strict_default(self):
        for model in A.MODELS:
            record = make_record(model, "covariates")
            record["model_revision"] = A.PINNED_REVISIONS[model]
            self.assertIsNone(contract.validate_forecast_record(record))

    def test_price_unit_required(self):
        record = make_record(A.CHRONOS_MODEL, "univariate")
        record["price_unit"] = "USDT/BTC"
        with self.assertRaisesRegex(ContractError, "price_unit"):
            validate_forecast_record(record)
        del record["price_unit"]
        with self.assertRaisesRegex(ContractError, "price_unit"):
            validate_forecast_record(record)

    def test_return_unit_required_on_log_return_path(self):
        record = make_record(A.TIMESFM_MODEL, "covariates")
        self.assertEqual(record["return_unit"], contract.RETURN_UNIT_LOG_3H)
        record["return_unit"] = "simple return"
        with self.assertRaisesRegex(ContractError, "return_unit"):
            validate_forecast_record(record)

    def test_return_unit_null_on_price_paths(self):
        record = make_record(A.TIMESFM_MODEL, "univariate")
        record["return_unit"] = contract.RETURN_UNIT_LOG_3H
        with self.assertRaisesRegex(ContractError, "return_unit"):
            validate_forecast_record(record)

    def test_adapter_and_contract_constants_agree(self):
        self.assertEqual((A.RECORD_VERSION, A.PRICE_UNIT, A.RETURN_UNIT_LOG_3H),
                         (contract.RECORD_VERSION, contract.PRICE_UNIT, contract.RETURN_UNIT_LOG_3H))

    def test_unregistered_covariate_rejected(self):
        record = make_record(A.CHRONOS_MODEL, "covariates")
        record["covariates"].append("funding_rate")
        with self.assertRaisesRegex(ContractError, "unregistered covariate"):
            validate_forecast_record(record)

    def test_unregistered_dropped_covariate_rejected(self):
        record = make_record(A.TIMESFM_MODEL, "covariates")
        record["covariates_dropped"] = ["funding_rate"]
        with self.assertRaisesRegex(ContractError, "covariates_dropped: unregistered"):
            validate_forecast_record(record)

    def test_registered_covariates_match_adapter(self):
        self.assertEqual(tuple(A.COVARIATES), contract.REGISTERED_COVARIATES)

    def test_altered_absent_shares_rejected(self):
        for key in ("absent_base_weight_share", "absent_effective_weight_share"):
            for delta in (1e-6, -0.01):
                with self.subTest(key=key, delta=delta):
                    record = make_record(A.CHRONOS_MODEL, "univariate")
                    record[key] += delta
                    with self.assertRaisesRegex(ContractError, key):
                        validate_forecast_record(record)

    def test_absent_shares_match_adapter(self):
        self.assertEqual((A.ABSENT_BASE_SHARE, A.ABSENT_EFFECTIVE_SHARE),
                         (contract.ABSENT_BASE_WEIGHT_SHARE, contract.ABSENT_EFFECTIVE_WEIGHT_SHARE))

    def test_composite_weights_version_required_when_composite_used(self):
        for bad in (None, ""):
            with self.subTest(value=bad):
                record = make_record(A.CHRONOS_MODEL, "covariates")
                self.assertIn("composite", record["covariates"])
                record["composite_weights_version"] = bad
                with self.assertRaisesRegex(ContractError, "composite_weights_version"):
                    validate_forecast_record(record)

    def test_model_input_metadata_matches_array_passed_to_model(self):
        rows = make_rows(gap_at=(100, 101))  # interior gap: interpolated in log space, length unchanged
        for gap_rows in (make_rows(), rows):
            for model, variant in [(m, v) for m in A.MODELS for v in A.VARIANTS]:
                with self.subTest(model=model, variant=variant, gaps=gap_rows is rows):
                    backend = StubTimesFM() if model == A.TIMESFM_MODEL else StubChronos()
                    r = A.forecast_record(model, variant, gap_rows, gap_rows[150]["origin_ts"], 24, backend,
                                          dataset_sha256="d" * 64, code_sha="c" * 40)
                    passed = backend.calls[-1][1] if model == A.TIMESFM_MODEL else backend.calls[-1][0]
                    self.assertEqual(r["model_input_length"], len(passed))
                    self.assertEqual(r["model_input_start_ts"], r["origin_ts"] - (len(passed) - 1) * A.STEP_MS)
                    validate_forecast_record(r)
                    if model == A.TIMESFM_MODEL and variant == "covariates":
                        self.assertEqual(len(passed), A.CONTEXT_STEPS - 1)
                        self.assertEqual(r["model_input_start_ts"], r["context_start_ts"] + A.STEP_MS)
                    else:
                        self.assertEqual(len(passed), r["context_length"])

    def test_leading_missing_prices_shorten_log_return_input(self):
        rows = make_rows()
        for i in range(150 - 127, 150 - 120):  # first 7 prices of the window missing
            rows[i]["btc_price"] = None
        backend = StubTimesFM()
        r = A.forecast_record(A.TIMESFM_MODEL, "covariates", rows, rows[150]["origin_ts"], 24, backend,
                              dataset_sha256="d" * 64, code_sha="c" * 40)
        self.assertEqual(r["model_input_length"], len(backend.calls[-1][1]))
        self.assertLess(r["model_input_length"], A.CONTEXT_STEPS - 1)
        validate_forecast_record(r)

    def test_inconsistent_model_input_metadata_rejected(self):
        r = make_record(A.TIMESFM_MODEL, "covariates")
        bad = dict(r, model_input_length=r["context_length"],
                   model_input_start_ts=r["context_start_ts"])
        with self.assertRaisesRegex(ContractError, "model_input_length"):
            validate_forecast_record(bad)
        with self.assertRaisesRegex(ContractError, "model_input_start_ts"):
            validate_forecast_record(dict(r, model_input_start_ts=r["context_start_ts"]))
        price = make_record(A.CHRONOS_MODEL, "univariate")
        with self.assertRaisesRegex(ContractError, "model_input_length"):
            validate_forecast_record(dict(price, model_input_length=127,
                                          model_input_start_ts=price["origin_ts"] - 126 * A.STEP_MS))

    def test_validator_does_not_mutate_record(self):
        record = make_record(A.CHRONOS_MODEL, "covariates")
        before = copy.deepcopy(record)
        validate_forecast_record(record)
        self.assertEqual(record, before)


if __name__ == "__main__":
    unittest.main()
