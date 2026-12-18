"""QUI-49 G1: point-in-time 3-hour dataset assembled from the frozen G0 snapshot.

One row per 3-hour forecast origin in the frozen window [2026-10-09T21:00Z, 2026-12-17T12:00Z).
Every value in a row was available at or before its origin (as-of joins in grid.py). No live
rows are appended, no network or database access happens here.

Weighted composite covariate (owner decision 2026-12-17, recorded on QUI-49):
- origins before 2026-12-17T07:02:47Z use the weights stored on the selected reading;
- origins at or after it use the QUI-48 weights (version 2026-12-17-btc-30d-reweight),
  recomputed from that reading's own per-source scores with formula v1-composite-1;
- the QUI-48 weights are never applied to earlier origins (no backfill);
- every row carries composite_weights_version and composite_method.

Excluded on purpose: research_sentiment_archive (V1 browser composite, weights unversioned,
overlaps the server composite) and every free-text field (never extracted in G0).
"""
from __future__ import annotations

import argparse
import hashlib
import json
from collections import defaultdict
from pathlib import Path
from typing import Any

from .grid import DEFAULT_GRID_STEP_MS, build_asof_grid_report, make_origin_grid

HOUR_MS = 3_600_000
WINDOW_START_MS = 1_791_579_600_000  # 2026-10-09T21:00:00Z (G0 manifest)
WINDOW_END_MS = 1_797_508_800_000  # 2026-12-17T12:00:00Z (G0 manifest, exclusive)
# Origins sit 5 minutes after each 3-hour slot: btc_data is written ~31 s, source observations ~13 s,
# composites ~12 s and SV2 results ~54 s after the slot, so an origin exactly on the slot would only
# see the previous slot. The as-of joins still use availability time, so nothing later than the
# origin can enter a row.
ORIGIN_OFFSET_MS = 5 * 60_000
WEIGHT_CUTOVER_MS = 1_797_490_967_000  # 2026-12-17T07:02:47Z, CryptoPulse d511fda merged
QUI48_WEIGHTS_VERSION = "2026-12-17-btc-30d-reweight"
FORMULA_VERSION = "v1-composite-1"
DATASET_VERSION = "qui49-g1-dataset-1"

# CryptoPulse index.html COMPOSITE_SOURCES_DEFAULTS at d511fda; identical to the table deployed in
# sentiment-ff75 by PulseWorker #9 (verified on the 2026-12-17 18:00Z production reading).
QUI48_WEIGHTS: dict[str, tuple[float, float]] = {
    "fng": (13.48651349, 1.0), "funding": (15.58441558, 1.0), "longshort": (8.3916084, 0.5),
    "global": (6, 1.0), "cryptonews": (10.27543884, 0.7), "macrogeo": (7.70657913, 0.7),
    "geopolitics": (6.32700633, 0.6), "regulatory": (7.15950717, 0.6), "sosovalue": (16.26944484, 0.7),
    "onchain": (8.3916084, 0.5), "oil": (2.83050283, 0.6), "yield10y": (4.66200467, 0.6),
    "usd": (6.4935065, 0.6), "nasdaq": (5.28043386, 0.7), "sp500": (4.995005, 0.7),
    "ninemag": (4.4955045, 0.6), "foufi": (6, 0.4), "etfflows": (10.86413586, 0.8),
    "hypefunding": (2.997003, 0.4), "gold": (2.7972028, 0.5), "strc": (2.56885971, 0.35),
    "hloi": (4, 0.3), "riskregime": (4, 0.3),
}

