"""QUI-11 snapshot exporter (QUI-14 PR 2). Read-only.

Runs two bounded SELECTs against the production D1 database through the Cloudflare D1 REST API, keeps only rows that
existed at or before --as-of, and writes:
  <out>.json           the snapshot the evaluator reads
  <out>.manifest.json  its SHA-256, row counts, the SQL text and the as-of time

  CLOUDFLARE_API_TOKEN=... python3 research/qui11_eval/qui11_export.py --as-of 2027-01-01T00:20:00Z --out snap/qui11
  python3 research/qui11_eval/qui11_export.py --via-proxy ...   (only behind an authenticating HTTPS proxy)

No secret is stored in the repository: the token comes from CLOUDFLARE_API_TOKEN, or from an authenticating proxy
with an explicit --via-proxy. There is no silent fallback. Writes
nothing to D1. About 10^3 rows per run, far below the D1 read limits.
"""
from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import os
import urllib.request
from pathlib import Path

EXPORTER_VERSION = "qui11-export-1"
ACCOUNT_ID = "f58e761fbc8e62dc404d8684290af264"          # wrangler.toml account_id
DATABASE_ID = "f91ca980-b886-423a-bd6f-f3baea46d181"     # wrangler.toml D1 sentiment-history
HISTORY_FROM_MS = 1793491200000                          # 2026-11-01T00:00Z: S5 training history and B4/B5 context
MAX_SV2_ROWS = 5000
MAX_PRICE_ROWS = 20000

SV2_SQL = ("SELECT asset, decision_ts, created_ts, calc_version, status, sentiment_score, evidence_coverage, "
           "event_intensity, confidence, market_regime, predictive_json FROM sentiment_v2_results "
           "WHERE asset = 'BTC' AND decision_ts >= ?1 AND decision_ts <= ?2 ORDER BY decision_ts ASC LIMIT ?3")
BTC_SQL = "SELECT ts, btc_price FROM btc_data WHERE ts >= ?1 AND ts <= ?2 ORDER BY ts ASC LIMIT ?3"


def parse_iso(s: str) -> int:
    return int(dt.datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp() * 1000)


def resolve_token(env: dict, via_proxy: bool) -> str:
    """An explicit token from CLOUDFLARE_API_TOKEN, or --via-proxy when an authenticating HTTPS proxy injects it.
    No silent fallback: without either, the export stops."""
    tok = env.get("CLOUDFLARE_API_TOKEN")
    if tok:
        return tok
    if via_proxy and (env.get("HTTPS_PROXY") or env.get("https_proxy")):
        return "injected-by-proxy"
    raise SystemExit("no CLOUDFLARE_API_TOKEN; pass --via-proxy only behind an authenticating HTTPS proxy")


def d1_query(sql: str, params: list, token: str) -> list[dict]:
    url = f"https://api.cloudflare.com/client/v4/accounts/{ACCOUNT_ID}/d1/database/{DATABASE_ID}/query"
    body = json.dumps({"sql": sql, "params": [str(p) for p in params]}).encode()
    req = urllib.request.Request(url, data=body, method="POST", headers={
        "Content-Type": "application/json", "Authorization": f"Bearer {token}"})
    with urllib.request.urlopen(req, timeout=60) as resp:
        out = json.loads(resp.read())
    if not out.get("success"):
        raise SystemExit(f"D1 query failed: {out.get('errors')}")
    meta = out["result"][0].get("meta", {})
    if meta.get("changes") or meta.get("rows_written"):
        raise SystemExit("D1 reported a write during a read-only export")
    return out["result"][0]["results"]


def build_snapshot(sv2_rows: list[dict], btc_rows: list[dict], as_of_ms: int) -> dict:
    """Keep only rows that existed at or before as_of (point in time). Sorted, canonical."""
    sv2 = sorted((r for r in sv2_rows if r["created_ts"] <= as_of_ms and r["decision_ts"] <= as_of_ms),
                 key=lambda r: (r["decision_ts"], r["created_ts"]))
    btc = sorted((r for r in btc_rows if r["ts"] <= as_of_ms), key=lambda r: (r["ts"], r["btc_price"]))
    return {"snapshot_ts": as_of_ms, "exporter_version": EXPORTER_VERSION, "source": {"account_id": ACCOUNT_ID,
            "database_id": DATABASE_ID}, "sentiment_v2_results": sv2, "btc_data": btc}


def canonical_bytes(snapshot: dict) -> bytes:
    return (json.dumps(snapshot, sort_keys=True, separators=(",", ":"), ensure_ascii=False) + "\n").encode()


def write_snapshot(snapshot: dict, out_prefix: Path, extra: dict | None = None) -> dict:
    data = canonical_bytes(snapshot)
    snap_path = out_prefix.with_suffix(".json")
    snap_path.parent.mkdir(parents=True, exist_ok=True)
    snap_path.write_bytes(data)
    manifest = {"snapshot_file": snap_path.name, "snapshot_sha256": hashlib.sha256(data).hexdigest(),
                "snapshot_ts": snapshot["snapshot_ts"], "exporter_version": EXPORTER_VERSION,
                "rows": {"sentiment_v2_results": len(snapshot["sentiment_v2_results"]),
                         "btc_data": len(snapshot["btc_data"])},
                "sql": {"sentiment_v2_results": SV2_SQL, "btc_data": BTC_SQL}, **(extra or {})}
    out_prefix.with_suffix(".manifest.json").write_text(json.dumps(manifest, indent=2, sort_keys=True) + "\n")
    return manifest


PRICE_TIME_NOTE = ("btc_data has no ingest timestamp: the as-of filter uses the snapshot time ts. Rows written late "
                   "with an earlier ts cannot be detected; the export must run after the last exit (day 30-32).")


def main(argv=None, query=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--as-of", required=True, help="ISO time; rows created after it are excluded")
    ap.add_argument("--out", required=True, type=Path, help="output prefix, e.g. snap/qui11")
    ap.add_argument("--via-proxy", action="store_true", help="the token is injected by an authenticating HTTPS proxy")
    a = ap.parse_args(argv)
    if query is None:
        token = resolve_token(dict(os.environ), a.via_proxy)
        query = lambda sql, params: d1_query(sql, params, token)  # noqa: E731
    as_of = parse_iso(a.as_of)
    sv2 = query(SV2_SQL, [HISTORY_FROM_MS, as_of, MAX_SV2_ROWS])
    btc = query(BTC_SQL, [HISTORY_FROM_MS - 2 * 86400000, as_of, MAX_PRICE_ROWS])
    if len(sv2) >= MAX_SV2_ROWS or len(btc) >= MAX_PRICE_ROWS:
        raise SystemExit("row limit reached: the export would be truncated")
    man = write_snapshot(build_snapshot(sv2, btc, as_of), a.out, {"as_of_iso": a.as_of, "price_time_note": PRICE_TIME_NOTE})
    print(json.dumps(man, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
