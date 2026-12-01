"""Frozen constants of the QUI-11 pre-registration (v1.5, frozen 2026-11-30).

Every value here is copied from research/qui11_eval/PREREGISTRATION.md. Do not change a value after T0 (A27):
a new idea needs a new pre-registration.
"""

PREREGISTRATION_SHA256 = "42932e940f5b0064a2225e677f70f9fa51f07993aca7f71dfb6a7913b88cc699"
PINNED_COMMIT = "86fdf6a02c1a70b3f61a4c20bd63522cbabdcc4b"

HOUR_MS = 3600 * 1000
MIN_MS = 60 * 1000
DAY_MS = 24 * HOUR_MS

# §3 / §19
T0_MS = 1796083200000                 # 2026-12-01T00:00:00Z (moves to the next passing origin under §19 if §12 fails)
WINDOW_MS = 12 * HOUR_MS              # primary horizon
# §19: a moved T0 is valid only if recorded here with its QUI-11 record (comment id) before the reading.
# Empty = T0 did not move. Example entry: {1796126400000: "QUI-11 comment <id>: §12 FAIL, T0 moved to 12:00"}.
T0_MOVES: dict[int, str] = {}
# §12 start gate (QUI-11, added 1 Dec 2026 after the ChatGPT gate review; no frozen value changes). The durable record
# that the owner GO and the complete §12 PASS checkpoint exist for the effective T0. The evaluator is offline, so these
# ids are provenance references, not cryptographic proof: the PR reviewer reconciles them against QUI-11 on Linear.
# Validated by qui11_gate.validate_gate(); mirrored in qui11/status.js QUI11.t0Gate (the parity test compares the two
# JSON blocks byte-for-byte after parsing). For a §19 move, replace this record with the moved T0's record and put the
# same text as T0_MOVES[t0] in "t0_move_record". Empty dict = no gate record: final mode refuses, the screen shows
# "awaiting_gate".
# BEGIN T0_GATE
T0_GATE = {
    "t0_ms": 1796083200000,
    "t0_move_record": None,
    "preregistration_sha256": "42932e940f5b0064a2225e677f70f9fa51f07993aca7f71dfb6a7913b88cc699",
    "go": {
        "comment_id": "737410c9-f2dd-4d9c-a4df-228f9036bd32",
        "ts_ms": 1796020931525,
        "owner": "Olivier",
        "quote": "Ok go for me",
        "condition": "§12 conditions 4 and 5 PASS at the 23:20 UTC check"
    },
    "checkpoint": {
        "comment_id": "e20e0b24-07aa-4ec5-8565-7654abda30a0",
        "ts_ms": 1796099715745,
        "result": "PASS",
        "conditions": {"1": "PASS", "2": "PASS", "3": "PASS", "4": "PASS", "5": "PASS", "6": "PASS", "7": "PASS"},
        "condition_checks": {
            "4": {
                "evidence_last_ts_ms": 1796079654000,
                "checked_at_ms": 1796080622492,
                "source": "Claude session tool log: read-only D1 query of the 22:00/23:00 sv2-1.1.0 rows, sent 23:16:59.644Z, result 23:17:02.492Z on 30 Nov; quoted on QUI-11 6dfd417e-850e-4093-a928-d26c8fae934c (the 23:17 Linear post failed on a worker restart)"
            },
            "5": {
                "evidence_last_ts_ms": 1796040058472,
                "checked_at_ms": 1796048360385,
                "source": "read-only D1 query of btc_data [00:00,00:10] and [12:00,12:10] on 30 Nov, result 14:19:20.385Z; recorded on QUI-11 49dadb38-c311-4972-957d-6b319763ec9a"
            }
        },
        "owner_timing_acceptance": {
            "comment_id": "bc4d0e10-11a5-45e4-aba3-1ef1d78df33f",
            "owner": "Olivier",
            "text": "Yes: the 23:17 check (planned 23:20) meets the conditional GO; times are recorded as they happened"
        }
    }
}
# END T0_GATE
DESCRIPTIVE_MS = 24 * HOUR_MS         # 24 h, descriptive only
TEST_DAYS = 30                        # A15/A20: origins from T0 to the last origin before T0 + 30 days
ROW_SLACK_MS = 10 * MIN_MS            # A17: entry in [t, t+10 min], exit in [t+12 h, t+12 h+10 min]
INPUT_MAX_AGE_MS = 3 * HOUR_MS        # A7: decision_ts >= t - 3 h
CALC_VERSION = "sv2-1.1.0"
INPUT_STATUSES = ("OK", "DEGRADED")
ASSET = "BTC"

# §7
FOLLOW_UP = 55.0                      # S1: +1 if s > 55
FOLLOW_DOWN = 45.0                    # S1: -1 if s < 45; S3: +1 if s < 45
S4_UP = 0.60
S4_DOWN = 0.40
S5_HORIZON_H = 12
FAMILY = ("S1", "S2", "S3", "S5")     # A19: confirmatory family, F = 4
DESCRIPTIVE = ("S4",)
BASELINES_K = ("B1", "B2", "B3", "B4")

# §5 / A18 / A24 — percent units. Each case replaces the primary case.
COSTS = {
    "primary":  {"per_leg": 0.05, "per_position_window": 0.0, "short": 0.015},
    "stress_a": {"per_leg": 0.10, "per_position_window": 0.0, "short": 0.03},
    "stress_b": {"per_leg": 0.0,  "per_position_window": 0.10, "short": 0.03},
    "stress_c": {"per_leg": 0.20, "per_position_window": 0.0, "short": 0.05},
}

# §9 / A23 / A25
BLOCK_L = 6
SENSITIVITY_L = (4, 10)
BOOTSTRAP_B = 10_000
SEED = 20261129
ALPHA = 0.05
M_MIN = 50                            # A23: Inconclusive if M < 50 (M = 50 is sufficient, A28)
MIN_POSITION_WINDOWS = 30             # Insufficient if fewer windows with a position != 0
COVERAGE_MIN = 0.50
COVERAGE_SUPPORTED = 0.70