# Maximum source age at the origin, measured from the source's own observed_at, set from its cadence
# in the snapshot: hourly sources 2 h; fng daily (age at fetch up to 23 h) 26 h; foufi twice daily,
# 30 h as in V1's own cutoff; ninemag and strc weekly-ish (age at fetch up to 68 h) 72 h.
DEFAULT_SOURCE_MAX_AGE_MS = 2 * HOUR_MS
SOURCE_MAX_AGE_MS = {"fng": 26 * HOUR_MS, "foufi": 30 * HOUR_MS, "ninemag": 72 * HOUR_MS, "strc": 72 * HOUR_MS}
PRICE_MAX_AGE_MS = 1 * HOUR_MS
COMPOSITE_MAX_AGE_MS = 2 * HOUR_MS
SV2_MAX_AGE_MS = 2 * HOUR_MS
GLM_MAX_AGE_MS = 24 * HOUR_MS
EVIDENCE_WINDOW_MS = 24 * HOUR_MS
GLM_DIRECTION = {"UP": 1, "DOWN": -1, "NO_SIGNAL": 0}

TABLES = ("btc_data", "server_source_observations", "server_composite_readings", "sentiment_v2_results",
          "sv2_evidence", "glm_signals")


class DatasetError(ValueError):
    """Raised when the snapshot contradicts an assumption the dataset relies on."""


def load_snapshot(snapshot_dir: str | Path) -> dict[str, list[dict[str, Any]]]:
    root = Path(snapshot_dir)
    out = {}
    for table in TABLES:
        with open(root / f"{table}.jsonl", encoding="utf-8") as fh:
            out[table] = [json.loads(line) for line in fh if line.strip()]
    return out


def composite_from_sources(sources: list[dict[str, Any]], weights: dict[str, tuple[float, float]] | None = None) -> float | None:
    """v1-composite-1: sum(score*w*c*boost) / sum(w*c*boost) over the sources that answered.

    With weights=None the base weight and confidence stored on each source are used; otherwise the
    (weight, confidence) pair from `weights` replaces them. Boost always comes from the reading.
    """
    num = den = 0.0
    for s in sources:
        if weights is None:
            w, c = s["base_weight"], s["confidence"]
        else:
            if s["id"] not in weights:
                raise DatasetError(f"source {s['id']!r} has no weight in the requested table")
            w, c = weights[s["id"]]
        k = w * c * s.get("boost", 1)
        num += k * s["score"]
        den += k
    return num / den if den else None


def composite_for_origin(origin: int, reading: dict[str, Any] | None) -> dict[str, Any]:
    """Apply the owner's weight rule to the composite reading selected as of `origin`."""
    if reading is None:
        return {"composite": None, "composite_weights_version": None, "composite_method": None,
                "composite_slot_ts": None, "composite_n_ok": None}
    prov = json.loads(reading["provenance_json"])
    if prov.get("formula_version") != FORMULA_VERSION:
        raise DatasetError(f"unexpected formula {prov.get('formula_version')!r} at slot {reading['slot_ts']}")
    stored_version = prov["weights_version"]
    # Integrity: the stored value must be reproducible from its own provenance.
    check = composite_from_sources(prov["sources"])
    if check is None or abs(check - reading["composite_exact"]) > 1e-6:
        raise DatasetError(f"stored composite at slot {reading['slot_ts']} is not reproducible from provenance")
    base = {"composite_slot_ts": reading["slot_ts"], "composite_n_ok": reading["n_ok"]}
    if origin < WEIGHT_CUTOVER_MS or stored_version == QUI48_WEIGHTS_VERSION:
        return {**base, "composite": reading["composite_exact"], "composite_weights_version": stored_version,
                "composite_method": "stored"}
    return {**base, "composite": composite_from_sources(prov["sources"], QUI48_WEIGHTS),
            "composite_weights_version": QUI48_WEIGHTS_VERSION, "composite_method": "recomputed_qui48"}


def _with_row(rows, **extra):
    return [{**r, "_row": r, **extra} for r in rows]


def _latest_per_availability(rows, avail, order):
    """Several records made available at the same instant: the one latest by `order` supersedes the others."""
    best, superseded = {}, 0
    for r in rows:
        k = r[avail]
        if k in best:
            superseded += 1
            if r[order] <= best[k][order]:
                continue
        best[k] = r
    return list(best.values()), superseded


