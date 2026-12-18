"""QUI-49 G2: TimesFM 2.5 and Chronos-2 adapters over the point-in-time G1 dataset.

Four variants: {timesfm-2.5-200m, chronos-2} x {univariate, covariates}. Each forecast uses only
dataset rows whose origin_ts is at or before the forecast origin, on the dataset's 3-hour grid.

Covariates:
- chronos-2 uses native past-only covariates (missing values stay NaN; the model handles NaN).
  No future covariate value is ever passed: covariate_mode = "past_only".
- timesfm-2.5 XReg needs covariate values over the horizon too and does not accept NaN. Every
  covariate is lagged by the horizon (value at t is the covariate at t - horizon), so the values the
  model treats as "future" are already known at the origin: covariate_mode = "lagged_known_future".
  Missing values in that window are filled with the window mean of the observed values (all known at
  the origin) and a 0/1 "<name>__missing" indicator is added; never zero-filled. A covariate with no
  observed value in the window is dropped and listed in covariates_dropped.

Target transformation (pre-registered 2026-12-17, QUI-49 G2, before any scoring):
- every variant except timesfm-2.5/covariates forecasts the BTC price itself (target_transform "price");
- timesfm-2.5/covariates forecasts 3-hour log returns r_t = ln(P_t / P_(t-3h)) with XReg in the
  library-default mode "xreg + timesfm" and ridge 1.0 (fixed a priori, not tuned), and reconstructs
  prices as P_hat(origin + k*3h) = P_origin * exp(r_hat_1 + ... + r_hat_k) (target_transform
  "log_return_3h"). Interior price gaps in the context are linearly interpolated in log space (the same
  interpolation TimesFM applies to a price context internally) and counted in missing_inputs. The level
  regression of price on covariates was dropped: on the frozen data it extrapolated the context trend
  (first-step jumps of -8 % / +7 %). TimesFM gives point forecasts only, so no quantile is transformed.

Model identity: the runtime package is timesfm==3.0.2, which ships the TimesFM 2.5 model class
(TimesFM_2p5_200M_torch); the model loaded is the TimesFM 2.5 checkpoint google/timesfm-2.5-200m-pytorch
at the pinned revision below, never a TimesFM 3.0 model. Both checkpoints are loaded at pinned Hugging
Face revisions and the loader fails closed if the revision on disk is not exactly the pin.

The six sources that are never ok in the frozen snapshot are not covariates and are never imputed;
every record discloses their share of the QUI-48 weights.
"""
from __future__ import annotations

import math
from typing import Any, Callable, Protocol

from .dataset import QUI48_WEIGHTS

STEP_MS = 3 * 3_600_000
CONTEXT_STEPS = 128  # same context length as EXP-004/EXP-008 (here 128 x 3 h = 16 days)
HORIZON_STEPS = {12: 4, 24: 8}
RECORD_VERSION = "qui49-forecast-4"
QUANTILE_REPAIR_METHOD = "monotone_rearrangement"
QUANTILE_REPAIR_VERSION = 1
PRICE_UNIT = "USD/BTC"
RETURN_UNIT_LOG_3H = "natural log return per 3h step, ln(P_t / P_(t-3h))"
COVARIATES = ("composite", "sv2_score", "evidence_count_24h", "glm24_direction", "technical_score")
ABSENT_SOURCES = ("etfflows", "global", "nasdaq", "sosovalue", "sp500", "yield10y")
TIMESFM_MODEL = "timesfm-2.5-200m"
TIMESFM_CHECKPOINT = "google/timesfm-2.5-200m-pytorch"
TIMESFM_REVISION = "1d952420fba87f3c6dee4f240de0f1a0fbc790e3"  # HF main since 2025-10-02; EXP-004 cache
CHRONOS_MODEL = "chronos-2"
CHRONOS_MODEL_ID = "amazon/chronos-2"
CHRONOS_REVISION = "29ec3766d36d6f73f0696f85560a422f50e8498c"  # EXP-008 pin
CHRONOS_QUANTILE_LEVELS = [0.01, 0.05, 0.1, 0.15, 0.2, 0.25, 0.3, 0.35, 0.4, 0.45, 0.5,
                           0.55, 0.6, 0.65, 0.7, 0.75, 0.8, 0.85, 0.9, 0.95, 0.99]
