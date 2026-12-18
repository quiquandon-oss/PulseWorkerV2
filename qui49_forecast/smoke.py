"""QUI-49 G2 smoke run: real models on the last frozen origins, all four variants, both horizons.

Offline research only: reads the G1 dataset file, loads each model once, writes forecast records as
JSONL. No database, no Worker, no schedule. A record is emitted only if forecast_record succeeds; any
refusal is listed in the summary with its reason.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import time
from pathlib import Path

from . import adapters as A


def latest_origins(rows, n):
    usable = [r["origin_ts"] for r in rows if r.get("btc_price") is not None]
    return usable[-n:]


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("dataset", help="dataset_3h.jsonl from G1")
    ap.add_argument("--origins", type=int, default=2)
    ap.add_argument("--code-sha", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--models", default=",".join(A.MODELS))
    ap.add_argument("--allow-stub-revisions", action="store_true", help=argparse.SUPPRESS)  # unit tests only
    ap.add_argument("--require-contract", action="store_true",
                    help="fail unless qui49_forecast.contract exists and every record passes it")
    a = ap.parse_args(argv)
    try:
        from .contract import validate_forecast_record
    except ImportError:
        validate_forecast_record = None
    if a.require_contract and validate_forecast_record is None:
        raise SystemExit("qui49_forecast.contract is required but not available")

    raw = Path(a.dataset).read_bytes()
    sha = hashlib.sha256(raw).hexdigest()
    rows = [json.loads(line) for line in raw.decode().splitlines() if line.strip()]
    origins = latest_origins(rows, a.origins)
    records, refusals, timings = [], [], {}
    for model in a.models.split(","):
        t0 = time.time()
        backend = A.load_backend(model)()
        timings[f"{model}:load_s"] = round(time.time() - t0, 1)
        for variant in A.VARIANTS:
            for origin in origins:
                for h in A.HORIZON_STEPS:
                    t1 = time.time()
                    try:
                        records.append(A.forecast_record(model, variant, rows, origin, h, backend,
                                                         dataset_sha256=sha, code_sha=a.code_sha))
                    except A.AdapterError as e:
                        refusals.append({"model": model, "variant": variant, "origin_ts": origin, "horizon_hours": h,
                                         "reason": str(e)})
                    timings.setdefault(f"{model}:{variant}:max_forecast_s", 0)
                    timings[f"{model}:{variant}:max_forecast_s"] = max(timings[f"{model}:{variant}:max_forecast_s"],
                                                                      round(time.time() - t1, 2))
    invalid = []
    if validate_forecast_record is not None:
        for r in records:
            try:
                validate_forecast_record(r, allow_test_stub=a.allow_stub_revisions)
                if not a.allow_stub_revisions and not A.PINNED_REVISIONS.get(r["model"]) == r["model_revision"]:
                    raise ValueError(f"model_revision {r['model_revision']!r} is not the pinned checkpoint revision")
            except Exception as e:  # any validator failure makes the record invalid
                invalid.append({"model": r["model"], "variant": r["variant"], "origin_ts": r["origin_ts"],
                                "horizon_steps": r["horizon_steps"], "error": str(e)})
    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    with open(out / "forecast_records.jsonl", "w", encoding="utf-8") as fh:
        for r in records:
            fh.write(json.dumps(r, sort_keys=True, separators=(",", ":")) + "\n")
    summary = {"dataset_sha256": sha, "origins": origins, "records": len(records), "refusals": refusals,
               "contract": "validated" if validate_forecast_record is not None else "not available",
               "invalid_records": invalid, "timings": timings,
               "records_brief": [{"model": r["model"], "variant": r["variant"], "origin_ts": r["origin_ts"],
                                  "horizon_steps": r["horizon_steps"], "target_transform": r["target_transform"],
                                  "model_revision": r["model_revision"], "price_at_origin": r["price_at_origin"],
                                  "point_first": round(r["point"][0], 2), "point_last": round(r["point"][-1], 2)}
                                 for r in records]}
    (out / "smoke_summary.json").write_text(json.dumps(summary, indent=1, sort_keys=True) + "\n", encoding="utf-8")
    print(json.dumps(summary, indent=1))
    return 0 if records and not refusals and not invalid else 1


if __name__ == "__main__":
    raise SystemExit(main())
