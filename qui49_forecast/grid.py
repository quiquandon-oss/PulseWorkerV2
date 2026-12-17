"""Deterministic 3-hour origin grid and point-in-time as-of joins for QUI-49.

Timestamps are Unix epoch milliseconds. Inputs are immutable mappings; these
functions perform no I/O or writes. Only observations with timestamp <= origin
are eligible. Missing and stale observations are explicit; no unbounded
forward-fill is performed.
"""
from __future__ import annotations

from collections.abc import Iterable, Mapping, Sequence
from typing import Any

DEFAULT_GRID_STEP_MS = 3 * 60 * 60 * 1000


class GridValidationError(ValueError):
    """Raised when grid or observation inputs are ambiguous or invalid."""


def _timestamp(value: Any, label: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        raise GridValidationError(f"{label} must be an integer epoch-ms timestamp")
    return value


def make_origin_grid(start_ts: int, end_ts: int, *, step_ms: int = DEFAULT_GRID_STEP_MS) -> list[int]:
    """Return origins in the half-open interval [start_ts, end_ts)."""
    start = _timestamp(start_ts, "start_ts")
    end = _timestamp(end_ts, "end_ts")
    step = _timestamp(step_ms, "step_ms")
    if step <= 0:
        raise GridValidationError("step_ms must be positive")
    if end < start:
        raise GridValidationError("end_ts must be greater than or equal to start_ts")
    return list(range(start, end, step))


def _prepare_series(name: str, rows: Iterable[Mapping[str, Any]], *, timestamp_field: str) -> list[tuple[int, Mapping[str, Any]]]:
    prepared: list[tuple[int, Mapping[str, Any]]] = []
    seen: set[int] = set()
    for index, row in enumerate(rows):
        if not isinstance(row, Mapping):
            raise GridValidationError(f"{name}[{index}] must be a mapping")
        if timestamp_field not in row:
            raise GridValidationError(f"{name}[{index}] is missing {timestamp_field!r}")
        ts = _timestamp(row[timestamp_field], f"{name}[{index}].{timestamp_field}")
        if ts in seen:
            raise GridValidationError(f"{name} contains duplicate timestamp {ts}")
        seen.add(ts)
        prepared.append((ts, row))
    prepared.sort(key=lambda item: item[0])
    return prepared


def build_asof_grid(
    origins: Sequence[int],
    observations: Mapping[str, Iterable[Mapping[str, Any]]],
    *,
    max_age_ms: Mapping[str, int],
    value_fields: Mapping[str, str] | None = None,
    timestamp_fields: Mapping[str, str] | None = None,
) -> list[dict[str, Any]]:
    """Join named streams to origins; only observations with ts <= origin qualify.

    Each stream must have an explicit maximum age. Output fields per stream
    are value, *_observed_at, *_age_ms and *_status (ok/missing/stale).
    Stale values are null but retain their observation timestamp and age.
    The maximum-age boundary is inclusive.
    """
    if not isinstance(observations, Mapping) or not observations:
        raise GridValidationError("observations must be a non-empty mapping")
    if not isinstance(max_age_ms, Mapping):
        raise GridValidationError("max_age_ms must be a mapping")
    if set(observations) != set(max_age_ms):
        raise GridValidationError("max_age_ms must define exactly the observation stream names")

    values = value_fields or {}
    timestamps = timestamp_fields or {}
    if (set(values) | set(timestamps)) - set(observations):
        raise GridValidationError("field configuration contains an unknown observation stream")

    checked_origins = [_timestamp(origin, f"origins[{i}]") for i, origin in enumerate(origins)]
    if any(right <= left for left, right in zip(checked_origins, checked_origins[1:])):
        raise GridValidationError("origins must be strictly increasing and unique")

    prepared: dict[str, list[tuple[int, Mapping[str, Any]]]] = {}
    for name, rows in observations.items():
        if not isinstance(name, str) or not name:
            raise GridValidationError("observation stream names must be non-empty strings")
        age_limit = _timestamp(max_age_ms[name], f"max_age_ms[{name!r}]")
        if age_limit < 0:
            raise GridValidationError(f"max_age_ms[{name!r}] must be non-negative")
        prepared[name] = _prepare_series(name, rows, timestamp_field=timestamps.get(name, "ts"))

    result: list[dict[str, Any]] = []
    for origin in checked_origins:
        output: dict[str, Any] = {"origin_ts": origin}
        for name, series in prepared.items():
            # Upper-bound binary search: first observation strictly after origin.
            lo, hi = 0, len(series)
            while lo < hi:
                mid = (lo + hi) // 2
                if series[mid][0] <= origin:
                    lo = mid + 1
                else:
                    hi = mid
            if lo == 0:
                output[name] = None
                output[f"{name}_observed_at"] = None
                output[f"{name}_age_ms"] = None
                output[f"{name}_status"] = "missing"
                continue

            observed_at, observation = series[lo - 1]
            age = origin - observed_at
            output[f"{name}_observed_at"] = observed_at
            output[f"{name}_age_ms"] = age
            if age > max_age_ms[name]:
                output[name] = None
                output[f"{name}_status"] = "stale"
            else:
                field = values.get(name, "value")
                if field not in observation:
                    raise GridValidationError(
                        f"{name} observation at {observed_at} is missing value field {field!r}"
                    )
                output[name] = observation[field]
                output[f"{name}_status"] = "ok"
        result.append(output)
    return result
