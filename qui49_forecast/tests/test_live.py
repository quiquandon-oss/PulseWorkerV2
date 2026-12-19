"""QUI-49 live issuance: read guard, origin choice, paging, payload and idempotence (stub models, fake D1)."""
import io
import json
import math
import re
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from qui49_forecast import adapters as A
from qui49_forecast import dataset as D
from qui49_forecast import live as L
from qui49_forecast.tests.test_smoke import PINNED

H = 3_600_000
SHA = "d" * 40
ORIGIN = L.latest_origin(1_797_617_400_000)          # 2026-12-18T18:10Z -> 18:05Z origin


def btc_rows(end, hours):
    slot0 = (end // H) * H - hours * H
    return [{"id": i, "ts": slot0 + i * H + 31_000, "btc_price": 45_000 + 300 * math.sin(i / 7) + 2 * i,
             "technical_score": 50 + 10 * math.sin(i / 5)} for i in range(hours + 1)]


class FakeD1:
    """Answers the live SELECTs from in-memory tables; records every statement."""

    def __init__(self, tables, page=None):
        self.tables, self.calls, self.page = tables, [], page

    def __call__(self, sql, params):
        L.guard_sql(sql)
        self.calls.append((sql, params))
        table = re.search(r"FROM (\w+)", sql).group(1)
        tcol = L.TABLES[table][1]
        rows = [r for r in self.tables.get(table, []) if params[0] <= r[tcol] < params[1]]
        key = L.TABLES[table][0]
        rows = sorted(({**r, "_k": r[key]} for r in rows), key=lambda r: r["_k"])
        if len(params) > 2:
            rows = [r for r in rows if r["_k"] > params[2]]
        limit = int(re.search(r"LIMIT (\d+)", sql).group(1))
        return rows[:limit], {"rows_read": len(rows), "rows_written": 0, "wall_s": 0}


class GuardTests(unittest.TestCase):
    def test_only_single_bounded_selects_pass(self):
        L.guard_sql("SELECT ts FROM btc_data WHERE ts >= ?1 LIMIT 10")
        for bad in ("SELECT ts FROM btc_data", "DELETE FROM btc_data LIMIT 1",
                    "SELECT 1 LIMIT 1; DROP TABLE x", "WITH x AS (SELECT 1) SELECT * FROM x LIMIT 1",
                    "SELECT * FROM t WHERE a IN (UPDATE t SET a=1) LIMIT 1"):
            with self.assertRaises(L.LiveError, msg=bad):
                L.guard_sql(bad)

    def test_a_write_reported_by_d1_stops_the_run(self):
        body = json.dumps({"success": True, "result": [{"results": [], "meta": {"rows_written": 1}}]}).encode()
        with mock.patch("urllib.request.urlopen", return_value=io.BytesIO(body)):
            with self.assertRaisesRegex(L.LiveError, "rows_written"):
                L.d1_query("SELECT ts FROM btc_data LIMIT 1", [])


class OriginTests(unittest.TestCase):
    def test_origin_sits_on_the_g1_grid_and_waits_for_the_slot_to_settle(self):
        base = D.WINDOW_START_MS + D.ORIGIN_OFFSET_MS
        self.assertEqual((ORIGIN - base) % L.STEP_MS, 0)
        self.assertEqual(L.latest_origin(ORIGIN + L.SETTLE_MS), ORIGIN)
        self.assertEqual(L.latest_origin(ORIGIN + L.SETTLE_MS - 1), ORIGIN - L.STEP_MS)

    def test_off_grid_window_is_refused(self):
        with self.assertRaises(D.DatasetError):
            D.build_rows({t: [] for t in D.TABLES}, start_ms=ORIGIN + 1, end_ms=ORIGIN + 2)


class FetchTests(unittest.TestCase):
    def test_total_d1_rows_read_budget_fails_closed(self):
        def at_each_table_cap(sql, params):
            table = re.search(r"FROM (\w+)", sql).group(1)
            return [], {"rows_read": L.MAX_D1_ROWS_READ_PER_TABLE[table],
                        "rows_written": 0, "wall_s": 0}
        with self.assertRaisesRegex(L.LiveError, "total rows_read budget"):
            L.fetch_window(at_each_table_cap, 0, ORIGIN + 1)

    def test_per_table_d1_rows_read_budget_fails_closed(self):
        def over_budget(sql, params):
            return [], {"rows_read": L.MAX_D1_ROWS_READ_PER_TABLE["btc_data"] + 1,
                        "rows_written": 0, "wall_s": 0}
        with self.assertRaisesRegex(L.LiveError, "rows_read budget exceeded for btc_data"):
            L.fetch_window(over_budget, 0, ORIGIN + 1)

    def test_per_table_returned_rows_budget_fails_closed(self):
        def over_budget(sql, params):
            table = re.search(r"FROM (\w+)", sql).group(1)
            key = L.TABLES[table][0]
            count = L.MAX_ROWS_RETURNED_PER_TABLE[table] + 1
            rows = [{"_k": str(i), key: str(i)} for i in range(count)]
            return rows, {"rows_read": count, "rows_written": 0, "wall_s": 0}
        with self.assertRaisesRegex(L.LiveError, "returned-row budget"):
            L.fetch_window(over_budget, 0, ORIGIN + 1)

    def test_keyset_paging_reads_every_row_once(self):
        rows = btc_rows(ORIGIN, 30)
        fake = FakeD1({"btc_data": rows})
        with mock.patch.object(L, "PAGE", 7):
            snap, log = L.fetch_window(fake, 0, ORIGIN + 1)
        self.assertEqual([r["id"] for r in snap["btc_data"]], [r["id"] for r in rows])
        self.assertTrue(all("_k" not in r for r in snap["btc_data"]))
        self.assertEqual(sum(1 for x in log if x["table"] == "btc_data"), 5)   # 31 rows / 7 per page
        self.assertEqual({x["table"] for x in log}, set(L.TABLES))
        self.assertNotIn("research_sentiment_archive", L.TABLES)


class RunTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.store = Path(self.tmp.name)
        hours = (L.GRID_STEPS * L.STEP_MS + L.READ_MARGIN_MS) // H + 2
        self.fake = FakeD1({"btc_data": btc_rows(ORIGIN, hours)})

    def run_live(self, now=ORIGIN + L.SETTLE_MS, **kw):
        with mock.patch("builtins.print"):
            return L.run(str(self.store), now_ms=now, code_sha=SHA, query=self.fake,
                         load_backend=lambda m: PINNED[m], **kw)

    def test_one_issue_with_every_model_variant_and_horizon(self):
        p = self.run_live()
        self.assertEqual(p["origin_ts"], ORIGIN)
        self.assertEqual(p["kind"], "research_live")
        keys = sorted((r["model"], r["variant"], r["horizon_hours"]) for r in p["records"])
        self.assertEqual(keys, sorted((m, v, h) for m in A.MODELS for v in A.VARIANTS for h in (12, 24)))
        self.assertEqual(p["refusals"], [])
        for r in p["records"]:
            self.assertEqual(len(r["target_ts"]), r["horizon_hours"] // 3)
            self.assertEqual(r["target_ts"][0], ORIGIN + L.STEP_MS)
            if r["model"] == A.CHRONOS_MODEL:
                self.assertEqual(r["quantile_levels"], list(L.QUANTILES_KEPT))
                for step in r["quantiles"]:
                    self.assertEqual(step, sorted(step))
            else:
                self.assertIsNone(r["quantiles"])
        self.assertEqual(len(p["history"]), L.HISTORY_STEPS + 1)
        self.assertEqual(p["history"][-1]["ts"], ORIGIN)
        self.assertEqual(p["d1"]["rows_written"], 0)

    def test_files_and_idempotence(self):
        self.run_live()
        issue = self.store / "issues" / f"{ORIGIN}.json"
        first = issue.read_bytes()
        self.assertEqual((self.store / "latest.json").read_bytes(), first)
        calls = len(self.fake.calls)
        self.assertIsNone(self.run_live(now=ORIGIN + L.SETTLE_MS + 60_000))
        self.assertEqual(len(self.fake.calls), calls)            # no D1 read for an issued origin
        self.assertEqual(issue.read_bytes(), first)

    def test_latest_payload_carries_nearest_previous_immutable_issue(self):
        issues = self.store / "issues"
        issues.mkdir(parents=True)
        previous = {"payload_version": L.PAYLOAD_VERSION, "origin_ts": ORIGIN - L.STEP_MS,
                    "records": [{"model": "chronos-2"}]}
        (issues / f"{ORIGIN - L.STEP_MS}.json").write_text(json.dumps(previous), encoding="utf-8")
        payload = self.run_live()
        self.assertEqual(payload["previous_issue"], previous)
        stored = json.loads((self.store / "latest.json").read_text(encoding="utf-8"))
        self.assertEqual(stored["previous_issue"]["origin_ts"], ORIGIN - L.STEP_MS)
        # The immutable issue remains the original forecast, without a nested comparison payload.
        archived = json.loads((issues / f"{ORIGIN}.json").read_text(encoding="utf-8"))
        self.assertNotIn("previous_issue", archived)

    def test_reads_stay_inside_the_window_and_never_see_the_future(self):
        self.run_live()
        for sql, params in self.fake.calls:
            self.assertTrue(sql.startswith("SELECT "))
            self.assertLessEqual(params[1], ORIGIN + 1)

    def test_price_outage_is_withheld_as_insufficient_data(self):
        self.fake.tables["btc_data"] = btc_rows(ORIGIN, 48)
        p = self.run_live()
        self.assertEqual(p["records"], [])
        self.assertEqual({x["reason"] for x in p["refusals"]}, {"insufficient_data"})
        self.assertEqual(len(p["refusals"]), 8)

    def test_a_few_missing_prices_still_issue(self):
        rows = self.fake.tables["btc_data"]
        self.fake.tables["btc_data"] = [r for r in rows if not (ORIGIN - 40 * H < r["ts"] < ORIGIN - 30 * H)]
        p = self.run_live()
        self.assertEqual(len(p["records"]), 8)


if __name__ == "__main__":
    unittest.main()
