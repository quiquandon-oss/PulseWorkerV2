"""QUI-11 evaluator CLI.

  python3 research/qui11_eval/qui11_run.py --snapshot snapshot.json --manifest manifest.json --mode final --out report.json
  python3 research/qui11_eval/qui11_run.py --snapshot old.json --manifest old.manifest.json --mode retrospective \
      --t0 2026-11-01T00:00:00Z --out dryrun.json

Modes:
  final          the primary reading (§11). Refused unless the §12 gate record (qui11_protocol.T0_GATE: owner GO and
                 complete §12 PASS checkpoint for this T0) is valid, and every scheduled window is resolved (no pending
                 window), so no interim result can be computed during the test (§11 "Interim", A27).
  retrospective  software validation on past data only. The T0 must end before the snapshot; the report is labelled
                 "retrospective software validation, not evidence". Refused for any T0 at or after the frozen T0, so it
                 can never read the live test.
"""
from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import qui11_evaluator as E  # noqa: E402
import qui11_gate as G  # noqa: E402
import qui11_protocol as P  # noqa: E402

HERE = Path(__file__).resolve().parent


def sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def check_protocol_file() -> None:
    got = sha256_file(HERE / "PREREGISTRATION.md")
    if got != P.PREREGISTRATION_SHA256:
        raise SystemExit(f"PREREGISTRATION.md hash mismatch: {got} != frozen {P.PREREGISTRATION_SHA256}")


def load_snapshot(snapshot: Path, manifest: Path) -> dict:
    man = json.loads(manifest.read_text())
    got = sha256_file(snapshot)
    if man.get("snapshot_sha256") != got:
        raise SystemExit(f"snapshot hash mismatch: manifest {man.get('snapshot_sha256')} != file {got}")
    return json.loads(snapshot.read_text())


def parse_t0(s: str) -> int:
    return int(dt.datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp() * 1000)


def run(snapshot: dict, mode: str, t0_ms: int, B: int = P.BOOTSTRAP_B, s5_fn=None) -> dict:
    kw = {} if s5_fn is None else {"s5_fn": s5_fn}
    if mode == "retrospective":
        if t0_ms >= P.T0_MS:
            raise SystemExit("retrospective mode cannot use a T0 at or after the frozen T0 (no interim reading)")
        report = E.evaluate(snapshot, t0_ms, B=B, **kw)
        report["label"] = "retrospective software validation, not evidence"
    elif mode == "final":
        # Only the frozen T0, or a T0 moved under §19 AND recorded in qui11_protocol.T0_MOVES with its QUI-11 record.
        if t0_ms != P.T0_MS and t0_ms not in P.T0_MOVES:
            raise SystemExit("final mode needs the frozen T0, or a §19 move recorded in qui11_protocol.T0_MOVES")
        if t0_ms in P.T0_MOVES and (t0_ms <= P.T0_MS or (t0_ms - P.T0_MS) % P.WINDOW_MS != 0):
            raise SystemExit("a recorded T0 move must be a later 00:00/12:00 UTC origin")
        # §12 gate: the owner GO and the complete §12 PASS checkpoint must be recorded for this T0 (fail closed).
        gate_status, gate_reason = G.validate_gate(P.T0_GATE, t0_ms)
        if gate_status != "valid":
            raise SystemExit(f"final reading refused: §12 gate {gate_status}: {gate_reason}")
        report = E.evaluate(snapshot, t0_ms, B=B, **kw)
        if report["counts"]["pending"]:
            raise SystemExit(f"final reading refused: {report['counts']['pending']} window(s) still pending")
        report["label"] = "QUI-11 primary reading"
        report["t0_record"] = P.T0_MOVES.get(t0_ms, "frozen T0 (§19)")
        report["t0_gate"] = P.T0_GATE
    else:
        raise SystemExit(f"unknown mode {mode}")
    report["mode"] = mode
    report["snapshot_ts"] = snapshot.get("snapshot_ts")
    return report


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--snapshot", required=True, type=Path)
    ap.add_argument("--manifest", required=True, type=Path)
    ap.add_argument("--mode", required=True, choices=["final", "retrospective"])
    ap.add_argument("--t0", default=None, help="ISO time; final mode default is the frozen T0")
    ap.add_argument("--out", required=True, type=Path)
    a = ap.parse_args(argv)
    check_protocol_file()
    t0 = parse_t0(a.t0) if a.t0 else P.T0_MS
    report = run(load_snapshot(a.snapshot, a.manifest), a.mode, t0)
    report["snapshot_sha256"] = sha256_file(a.snapshot)
    a.out.write_text(json.dumps(report, indent=2, sort_keys=True))
    print(json.dumps({"mode": report["mode"], "counts": report["counts"],
                      "labels": {c: v["label"] for c, v in report["labels"].items()}}, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
