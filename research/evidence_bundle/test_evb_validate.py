"""Timestamps, columns, duplicates and rejection rules."""
import pytest

from evidence_bundle.timeutil import TimestampError, parse_utc
from evidence_bundle.validate import validate_rows


def s1_row(**kw):
    r = {"asset": "BTC", "model": "chronos", "model_version": "chronos-2", "forecast_id": "f1", "horizon_hours": 12,
         "input_end_ts_utc": 1793361629390, "issued_ts_utc": 1793426683929, "target_ts_utc": 1793404829390,
         "forecast_direction": "UP", "outcome_status": "resolved", "realized_direction": "UP", "source_file": "x"}
    r.update(kw)
    return r


EPOCH = {"input_end_ts_utc": "epoch_ms", "issued_ts_utc": "epoch_ms", "target_ts_utc": "epoch_ms",
         "resolved_ts_utc": "epoch_ms", "realized_price_ts_utc": "epoch_ms"}


@pytest.mark.parametrize("value,iso", [
    ("2026-12-07T09:00:00Z", "2026-12-07T09:00:00.000Z"),
    ("2026-12-07T09:00:00.123+00:00", "2026-12-07T09:00:00.123Z"),
])
def test_iso_utc_accepted(value, iso):
    assert parse_utc(value, "iso")[0] == iso


@pytest.mark.parametrize("value,kind", [
    ("2026-12-07T09:00:00", "ambiguous"),          # naive
    ("2026-12-07T09:00:00-00:00", "ambiguous"),    # RFC 3339 unknown offset
    ("2026-12-07T10:00:00+01:00", "non_utc_offset"),
    ("07/12/2026 09:00", "malformed"),
    ("2026-13-07T09:00:00Z", "malformed"),
    ("", "missing"),
])
def test_iso_rejections(value, kind):
    with pytest.raises(TimestampError) as e:
        parse_utc(value, "iso")
    assert e.value.kind == kind


@pytest.mark.parametrize("value,kind", [
    (1793361629, "ambiguous"),        # epoch seconds, not ms
    (1793361629390.5, "malformed"),
    (True, "malformed"),
    ("17933x", "malformed"),
])
def test_epoch_rejections(value, kind):
    with pytest.raises(TimestampError) as e:
        parse_utc(value, "epoch_ms")
    assert e.value.kind == kind


def test_epoch_ms_converted_and_transformation_recorded():
    v = validate_rows("s1_forecast_matched", [s1_row()], ts_units=EPOCH)
    assert v["counts"]["accepted"] == 1
    assert v["accepted"][0]["input_end_ts_utc"] == "2026-10-30T12:00:29.390Z"
    assert {"field": "input_end_ts_utc", "from": "epoch_ms", "to": "iso8601_utc_ms"} in v["transformations"]


def test_missing_and_extra_columns_reported():
    row = s1_row(unexpected="z")
    del row["model_version"]
    v = validate_rows("s1_forecast_matched", [row], ts_units=EPOCH)
    assert v["missing_columns"] == ["model_version"]
    assert v["extra_columns"] == ["unexpected"]
    assert v["counts"]["rejected"] == 1
    assert v["rejected"][0]["reasons"] == [{"field": "model_version", "kind": "missing_required"}]
    assert "unexpected" not in (v["accepted"] or [{}])[0]


def test_bad_values_rejected_not_coerced():
    rows = [s1_row(forecast_direction="up"), s1_row(issued_ts_utc=1793426683),
            s1_row(outcome_status="won"), s1_row(horizon_hours="12h")]
    v = validate_rows("s1_forecast_matched", rows, ts_units=EPOCH)
    kinds = [r["reasons"][0]["kind"] for r in v["rejected"]]
    assert kinds == ["malformed", "timestamp_ambiguous", "not_in_enum", "malformed"]
    assert v["counts"]["accepted"] == 0


def test_optional_empty_stays_null():
    v = validate_rows("s1_forecast_matched", [s1_row(realized_direction="")], ts_units=EPOCH)
    assert v["accepted"][0]["realized_direction"] is None


def test_duplicates_reported_never_removed():
    rows = [s1_row(forecast_id="a"), s1_row(forecast_id="b"), s1_row(forecast_id="c", horizon_hours=24)]
    v = validate_rows("s1_forecast_matched", rows, ts_units=EPOCH)
    assert v["counts"]["accepted"] == 3
    assert v["duplicates"] == [{"key": {"model": "chronos", "horizon_hours": 12,
                                        "input_end_ts_utc": "2026-10-30T12:00:29.390Z"}, "row_indexes": [0, 1]}]


def test_nan_float_rejected():
    v = validate_rows("s1_forecast_matched", [s1_row(forecast_value="nan")], ts_units=EPOCH)
    assert v["rejected"][0]["reasons"][0]["kind"] == "non_finite"
