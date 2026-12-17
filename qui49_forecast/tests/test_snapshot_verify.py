"""Synthetic-fixture tests for the QUI-49 G0 snapshot verifier."""
import hashlib
import json
import tempfile
import unittest
from pathlib import Path

from qui49_forecast.snapshot_verify import (
    SnapshotVerificationError,
    verify_snapshot,
)


class SnapshotVerifierTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.records = [
            {"ts": 1000, "value": 1},
            {"ts": 1500, "value": 2},
        ]
        self._write_snapshot()

    def tearDown(self):
        self.temp.cleanup()

    def _write_snapshot(self, *, rows=None, sql=None, rows_written=0):
        records = self.records if rows is None else rows
        raw = "".join(json.dumps(row, separators=(",", ":")) + "\n" for row in records).encode()
        (self.root / "sample.jsonl").write_bytes(raw)
        query = {
            "sql": sql or "SELECT ts, value FROM sample LIMIT 10",
            "executed_utc": "2026-12-17T13:10:00Z",
            "rows_read": len(records),
            "rows_written": rows_written,
            "rows": len(records),
        }
        manifest = {
            "window_utc": ["1970-01-01T00:00:01Z", "1970-01-01T00:00:02Z"],
            "window_ms": [1000, 2000],
            "tables": {
                "sample": {
                    "file": "sample.jsonl",
                    "rows": len(records),
                    "sha256": hashlib.sha256(raw).hexdigest(),
                    "time_column": "ts",
                    "queries": [query],
                    "rows_read_total": len(records),
                }
            },
        }
        (self.root / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
        return manifest

    def test_valid_snapshot_passes_and_reports_totals(self):
        result = verify_snapshot(self.root)
        self.assertEqual(result["status"], "PASS")
        self.assertEqual(result["tables_verified"], 1)
        self.assertEqual(result["rows_verified"], 2)

    def test_checksum_mismatch_fails(self):
        (self.root / "sample.jsonl").write_text('{"ts":1000,"value":99}\n', encoding="utf-8")
        with self.assertRaisesRegex(SnapshotVerificationError, "SHA-256 mismatch"):
            verify_snapshot(self.root)

    def test_manifest_row_count_mismatch_fails(self):
        manifest = self._write_snapshot()
        manifest["tables"]["sample"]["rows"] = 3
        (self.root / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
        with self.assertRaisesRegex(SnapshotVerificationError, "query row total"):
            verify_snapshot(self.root)

    def test_write_statement_fails(self):
        self._write_snapshot(sql="SELECT ts FROM sample; DELETE FROM sample LIMIT 1")
        with self.assertRaisesRegex(SnapshotVerificationError, "one statement only"):
            verify_snapshot(self.root)

    def test_non_select_statement_fails(self):
        self._write_snapshot(sql="UPDATE sample SET value = 2 LIMIT 1")
        with self.assertRaisesRegex(SnapshotVerificationError, "must be a SELECT"):
            verify_snapshot(self.root)

    def test_missing_limit_fails(self):
        self._write_snapshot(sql="SELECT ts, value FROM sample")
        with self.assertRaisesRegex(SnapshotVerificationError, "LIMIT"):
            verify_snapshot(self.root)

    def test_nonzero_rows_written_fails(self):
        self._write_snapshot(rows_written=1)
        with self.assertRaisesRegex(SnapshotVerificationError, "rows_written"):
            verify_snapshot(self.root)

    def test_out_of_window_timestamp_fails(self):
        self._write_snapshot(rows=[{"ts": 2000, "value": 1}])
        with self.assertRaisesRegex(SnapshotVerificationError, "outside the snapshot window"):
            verify_snapshot(self.root)

    def test_path_traversal_fails(self):
        manifest = self._write_snapshot()
        manifest["tables"]["sample"]["file"] = "../sample.jsonl"
        (self.root / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
        with self.assertRaisesRegex(SnapshotVerificationError, "directory traversal"):
            verify_snapshot(self.root)


if __name__ == "__main__":
    unittest.main()
