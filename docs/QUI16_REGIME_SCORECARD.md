# QUI-16 regime scorecard and daily report

Owner decision (14 Dec 2026, QUI-16): descriptive-only scorecard; daily report with private output; narrow implementation, reviewed by ChatGPT.
Specification: QUI-16 comments 7901f45d, cc3819d3 (v2) and 2dcddeb9 (v2.1). Evidence for the population start: e58a7904.

## Route

`GET /api/glm/regime-scorecard` with `Authorization: Bearer <admin token>` (same owner-only gate as the other `V2_OPS_ROUTES`).

| Query | Result |
|---|---|
| none, or `view=scorecard` | Full scorecard. Optional `seed` (default 7) and `b` (bootstrap replicates, 200-10000, default 10000). |
| `view=daily&date=YYYY-MM-DD` | Daily report for that UTC day (default: yesterday). |

- **Read-only.** One bounded D1 read (the newest 3000 ledger rows from the population start; at the cap the output says INCOMPLETE and gives the period it covers), joined to `predictions`, `glm_adjustment_lanes` and `glm_regime`.
- **Private.** `Cache-Control: private, no-store`; it never goes through the GLM edge cache.
- **Fail closed.** A failed read answers 503 `unavailable`, never 0.

## What it does not do

It does not change p_up, a cap, the guard (`minN` 30, `maxWorse` 0.005), a direction or any schedule. It defines no pass/fail threshold.
It adds no table, no migration, no cron and no frontend.

## Rules implemented (from the specification)

- **Population.** Starts at 2026-12-04 15:00 UTC: the first scheduled tick after the regime lane deploy (`6254ec6`, Deploy Worker run 47341006210). It checks every expected 3-hour slot for missing or duplicate rows. A deploy or dashboard change outside GitHub Actions is not observable.
- **Replay gate.** Each row is replayed with `composeLanes()` from its own lane record. Every term read must be a finite number (a missing or null term is never read as 0), and the replay output must be finite before it is compared. A difference of more than 1e-9, or a missing field, makes the row `unavailable` and not verified.
- **Regime-only counterfactual.** A replay with g = 0 and every non-regime term set to 0. The language-model increment is a difference of score deltas, not causal attribution.
- **Versions are never mixed.** Rows written under another `GLM_REGIME_VERSION` or `GLM_LANES_VERSION` are `version_excluded`.
- **Cohorts.**
  - Primary: 09:00 UTC origins, using the guard's own `glm_regime.origin` flag, resampled per origin.
  - Secondary: all ticks, labelled overlapping and resampled per UTC day.
- **Coverage classes.** Ten mutually exclusive classes (v2.1). Coverage = (`no_flip_boundary_capped` + `applied`) / ticks.
- **Metric contract.**
  - Brier and log loss are given as baseline, served and difference; a positive difference is worse.
  - Calibration uses 0.1 bins (inner edges go to the upper bin; bins with n < 5 are flagged small).
  - Hit rates use p_up >= 0.5 as an UP call, with a separate tie count, and Wilson 95% intervals.
  - The bootstrap uses percentiles with a stored seed.
- **Model basis.** Read from each row's own lane record, never from today's state.
- **Daily report.**
  - Header: `data_as_of_utc`, `report_generated_utc`, `outcome_cutoff_utc`.
  - Sections: A pipeline, B/C per tick, D guard, E outcomes.
  - Every unresolved tick is listed as pending, never scored.

## Tests

`tests/glm-regime-scorecard.test.js` runs on the published 14 Dec extract (`tests/fixtures/qui16-lanes-2026-12-14.json`, SHA-256 `18c135b8…`).

It also found that 2 ticks of that extract (4 Dec, 15:01 and 18:01 UTC) were written by `glm-regime-1`, before the `glm-regime-2` deploy (`b1cfb02`, 18:15 UTC). The scorecard excludes them. As a result, the glm-regime-2 bearish all-ticks figures are:
- n = 62;
- served ΔBrier +0.024067; regime-only +0.022733; language-model increment +0.001335.

The earlier published figures (n = 63, +0.02252 / +0.02120) included one glm-regime-1 row.
