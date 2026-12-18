"""QUI-49 forecast contract conformance tests; all model execution is stubbed."""
import copy
import unittest

from qui49_forecast import adapters as A
from qui49_forecast.contract import ContractError, validate_forecast_record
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

    def test_validator_does_not_mutate_record(self):
        record = make_record(A.CHRONOS_MODEL, "covariates")
        before = copy.deepcopy(record)
        validate_forecast_record(record)
        self.assertEqual(record, before)


if __name__ == "__main__":
    unittest.main()
