"""QUI-11 start gate: validates the pinned T0_GATE record (qui11_protocol.py) against the effective T0 and the frozen hash.

Fail closed. Returns ("valid", None), ("missing", reason) or ("invalid", reason). Mirrored by validateGate() in
qui11/status.js. The record holds provenance references (Linear comment ids), not proof: the PR that changes it must be
reconciled against QUI-11 on Linear by the reviewer.
"""
from __future__ import annotations

import re

import qui11_protocol as P

UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
SHA = re.compile(r"^[0-9a-f]{64}$")
OWNER = "Olivier"
CONDITIONS = tuple(str(i) for i in range(1, 8))


def _int(x) -> bool:
    return isinstance(x, int) and not isinstance(x, bool)


def validate_gate(gate, t0_ms: int, moves: dict | None = None) -> tuple[str, str | None]:
    moves = P.T0_MOVES if moves is None else moves
    if not gate:
        return "missing", "no §12/GO gate record"
    if not isinstance(gate, dict):
        return "invalid", "gate record is not an object"
    go, cp = gate.get("go"), gate.get("checkpoint")
    if not isinstance(go, dict) or not isinstance(cp, dict):
        return "invalid", "gate record needs both the owner GO and the §12 checkpoint"
    for name, part in (("GO", go), ("checkpoint", cp)):
        if not isinstance(part.get("comment_id"), str) or not UUID.match(part["comment_id"]):
            return "invalid", f"{name} comment id is not a full Linear comment id"
        if not _int(part.get("ts_ms")):
            return "invalid", f"{name} time missing"
    sha = gate.get("preregistration_sha256")
    if not isinstance(sha, str) or not SHA.match(sha) or sha != P.PREREGISTRATION_SHA256:
        return "invalid", "gate record is not bound to the full frozen SHA-256"
    if gate.get("t0_ms") != t0_ms:
        return "invalid", "gate record is for another T0"
    if t0_ms != P.T0_MS:
        rec = moves.get(t0_ms)
        if not rec or gate.get("t0_move_record") != rec:
            return "invalid", "a moved T0 needs its §19 move record in T0_MOVES and the same text in the gate record"
    elif gate.get("t0_move_record") is not None:
        return "invalid", "the frozen T0 cannot carry a move record"
    if go.get("owner") != OWNER:
        return "invalid", "the GO is not attributed to the owner"
    if cp.get("result") != "PASS":
        return "invalid", "the §12 checkpoint result is not PASS"
    conds = cp.get("conditions")
    if not isinstance(conds, dict) or set(conds) != set(CONDITIONS):
        return "invalid", "the §12 checkpoint does not list exactly conditions 1-7"
    if any(v != "PASS" for v in conds.values()):
        return "invalid", "a §12 condition is not PASS (failed or unknown)"
    ev = cp.get("evidence_last_ts_ms")
    if not _int(ev):
        return "invalid", "the §12 checkpoint has no evidence time"
    if not ev < t0_ms:
        return "invalid", "the §12 evidence is not before T0"
    chk = cp.get("checked_at_ms")
    if not _int(chk) or not isinstance(cp.get("checked_at_source"), str) or not cp["checked_at_source"].strip():
        return "invalid", "the §12 checkpoint has no evidence-backed check time"
    if not ev <= chk:
        return "invalid", "the §12 check ran before its last required evidence row"
    if not chk < t0_ms:
        return "invalid", "the §12 check did not run before T0"
    if not chk <= cp["ts_ms"]:
        return "invalid", "the §12 checkpoint record predates the check it reports"
    if not go["ts_ms"] < t0_ms:
        return "invalid", "the GO is not before T0"
    if not go["ts_ms"] <= chk:
        return "invalid", "the GO is after the check that confirms its condition"
    return "valid", None
