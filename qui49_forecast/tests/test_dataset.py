import json
import os
import unittest

from qui49_forecast import dataset as D

H = 3_600_000
CUT = D.WEIGHT_CUTOVER_MS
OLD_VERSION = "2026-10-12-riskregime"
OLD = {"fng": (14, 1.0), "cryptonews": (15, 0.7), "oil": (6, 0.6)}


def reading(slot, scores, weights=OLD, version=OLD_VERSION, *, exact=None, computed_delay=12_000):
    sources = [{"id": k, "score": v, "base_weight": weights[k][0], "confidence": weights[k][1], "boost": 1,
                "observed_at": slot} for k, v in scores.items()]
    value = D.composite_from_sources(sources)
    prov = {"formula_version": "v1-composite-1", "weights_version": version, "sources": sources}
    return {"slot_ts": slot, "computed_ts": slot + computed_delay, "composite_exact": value if exact is None else exact,
            "n_ok": len(sources), "provenance_json": json.dumps(prov), "weights_version": version}


SCORES = {"fng": 10, "cryptonews": 80, "oil": 40}


def manual(weights):
    num = sum(weights[k][0] * weights[k][1] * v for k, v in SCORES.items())
    return num / sum(weights[k][0] * weights[k][1] for k in SCORES)


class WeightCutoverTests(unittest.TestCase):
    def test_before_cutover_uses_stored_weights(self):
        r = D.composite_for_origin(CUT - 1, reading(CUT - H, SCORES))
        self.assertEqual((r["composite_method"], r["composite_weights_version"]), ("stored", OLD_VERSION))
        self.assertAlmostEqual(r["composite"], manual(OLD), places=12)

    def test_at_cutover_recomputes_with_qui48_weights(self):
        r = D.composite_for_origin(CUT, reading(CUT - H, SCORES))
        self.assertEqual((r["composite_method"], r["composite_weights_version"]),
                         ("recomputed_qui48", D.QUI48_WEIGHTS_VERSION))
        self.assertAlmostEqual(r["composite"], manual(D.QUI48_WEIGHTS), places=12)
        self.assertNotAlmostEqual(r["composite"], manual(OLD), places=3)

    def test_no_backfill_far_before_cutover(self):
        for origin in (CUT - 1, CUT - 24 * H, CUT - 40 * 24 * H):
            r = D.composite_for_origin(origin, reading(origin - H, SCORES))
            self.assertNotEqual(r["composite_weights_version"], D.QUI48_WEIGHTS_VERSION)

    def test_reading_already_on_qui48_weights_is_used_as_stored_and_agrees_with_recompute(self):
        rd = reading(CUT + 11 * H, SCORES, D.QUI48_WEIGHTS, D.QUI48_WEIGHTS_VERSION)
        r = D.composite_for_origin(CUT + 12 * H, rd)
        self.assertEqual((r["composite_method"], r["composite_weights_version"]), ("stored", D.QUI48_WEIGHTS_VERSION))
        prov = json.loads(rd["provenance_json"])
        self.assertAlmostEqual(r["composite"], D.composite_from_sources(prov["sources"], D.QUI48_WEIGHTS), places=12)

    def test_unreproducible_stored_composite_fails_closed(self):
        with self.assertRaises(D.DatasetError):
            D.composite_for_origin(CUT - 1, reading(CUT - H, SCORES, exact=12.0))

    def test_unknown_formula_fails_closed(self):
        rd = reading(CUT - H, SCORES)
        prov = json.loads(rd["provenance_json"])
        prov["formula_version"] = "v2"
        rd["provenance_json"] = json.dumps(prov)
        with self.assertRaises(D.DatasetError):
            D.composite_for_origin(CUT - 1, rd)

    def test_qui48_table_covers_the_23_v1_sources(self):
        self.assertEqual(len(D.QUI48_WEIGHTS), 23)
        changed = {k for k, (w, _) in D.QUI48_WEIGHTS.items() if k not in ("global", "foufi", "hloi", "riskregime")}
        self.assertEqual(len(changed), 19)
        self.assertEqual(D.QUI48_WEIGHTS["cryptonews"], (10.27543884, 0.7))


def tiny_snapshot(end):
    """Hourly synthetic data from 30 h before `end`."""
    start = end - 30 * H
    slots = list(range(start, end, H))
    snap = {
        "btc_data": [{"id": i, "ts": s + 31_000, "btc_price": 100 + i, "technical_score": 50} for i, s in enumerate(slots)],
        "server_source_observations": [
            {"source_id": k, "slot_ts": s, "fetched_at": s + 13_000, "observed_at": s, "score": v, "status": "ok"}
            for s in slots for k, v in SCORES.items()],
        "server_composite_readings": [reading(s, SCORES) for s in slots],
        "sentiment_v2_results": [{"created_ts": s + 54_000, "decision_ts": s + 12_000, "status": "OK",
                                  "sentiment_score": 50, "confidence": 0.5, "evidence_coverage": 0.5,
                                  "event_intensity": 0.1} for s in slots],
        "sv2_evidence": [{"retrieved_ts": s + 1000, "dup_of": None} for s in slots],
        "glm_signals": [],
    }
    return snap