XREG_RIDGE = 1.0  # fixed a priori: indicator columns can be constant inside one window
XREG_MODE = "xreg + timesfm"  # library default, fixed a priori; applied to log returns, not price levels
TARGET_PRICE = "price"
TARGET_LOG_RETURN = "log_return_3h"
INVERSE_LOG_RETURN = "price_at_origin * exp(cumsum(predicted 3h log returns))"
MODELS = (TIMESFM_MODEL, CHRONOS_MODEL)
PINNED_REVISIONS = {TIMESFM_MODEL: TIMESFM_REVISION, CHRONOS_MODEL: CHRONOS_REVISION}
VARIANTS = ("univariate", "covariates")


class AdapterError(ValueError):
    """Raised when a forecast cannot be made point-in-time correctly; nothing is emitted."""


def _absent_shares() -> tuple[float, float]:
    base = sum(w for w, _ in QUI48_WEIGHTS.values())
    eff = sum(w * c for w, c in QUI48_WEIGHTS.values())
    return (round(sum(QUI48_WEIGHTS[s][0] for s in ABSENT_SOURCES) / base, 6),
            round(sum(QUI48_WEIGHTS[s][0] * QUI48_WEIGHTS[s][1] for s in ABSENT_SOURCES) / eff, 6))


ABSENT_BASE_SHARE, ABSENT_EFFECTIVE_SHARE = _absent_shares()


def _num(v) -> float:
    return float("nan") if v is None else float(v)


def window(rows: list[dict[str, Any]], origin_ts: int, length: int) -> list[dict[str, Any]]:
    """The `length` grid rows ending exactly at origin_ts. Only rows at or before the origin are looked at."""
    past = [r for r in rows if r["origin_ts"] <= origin_ts]
    if not past or past[-1]["origin_ts"] != origin_ts:
        raise AdapterError(f"origin {origin_ts} is not a dataset origin")
    past.sort(key=lambda r: r["origin_ts"])
    win = past[-length:]
    if len(win) < length:
        raise AdapterError(f"origin {origin_ts}: only {len(win)} of {length} context steps available")
    for a, b in zip(win, win[1:]):
        if b["origin_ts"] - a["origin_ts"] != STEP_MS:
            raise AdapterError(f"origin {origin_ts}: context is not a contiguous 3-hour grid")
    return win


# ---------------------------------------------------------------- backends (injectable; real ones load lazily)

class TimesFMBackend(Protocol):
    revision: str
    runtime: dict[str, str | None]

    def point(self, context: list[float], horizon: int) -> list[float]: ...

    def point_with_xreg(self, context: list[float], dynamic: dict[str, list[float]], horizon: int) -> list[float]: ...


class ChronosBackend(Protocol):
    revision: str
    runtime: dict[str, str | None]
    quantile_levels: list[float]

    def quantiles(self, target: list[float], past_covariates: dict[str, list[float]] | None,
                  horizon: int) -> list[list[float]]: ...


_DISTRIBUTIONS = {"chronos": "chronos-forecasting", "sklearn": "scikit-learn"}


def _versions(*names: str) -> dict[str, str | None]:
    """Installed distribution versions (timesfm has no __version__ attribute, so read package metadata)."""
    from importlib.metadata import PackageNotFoundError, version
    out = {}
    for n in names:
        try:
            out[n] = version(_DISTRIBUTIONS.get(n, n))
        except PackageNotFoundError:
            out[n] = None
    return out


def forecast_tail(values, horizon: int) -> list[float]:
    """Return the future forecast tail when TimesFM also returns an in-sample backcast.

    With ForecastConfig(return_backcast=True), forecast() places the backcast before the
    requested future horizon. Selecting the prefix silently returns historical fitted values.
    Fail closed if the backend returns fewer than the requested future steps.
    """
    if isinstance(horizon, bool) or not isinstance(horizon, int) or horizon <= 0:
        raise AdapterError(f"invalid TimesFM forecast horizon: {horizon!r}")
    result = list(values)
    if len(result) < horizon:
        raise AdapterError(
            f"TimesFM returned {len(result)} values; {horizon} future forecast values are required"
        )
    return [float(value) for value in result[-horizon:]]


