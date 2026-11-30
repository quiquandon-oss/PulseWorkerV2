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
