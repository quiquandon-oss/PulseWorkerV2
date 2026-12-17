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
    a = ap.parse_args(argv)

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
    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    with open(out / "forecast_records.jsonl", "w", encoding="utf-8") as fh:
        for r in records:
            fh.write(json.dumps(r, sort_keys=True, separators=(",", ":")) + "\n")
    summary = {"dataset_sha256": sha, "origins": origins, "records": len(records), "refusals": refusals,
               "timings": timings}
    (out / "smoke_summary.json").write_text(json.dumps(summary, indent=1, sort_keys=True) + "\n", encoding="utf-8")
    print(json.dumps(summary, indent=1))
    return 0 if records and not refusals else 1


if __name__ == "__main__":
    raise SystemExit(main())