def _dedupe_identical(rows, key, ignore=("id",)):
    """Collapse exact double-writes (same key, same content apart from `ignore`); differing duplicates fail."""
    seen, out, dropped = {}, [], 0
    for r in rows:
        body = {k: v for k, v in r.items() if k not in ignore}
        if r[key] in seen:
            if seen[r[key]] != body:
                raise DatasetError(f"conflicting records share {key}={r[key]}")
            dropped += 1
            continue
        seen[r[key]] = body
        out.append(r)
    return out, dropped


def build_dataset(snap: dict[str, list[dict[str, Any]]], *, start_ms: int = WINDOW_START_MS + ORIGIN_OFFSET_MS,
                  end_ms: int = WINDOW_END_MS, step_ms: int = DEFAULT_GRID_STEP_MS) -> dict[str, Any]:
    if start_ms < WINDOW_START_MS or end_ms > WINDOW_END_MS:
        raise DatasetError("dataset window must stay inside the frozen G0 window")
    return build_rows(snap, start_ms=start_ms, end_ms=end_ms, step_ms=step_ms)


def build_rows(snap: dict[str, list[dict[str, Any]]], *, start_ms: int, end_ms: int,
               step_ms: int = DEFAULT_GRID_STEP_MS) -> dict[str, Any]:
    """The G1 row builder without the frozen-window guard (used by live.py on a fresh bounded read).

    Same as-of joins, freshness limits and weight rule as build_dataset; only the window differs.
    """
    if (start_ms - WINDOW_START_MS - ORIGIN_OFFSET_MS) % step_ms:
        raise DatasetError("origins must sit on the G1 3-hour grid (slot + 5 min)")
    origins = make_origin_grid(start_ms, end_ms, step_ms=step_ms)

    by_source = defaultdict(list)
    for r in snap["server_source_observations"]:
        by_source[r["source_id"]].append(r)
    unknown = set(by_source) - set(QUI48_WEIGHTS)
    if unknown:
        raise DatasetError(f"sources without a QUI-48 weight: {sorted(unknown)}")

    sv2_rows = [{**r, "status": str(r["status"]).lower()} for r in snap["sentiment_v2_results"]]
    sv2_rows, sv2_superseded = _latest_per_availability(sv2_rows, "created_ts", "decision_ts")
    glm_rows = [r for r in snap["glm_signals"] if r["horizon_hours"] == 24]

    price_rows, price_dupes = _dedupe_identical(snap["btc_data"], "ts")
    streams = {"price": _with_row(price_rows), "composite": _with_row(snap["server_composite_readings"]),
               "sv2": _with_row(sv2_rows), "glm24": _with_row(glm_rows)}
    max_age = {"price": PRICE_MAX_AGE_MS, "composite": COMPOSITE_MAX_AGE_MS, "sv2": SV2_MAX_AGE_MS,
               "glm24": GLM_MAX_AGE_MS}
    value = {"price": "_row", "composite": "_row", "sv2": "_row", "glm24": "_row"}
    avail = {"price": "ts", "composite": "computed_ts", "sv2": "created_ts", "glm24": "created_ts"}
    fresh = {"composite": "slot_ts", "sv2": "decision_ts", "glm24": "decision_cutoff_ts"}
    status = {"sv2": "status"}
    for sid, rows in by_source.items():
        name = f"src_{sid}"
        streams[name] = rows
        max_age[name] = SOURCE_MAX_AGE_MS.get(sid, DEFAULT_SOURCE_MAX_AGE_MS)
        value[name], avail[name], fresh[name], status[name] = "score", "fetched_at", "observed_at", "status"

    report = build_asof_grid_report(origins, streams, max_age_ms=max_age, value_fields=value,
                                    availability_fields=avail, freshness_fields=fresh, record_status_fields=status)

    evidence = sorted(r["retrieved_ts"] for r in snap["sv2_evidence"] if r.get("dup_of") is None)
    evidence_start = evidence[0] if evidence else None

    rows = []
    for g in report["rows"]:
        o = g["origin_ts"]
        price = g.pop("price")
        comp = g.pop("composite")
        sv2 = g.pop("sv2")
        glm = g.pop("glm24")
        row = {k: v for k, v in g.items() if not k.startswith(("price_", "composite_", "sv2_", "glm24_"))}
        row.update({
            "btc_price": price["btc_price"] if price else None,
            "technical_score": price["technical_score"] if price else None,
            "price_age_ms": g["price_age_ms"],
        })
        row.update(composite_for_origin(o, comp))
        row.update({
            "sv2_score": sv2["sentiment_score"] if sv2 else None,
            "sv2_confidence": sv2["confidence"] if sv2 else None,
            "sv2_evidence_coverage": sv2["evidence_coverage"] if sv2 else None,
            "sv2_event_intensity": sv2["event_intensity"] if sv2 else None,
            "sv2_status": g["sv2_status"],
        })
        glm_live = glm is not None and glm["valid_until_ts"] > o
        row["glm24_direction"] = GLM_DIRECTION[glm["direction"]] if glm_live else None
        row["glm24_status"] = "expired" if glm is not None and not glm_live else g["glm24_status"]
        if evidence_start is None or o < evidence_start + EVIDENCE_WINDOW_MS:
            row["evidence_count_24h"] = None
        else:
            lo, hi = _bisect_right(evidence, o - EVIDENCE_WINDOW_MS), _bisect_right(evidence, o)
            row["evidence_count_24h"] = hi - lo
        rows.append(row)

    return {"rows": rows, "dropped_null_availability": report["dropped_null_availability"],
            "sv2_superseded_same_instant": sv2_superseded, "btc_identical_duplicates": price_dupes}


