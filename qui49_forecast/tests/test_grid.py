"""Synthetic tests for QUI-49 3-hour grids and point-in-time joins."""
import unittest

from qui49_forecast.grid import (DEFAULT_GRID_STEP_MS, GridValidationError, build_asof_grid, build_asof_grid_report,
                                 make_origin_grid)


class OriginGridTests(unittest.TestCase):
    def test_default_grid_is_three_hourly_and_end_exclusive(self):
        start = 1_000
        self.assertEqual(make_origin_grid(start, start + 3 * DEFAULT_GRID_STEP_MS),
                         [start, start + DEFAULT_GRID_STEP_MS, start + 2 * DEFAULT_GRID_STEP_MS])

    def test_empty_window_is_empty(self):
        self.assertEqual(make_origin_grid(10, 10), [])

    def test_rejects_invalid_window_and_step(self):
        with self.assertRaises(GridValidationError):
            make_origin_grid(20, 10)
        with self.assertRaises(GridValidationError):
            make_origin_grid(10, 20, step_ms=0)


class AsOfGridTests(unittest.TestCase):
    def setUp(self):
        self.origins = [100, 200, 300, 400]
        self.streams = {
            "price": [{"ts": 100, "value": 10.0}, {"ts": 250, "value": 12.5}, {"ts": 450, "value": 99.0}],
            "sentiment": [{"ts": 150, "score": 0.2}],
        }
        self.max_age = {"price": 100, "sentiment": 125}

    def test_latest_asof_value_and_stale_state(self):
        rows = build_asof_grid(self.origins, self.streams, max_age_ms=self.max_age,
                               value_fields={"sentiment": "score"})
        self.assertEqual([r["price"] for r in rows], [10.0, 10.0, 12.5, None])
        self.assertEqual([r["price_available_at"] for r in rows], [100, 100, 250, 250])
        self.assertEqual(rows[1]["price_age_ms"], 100)
        self.assertEqual(rows[3]["price_status"], "stale")

    def test_late_arriving_record_cannot_leak_before_available_at(self):
        rows = build_asof_grid(
            [200, 300],
            {"source": [{"slot_ts": 100, "fetched_at": 250, "observed_at": 100, "score": 88, "status": "ok"}]},
            max_age_ms={"source": 200},
            value_fields={"source": "score"},
            availability_fields={"source": "fetched_at"},
            freshness_fields={"source": "observed_at"},
            event_timestamp_fields={"source": "slot_ts"},
            record_status_fields={"source": "status"},
        )
        self.assertEqual(rows[0]["source_status"], "missing")
        self.assertIsNone(rows[0]["source"])
        self.assertEqual(rows[1]["source"], 88)
        self.assertEqual(rows[1]["source_event_ts"], 100)
        self.assertEqual(rows[1]["source_available_at"], 250)

    def test_recent_ingestion_does_not_make_old_observation_fresh(self):
        row = build_asof_grid(
            [500], {"x": [{"fetched_at": 490, "observed_at": 100, "value": 1}]},
            max_age_ms={"x": 200}, availability_fields={"x": "fetched_at"},
            freshness_fields={"x": "observed_at"},
        )[0]
        self.assertEqual(row["x_status"], "stale")
        self.assertEqual(row["x_age_ms"], 400)

    def test_future_observation_perturbation_cannot_change_earlier_origin(self):
        baseline = build_asof_grid(self.origins, self.streams, max_age_ms=self.max_age,
                                   value_fields={"sentiment": "score"})
        changed_streams = {**self.streams, "price": self.streams["price"] + [
            {"ts": 175, "value": -999.0}, {"ts": 275, "value": -888.0}, {"ts": 999, "value": -777.0}]}
        changed = build_asof_grid(self.origins, changed_streams, max_age_ms=self.max_age,
                                  value_fields={"sentiment": "score"})
        self.assertEqual(changed[0], baseline[0])
        self.assertNotEqual(changed[1]["price"], baseline[1]["price"])

    def test_no_prior_observation_is_explicitly_missing(self):
        row = build_asof_grid([50], {"x": [{"ts": 60, "value": 1}]}, max_age_ms={"x": 10})[0]
        self.assertEqual(row["x_status"], "missing")
        self.assertIsNone(row["x"])
        self.assertIsNone(row["x_available_at"])

    def test_over_age_observation_is_explicitly_stale(self):
        row = build_asof_grid([300], {"x": [{"ts": 100, "value": 7}]}, max_age_ms={"x": 199})[0]
        self.assertEqual(row["x_status"], "stale")
        self.assertIsNone(row["x"])
        self.assertEqual((row["x_available_at"], row["x_age_ms"]), (100, 200))

    def test_exact_max_age_is_fresh(self):
        row = build_asof_grid([200], {"x": [{"ts": 100, "value": 7}]}, max_age_ms={"x": 100})[0]
        self.assertEqual((row["x_status"], row["x"]), ("ok", 7))

    def test_source_unavailable_status_is_preserved_without_observation_time(self):
        row = build_asof_grid(
            [200], {"x": [{"fetched_at": 190, "observed_at": None, "score": None, "status": "unavailable"}]},
            max_age_ms={"x": 100}, value_fields={"x": "score"},
            availability_fields={"x": "fetched_at"}, freshness_fields={"x": "observed_at"},
            record_status_fields={"x": "status"},
        )[0]
        self.assertEqual(row["x_status"], "unavailable")
        self.assertIsNone(row["x"])

    def test_null_availability_is_not_eligible(self):
        row = build_asof_grid([200], {"x": [{"ts": None, "score": 2}]}, max_age_ms={"x": 100})[0]
        self.assertEqual(row["x_status"], "missing")

    def test_dropped_null_availability_is_counted_per_stream(self):
        report = build_asof_grid_report(
            [200], {"x": [{"ts": None, "value": 1}, {"ts": None, "value": 2}, {"ts": 150, "value": 3}],
                    "y": [{"ts": 150, "value": 4}]},
            max_age_ms={"x": 100, "y": 100})
        self.assertEqual(report["dropped_null_availability"], {"x": 2, "y": 0})
        self.assertEqual(report["rows"][0]["x"], 3)
        self.assertEqual(report["rows"], build_asof_grid([200], {"x": [{"ts": None, "value": 1}, {"ts": None, "value": 2},
                                                                     {"ts": 150, "value": 3}], "y": [{"ts": 150, "value": 4}]},
                                                         max_age_ms={"x": 100, "y": 100}))

    def test_null_value_without_source_status_is_missing(self):
        row = build_asof_grid([200], {"x": [{"ts": 150, "value": None}]}, max_age_ms={"x": 100})[0]
        self.assertEqual(row["x_status"], "missing")

    def test_input_order_does_not_change_join(self):
        ordered = build_asof_grid(self.origins, self.streams, max_age_ms=self.max_age,
                                  value_fields={"sentiment": "score"})
        reversed_rows = {key: list(reversed(rows)) for key, rows in self.streams.items()}
        self.assertEqual(ordered, build_asof_grid(self.origins, reversed_rows, max_age_ms=self.max_age,
                                                  value_fields={"sentiment": "score"}))

    def test_duplicate_availability_timestamps_are_rejected(self):
        with self.assertRaisesRegex(GridValidationError, "duplicate availability timestamp"):
            build_asof_grid([100], {"x": [{"ts": 90, "value": 1}, {"ts": 90, "value": 2}]},
                            max_age_ms={"x": 20})

    def test_origins_must_be_strictly_increasing(self):
        for origins in ([100, 100], [200, 100]):
            with self.subTest(origins=origins), self.assertRaisesRegex(GridValidationError, "strictly increasing"):
                build_asof_grid(origins, {"x": []}, max_age_ms={"x": 10})

    def test_max_age_must_be_explicit_for_each_stream(self):
        with self.assertRaisesRegex(GridValidationError, "exactly"):
            build_asof_grid([100], {"x": []}, max_age_ms={})

    def test_fresh_observation_requires_configured_value_field(self):
        with self.assertRaisesRegex(GridValidationError, "missing value field"):
            build_asof_grid([100], {"x": [{"ts": 100, "score": 2}]}, max_age_ms={"x": 10})


if __name__ == "__main__":
    unittest.main()