class RealTimesFM:
    """timesfm 3.0.2 with the EXP-004 ForecastConfig, plus return_backcast=True (required by XReg)."""

    def __init__(self):
        import numpy as np
        import timesfm
        import torch
        torch.set_float32_matmul_precision("high")
        self._np = np
        self.model = timesfm.TimesFM_2p5_200M_torch.from_pretrained(TIMESFM_CHECKPOINT, revision=TIMESFM_REVISION)
        self.config = dict(max_context=CONTEXT_STEPS, max_horizon=256, normalize_inputs=True,
                           use_continuous_quantile_head=False, force_flip_invariance=True, infer_is_positive=True,
                           fix_quantile_crossing=True, return_backcast=True)
        self.model.compile(timesfm.ForecastConfig(**self.config))
        self.revision = verified_revision(TIMESFM_CHECKPOINT, TIMESFM_REVISION)
        self.runtime = _versions("timesfm", "torch", "numpy", "jax", "sklearn")

    def point(self, context, horizon):
        pts, _ = self.model.forecast(horizon=horizon, inputs=[self._np.asarray(context, dtype=float)])
        if len(pts) == 0 or len(pts[0]) == 0:
            raise AdapterError("TimesFM returned an empty point forecast")
        return forecast_tail(pts[0], horizon)

    def point_with_xreg(self, context, dynamic, horizon):
        out, _ = self.model.forecast_with_covariates(
            inputs=[self._np.asarray(context, dtype=float)],
            dynamic_numerical_covariates={k: [list(map(float, v))] for k, v in dynamic.items()},
            xreg_mode=XREG_MODE, ridge=XREG_RIDGE, force_on_cpu=True)
        return [float(v) for v in out[0][:horizon]]


class RealChronos:
    def __init__(self, revision: str = CHRONOS_REVISION):
        import numpy as np
        from chronos import Chronos2Pipeline
        self._np = np
        self.pipeline = Chronos2Pipeline.from_pretrained(CHRONOS_MODEL_ID, device_map="cpu", revision=revision)
        trained = {round(float(q), 6) for q in (getattr(self.pipeline, "quantiles", None) or [])}
        if not set(CHRONOS_QUANTILE_LEVELS) <= trained:
            raise AdapterError("Chronos-2 training quantiles do not include every stored level")
        self.quantile_levels = list(CHRONOS_QUANTILE_LEVELS)
        self.revision = verified_revision(CHRONOS_MODEL_ID, revision)
        self.config = {"quantile_levels": self.quantile_levels, "device_map": "cpu"}
        self.runtime = _versions("chronos", "torch", "transformers", "numpy")

    def quantiles(self, target, past_covariates, horizon):
        np = self._np
        item: Any = np.asarray(target, dtype="float32")
        if past_covariates:
            item = {"target": item, "past_covariates": {k: np.asarray(v, dtype="float32")
                                                        for k, v in past_covariates.items()}}
        q, _ = self.pipeline.predict_quantiles([item], prediction_length=horizon,
                                               quantile_levels=self.quantile_levels)
        arr = q[0][0]
        if tuple(arr.shape) != (horizon, len(self.quantile_levels)):
            raise AdapterError(f"unexpected Chronos-2 output shape {tuple(arr.shape)}")
        return [[float(v) for v in step] for step in arr]


def verified_revision(repo: str, pinned: str, resolve=None) -> str:
    """The snapshot actually on disk for `repo` must be exactly `pinned`; otherwise refuse (fail closed)."""
    got = (resolve or _hf_revision)(repo, pinned)
    if got != pinned:
        raise AdapterError(f"{repo}: loaded revision {got!r} is not the pinned revision {pinned}")
    return got


def _hf_revision(repo: str, revision: str | None = None) -> str | None:
    try:
        from pathlib import Path

        from huggingface_hub import snapshot_download
        sha = Path(snapshot_download(repo, revision=revision, local_files_only=True)).name
        return sha if len(sha) == 40 else None
    except Exception:
        return None


# ---------------------------------------------------------------- record assembly

def _lagged_covariates(rows, origin_ts, horizon, length=CONTEXT_STEPS):
    """XReg inputs for TimesFM: each covariate lagged by `horizon` steps over context + horizon positions.

    Position i (0 .. length + horizon - 1) stands for time context_start + i*STEP and carries the
    covariate observed `horizon` steps earlier, i.e. dataset row i of the length + horizon rows ending
    at the origin. Every value used is therefore known at the origin.
    """
    win = window(rows, origin_ts, length + horizon)
    dynamic, used, dropped, filled = {}, [], [], {}
    for name in COVARIATES:
        vals = [_num(r.get(name)) for r in win]
        observed = [v for v in vals if not math.isnan(v)]
        if not observed:
            dropped.append(name)
            continue
        mean = sum(observed) / len(observed)
        n_missing = len(vals) - len(observed)
        dynamic[name] = [mean if math.isnan(v) else v for v in vals]
        if n_missing:
            dynamic[f"{name}__missing"] = [1.0 if math.isnan(v) else 0.0 for v in vals]
            filled[name] = n_missing
        used.append(name)
    return dynamic, used, dropped, filled


