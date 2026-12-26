"""QUI-49 live issuance (owner decision 2026-12-18, option B): one research forecast every 3 hours.

At each run:
1. pick the latest G1 grid origin (slot + 5 min) that is at least SETTLE_MS old;
2. read the last LOOKBACK of the six G1 tables from production D1 with the G0 guard (one bounded
   SELECT with a LIMIT per page, numeric columns only, rows_written must be 0);
3. rebuild the G1 rows for that window with dataset.build_rows (same as-of joins, freshness limits
   and QUI-48 weight rule as the frozen dataset);
4. run the accepted G3 adapters (TimesFM 2.5 and Chronos-2, with and without covariates, 12 h and
   24 h) on that origin only, contract-checked like the backtest;
5. write issues/<origin_ts>.json (immutable) and latest.json (the frontend payload).

Research only: nothing here writes to D1, the Worker, predictions, selection or source weights.
The output is read by the CryptoPulseV2 Forecast tile, labelled "research forecast".
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sys
import time
import urllib.request
from pathlib import Path
from typing import Any, Callable

from . import adapters as A
from .backtest import classify_refusal, strict_check, _contract_validator
from .dataset import (DATASET_VERSION, ORIGIN_OFFSET_MS, WINDOW_START_MS, DatasetError, build_rows)
from .grid import DEFAULT_GRID_STEP_MS

PAYLOAD_VERSION = "qui49-live-1"
STEP_MS = DEFAULT_GRID_STEP_MS
HOUR_MS = 3_600_000
DAY_MS = 24 * HOUR_MS
SETTLE_MS = 10 * 60_000          # origin + 10 min: every G1 table has written its slot (worst ~54 s)
# Grid rows needed: 128 context steps + 8 lag steps for TimesFM XReg + 1 spare.
GRID_STEPS = A.CONTEXT_STEPS + max(A.HORIZON_STEPS.values()) + 1
# Extra read before the first grid row: the longest source max-age (72 h) + the 24 h evidence window.
READ_MARGIN_MS = 4 * DAY_MS
HISTORY_STEPS = 56               # 7 days of 3-hour points before the origin (57 points with it)
PAGE = 5000
# Hard fail-closed read budgets. The observed successful run returned 13,690 rows and
# reported 58,468 rows_read; these caps allow modest headroom but prevent unbounded paging.
MAX_PAGES_PER_TABLE = 6
MAX_TOTAL_PAGES = 20
MAX_D1_ROWS_READ = 75_000
MAX_D1_ROWS_READ_PER_TABLE = {
    "btc_data": 5_000,
    "server_source_observations": 65_000,
    "server_composite_readings": 5_000,
    "sentiment_v2_results": 5_000,
    "sv2_evidence": 5_000,
    "glm_signals": 5_000,
}
MAX_ROWS_RETURNED_PER_TABLE = {
    "btc_data": 1_000,
    "server_source_observations": 15_000,
    "server_composite_readings": 1_000,
    "sentiment_v2_results": 1_000,
    "sv2_evidence": 5_000,
    "glm_signals": 1_000,
}
QUANTILES_KEPT = (0.1, 0.25, 0.5, 0.75, 0.9)
# Live-only data-quality gate (the backtest had no gaps this large): a forecast whose 128-step price
# context misses more than this many BTC prices (a long collector or D1 outage) is withheld as
# "insufficient_data" instead of being shown.
MAX_MISSING_PRICE_STEPS = 12

ACCOUNT = "f58e761fbc8e62dc404d8684290af264"
DATABASE = "f91ca980-b886-423a-bd6f-f3baea46d181"   # sentiment-history (production)
D1_URL = f"https://api.cloudflare.com/client/v4/accounts/{ACCOUNT}/d1/database/{DATABASE}/query"

# table -> (keyset key, time column, columns, extra filter): the G0 extract.py specs, minus the V1 archive.
TABLES = {
    "btc_data": ("id", "ts", "id, ts, btc_price, technical_score", ""),
    "server_source_observations": ("slot_ts||'|'||source_id", "slot_ts",
                                   "slot_ts, source_id, status, score, observed_at, fetched_at, attempts, collector_version", ""),
    "server_composite_readings": ("slot_ts", "slot_ts",
                                  "slot_ts, computed_ts, version, weights_version, composite, composite_exact, completeness, "
                                  "below_floor, n_ok, n_missing, provenance_json", ""),
    "sentiment_v2_results": ("result_id", "decision_ts",
                             "result_id, asset, decision_ts, calc_version, status, degraded_reason, sentiment_score, "
                             "sentiment_class, confidence, evidence_coverage, market_regime, event_intensity, created_ts",
                             " AND asset = 'BTC'"),
    "sv2_evidence": ("evidence_id", "retrieved_ts",
                     "evidence_id, source_id, family, published_ts, retrieved_ts, dup_of, collector_version", ""),
    "glm_signals": ("signal_id", "decision_cutoff_ts",
                    "signal_id, run_id, asset, horizon_hours, decision_cutoff_ts, valid_from_ts, valid_until_ts, direction, "
                    "strength, eligibility, rule_version, created_ts", " AND asset = 'BTC'"),
}

_FORBID = re.compile(r"\b(INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER|ATTACH|DETACH|PRAGMA|VACUUM|REINDEX|BEGIN|"
                     r"COMMIT|ROLLBACK|SAVEPOINT|TRIGGER)\b", re.I)


class LiveError(RuntimeError):
    pass


def guard_sql(sql: str) -> str:
    s = sql.strip()
    if (not re.match(r"^SELECT\b", s, re.I) or ";" in s or _FORBID.search(s)
            or not re.search(r"\bLIMIT\s+\d+\b", s, re.I)):
        raise LiveError("refused: not a single bounded SELECT: " + s[:80])
    return s


def d1_query(sql: str, params: list) -> tuple[list[dict], dict]:
    """One guarded read against production D1 through the Cloudflare API."""
    body = json.dumps({"sql": guard_sql(sql), "params": params}).encode()
    token = os.environ.get("CLOUDFLARE_API_TOKEN") or "dummy"   # dummy: an egress proxy injects it
    req = urllib.request.Request(D1_URL, data=body, method="POST",
                                 headers={"Content-Type": "application/json", "Authorization": f"Bearer {token}"})
    t0 = time.time()
    with urllib.request.urlopen(req, timeout=60) as resp:
        d = json.load(resp)
    if not d.get("success"):
        raise LiveError("D1 error: " + json.dumps(d.get("errors"))[:300])
    r = d["result"][0]
    meta = r.get("meta", {})
    if meta.get("rows_written"):
        raise LiveError("a read reported rows_written > 0")
    return r["results"], {"wall_s": round(time.time() - t0, 2), "rows_read": meta.get("rows_read"),
                          "rows_written": meta.get("rows_written", 0)}


def fetch_window(query: Callable, lo: int, hi: int) -> tuple[dict[str, list[dict]], list[dict]]:
    snap, log = {}, []
    total_pages = 0
    total_rows_read = 0
    for name, (key, tcol, cols, extra) in TABLES.items():
        rows, last, table_pages, table_rows_read = [], None, 0, 0
        while True:
            sql = (f"SELECT {cols}, {key} AS _k FROM {name} WHERE {tcol} >= ?1 AND {tcol} < ?2{extra}"
                   + (f" AND {key} > ?3" if last is not None else "") + f" ORDER BY {key} LIMIT {PAGE}")
            page, meta = query(sql, [lo, hi] + ([last] if last is not None else []))
            table_pages += 1
            total_pages += 1
            rows_read = meta.get("rows_read")
            if isinstance(rows_read, bool) or not isinstance(rows_read, int) or rows_read < 0:
                raise LiveError(f"refused: D1 returned invalid rows_read metadata for {name}")
            total_rows_read += rows_read
            table_rows_read += rows_read
            if table_pages > MAX_PAGES_PER_TABLE or total_pages > MAX_TOTAL_PAGES:
                raise LiveError("refused: D1 page budget exceeded")
            if table_rows_read > MAX_D1_ROWS_READ_PER_TABLE[name]:
                raise LiveError(f"refused: D1 rows_read budget exceeded for {name}")
            if total_rows_read > MAX_D1_ROWS_READ:
                raise LiveError("refused: D1 total rows_read budget exceeded")
            if len(rows) + len(page) > MAX_ROWS_RETURNED_PER_TABLE[name]:
                raise LiveError(f"refused: D1 returned-row budget exceeded for {name}")
            log.append({"table": name, "rows": len(page), **meta})
            rows += page
            if len(page) < PAGE:
                break
            if len(rows) >= MAX_ROWS_RETURNED_PER_TABLE[name]:
                raise LiveError(f"refused: D1 page reached returned-row budget for {name}")
            last = page[-1]["_k"]
        for r in rows:
            r.pop("_k", None)
        snap[name] = rows
    return snap, log


def latest_origin(now_ms: int) -> int:
    base = WINDOW_START_MS + ORIGIN_OFFSET_MS
    return base + ((now_ms - SETTLE_MS - base) // STEP_MS) * STEP_MS


def _sha(obj: Any) -> str:
    return hashlib.sha256(json.dumps(obj, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def compact_record(r: dict[str, Any]) -> dict[str, Any]:
    out = {k: r[k] for k in ("model", "model_revision", "variant", "covariates", "covariate_mode", "horizon_steps",
                             "step_ms", "origin_ts", "target_ts", "price_at_origin", "point")}
    out["horizon_hours"] = r["horizon_steps"] * r["step_ms"] // HOUR_MS
    if r.get("quantiles"):
        idx = [r["quantile_levels"].index(q) for q in QUANTILES_KEPT]
        out["quantile_levels"] = list(QUANTILES_KEPT)
        out["quantiles"] = [[step[i] for i in idx] for step in r["quantiles"]]
        out["quantile_repair"] = bool(r.get("quantile_repair"))
    else:
        out["quantile_levels"] = out["quantiles"] = None
    return out


def issue(rows: list[dict], origin: int, code_sha: str, models=A.MODELS,
          load_backend: Callable[[str], Callable[[], Any]] = A.load_backend) -> dict[str, Any]:
    validate, contract_version = _contract_validator()
    dataset_sha = _sha(rows)
    records, refusals, revisions = [], [], {}
    for model in models:
        backend = load_backend(model)()
        revisions[model] = backend.revision
        for variant in A.VARIANTS:
            for h in sorted(A.HORIZON_STEPS):
                try:
                    r = A.forecast_record(model, variant, rows, origin, h, backend,
                                          dataset_sha256=dataset_sha, code_sha=code_sha)
                    strict_check(r, validate)
                    missing = r["missing_inputs"].get("btc_price", 0)
                    if missing > MAX_MISSING_PRICE_STEPS:
                        refusals.append({"model": model, "variant": variant, "horizon_hours": h,
                                         "reason": "insufficient_data", "missing_prices": missing})
                        continue
                except A.AdapterError as e:
                    reason = classify_refusal(str(e))
                    if reason is None:
                        raise
                    refusals.append({"model": model, "variant": variant, "horizon_hours": h, "reason": reason})
                    continue
                records.append(r)
    return {"records": records, "refusals": refusals, "revisions": revisions, "dataset_sha256": dataset_sha,
            "contract_version": contract_version}


def build_payload(rows: list[dict], origin: int, result: dict, *, code_sha: str, issued_at: int,
                  d1_log: list[dict]) -> dict[str, Any]:
    by_ts = {r["origin_ts"]: r for r in rows}
    origin_row = by_ts.get(origin)
    history = [{"ts": t, "price": by_ts[t]["btc_price"]}
               for t in range(origin - HISTORY_STEPS * STEP_MS, origin + 1, STEP_MS)
               if t in by_ts and by_ts[t].get("btc_price") is not None]
    return {
        "payload_version": PAYLOAD_VERSION,
        "kind": "research_live",
        "label": "QUI-49 research forecast. Not used by the app's own forecast or any decision.",
        "issued_at": issued_at,
        "origin_ts": origin,
        "price_at_origin": origin_row.get("btc_price") if origin_row else None,
        "composite_weights_version": origin_row.get("composite_weights_version") if origin_row else None,
        "code_sha": code_sha,
        "dataset_version": DATASET_VERSION,
        "dataset_sha256": result["dataset_sha256"],
        "contract_version": result["contract_version"],
        "model_revisions": result["revisions"],
        "history": history,
        "records": [compact_record(r) for r in result["records"]],
        "refusals": result["refusals"],
        "d1": {"queries": len(d1_log), "rows_returned": sum(x["rows"] for x in d1_log),
               "rows_read": sum(x.get("rows_read") or 0 for x in d1_log),
               "rows_written": sum(x.get("rows_written") or 0 for x in d1_log)},
    }


def pending_origin(store: str, *, now_ms: int) -> tuple[int, bool]:
    """The latest settled origin and whether it still needs an issue (cheap: no D1, no models)."""
    origin = latest_origin(now_ms)
    return origin, not (Path(store) / "issues" / f"{origin}.json").exists()


def run(store: str, *, now_ms: int, code_sha: str, query: Callable = d1_query, models=A.MODELS,
        load_backend=A.load_backend, force: bool = False) -> dict[str, Any] | None:
    origin = latest_origin(now_ms)
    out = Path(store)
    issue_path = out / "issues" / f"{origin}.json"
    if issue_path.exists() and not force:
        print(f"origin {origin} already issued; nothing to do")
        return None
    grid_start = origin - (GRID_STEPS - 1) * STEP_MS
    snap, log = fetch_window(query, grid_start - READ_MARGIN_MS, origin + 1)
    try:
        built = build_rows(snap, start_ms=grid_start, end_ms=origin + 1)
    except DatasetError as e:
        raise LiveError(f"dataset rebuild refused: {e}") from e
    rows = built["rows"]
    result = issue(rows, origin, code_sha, models=models, load_backend=load_backend)
    payload = build_payload(rows, origin, result, code_sha=code_sha, issued_at=now_ms, d1_log=log)
    (out / "issues").mkdir(parents=True, exist_ok=True)
    # The per-origin issue is immutable and contains only its own forecast.
    issue_text = json.dumps(payload, sort_keys=True, separators=(",", ":")) + "\n"
    issue_path.write_text(issue_text, encoding="utf-8")
    # Carry the nearest earlier immutable issue in latest.json. This makes the
    # comparison independent of a second browser request and tolerates skipped
    # GitHub scheduled slots without manufacturing a forecast.
    for back in range(1, 9):
        previous_path = out / "issues" / f"{origin - back * STEP_MS}.json"
        if not previous_path.is_file():
            continue
        try:
            previous_payload = json.loads(previous_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        if previous_payload.get("payload_version") == PAYLOAD_VERSION and isinstance(previous_payload.get("records"), list):
            payload["previous_issue"] = previous_payload
            break
    text = json.dumps(payload, sort_keys=True, separators=(",", ":")) + "\n"
    (out / "latest.json").write_text(text, encoding="utf-8")
    (out / "runs").mkdir(exist_ok=True)
    (out / "runs" / f"{origin}.d1.json").write_text(json.dumps(log, indent=0) + "\n", encoding="utf-8")
    print(json.dumps({"origin_ts": origin, "records": len(payload["records"]), "refusals": payload["refusals"],
                      "d1": payload["d1"]}))
    return payload


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--store", required=True, help="directory for latest.json, issues/ and runs/")
    ap.add_argument("--code-sha", default=None, help="required unless --check")
    ap.add_argument("--check", action="store_true",
                    help="only print origin=<ts> and pending=true|false (no D1 read, no model run)")
    ap.add_argument("--now-ms", type=int, default=None, help="override the clock (tests and replays)")
    ap.add_argument("--models", default=",".join(A.MODELS))
    ap.add_argument("--force", action="store_true", help="re-issue an origin that already has a file")
    a = ap.parse_args(argv)
    now = a.now_ms if a.now_ms is not None else int(time.time() * 1000)
    if a.check:
        origin, pending = pending_origin(a.store, now_ms=now)
        print(f"origin={origin}")
        print(f"pending={'true' if pending else 'false'}")
        return 0
    if not a.code_sha:
        ap.error("--code-sha is required unless --check")
    try:
        run(a.store, now_ms=now, code_sha=a.code_sha, models=tuple(a.models.split(",")), force=a.force)
    except LiveError as e:
        print(f"live issuance failed: {e}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