class DatasetAssemblyTests(unittest.TestCase):
    END = D.WINDOW_END_MS

    def build(self, snap):
        return D.build_dataset(snap, start_ms=self.END - 24 * H + D.ORIGIN_OFFSET_MS, end_ms=self.END)

    def test_rows_switch_weights_exactly_at_cutover(self):
        rows = self.build(tiny_snapshot(self.END))["rows"]
        for r in rows:
            expected = D.QUI48_WEIGHTS_VERSION if r["origin_ts"] >= CUT else OLD_VERSION
            self.assertEqual(r["composite_weights_version"], expected, r["origin_ts"])
        self.assertTrue(any(r["origin_ts"] >= CUT for r in rows) and any(r["origin_ts"] < CUT for r in rows))

    def test_future_rows_cannot_change_earlier_origins(self):
        snap = tiny_snapshot(self.END)
        base = self.build(snap)["rows"]
        cut = base[3]["origin_ts"]
        snap2 = json.loads(json.dumps(snap))
        for r in snap2["btc_data"]:
            if r["ts"] > cut:
                r["btc_price"] = -1
        for r in snap2["server_source_observations"]:
            if r["fetched_at"] > cut:
                r["score"] = 99
        changed = self.build(snap2)["rows"]
        self.assertEqual(base[:4], changed[:4])
        self.assertNotEqual(base[4:], changed[4:])

    def test_origin_offset_sees_the_slot_written_seconds_later(self):
        rows = self.build(tiny_snapshot(self.END))["rows"]
        self.assertTrue(all(r["btc_price"] is not None and r["price_age_ms"] < 5 * 60_000 for r in rows))
        self.assertTrue(all(r["composite_slot_ts"] == r["origin_ts"] - D.ORIGIN_OFFSET_MS for r in rows))

    def test_identical_double_writes_collapse_and_conflicts_fail(self):
        snap = tiny_snapshot(self.END)
        snap["btc_data"].append({**snap["btc_data"][-1], "id": 999})
        self.assertEqual(self.build(snap)["btc_identical_duplicates"], 1)
        snap["btc_data"].append({**snap["btc_data"][-1], "id": 1000, "btc_price": 1})
        with self.assertRaises(D.DatasetError):
            self.build(snap)

    def test_sv2_same_instant_keeps_latest_decision(self):
        snap = tiny_snapshot(self.END)
        last = snap["sentiment_v2_results"][-1]
        snap["sentiment_v2_results"].append({**last, "decision_ts": last["decision_ts"] - 5000, "sentiment_score": 1})
        built = self.build(snap)
        self.assertEqual(built["sv2_superseded_same_instant"], 1)
        self.assertEqual(built["rows"][-1]["sv2_score"], 50)

    def test_window_must_stay_inside_frozen_snapshot(self):
        with self.assertRaises(D.DatasetError):
            D.build_dataset(tiny_snapshot(self.END), start_ms=self.END - 6 * H, end_ms=self.END + H)

    def test_source_without_qui48_weight_fails(self):
        snap = tiny_snapshot(self.END)
        snap["server_source_observations"].append({**snap["server_source_observations"][0], "source_id": "newsrc"})
        with self.assertRaises(D.DatasetError):
            self.build(snap)


@unittest.skipUnless(os.environ.get("QUI49_SNAPSHOT_DIR"), "set QUI49_SNAPSHOT_DIR to run on the frozen G0 snapshot")
class FrozenSnapshotTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.built = D.build_dataset(D.load_snapshot(os.environ["QUI49_SNAPSHOT_DIR"]))

    def test_every_stored_composite_reproduces_and_cutover_holds(self):
        rows = self.built["rows"]
        self.assertEqual(len(rows), 549)
        for r in rows:
            if r["composite"] is None:
                continue
            if r["origin_ts"] < CUT:
                self.assertEqual(r["composite_weights_version"], OLD_VERSION)
            else:
                self.assertEqual(r["composite_weights_version"], D.QUI48_WEIGHTS_VERSION)

    def test_no_value_available_after_its_origin(self):
        for r in self.built["rows"]:
            for k, v in r.items():
                if k.endswith("_available_at") and v is not None:
                    self.assertLessEqual(v, r["origin_ts"], k)


if __name__ == "__main__":
    unittest.main()