def log_returns(prices: list[float]) -> tuple[list[float], int]:
    """3-hour log returns of a price context. Interior gaps are linearly interpolated in log space, leading
    gaps are trimmed; returns (returns, number of interpolated prices). The last price must be present."""
    if math.isnan(prices[-1]):
        raise AdapterError("no price at the origin")
    first = next(i for i, v in enumerate(prices) if not math.isnan(v))
    logs = [math.log(v) if not math.isnan(v) else float("nan") for v in prices[first:]]
    filled = 0
    i = 0
    while i < len(logs):
        if math.isnan(logs[i]):
            j = i
            while math.isnan(logs[j]):
                j += 1
            a, b = logs[i - 1], logs[j]
            for k in range(i, j):
                logs[k] = a + (b - a) * (k - i + 1) / (j - i + 1)
                filled += 1
            i = j
        i += 1
    return [b - a for a, b in zip(logs, logs[1:])], filled


def forecast_record(model: str, variant: str, rows: list[dict[str, Any]], origin_ts: int, horizon_hours: int,
                    backend, *, dataset_sha256: str, code_sha: str) -> dict[str, Any]:
    if model not in MODELS or variant not in VARIANTS:
        raise AdapterError(f"unknown model/variant {model}/{variant}")
    if horizon_hours not in HORIZON_STEPS:
        raise AdapterError(f"unsupported horizon {horizon_hours}h")
    horizon = HORIZON_STEPS[horizon_hours]
    rows = sorted((r for r in rows if r["origin_ts"] <= origin_ts), key=lambda r: r["origin_ts"])
    ctx = window(rows, origin_ts, CONTEXT_STEPS)
    origin_row = ctx[-1]
    if origin_row.get("btc_price") is None:
        raise AdapterError(f"origin {origin_ts} has no BTC price: no anchor, no forecast")
    target = [_num(r.get("btc_price")) for r in ctx]
    missing_inputs = {"btc_price": sum(math.isnan(v) for v in target)}
    covariates_used: list[str] = []
    covariates_dropped: list[str] = []
    covariates_filled: dict[str, int] = {}
    mode = None
    quantile_levels = quantiles = quantiles_raw = quantile_repair = None
    target_transform, inverse_transform, predicted_returns = TARGET_PRICE, None, None
    model_input_length = len(target)  # series actually passed to the model

    if model == TIMESFM_MODEL:
        if variant == "univariate":
            point = backend.point(target, horizon)
        else:
            mode = "lagged_known_future"
            target_transform, inverse_transform = TARGET_LOG_RETURN, INVERSE_LOG_RETURN
            returns, interpolated = log_returns(target)
            model_input_length = len(returns)
            missing_inputs["btc_price_interpolated"] = interpolated
            dynamic, covariates_used, covariates_dropped, covariates_filled = _lagged_covariates(
                rows, origin_ts, horizon, len(returns))
            if not covariates_used:
                raise AdapterError(f"origin {origin_ts}: no covariate observed in the window")
            predicted_returns = backend.point_with_xreg(returns, dynamic, horizon)
            if len(predicted_returns) != horizon or not all(math.isfinite(v) for v in predicted_returns):
                raise AdapterError(f"{model}/{variant}: non-finite or wrong-length return forecast")
            p0, acc, point = float(origin_row["btc_price"]), 0.0, []
            for r in predicted_returns:
                acc += r
                point.append(p0 * math.exp(acc))
            for name in covariates_used:
                missing_inputs[name] = covariates_filled.get(name, 0)
    else:
        past = None
        if variant == "covariates":
            mode = "past_only"
            past = {}
            for name in COVARIATES:
                vals = [_num(r.get(name)) for r in ctx]
                if all(math.isnan(v) for v in vals):
                    covariates_dropped.append(name)
                    continue
                past[name] = vals
                covariates_used.append(name)
                missing_inputs[name] = sum(math.isnan(v) for v in vals)
            if not covariates_used:
                raise AdapterError(f"origin {origin_ts}: no covariate observed in the context")
        quantile_levels = list(backend.quantile_levels)
        quantiles, quantiles_raw, quantile_repair = rearrange_quantiles(
            backend.quantiles(target, past, horizon), quantile_levels.index(0.5), origin_ts)
        point = [step[quantile_levels.index(0.5)] for step in quantiles]

    if len(point) != horizon or not all(math.isfinite(v) for v in point):
        raise AdapterError(f"{model}/{variant}: non-finite or wrong-length forecast")
    return {
        "record_version": RECORD_VERSION,
        "model": model,
        "variant": variant,
        "covariates": covariates_used,
        "covariate_mode": mode,
        "covariates_dropped": covariates_dropped,
        "covariates_filled": covariates_filled,
        "xreg": {"mode": XREG_MODE, "ridge": XREG_RIDGE} if model == TIMESFM_MODEL and variant == "covariates" else None,
        "target_transform": target_transform,
        "inverse_transform": inverse_transform,
        "predicted_log_returns": predicted_returns,
        "price_unit": PRICE_UNIT,
        "return_unit": RETURN_UNIT_LOG_3H if predicted_returns is not None else None,
        "composite_weights_version": origin_row.get("composite_weights_version") if "composite" in covariates_used else None,
        "origin_ts": origin_ts,
        "input_end_ts": origin_ts - int(origin_row["price_age_ms"]),
        "price_at_origin": float(origin_row["btc_price"]),
        "step_ms": STEP_MS,
        "horizon_steps": horizon,
        "target_ts": [origin_ts + (k + 1) * STEP_MS for k in range(horizon)],
        "point": point,
        "quantile_levels": quantile_levels,
        "quantiles": quantiles,
        "quantiles_raw": quantiles_raw,
        "quantile_repair": quantile_repair,
        "context_length": CONTEXT_STEPS,
        "context_start_ts": ctx[0]["origin_ts"],
        "model_input_length": model_input_length,
        "model_input_start_ts": origin_ts - (model_input_length - 1) * STEP_MS,
        "missing_inputs": missing_inputs,
        "absent_sources": list(ABSENT_SOURCES),
        "absent_base_weight_share": ABSENT_BASE_SHARE,
        "absent_effective_weight_share": ABSENT_EFFECTIVE_SHARE,
        "dataset_sha256": dataset_sha256,
        "code_sha": code_sha,
        "asset": "BTC",
        "model_checkpoint": TIMESFM_CHECKPOINT if model == TIMESFM_MODEL else CHRONOS_MODEL_ID,
        "model_revision": backend.revision,
        "model_config": getattr(backend, "config", None),
        "runtime": backend.runtime,
    }


