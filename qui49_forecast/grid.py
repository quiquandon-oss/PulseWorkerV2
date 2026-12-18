"""Deterministic 3-hour origin grid and point-in-time as-of joins for QUI-49.

Timestamps are Unix epoch milliseconds. Inputs are immutable mappings; these
functions perform no I/O or writes. Eligibility is based on the time a value
became available, not merely the period the value describes. Freshness is
measured from the source observation time, not the later ingestion time.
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


def _prepare_series(name, rows, *, availability_field, event_time_field, freshness_field):
    prepared = []
    seen = set()
    dropped = 0
    for index, row in enumerate(rows):
        if not isinstance(row, Mapping):
            raise GridValidationError(f"{name}[{index}] must be a mapping")
        if availability_field not in row:
            raise GridValidationError(f"{name}[{index}] is missing {availability_field!r}")
        available_at = row[availability_field]
        if available_at is None:
            dropped += 1
            continue
        available_ts = _timestamp(available_at, f"{name}[{index}].{availability_field}")
        if event_time_field is not None and row.get(event_time_field) is not None:
            _timestamp(row[event_time_field], f"{name}[{index}].{event_time_field}")
        freshness_ts = row.get(freshness_field) if freshness_field else available_ts
        if freshness_ts is not None:
            freshness_ts = _timestamp(freshness_ts, f"{name}[{index}].{freshness_field}")
        if available_ts in seen:
            raise GridValidationError(f"{name} contains duplicate availability timestamp {available_ts}")
        seen.add(available_ts)
        prepared.append((available_ts, freshness_ts, row))
    prepared.sort(key=lambda item: item[0])
    return prepared, dropped


def build_asof_grid(origins: Sequence[int], observations: Mapping[str, Iterable[Mapping[str, Any]]], **kwargs: Any) -> list[dict[str, Any]]:
    """Rows only; see build_asof_grid_report for the per-stream dropped-row counts."""
    return build_asof_grid_report(origins, observations, **kwargs)["rows"]


def build_asof_grid_report(
    origins: Sequence[int],
    observations: Mapping[str, Iterable[Mapping[str, Any]]],
    *,
    max_age_ms: Mapping[str, int],
    value_fields: Mapping[str, str] | None = None,
    timestamp_fields: Mapping[str, str] | None = None,
    availability_fields: Mapping[str, str] | None = None,
    freshness_fields: Mapping[str, str] | None = None,
    event_timestamp_fields: Mapping[str, str] | None = None,
    record_status_fields: Mapping[str, str] | None = None,
) -> dict[str, Any]:
    """Join named streams by availability time; measure staleness by source time.

    timestamp_fields is a compatibility alias for availability_fields.
    Event timestamps are metadata only. Each stream requires an explicit max
    age. Status is ok, missing, stale, or the source's explicit non-ok status.
    Returns {"rows": [...], "dropped_null_availability": {stream: count}}:
    records with a null availability timestamp are never eligible and are
    counted per stream instead of disappearing silently.
    """
    if not isinstance(observations, Mapping) or not observations:
        raise GridValidationError("observations must be a non-empty mapping")
    if not isinstance(max_age_ms, Mapping):
        raise GridValidationError("max_age_ms must be a mapping")
    if set(observations) != set(max_age_ms):
        raise GridValidationError("max_age_ms must define exactly the observation stream names")

    values = value_fields or {}
    availability = {**(timestamp_fields or {}), **(availability_fields or {})}
    freshness = freshness_fields or {}
    event_times = event_timestamp_fields or {}
    statuses = record_status_fields or {}
    configured = set(values) | set(availability) | set(freshness) | set(event_times) | set(statuses)
    if configured - set(observations):
        raise GridValidationError("field configuration contains an unknown observation stream")

    checked_origins = [_timestamp(origin, f"origins[{i}]") for i, origin in enumerate(origins)]
    if any(right <= left for left, right in zip(checked_origins, checked_origins[1:])):
        raise GridValidationError("origins must be strictly increasing and unique")

    prepared = {}
    dropped = {}
    for name, rows in observations.items():
        if not isinstance(name, str) or not name:
            raise GridValidationError("observation stream names must be non-empty strings")
        age_limit = _timestamp(max_age_ms[name], f"max_age_ms[{name!r}]")
        if age_limit < 0:
            raise GridValidationError(f"max_age_ms[{name!r}] must be non-negative")
        prepared[name], dropped[name] = _prepare_series(
            name, rows,
            availability_field=availability.get(name, "ts"),
            event_time_field=event_times.get(name),
            freshness_field=freshness.get(name),
        )

    result = []
    for origin in checked_origins:
        output = {"origin_ts": origin}
        for name, series in prepared.items():
            lo, hi = 0, len(series)
            while lo < hi:
                mid = (lo + hi) // 2
                if series[mid][0] <= origin:
                    lo = mid + 1
                else:
                    hi = mid
            if lo == 0:
                output[name] = None
                output[f"{name}_available_at"] = None
                output[f"{name}_age_ms"] = None
                output[f"{name}_event_ts"] = None
                output[f"{name}_status"] = "missing"
                continue

            available_at, freshness_ts, observation = series[lo - 1]
            event_field = event_times.get(name)
            event_ts = observation.get(event_field) if event_field else None
            output[f"{name}_available_at"] = available_at
            output[f"{name}_event_ts"] = event_ts

            status_field = statuses.get(name)
            source_status = observation.get(status_field) if status_field else None
            if source_status not in (None, "", "ok"):
                output[name] = None
                output[f"{name}_age_ms"] = None if freshness_ts is None else max(0, origin - freshness_ts)
                output[f"{name}_status"] = str(source_status)
                continue

            if freshness_ts is None or freshness_ts > origin:
                output[name] = None
                output[f"{name}_age_ms"] = None
                output[f"{name}_status"] = "missing"
                continue

            age = origin - freshness_ts
            output[f"{name}_age_ms"] = age
            if age > max_age_ms[name]:
                output[name] = None
                output[f"{name}_status"] = "stale"
                continue

            value_field = values.get(name, "value")
            if value_field not in observation:
                raise GridValidationError(
                    f"{name} observation at {available_at} is missing value field {value_field!r}"
                )
            value = observation[value_field]
            if value is None:
                output[name] = None
                output[f"{name}_status"] = "missing"
            else:
                output[name] = value
                output[f"{name}_status"] = "ok"
        result.append(output)
    return {"rows": result, "dropped_null_availability": dropped}
