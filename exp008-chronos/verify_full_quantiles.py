"""
Manual check for QUI-45 / PR #258 (not run by CI: needs the real model, about 450 MB).

Rebuilds stored EXP-008 forecasts with the pinned Chronos-2 revision and checks, for each one:
  1. the rebuilt context matches the stored context_sha256 (same inputs as production);
  2. on this machine, the original 3-level request and the new 21-level request give bit-identical
     headline values (median, q10, q90): the change itself cannot move them;
  3. the difference to the production-stored values (machine/build float32 noise, if any);
  4. the 21-level path is monotone across levels at every step.

Usage:
  python exp008-chronos/verify_full_quantiles.py --btc-data <btc_data.csv> --ledger <ledger.json> [--n 4]
  (btc_data.csv: columns ts, btc_price; ledger: EXP-008 derived ledger or the QUI-44 extract copy)
"""
import argparse
import csv
import hashlib
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import run_experiment as rx  # noqa: E402

REVISION = "29ec3766d36d6f73f0696f85560a422f50e8498c"


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--btc-data", required=True)
    ap.add_argument("--ledger", required=True)
    ap.add_argument("--n", type=int, default=4)
    a = ap.parse_args(argv)
    import numpy as np
    from chronos import Chronos2Pipeline
    pts = sorted((int(r["ts"]), float(r["btc_price"])) for r in csv.DictReader(open(a.btc_data)))
    fcs = json.load(open(a.ledger))["forecasts"]
    pipe = Chronos2Pipeline.from_pretrained(rx.MODEL_ID, revision=REVISION)
    print("training quantiles:", list(pipe.quantiles))
    checked, ok = 0, True
    for f in sorted(fcs, key=lambda f: -f["input_end_ts"]):
        if f.get("model_revision_resolved") != REVISION:
            continue
        hist = rx.dedupe_near_simultaneous([p for p in pts if p[0] <= f["input_end_ts"]])
        ctx = [p for _, p in hist[-rx.CONTEXT_LENGTH:]]
        if hashlib.sha256(json.dumps(ctx).encode()).hexdigest() != f["context_sha256"]:
            continue
        steps = f["forecast_horizon_steps"]
        ref, _ = pipe.predict_quantiles([np.asarray(ctx, dtype="float32")], prediction_length=steps,
                                        quantile_levels=rx.QUANTILE_LEVELS)
        r10, r50, r90 = (float(v) for v in ref[0][0, -1, :])
        med, q10, q90, path = rx.forecast_quantiles(pipe, ctx, steps)
        same = (med, q10, q90) == (r50, r10, r90)
        mono = all(x <= y for s in path for x, y in zip(s, s[1:]))
        drift = max(abs(x - y) / y for x, y in zip((med, q10, q90),
                                                   (f["forecast_median"], f["forecast_q10"], f["forecast_q90"])))
        print(f"{f['id']}: 3-level == 21-level {same} | path {len(path)}x{len(path[0])} monotone {mono} | "
              f"max rel diff vs stored {drift:.2e}")
        ok &= same and mono
        checked += 1
        if checked == a.n:
            break
    print("checked", checked, "OK" if ok and checked else "FAILED")
    return 0 if ok and checked else 1


if __name__ == "__main__":
    raise SystemExit(main())