def rearrange_quantiles(raw_rows, median_index: int, origin_ts: int):
    """Pre-registered treatment of crossing Chronos-2 quantiles (owner decision 2026-12-18, QUI-49 G3).

    Monotone rearrangement (Chernozhukov, Fernandez-Val & Galichon 2010): each step's quantile row is
    sorted into non-decreasing order, independently per step. Rows are never mixed across steps.
    Returns (quantiles, quantiles_raw, quantile_repair). When no row crosses, the rows are returned
    unchanged and quantiles_raw / quantile_repair are None. When a row crosses, quantiles_raw keeps the
    exact model rows and quantile_repair records what changed. The median (and so the point forecast)
    must be unchanged by the sort: if any crossing row would move it, the forecast is refused with
    "median_crossing", never altered.
    """
    raw = [[float(v) for v in row] for row in raw_rows]
    crossed_pairs = crossed_steps = 0
    for row in raw:
        n = sum(1 for a, b in zip(row, row[1:]) if b < a)
        crossed_pairs += n
        crossed_steps += n > 0
    if not crossed_pairs:
        return raw, None, None
    repaired = [sorted(row) for row in raw]
    for row, fixed in zip(raw, repaired):
        if fixed[median_index] != row[median_index]:
            raise AdapterError(f"origin {origin_ts}: median_crossing, rearrangement would move the 0.5 quantile")
    return repaired, raw, {
        "method": QUANTILE_REPAIR_METHOD,
        "version": QUANTILE_REPAIR_VERSION,
        "crossed_pairs": crossed_pairs,
        "crossed_steps": crossed_steps,
        "max_abs_adjustment": max(abs(a - b) for r, f in zip(raw, repaired) for a, b in zip(r, f)),
    }


def load_backend(model: str) -> Callable[[], Any]:
    return {TIMESFM_MODEL: RealTimesFM, CHRONOS_MODEL: RealChronos}[model]
