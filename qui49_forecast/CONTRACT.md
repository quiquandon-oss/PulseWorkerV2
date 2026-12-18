# QUI-49 G2 forecast record contract

**Contract:** `qui49-forecast-contract-1.3.0`  
**Record version:** `qui49-forecast-3`  
**Status:** Research-only interchange contract; not a production or trading interface.

## Purpose

This contract defines the JSON object emitted by `qui49_forecast.adapters.forecast_record`. It is shared by TimesFM 2.5 and Chronos-2, for both univariate and covariate variants, at 12-hour and 24-hour horizons. `validate_forecast_record(record, *, allow_test_stub=False)` returns `None` for a valid record and raises `ContractError` with a field-qualified explanation otherwise. The default is strict.

The validator is dependency-free and does not load model weights, access a database, call a service, or score forecast quality.

## Required provenance and identity

- `asset`: currently exactly `BTC`.
- `model`, `variant`, `model_checkpoint`: one of the two registered models and its exact checkpoint identifier.
- `model_revision`: immutable 40-character lowercase Hugging Face commit SHA. A `stub-` revision is accepted only when the caller passes `allow_test_stub=True`, which only stub-model unit tests do. The smoke CLI has no switch to accept stub revisions: it always uses the strict default and additionally requires the exact pinned SHA.
- `runtime`: package-to-version mapping, with unavailable optional package metadata represented as null.
- `model_config`: model runtime configuration object or null.
- `code_sha`: 40-character lowercase Git commit SHA.
- `dataset_sha256`: 64-character lowercase SHA-256 of the exact G1 dataset bytes.
- `record_version`: `qui49-forecast-3`.

## Time and target semantics

- All timestamps are Unix epoch milliseconds (UTC).
- The grid is exactly 3 hours (`step_ms = 10800000`).
- `origin_ts` is the forecast origin. `input_end_ts` is the latest input-data timestamp and must not exceed the origin.
- `target_ts` contains exactly one timestamp per step, beginning one grid step after origin.
- `context_start_ts` and `context_length` describe the contiguous price-anchor context ending at origin.
- `model_input_start_ts` and `model_input_length` describe the series actually passed to the model, also ending at origin. On price paths they equal the context. On the TimesFM log-return path the input has at most `context_length - 1` returns (128 prices give 127 returns), and fewer if leading prices are missing, because leading gaps are trimmed, never imputed.
- Supported horizons are 4 steps (12 hours) and 8 steps (24 hours).

## Units and target transformations

- `price_unit` is required and must equal `USD/BTC`. `price_at_origin`, `point`, and Chronos quantiles are positive values in that unit.
- `return_unit` is required. On the TimesFM covariate path it must equal `natural log return per 3h step, ln(P_t / P_(t-3h))` and describes `predicted_log_returns`; on every price-space path it must be null.
- TimesFM univariate and both Chronos variants forecast price levels (`target_transform = "price"`).
- TimesFM covariates forecasts 3-hour log returns (`target_transform = "log_return_3h"`) and reconstructs price as `price_at_origin * exp(cumsum(predicted_log_returns))`.
- `predicted_log_returns` is present only for the TimesFM covariate path and has one value per horizon step.
- TimesFM emits point forecasts only. It must not be presented as a quantile/probability distribution.
- Chronos quantile levels are strictly increasing probabilities in (0,1), include 0.5, and each row is non-decreasing. The `point` value equals the 0.5 quantile.

## Covariates and missing data

- Univariate records have no used or dropped covariates and no covariate mode.
- Chronos covariates are `past_only`; TimesFM XReg covariates are `lagged_known_future`.
- `covariates` and `covariates_dropped` may only name the five registered covariates: `composite`, `sv2_score`, `evidence_count_24h`, `glm24_direction`, `technical_score`. Any other name fails.
- `covariates`, `covariates_dropped`, `covariates_filled`, and `missing_inputs` disclose availability and handling.
- The six frozen unavailable streams — `etfflows`, `global`, `nasdaq`, `sosovalue`, `sp500`, `yield10y` — must remain absent. They must never be inserted as zero or listed as used covariates.
- `absent_base_weight_share` and `absent_effective_weight_share` disclose their weight shares. These are shares, not observed values. For the frozen QUI-48 cohort they must equal `0.297513` and `0.325541` (6-decimal rounding; tolerance 5e-7).
- `composite_weights_version` must be a non-empty string when the composite covariate is used, and null otherwise.

## Model-specific requirements

- TimesFM covariate records disclose `xreg.mode = "xreg + timesfm"` and the pre-registered `ridge = 1.0`.
- All other paths have `xreg = null`.
- The contract checks structural validity and provenance only. It does not assert accuracy, calibration, model superiority, statistical significance, or production readiness.

## Integration and CI

The smoke runner always imports `validate_forecast_record` and validates every emitted record. There is no unvalidated mode: if the contract cannot be imported, smoke exits non-zero before running any model. Any invalid record or refusal must leave the smoke job non-zero. Preserve the existing stub-only tests and add the contract conformance tests in `tests/test_contract.py`.

This package is a research-only deliverable. It does not authorize merge, production reads/writes, model activation, scheduling, deployment, secret changes, historical backfill, or reweighting.
