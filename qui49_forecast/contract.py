"""Versioned QUI-49 G2 forecast-record contract and fail-closed validator.

The validator is deliberately dependency-free so it runs in offline CI.  It validates
the emitted adapter record, not model quality or calibration.
"""
from __future__ import annotations

import math
import re
from collections.abc import Mapping, Sequence
from typing import Any

CONTRACT_VERSION = "qui49-forecast-contract-1.4.0"
RECORD_VERSION = "qui49-forecast-4"
QUANTILE_REPAIR_METHOD = "monotone_rearrangement"
QUANTILE_REPAIR_VERSION = 1
PRICE_UNIT = "USD/BTC"
RETURN_UNIT_LOG_3H = "natural log return per 3h step, ln(P_t / P_(t-3h))"
STEP_MS = 10_800_000
SUPPORTED_HORIZONS = {4, 8}
MODEL_VARIANTS = {
    "timesfm-2.5-200m": {"univariate", "covariates"},
    "chronos-2": {"univariate", "covariates"},
}
CHECKPOINTS = {
    "timesfm-2.5-200m": "google/timesfm-2.5-200m-pytorch",
    "chronos-2": "amazon/chronos-2",
}
ABSENT_SOURCES = ("etfflows", "global", "nasdaq", "sosovalue", "sp500", "yield10y")
REGISTERED_COVARIATES = ("composite", "sv2_score", "evidence_count_24h", "glm24_direction", "technical_score")
# Frozen QUI-48 cohort: share of the six absent sources in the 23-source weight table, rounded to 6 decimals.
ABSENT_BASE_WEIGHT_SHARE = 0.297513
ABSENT_EFFECTIVE_WEIGHT_SHARE = 0.325541
ABSENT_SHARE_TOLERANCE = 5e-7  # half a unit in the 6th decimal
_SHA40 = re.compile(r"^[0-9a-f]{40}$")
_SHA64 = re.compile(r"^[0-9a-f]{64}$")


class ContractError(ValueError):
    """A forecast record violates the QUI-49 interchange contract."""


def _fail(path: str, message: str) -> None:
    raise ContractError(f"{path}: {message}")


def _required(record: Mapping[str, Any], key: str) -> Any:
    if key not in record:
        _fail(key, "required field is missing")
    return record[key]