def _bisect_right(a, x):
    lo, hi = 0, len(a)
    while lo < hi:
        mid = (lo + hi) // 2
        if a[mid] <= x:
            lo = mid + 1
        else:
            hi = mid
    return lo


def coverage(rows: list[dict[str, Any]]) -> dict[str, Any]:
    cols = sorted({k for r in rows for k in r if not k.endswith(("_status", "_age_ms", "_available_at", "_event_ts"))
                   and k != "origin_ts"})
    out = {}
    for c in cols:
        hits = [r["origin_ts"] for r in rows if r.get(c) is not None]
        out[c] = {"non_null": len(hits), "first_origin_ts": hits[0] if hits else None}
    return out


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("snapshot_dir")
    ap.add_argument("--out", required=True, help="output directory for dataset_3h.jsonl and dataset_report.json")
    a = ap.parse_args(argv)
    from .snapshot_verify import verify_snapshot
    verify_snapshot(a.snapshot_dir)  # refuse to build from a snapshot that does not verify
    built = build_dataset(load_snapshot(a.snapshot_dir))
    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    data = out / "dataset_3h.jsonl"
    with open(data, "w", encoding="utf-8") as fh:
        for r in built["rows"]:
            fh.write(json.dumps(r, sort_keys=True, separators=(",", ":")) + "\n")
    rows = built["rows"]
    methods = defaultdict(int)
    for r in rows:
        methods[f"{r['composite_method']}|{r['composite_weights_version']}"] += 1
    report = {
        "dataset_version": DATASET_VERSION,
        "snapshot_manifest_sha256": _sha256(Path(a.snapshot_dir) / "manifest.json"),
        "window_ms": [WINDOW_START_MS, WINDOW_END_MS], "step_ms": DEFAULT_GRID_STEP_MS,
        "origin_offset_ms": ORIGIN_OFFSET_MS,
        "weight_cutover_ms": WEIGHT_CUTOVER_MS, "qui48_weights_version": QUI48_WEIGHTS_VERSION,
        "origins": len(rows), "composite_method_counts": dict(sorted(methods.items())),
        "dropped_null_availability": built["dropped_null_availability"],
        "sv2_superseded_same_instant": built["sv2_superseded_same_instant"],
        "btc_identical_duplicates": built["btc_identical_duplicates"],
        "coverage": coverage(rows),
        "dataset_sha256": _sha256(data),
    }
    (out / "dataset_report.json").write_text(json.dumps(report, indent=1, sort_keys=True) + "\n", encoding="utf-8")
    print(json.dumps({k: report[k] for k in ("origins", "composite_method_counts", "dataset_sha256")}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
