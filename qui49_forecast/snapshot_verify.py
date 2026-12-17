"""Offline verifier for the QUI-49 frozen snapshot (G0).

This module performs no network access and never opens a database connection.
Run it against a local copy of the frozen snapshot directory:
    python -m qui49_forecast.snapshot_verify /path/to/snapshot
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import re
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any


class SnapshotVerificationError(ValueError):
    """Raised when a snapshot does not satisfy the G0 integrity contract."""


_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
_SELECT_RE = re.compile(r"^SELECT\b", re.IGNORECASE)
_LIMIT_RE = re.compile(r"\bLIMIT\s+(?:\d+|\?)(?![\w])", re.IGNORECASE)
_FORBIDDEN_SQL_RE = re.compile(
    r"\b(?:INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER|ATTACH|DETACH|"
    r"PRAGMA|VACUUM|REINDEX|BEGIN|COMMIT|ROLLBACK|SAVEPOINT|TRIGGER)\b",
    re.IGNORECASE,
)


def _require(condition: bool, message: str) -> None:
    if not condition:
        raise SnapshotVerificationError(message)


def _parse_utc(value: Any, label: str) -> datetime:
    _require(isinstance(value, str), f"{label} must be an ISO-8601 string")
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError as exc:
        raise SnapshotVerificationError(f"{label} is not valid ISO-8601") from exc
    _require(parsed.tzinfo is not None, f"{label} must include a timezone")
    return parsed.astimezone(timezone.utc)


def _epoch_ms(value: datetime) -> int:
    return int(value.timestamp() * 1000)


def _validate_query(query: Any, table: str, index: int) -> None:
    label = f"{table}.queries[{index}]"
    _require(isinstance(query, dict), f"{label} must be an object")
    sql = query.get("sql")
    _require(isinstance(sql, str) and bool(sql.strip()), f"{label}.sql is required")
    statement = sql.strip()
    _require(_SELECT_RE.match(statement) is not None,
             f"{label}.sql must be a SELECT statement")
    _require(";" not in statement, f"{label}.sql must contain one statement only")
    _require(_FORBIDDEN_SQL_RE.search(statement) is None,
             f"{label}.sql contains a forbidden write/DDL keyword")
    _require(_LIMIT_RE.search(statement) is not None,
             f"{label}.sql must contain a numeric or parameterised LIMIT")
    _require(query.get("rows_written") == 0,
             f"{label}.rows_written must be exactly zero")
    _require(isinstance(query.get("rows"), int) and query["rows"] >= 0,
             f"{label}.rows must be a non-negative integer")
    _require(isinstance(query.get("rows_read"), int) and query["rows_read"] >= 0,
             f"{label}.rows_read must be a non-negative integer")
    _parse_utc(query.get("executed_utc"), f"{label}.executed_utc")


def verify_snapshot(snapshot_dir: str | Path) -> dict[str, Any]:
    """Verify manifest, exported JSONL hashes/counts, query safety and time bounds."""
    root = Path(snapshot_dir).resolve()
    manifest_path = root / "manifest.json"
    _require(manifest_path.is_file(), f"manifest not found: {manifest_path}")
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise SnapshotVerificationError(f"cannot read manifest: {exc}") from exc

    _require(isinstance(manifest, dict), "manifest root must be an object")
    utc_window = manifest.get("window_utc")
    ms_window = manifest.get("window_ms")
    _require(isinstance(utc_window, list) and len(utc_window) == 2,
             "window_utc must contain [start, end]")
    _require(isinstance(ms_window, list) and len(ms_window) == 2,
             "window_ms must contain [start, end]")
    start = _parse_utc(utc_window[0], "window_utc[0]")
    end = _parse_utc(utc_window[1], "window_utc[1]")
    _require(start < end, "snapshot window start must be before end")
    _require(ms_window == [_epoch_ms(start), _epoch_ms(end)],
             "window_ms does not match window_utc")
    window_start, window_end = ms_window

    tables = manifest.get("tables")
    _require(isinstance(tables, dict) and bool(tables),
             "tables must be a non-empty object")

    summaries = []
    for table, metadata in tables.items():
        _require(isinstance(table, str) and bool(table), "table names must be non-empty strings")
        _require(isinstance(metadata, dict), f"{table} metadata must be an object")
        filename = metadata.get("file")
        _require(isinstance(filename, str) and filename not in ("", ".", ".."),
                 f"{table}.file must be a filename")
        _require(Path(filename).name == filename,
                 f"{table}.file must not contain directory traversal")
        file_path = (root / filename).resolve()
        _require(file_path.parent == root and file_path.is_file(),
                 f"{table} snapshot file is missing or outside snapshot directory")

        expected_rows = metadata.get("rows")
        _require(isinstance(expected_rows, int) and expected_rows >= 0,
                 f"{table}.rows must be a non-negative integer")
        expected_hash = metadata.get("sha256")
        _require(isinstance(expected_hash, str) and _SHA256_RE.fullmatch(expected_hash),
                 f"{table}.sha256 must be a lowercase SHA-256 digest")
        time_column = metadata.get("time_column")
        _require(isinstance(time_column, str) and bool(time_column),
                 f"{table}.time_column is required")

        queries = metadata.get("queries")
        _require(isinstance(queries, list) and bool(queries),
                 f"{table}.queries must be a non-empty array")
        for index, query in enumerate(queries):
            _validate_query(query, table, index)

        query_rows = sum(query["rows"] for query in queries)
        _require(query_rows == expected_rows,
                 f"{table} query row total {query_rows} does not match manifest rows {expected_rows}")
        expected_rows_read = sum(query["rows_read"] for query in queries)
        _require(metadata.get("rows_read_total") == expected_rows_read,
                 f"{table}.rows_read_total does not match query metadata")

        raw = file_path.read_bytes()
        actual_hash = hashlib.sha256(raw).hexdigest()
        _require(actual_hash == expected_hash,
                 f"{table} SHA-256 mismatch: expected {expected_hash}, got {actual_hash}")

        records = []
        for line_number, raw_line in enumerate(raw.splitlines(), start=1):
            if not raw_line.strip():
                continue
            try:
                record = json.loads(raw_line)
            except (UnicodeDecodeError, json.JSONDecodeError) as exc:
                raise SnapshotVerificationError(
                    f"{table}:{line_number} is not valid JSONL: {exc}"
                ) from exc
            _require(isinstance(record, dict),
                     f"{table}:{line_number} must contain a JSON object")
            _require(time_column in record,
                     f"{table}:{line_number} is missing time column {time_column}")
            timestamp = record[time_column]
            _require(isinstance(timestamp, (int, float)) and math.isfinite(timestamp),
                     f"{table}:{line_number} timestamp must be a finite epoch-ms number")
            _require(window_start <= timestamp < window_end,
                     f"{table}:{line_number} timestamp {timestamp} is outside the snapshot window")
            records.append(record)

        _require(len(records) == expected_rows,
                 f"{table} JSONL row count {len(records)} does not match manifest rows {expected_rows}")
        summaries.append({
            "table": table,
            "rows": len(records),
            "sha256": actual_hash,
            "queries": len(queries),
            "rows_read": expected_rows_read,
        })

    return {
        "status": "PASS",
        "window_utc": utc_window,
        "tables_verified": len(summaries),
        "rows_verified": sum(item["rows"] for item in summaries),
        "tables": summaries,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("snapshot_dir", type=Path,
                        help="directory containing manifest.json and the JSONL extracts")
    args = parser.parse_args(argv)
    try:
        result = verify_snapshot(args.snapshot_dir)
    except (SnapshotVerificationError, OSError) as exc:
        print(json.dumps({"status": "FAIL", "error": str(exc)}, indent=2), file=sys.stderr)
        return 1
    print(json.dumps(result, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