def _integer(value: Any, path: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        _fail(path, "must be an integer")
    return value


def _number(value: Any, path: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        _fail(path, "must be a finite number")
    result = float(value)
    if not math.isfinite(result):
        _fail(path, "must be a finite number")
    return result


def _string(value: Any, path: str) -> str:
    if not isinstance(value, str) or not value.strip():
        _fail(path, "must be a non-empty string")
    return value


def _string_list(value: Any, path: str) -> list[str]:
    if not isinstance(value, list) or any(not isinstance(x, str) or not x for x in value):
        _fail(path, "must be an array of non-empty strings")
    if len(value) != len(set(value)):
        _fail(path, "must not contain duplicates")
    return value


def _validate_quantile_repair(record, quantiles, width, median_index, horizon) -> None:
    """Monotone rearrangement of crossing Chronos-2 quantiles (owner decision 2026-12-18).

    quantiles_raw and quantile_repair are both null when no raw row crossed. Otherwise quantiles_raw is the
    exact model output, every quantiles row is sorted(raw row) exactly, the counts and the adjustment are
    reproducible from the raw rows, and the 0.5 quantile is identical before and after.
    """
    raw = _required(record, "quantiles_raw")
    repair = _required(record, "quantile_repair")
    if raw is None and repair is None:
        return
    if raw is None or repair is None:
        _fail("quantile_repair", "quantiles_raw and quantile_repair must both be null or both be present")
    if not isinstance(repair, Mapping):
        _fail("quantile_repair", "must be an object")
    if repair.get("method") != QUANTILE_REPAIR_METHOD or repair.get("version") != QUANTILE_REPAIR_VERSION:
        _fail("quantile_repair", f"method/version must be {QUANTILE_REPAIR_METHOD!r} / {QUANTILE_REPAIR_VERSION}")
    if not isinstance(raw, list) or len(raw) != horizon:
        _fail("quantiles_raw", "must contain one raw quantile row per horizon step")
    pairs = steps = 0
    adjustment = 0.0
    for i, (raw_row, row) in enumerate(zip(raw, quantiles)):
        if not isinstance(raw_row, list) or len(raw_row) != width:
            _fail(f"quantiles_raw[{i}]", "row width must equal quantile_levels")
        values = [_number(v, f"quantiles_raw[{i}][{j}]") for j, v in enumerate(raw_row)]
        if any(v <= 0 for v in values):
            _fail(f"quantiles_raw[{i}]", "price quantiles must be positive")
        if sorted(values) != [float(v) for v in row]:
            _fail(f"quantiles[{i}]", "must equal the sorted raw row exactly")
        if values[median_index] != float(row[median_index]):
            _fail(f"quantiles[{i}]", "rearrangement must not move the 0.5 quantile")
        n = sum(1 for a, b in zip(values, values[1:]) if b < a)
        pairs += n
        steps += n > 0
        adjustment = max([adjustment] + [abs(a - float(b)) for a, b in zip(values, row)])
    if pairs == 0:
        _fail("quantiles_raw", "must be null when no raw row crosses")
    if _integer(repair.get("crossed_pairs"), "quantile_repair.crossed_pairs") != pairs:
        _fail("quantile_repair.crossed_pairs", f"must equal the {pairs} crossing pairs in quantiles_raw")
    if _integer(repair.get("crossed_steps"), "quantile_repair.crossed_steps") != steps:
        _fail("quantile_repair.crossed_steps", f"must equal the {steps} crossing steps in quantiles_raw")
    if _number(repair.get("max_abs_adjustment"), "quantile_repair.max_abs_adjustment") != adjustment:
        _fail("quantile_repair.max_abs_adjustment", "must equal the largest |repaired - raw| value")


def validate_forecast_record(record: Mapping[str, Any], *, allow_test_stub: bool = False) -> None:
    """Raise ContractError on the first invalid field; return None for a valid record.

    Strict by default: model_revision must be a full 40-character commit SHA. Only stub-only unit tests
    may pass allow_test_stub=True to accept a "stub-" revision; real-model paths must never set it.
    """
    if not isinstance(record, Mapping):
        _fail("$", "record must be a mapping")

    if _required(record, "record_version") != RECORD_VERSION:
        _fail("record_version", f"must equal {RECORD_VERSION!r}")
    model = _string(_required(record, "model"), "model")
    if model not in MODEL_VARIANTS:
        _fail("model", f"unsupported model {model!r}")
    variant = _string(_required(record, "variant"), "variant")
    if variant not in MODEL_VARIANTS[model]:
        _fail("variant", f"unsupported variant {variant!r}")
    if _required(record, "asset") != "BTC":
        _fail("asset", "G2 contract currently supports BTC only")

    checkpoint = _string(_required(record, "model_checkpoint"), "model_checkpoint")
    if checkpoint != CHECKPOINTS[model]:
        _fail("model_checkpoint", f"expected {CHECKPOINTS[model]!r}")
    revision = _string(_required(record, "model_revision"), "model_revision")
    if not _SHA40.fullmatch(revision) and not (allow_test_stub and revision.startswith("stub-")):
        _fail("model_revision", "must be a full 40-character lowercase commit SHA")
    runtime = _required(record, "runtime")
    if not isinstance(runtime, Mapping) or not runtime:
        _fail("runtime", "must be a non-empty package-version mapping")
    for package, version in runtime.items():
        _string(package, "runtime package")
        if version is not None:
            _string(version, f"runtime.{package}")

    config = _required(record, "model_config")
    if config is not None and not isinstance(config, Mapping):
        _fail("model_config", "must be an object or null")
    code_sha = _string(_required(record, "code_sha"), "code_sha")
    if not _SHA40.fullmatch(code_sha):
        _fail("code_sha", "must be a full 40-character lowercase commit SHA")
    dataset_sha = _string(_required(record, "dataset_sha256"), "dataset_sha256")
    if not _SHA64.fullmatch(dataset_sha):
        _fail("dataset_sha256", "must be a 64-character lowercase SHA-256")

    origin = _integer(_required(record, "origin_ts"), "origin_ts")
    input_end = _integer(_required(record, "input_end_ts"), "input_end_ts")
    if input_end > origin:
        _fail("input_end_ts", "must not be later than forecast origin")
    step = _integer(_required(record, "step_ms"), "step_ms")
    if step != STEP_MS:
        _fail("step_ms", f"must equal the 3-hour grid ({STEP_MS})")
    horizon = _integer(_required(record, "horizon_steps"), "horizon_steps")
    if horizon not in SUPPORTED_HORIZONS:
        _fail("horizon_steps", "must be 4 (12h) or 8 (24h)")
    targets = _required(record, "target_ts")
    if not isinstance(targets, list) or len(targets) != horizon:
        _fail("target_ts", "length must equal horizon_steps")
    expected_targets = [origin + (i + 1) * step for i in range(horizon)]
    if targets != expected_targets:
        _fail("target_ts", "must be the consecutive 3-hour timestamps after origin_ts")

    context_length = _integer(_required(record, "context_length"), "context_length")
    context_start = _integer(_required(record, "context_start_ts"), "context_start_ts")
    if context_length < 2 or context_start != origin - (context_length - 1) * step:
        _fail("context_start_ts", "must describe a contiguous context ending at origin_ts")
    # context_* is the price-anchor window; model_input_* is the series actually passed to the model.
    input_length = _integer(_required(record, "model_input_length"), "model_input_length")
    input_start = _integer(_required(record, "model_input_start_ts"), "model_input_start_ts")
    if input_length < 2 or input_start != origin - (input_length - 1) * step:
        _fail("model_input_start_ts", "must describe a contiguous model input ending at origin_ts")
    if model == "timesfm-2.5-200m" and variant == "covariates":
        # n prices give at most n-1 returns; leading missing prices are trimmed, never imputed
        if input_length > context_length - 1:
            _fail("model_input_length", "log-return input cannot exceed context_length - 1")
    elif input_length != context_length:
        _fail("model_input_length", "price-space model input must equal the price context")
    if _required(record, "price_unit") != PRICE_UNIT:
        _fail("price_unit", f"must equal {PRICE_UNIT!r}")
    price_at_origin = _number(_required(record, "price_at_origin"), "price_at_origin")
    if price_at_origin <= 0:
        _fail("price_at_origin", "must be positive")

    transform = _string(_required(record, "target_transform"), "target_transform")
    inverse = record.get("inverse_transform")
    predicted_returns = record.get("predicted_log_returns")
    if model == "timesfm-2.5-200m" and variant == "covariates":
        if transform != "log_return_3h":
            _fail("target_transform", "TimesFM covariates must forecast 3-hour log returns")
        if inverse != "price_at_origin * exp(cumsum(predicted 3h log returns))":
            _fail("inverse_transform", "unexpected log-return inverse transform")
        if not isinstance(predicted_returns, list) or len(predicted_returns) != horizon:
            _fail("predicted_log_returns", "must contain one return per horizon step")
        for i, value in enumerate(predicted_returns):
            _number(value, f"predicted_log_returns[{i}]")
        if _required(record, "return_unit") != RETURN_UNIT_LOG_3H:
            _fail("return_unit", f"must equal {RETURN_UNIT_LOG_3H!r}")
    else:
        if _required(record, "return_unit") is not None:
            _fail("return_unit", "must be null for price-space paths")
        if transform != "price" or inverse is not None or predicted_returns is not None:
            _fail("target_transform", "this model path must remain in price space")

    point = _required(record, "point")
    if not isinstance(point, list) or len(point) != horizon:
        _fail("point", "must contain one forecast value per horizon step")
    for i, value in enumerate(point):
        if _number(value, f"point[{i}]") <= 0:
            _fail(f"point[{i}]", "price forecast must be positive")

    levels = record.get("quantile_levels")
    quantiles = record.get("quantiles")
    if model == "chronos-2":
        if not isinstance(levels, list) or len(levels) < 2:
            _fail("quantile_levels", "Chronos-2 requires ordered quantile levels")
        parsed_levels = [_number(v, f"quantile_levels[{i}]") for i, v in enumerate(levels)]
        if any(not 0 < q < 1 for q in parsed_levels) or any(
            b <= a for a, b in zip(parsed_levels, parsed_levels[1:])
        ):
            _fail("quantile_levels", "must be strictly increasing probabilities in (0, 1)")
        if 0.5 not in parsed_levels:
            _fail("quantile_levels", "must include the median level 0.5")
        if not isinstance(quantiles, list) or len(quantiles) != horizon:
            _fail("quantiles", "must contain one quantile row per horizon step")
        median_index = parsed_levels.index(0.5)
        for i, row in enumerate(quantiles):
            if not isinstance(row, list) or len(row) != len(parsed_levels):
                _fail(f"quantiles[{i}]", "row width must equal quantile_levels")
            values = [_number(v, f"quantiles[{i}][{j}]") for j, v in enumerate(row)]
            if any(v <= 0 for v in values):
                _fail(f"quantiles[{i}]", "price quantiles must be positive")
            if any(b < a for a, b in zip(values, values[1:])):
                _fail(f"quantiles[{i}]", "quantile values must be non-decreasing")
            if not math.isclose(_number(point[i], f"point[{i}]"), values[median_index], rel_tol=1e-10):
                _fail(f"point[{i}]", "must equal the 0.5 quantile")
        _validate_quantile_repair(record, quantiles, len(parsed_levels), median_index, horizon)
    elif levels is not None or quantiles is not None:
        _fail("quantiles", "TimesFM point forecasts must not claim quantile outputs")
    elif _required(record, "quantiles_raw") is not None or _required(record, "quantile_repair") is not None:
        _fail("quantiles_raw", "TimesFM records carry no quantiles, raw or repaired")

    covariates = _string_list(_required(record, "covariates"), "covariates")
    dropped = _string_list(_required(record, "covariates_dropped"), "covariates_dropped")
    if set(covariates) & set(dropped):
        _fail("covariates_dropped", "a covariate cannot be both used and dropped")
    if (set(covariates) | set(dropped)) & set(ABSENT_SOURCES):
        _fail("covariates", "the six unavailable source streams must never be imputed or used")
    for key, names in (("covariates", covariates), ("covariates_dropped", dropped)):
        unregistered = sorted(set(names) - set(REGISTERED_COVARIATES))
        if unregistered:
            _fail(key, f"unregistered covariate(s) {unregistered}; allowed: {list(REGISTERED_COVARIATES)}")
    mode = record.get("covariate_mode")
    if variant == "univariate":
        if covariates or dropped or mode is not None:
            _fail("covariates", "univariate records must not contain covariates or a covariate mode")
    else:
        expected_mode = "lagged_known_future" if model == "timesfm-2.5-200m" else "past_only"
        if mode != expected_mode:
            _fail("covariate_mode", f"must equal {expected_mode!r}")
        if not covariates:
            _fail("covariates", "covariate variant must identify at least one used covariate")
    filled = _required(record, "covariates_filled")
    if not isinstance(filled, Mapping):
        _fail("covariates_filled", "must be an object")
    for key, value in filled.items():
        if key not in covariates or _integer(value, f"covariates_filled.{key}") < 0:
            _fail(f"covariates_filled.{key}", "must be a non-negative count for a used covariate")
    missing = _required(record, "missing_inputs")
    if not isinstance(missing, Mapping):
        _fail("missing_inputs", "must be an object")
    for key, value in missing.items():
        if _integer(value, f"missing_inputs.{key}") < 0:
            _fail(f"missing_inputs.{key}", "must be a non-negative count")

    absent = _required(record, "absent_sources")
    if absent != list(ABSENT_SOURCES):
        _fail("absent_sources", "must disclose the six frozen unavailable sources in canonical order")
    for key, registered in (("absent_base_weight_share", ABSENT_BASE_WEIGHT_SHARE),
                            ("absent_effective_weight_share", ABSENT_EFFECTIVE_WEIGHT_SHARE)):
        share = _number(_required(record, key), key)
        if abs(share - registered) > ABSENT_SHARE_TOLERANCE:
            _fail(key, f"must equal the frozen QUI-48 value {registered} (tolerance {ABSENT_SHARE_TOLERANCE})")
    weights_version = _required(record, "composite_weights_version")
    if "composite" in covariates:
        _string(weights_version, "composite_weights_version")
    elif weights_version is not None:
        _fail("composite_weights_version", "must be null when composite is not used")

    if model == "timesfm-2.5-200m" and variant == "covariates":
        xreg = _required(record, "xreg")
        if not isinstance(xreg, Mapping) or xreg.get("mode") != "xreg + timesfm":
            _fail("xreg", "must disclose the registered TimesFM XReg mode")
        if _number(xreg.get("ridge"), "xreg.ridge") != 1.0:
            _fail("xreg.ridge", "must equal the pre-registered value 1.0")
    elif _required(record, "xreg") is not None:
        _fail("xreg", "must be null outside the TimesFM covariate path")

    return None
