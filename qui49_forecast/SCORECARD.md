# QUI-49 G4 matched scorecard — `qui49-scorecard-1`

Research only. Methodology fixed in `qui49_forecast/scorecard.py` before any outcome-based number was computed;
conditionally accepted by the independent review of 2026-12-18 10:19Z with three corrections, all applied here.

## Inputs (fail closed)
- Forecasts: the accepted G3 aggregate `qui49-g3-forecasts` (run 50247431810). `forecast_records.jsonl` must match the
  manifest `records_sha256`, the dataset must match `dataset_sha256`, every record must be `qui49-forecast-4`, and the
  record count must match the reconciliation.
- Outcomes: for each `target_ts`, the frozen G1 dataset's own point-in-time `btc_price` on that grid row (≤ 1h old).

## Matched cohort (per horizon)
All four paths (TimesFM / Chronos-2 × univariate / covariates) have a record, every target step has a realised price,
and the empirical baseline exists.

## Baselines
- `random_walk`: point = price at origin for every step.
- `empirical_quantiles`: type-7 quantiles at the 21 levels of trailing k-step log returns from rows at or before the
  origin, 128-row window, ≥ 30 samples, anchored at the price at origin.

## Losses (ln price, basis points)
- **Primary point metric (sole inferential point loss):** absolute log error at the final step.
  Descriptive only: final-step RMSE, all-step MAE, final-step direction agreement (counts).
- **Primary probabilistic metric:** `rIQS[0.01,0.99]` at the final step = 2 × trapezoid integral of pinball loss over
  τ ∈ [0.01, 0.99] using the registered unequally spaced levels. Weights `w_j = (τ_(j+1) − τ_(j−1)) / 2`, half-gap at
  each end (0.02, 0.045, 0.05 × 17, 0.045, 0.02; sum 0.98). Tails below 0.01 and above 0.99 are excluded, not
  extrapolated: **this is a restricted integrated quantile score, not the full CRPS.** Applied identically to repaired
  Chronos, raw Chronos and the empirical baseline.
  Descriptive only: all-step rIQS, per-level pinball and hit counts, central-interval coverage (98/90/80/50%),
  interval score and median width. Interval metrics use the **repaired** Chronos quantiles.

## Comparisons (11 per horizon; d = loss(A) − loss(B))
P1–P4 each path vs random walk; P5–P6 TimesFM vs Chronos (same variant); P7–P8 covariates vs univariate per model;
Q1–Q2 Chronos univariate / covariates vs empirical; Q3 Chronos covariates vs univariate.
Diebold–Mariano on the primary loss (Newey–West lag = horizon steps, Harvey–Leybourne–Newbold correction, normal
reference), Holm within each horizon's family, moving-block bootstrap 95% CI (block 2 × horizon steps, 10,000 reps,
seed 49).

## Effective sample (n_eff)
Greedy non-overlapping selection over the cohort's dataset rows in ascending order: take the first cohort origin at or
after row `first + offset`, then each next cohort origin at least `horizon steps` rows after the last one taken, so no
two selected target windows overlap. Primary offset 0. Sensitivity: every offset 0 … steps − 1, reporting n_eff and
mean d per offset. Expected from counts: 12h n = 392, n_eff = 99; 24h n = 372, n_eff = 48.

## Claim rule (all required)
n_eff ≥ 60; Holm-adjusted p < 0.05; bootstrap CI excludes 0; non-overlapping mean d has the same sign.
Otherwise `no_detectable_difference` or `descriptive_only_n_eff_below_60` (all 24h comparisons). A passing comparison
means only "lower loss on this matched cohort and window"; never general superiority, calibration or production
readiness, and never inferred from the rearrangement's mechanical pinball gain.

## Sensitivities and disclosures
1. All repaired origins (56) excluded from every path; same family and rule.
2. Raw vs repaired Chronos quantiles: rIQS over all cases, per-level pinball, raw vs repaired on repaired cases only.
3. Offset sensitivity and the non-overlapping subsample (above); first vs second half of the window (descriptive).
4. Repair disclosure: per path, origins, levels, pairs/steps, median/max adjustment, relative 10–90% width at step 0
   for repaired vs clean records.
