"""QUI-49 G3: batch forecasts over every frozen G1 origin, with exact-once reconciliation.

Offline research only. Reads the frozen G1 dataset file, runs the accepted G2 adapters, writes files.
No database, no Worker, no schedule, no scoring: G3 produces forecasts; G4 scores them.

Three sub-commands:

  run        One chunk: the selected models (and optionally one origin shard) over every dataset origin.
             Every (model, variant, origin, horizon) key ends as exactly one record or one refusal.
             Records pass the strict contract and the exact pinned-revision check; refusals must match a
             registered reason. Anything else makes the chunk exit non-zero.
  aggregate  Merges chunks into the one complete forecast set G4 consumes. Recomputes the full expected
             key set from the dataset, checks every key is covered exactly once across chunks, that all
             chunks share dataset, code and model revisions, re-validates every record, and writes the
             reconciled manifest. Any gap, overlap or mismatch exits non-zero and writes nothing usable.
  compare    Pre-registered determinism check between two record files (see DETERMINISM below).

DETERMINISM (pre-registered 2026-12-18, before any repeat run):
  Keys must match exactly. Every field must be byte-identical after canonical JSON except the numeric
  forecast fields: point and quantiles (USD/BTC) must agree within max(REL_TOL * |a|, ABS_TOL_PRICE),
  predicted_log_returns within ABS_TOL_RETURN. The stable-content hash is the SHA-256 of the canonical
  record lines; records carry no timings or run timestamps, so the whole record is stable content.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import re
import sys
import time
from collections import Counter
from pathlib import Path
from typing import Any, Iterable

from . import adapters as A

CHUNK_VERSION = "qui49-g3-chunk-1"
MANIFEST_VERSION = "qui49-g3-manifest-1"

REL_TOL = 1e-6          # price values: relative tolerance (about 0.05 USD at 45,000 USD/BTC)
ABS_TOL_PRICE = 1e-6    # USD/BTC floor for values near zero (prices never are; kept for completeness)
ABS_TOL_RETURN = 1e-9   # natural 3h log returns
STEP1_MOVE_MAD_MULTIPLIER = 3.0  # outcome-free cross-path anomaly review threshold

# Registered refusal reasons. A refusal whose message matches none of these fails the run.
REFUSAL_REASONS = (
    ("insufficient_context", re.compile(r"^origin \d+: only \d+ of \d+ context steps available$")),
    ("no_anchor_price", re.compile(r"^origin \d+ has no BTC price: no anchor, no forecast$")),
    ("no_covariate_in_window", re.compile(r"^origin \d+: no covariate observed in the (window|context)$")),
    ("median_crossing", re.compile(r"^origin \d+: median_crossing, rearrangement would move the 0\.5 quantile$")),
)


class BacktestError(RuntimeError):
    pass


def classify_refusal(message: str) -> str | None:
    for name, pattern in REFUSAL_REASONS:
        if pattern.match(message):
            return name
    return None


def canonical(obj: Any) -> str:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), allow_nan=False)


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def key_of(model: str, variant: str, origin_ts: int, horizon_hours: int) -> tuple[str, str, int, int]:
    return (model, variant, int(origin_ts), int(horizon_hours))


def record_key(r: dict[str, Any]) -> tuple[str, str, int, int]:
    return key_of(r["model"], r["variant"], r["origin_ts"], r["horizon_steps"] * A.STEP_MS // 3_600_000)


def load_dataset(path: str | Path) -> tuple[bytes, list[dict[str, Any]]]:
    raw = Path(path).read_bytes()
    rows = [json.loads(line) for line in raw.decode().splitlines() if line.strip()]
    origins = [r["origin_ts"] for r in rows]
    if origins != sorted(set(origins)):
        raise BacktestError("dataset origins must be strictly increasing and unique")
    return raw, rows


def expected_keys(rows: list[dict[str, Any]], models: Iterable[str], shard: tuple[int, int] = (0, 1)):
    k, n = shard
    keys = []
    for model in models:
        for variant in A.VARIANTS:
            for i, row in enumerate(rows):
                if i % n != k:
                    continue
                for h in A.HORIZON_STEPS:
                    keys.append(key_of(model, variant, row["origin_ts"], h))
    return keys


def strict_check(record: dict[str, Any], validate) -> None:
    """The same two checks as the G2 smoke: strict contract, then the exact pinned revision."""
    validate(record)
    if A.PINNED_REVISIONS.get(record["model"]) != record["model_revision"]:
        raise ValueError(f"model_revision {record['model_revision']!r} is not the pinned checkpoint revision")


def _contract_validator():
    try:
        from .contract import CONTRACT_VERSION, validate_forecast_record
    except ImportError as e:  # no unvalidated mode
        raise SystemExit(f"qui49_forecast.contract is required but not available: {e}")
    return validate_forecast_record, CONTRACT_VERSION


def keys_digest(keys: Iterable[tuple]) -> str:
    return sha256_bytes("\n".join(canonical(list(k)) for k in sorted(keys)).encode())


def write_jsonl(path: Path, items: list[dict[str, Any]]) -> str:
    data = "".join(canonical(x) + "\n" for x in items).encode()
    path.write_bytes(data)
    return sha256_bytes(data)


def sort_records(records: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return sorted(records, key=record_key)


def sort_refusals(refusals: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return sorted(refusals, key=lambda r: key_of(r["model"], r["variant"], r["origin_ts"], r["horizon_hours"]))


# ------------------------------------------------------------------------------------------------ run

def run_chunk(dataset: str, out: str, code_sha: str, models: list[str], shard: tuple[int, int],
              only_origins: set[int] | None = None) -> int:
    validate, contract_version = _contract_validator()
    raw, rows = load_dataset(dataset)
    dataset_sha = sha256_bytes(raw)
    if only_origins is not None:
        unknown = only_origins - {r["origin_ts"] for r in rows}
        if unknown:
            raise BacktestError(f"--origins not in dataset: {sorted(unknown)}")
    keys = [k for k in expected_keys(rows, models, shard) if only_origins is None or k[2] in only_origins]
    records, refusals, invalid, unknown_refusals = [], [], [], []
    timings: dict[str, float] = {}
    revisions, runtime = {}, {}
    for model in models:
        t0 = time.time()
        backend = A.load_backend(model)()
        timings[f"{model}:load_s"] = round(time.time() - t0, 1)
        revisions[model] = backend.revision
        runtime[model] = backend.runtime
        t1 = time.time()
        for (m, variant, origin, h) in (k for k in keys if k[0] == model):
            try:
                r = A.forecast_record(m, variant, rows, origin, h, backend, dataset_sha256=dataset_sha,
                                      code_sha=code_sha)
            except A.AdapterError as e:
                reason = classify_refusal(str(e))
                entry = {"model": m, "variant": variant, "origin_ts": origin, "horizon_hours": h,
                         "reason": reason, "message": str(e)}
                (refusals if reason else unknown_refusals).append(entry)
                continue
            try:
                strict_check(r, validate)
            except Exception as e:  # any validator failure makes the record invalid
                invalid.append({"key": list(record_key(r)), "error": str(e)})
                continue
            records.append(r)
        timings[f"{model}:forecast_s"] = round(time.time() - t1, 1)

    records, refusals = sort_records(records), sort_refusals(refusals)
    covered = Counter([record_key(r) for r in records] +
                      [key_of(x["model"], x["variant"], x["origin_ts"], x["horizon_hours"]) for x in refusals])
    failed = {tuple(x["key"]) for x in invalid} | {
        key_of(x["model"], x["variant"], x["origin_ts"], x["horizon_hours"]) for x in unknown_refusals}
    missing = sorted(set(keys) - set(covered) - failed)
    duplicated = sorted(k for k, c in covered.items() if c > 1)

    outdir = Path(out)
    outdir.mkdir(parents=True, exist_ok=True)
    rec_sha = write_jsonl(outdir / "forecast_records.jsonl", records)
    ref_sha = write_jsonl(outdir / "refusals.jsonl", refusals)
    manifest = {
        "chunk_version": CHUNK_VERSION, "contract_version": contract_version,
        "record_version": A.RECORD_VERSION, "dataset_sha256": dataset_sha, "code_sha": code_sha,
        "models": models, "shard": list(shard),
        "origins_filter": sorted(only_origins) if only_origins is not None else None,
        "expected_keys": len(keys), "expected_keys_sha256": keys_digest(keys),
        "records": len(records), "refusals": len(refusals),
        "refusals_by_reason": dict(sorted(Counter(x["reason"] for x in refusals).items())),
        "invalid_records": invalid, "unknown_refusals": unknown_refusals,
        "missing_keys": [list(k) for k in missing], "duplicated_keys": [list(k) for k in duplicated],
        "records_sha256": rec_sha, "refusals_sha256": ref_sha,
        "model_revisions": revisions, "runtime": runtime, "timings": timings,
    }
    (outdir / "chunk_manifest.json").write_text(json.dumps(manifest, indent=1, sort_keys=True) + "\n")
    ok = not (invalid or unknown_refusals or missing or duplicated)
    print(json.dumps({k: manifest[k] for k in ("models", "shard", "expected_keys", "records", "refusals",
                                                "refusals_by_reason", "timings")}, indent=1))
    if not ok:
        print(f"chunk FAILED: invalid={len(invalid)} unknown_refusals={len(unknown_refusals)} "
              f"missing={len(missing)} duplicated={len(duplicated)}", file=sys.stderr)
    return 0 if ok else 1


# ------------------------------------------------------------------------------------------ aggregate

def _read_jsonl(path: Path) -> tuple[bytes, list[dict[str, Any]]]:
    data = path.read_bytes()
    return data, [json.loads(x) for x in data.decode().splitlines() if x.strip()]


def aggregate(dataset: str, chunk_dirs: list[str], out: str) -> int:
    validate, contract_version = _contract_validator()
    raw, rows = load_dataset(dataset)
    dataset_sha = sha256_bytes(raw)
    problems: list[str] = []
    records, refusals, chunks = [], [], []
    code_shas, revisions = set(), {}
    for d in chunk_dirs:
        d = Path(d)
        m = json.loads((d / "chunk_manifest.json").read_text())
        rec_raw, recs = _read_jsonl(d / "forecast_records.jsonl")
        ref_raw, refs = _read_jsonl(d / "refusals.jsonl")
        name = str(d)
        if m.get("chunk_version") != CHUNK_VERSION:
            problems.append(f"{name}: chunk_version {m.get('chunk_version')!r}")
        if m["dataset_sha256"] != dataset_sha:
            problems.append(f"{name}: dataset_sha256 differs from the dataset given to aggregate")
        if m.get("origins_filter") is not None:
            problems.append(f"{name}: a subset run (--origins) cannot be aggregated")
        if sha256_bytes(rec_raw) != m["records_sha256"] or sha256_bytes(ref_raw) != m["refusals_sha256"]:
            problems.append(f"{name}: file hash does not match its chunk manifest")
        if m["invalid_records"] or m["unknown_refusals"] or m["missing_keys"] or m["duplicated_keys"]:
            problems.append(f"{name}: chunk reported a failure")
        own = expected_keys(rows, m["models"], tuple(m["shard"]))
        if keys_digest(own) != m["expected_keys_sha256"]:
            problems.append(f"{name}: expected key set does not match models/shard")
        code_shas.add(m["code_sha"])
        for model, rev in m["model_revisions"].items():
            if revisions.setdefault(model, rev) != rev:
                problems.append(f"{name}: {model} revision differs between chunks")
        chunks.append({"dir": d.name, "models": m["models"], "shard": m["shard"], "records": len(recs),
                       "refusals": len(refs), "records_sha256": m["records_sha256"],
                       "refusals_sha256": m["refusals_sha256"], "timings": m["timings"]})
        records += recs
        refusals += refs
    if len(code_shas) != 1:
        problems.append(f"chunks come from different code SHAs: {sorted(code_shas)}")

    for r in records:
        try:
            strict_check(r, validate)
        except Exception as e:
            problems.append(f"invalid record {list(record_key(r))}: {e}")
    for x in refusals:
        if classify_refusal(x["message"]) != x["reason"]:
            problems.append(f"refusal {x} does not match its registered reason")

    full = set(expected_keys(rows, A.MODELS))
    seen = Counter([record_key(r) for r in records] +
                   [key_of(x["model"], x["variant"], x["origin_ts"], x["horizon_hours"]) for x in refusals])
    missing = sorted(full - set(seen))
    extra = sorted(set(seen) - full)
    duplicated = sorted(k for k, c in seen.items() if c > 1)
    if missing:
        problems.append(f"{len(missing)} expected keys not covered, first {list(missing[0])}")
    if extra:
        problems.append(f"{len(extra)} keys outside the expected set, first {list(extra[0])}")
    if duplicated:
        problems.append(f"{len(duplicated)} keys covered more than once, first {list(duplicated[0])}")

    outdir = Path(out)
    outdir.mkdir(parents=True, exist_ok=True)
    if problems:
        (outdir / "AGGREGATE_FAILED.json").write_text(json.dumps(problems, indent=1) + "\n")
        print("aggregate FAILED:\n" + "\n".join(problems[:20]), file=sys.stderr)
        return 1

    records, refusals = sort_records(records), sort_refusals(refusals)
    rec_sha = write_jsonl(outdir / "forecast_records.jsonl", records)
    ref_sha = write_jsonl(outdir / "refusals.jsonl", refusals)
    per_path = {}
    for model in A.MODELS:
        for variant in A.VARIANTS:
            for h in A.HORIZON_STEPS:
                recs = sum(1 for r in records if record_key(r)[:2] == (model, variant) and record_key(r)[3] == h)
                refs = Counter(x["reason"] for x in refusals
                               if (x["model"], x["variant"], x["horizon_hours"]) == (model, variant, h))
                repaired = [r for r in records if record_key(r)[:2] == (model, variant) and record_key(r)[3] == h
                            and r.get("quantile_repair")]
                per_path[f"{model}/{variant}/{h}h"] = {"records": recs, "refusals": dict(sorted(refs.items())),
                                                      "total": recs + sum(refs.values()),
                                                      "quantile_repaired": len(repaired)}
    manifest = {
        "manifest_version": MANIFEST_VERSION, "contract_version": contract_version,
        "record_version": A.RECORD_VERSION, "dataset_sha256": dataset_sha, "code_sha": code_shas.pop(),
        "model_revisions": revisions,
        "reconciliation": {
            "dataset_origins": len(rows),
            "paths": len(A.MODELS) * len(A.VARIANTS) * len(A.HORIZON_STEPS),
            "expected_keys": len(full), "records": len(records), "refusals": len(refusals),
            "refusals_by_reason": dict(sorted(Counter(x["reason"] for x in refusals).items())),
            "missing": 0, "duplicated": 0, "extra": 0,
            "origins_with_all_paths": sum(1 for c in Counter(record_key(r)[2] for r in records).values()
                                          if c == len(A.MODELS) * len(A.VARIANTS) * len(A.HORIZON_STEPS)),
        },
        "per_path": per_path,
        "step1_move_diagnostics": step1_move_diagnostics(records),
        "quantile_repair": _repair_summary(records),
        "records_sha256": rec_sha, "refusals_sha256": ref_sha,
        "stable_content_sha256": rec_sha,
        "chunks": chunks,
    }
    (outdir / "run_manifest.json").write_text(json.dumps(manifest, indent=1, sort_keys=True) + "\n")
    print(json.dumps({"reconciliation": manifest["reconciliation"], "quantile_repair": manifest["quantile_repair"]},
                     indent=1))
    return 0


def _median(values: list[float]) -> float:
    ordered = sorted(values)
    n = len(ordered)
    if not n:
        raise ValueError("median requires at least one value")
    mid = n // 2
    return ordered[mid] if n % 2 else (ordered[mid - 1] + ordered[mid]) / 2


def _percentile(values: list[float], probability: float) -> float:
    ordered = sorted(values)
    if not ordered:
        raise ValueError("percentile requires at least one value")
    position = (len(ordered) - 1) * probability
    lower = math.floor(position)
    upper = math.ceil(position)
    fraction = position - lower
    return ordered[lower] * (1 - fraction) + ordered[upper] * fraction


def step1_move_diagnostics(records: list[dict[str, Any]]) -> dict[str, Any]:
    """Outcome-free first-step forecast-move diagnostics, grouped by model path and horizon.

    For each path, measure ln(first forecast / origin anchor) in basis points. Within each
    horizon, flag a path for review when its median absolute move is above the cross-path
    median by more than 3 scaled MADs (1.4826 * MAD). This is a diagnostic only: it never
    removes records, changes scores, or declares a forecast invalid.
    """
    moves: dict[tuple[str, str, int], list[float]] = {}
    for record in records:
        point = record.get("point") or []
        anchor = float(record["price_at_origin"])
        if not point or anchor <= 0 or float(point[0]) <= 0:
            continue
        key = (record["model"], record["variant"], int(record["horizon_steps"]))
        moves.setdefault(key, []).append(10_000.0 * math.log(float(point[0]) / anchor))

    result: dict[str, Any] = {
        "method": "cross_path_median_absolute_step1_log_move_mad",
        "threshold_scaled_mad": STEP1_MOVE_MAD_MULTIPLIER,
        "unit": "basis_points_of_natural_log_return",
        "by_horizon": {},
    }
    for horizon in sorted({key[2] for key in moves}):
        path_medians = {
            f"{model}/{variant}": _median([abs(x) for x in values])
            for (model, variant, h), values in moves.items() if h == horizon
        }
        center = _median(list(path_medians.values()))
        mad = _median([abs(value - center) for value in path_medians.values()])
        cutoff = center + STEP1_MOVE_MAD_MULTIPLIER * 1.4826 * mad
        paths = {}
        for (model, variant, h), values in sorted(moves.items()):
            if h != horizon:
                continue
            name = f"{model}/{variant}"
            absolute = [abs(x) for x in values]
            median_abs = _median(absolute)
            paths[name] = {
                "records": len(values),
                "median_signed_move_bps": round(_median(values), 3),
                "median_absolute_move_bps": round(median_abs, 3),
                "p95_absolute_move_bps": round(_percentile(absolute, 0.95), 3),
                "max_absolute_move_bps": round(max(absolute), 3),
                "cross_path_review_flag": median_abs > cutoff and median_abs > center,
            }
        result["by_horizon"][str(horizon)] = {
            "cross_path_median_absolute_move_bps": round(center, 3),
            "cross_path_mad_bps": round(mad, 3),
            "review_cutoff_bps": round(cutoff, 3),
            "paths": paths,
        }
    return result


def _repair_summary(records: list[dict[str, Any]]) -> dict[str, Any]:
    """Disclosure of the pre-registered Chronos-2 monotone rearrangement (counts only; no outcomes)."""
    rep = [r for r in records if r.get("quantile_repair")]
    levels: Counter = Counter()
    adjustments = []
    for r in rep:
        for raw_row, row in zip(r["quantiles_raw"], r["quantiles"]):
            for j, (a, b) in enumerate(zip(raw_row, row)):
                if a != b:
                    levels[r["quantile_levels"][j]] += 1
            diffs = [abs(a - b) for a, b in zip(raw_row, row)]
            if any(diffs):
                adjustments.append(max(diffs))
    adjustments.sort()
    return {
        "records_repaired": len(rep),
        "records_quantile_total": sum(1 for r in records if r.get("quantiles") is not None),
        "origins_affected": len({r["origin_ts"] for r in rep}),
        "crossed_pairs": sum(r["quantile_repair"]["crossed_pairs"] for r in rep),
        "crossed_steps": sum(r["quantile_repair"]["crossed_steps"] for r in rep),
        "levels_moved": {str(k): v for k, v in sorted(levels.items())},
        "step_adjustment_usd_median": adjustments[len(adjustments) // 2] if adjustments else None,
        "step_adjustment_usd_max": adjustments[-1] if adjustments else None,
    }


# -------------------------------------------------------------------------------------------- compare

FORECAST_FIELDS = ("point", "quantiles", "quantiles_raw", "predicted_log_returns")


def _max_diff(a, b, field):
    """Largest absolute and relative difference between two numeric (possibly nested) lists."""
    if a is None or b is None:
        if a is not b:
            raise BacktestError(f"{field}: one side is null")
        return 0.0, 0.0, True
    fa, fb = _flatten(a), _flatten(b)
    if len(fa) != len(fb):
        raise BacktestError(f"{field}: length differs")
    worst_abs = worst_rel = 0.0
    ok = True
    for x, y in zip(fa, fb):
        d = abs(x - y)
        worst_abs = max(worst_abs, d)
        worst_rel = max(worst_rel, d / abs(x) if x else (0.0 if d == 0 else math.inf))
        tol = ABS_TOL_RETURN if field == "predicted_log_returns" else max(REL_TOL * abs(x), ABS_TOL_PRICE)
        ok = ok and d <= tol
    return worst_abs, worst_rel, ok


def _flatten(v):
    return [float(x) for row in v for x in (row if isinstance(row, list) else [row])]


def compare(file_a: str, file_b: str, out: str | None = None, a_subset: bool = False) -> int:
    raw_a, a = _read_jsonl(Path(file_a))
    raw_b, b = _read_jsonl(Path(file_b))
    if a_subset:  # compare only the keys of b (a repeat run over a subset of a's origins)
        keep = {record_key(r) for r in b}
        a = [r for r in a if record_key(r) in keep]
        raw_a = "".join(canonical(r) + "\n" for r in a).encode()
    ka, kb = {record_key(r): r for r in a}, {record_key(r): r for r in b}
    report: dict[str, Any] = {
        "tolerance": {"price_rel": REL_TOL, "price_abs_floor": ABS_TOL_PRICE, "log_return_abs": ABS_TOL_RETURN},
        "records_a": len(a), "records_b": len(b), "a_restricted_to_b_keys": a_subset,
        "stable_content_sha256_a": sha256_bytes(raw_a), "stable_content_sha256_b": sha256_bytes(raw_b),
        "keys_match": set(ka) == set(kb), "metadata_mismatches": [], "max_abs_diff": {}, "max_rel_diff": {},
        "within_tolerance": True,
    }
    if not report["keys_match"]:
        report["within_tolerance"] = False
    for key in sorted(set(ka) & set(kb)):
        ra, rb = ka[key], kb[key]
        meta_a = {k: v for k, v in ra.items() if k not in FORECAST_FIELDS}
        meta_b = {k: v for k, v in rb.items() if k not in FORECAST_FIELDS}
        if canonical(meta_a) != canonical(meta_b):
            report["metadata_mismatches"].append(list(key))
            report["within_tolerance"] = False
        for field in FORECAST_FIELDS:
            d_abs, d_rel, ok = _max_diff(ra.get(field), rb.get(field), field)
            report["max_abs_diff"][field] = max(report["max_abs_diff"].get(field, 0.0), d_abs)
            report["max_rel_diff"][field] = max(report["max_rel_diff"].get(field, 0.0), d_rel)
            report["within_tolerance"] = report["within_tolerance"] and ok
    report["bit_identical"] = report["stable_content_sha256_a"] == report["stable_content_sha256_b"]
    text = json.dumps(report, indent=1, sort_keys=True) + "\n"
    if out:
        Path(out).write_text(text)
    print(text)
    return 0 if report["within_tolerance"] else 1


# ------------------------------------------------------------------------------------------------ cli

def _shard(s: str) -> tuple[int, int]:
    k, n = (int(x) for x in s.split("/"))
    if not (n >= 1 and 0 <= k < n):
        raise argparse.ArgumentTypeError("shard must be K/N with 0 <= K < N")
    return k, n


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("run")
    r.add_argument("dataset")
    r.add_argument("--code-sha", required=True)
    r.add_argument("--out", required=True)
    r.add_argument("--models", default=",".join(A.MODELS))
    r.add_argument("--shard", type=_shard, default=(0, 1), help="K/N: origins whose index %% N == K")
    r.add_argument("--origins", help="comma-separated origin_ts subset (determinism check only; "
                                     "such chunks cannot be aggregated)")
    g = sub.add_parser("aggregate")
    g.add_argument("dataset")
    g.add_argument("chunks", nargs="+")
    g.add_argument("--out", required=True)
    c = sub.add_parser("compare")
    c.add_argument("a")
    c.add_argument("b")
    c.add_argument("--out")
    c.add_argument("--a-subset", action="store_true", help="restrict A to the keys present in B")
    a = ap.parse_args(argv)
    if a.cmd == "run":
        models = a.models.split(",")
        if any(m not in A.MODELS for m in models) or len(set(models)) != len(models):
            raise SystemExit(f"--models must be distinct values from {A.MODELS}")
        if not re.fullmatch(r"[0-9a-f]{40}", a.code_sha):
            raise SystemExit("--code-sha must be a full 40-character commit SHA")
        only = {int(x) for x in a.origins.split(",")} if a.origins else None
        return run_chunk(a.dataset, a.out, a.code_sha, models, a.shard, only)
    if a.cmd == "aggregate":
        return aggregate(a.dataset, a.chunks, a.out)
    return compare(a.a, a.b, a.out, a.a_subset)


if __name__ == "__main__":
    raise SystemExit(main())
