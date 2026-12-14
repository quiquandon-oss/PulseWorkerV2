# QUI-44 — TimesFM 2.5 + Chronos-2 historical accuracy scorecard

> **CryptoPulse V2 research evidence. Not a CryptoPredict X production-model evaluation.**
> These results describe the CryptoPulse V2 research challengers EXP-004 (TimesFM 2.5, `timesfm-2.5-200m`) and EXP-008 (Chronos-2, `amazon/chronos-2`) on BTC at 12 h and 24 h. They must not be used to infer the performance of any CryptoPredict X production component (see §1).

Research only. The scorer reads a frozen extract and writes `out/`. No production change, no deployment, no change to model policy. Informational, not financial advice.

- **Version:** scorer `qui44-scorecard-2`, config `qui44-scorecard-config-2`. Revised after the ChatGPT review of 2026-12-14; changes from v1 are in §11.
- **Run:** `python3 scorecard.py` (stdlib only).
- **Tests:** `python3 -m pytest research/qui44_scorecard` (part of the CI `research/` job).

## 1. Scope and provenance

| | |
|---|---|
| What is evaluated | Every stored EXP-004 and EXP-008 forecast, from the first record (TimesFM 2026-09-06; Chronos 2026-10-30) to the extract date |
| Assets / horizons | BTC; 12 h and 24 h (the only ones either experiment ever stored) |
| Not evaluable | LINK, ETH, SOL, HYPE; 1 h and 4 h. No V2 record exists. Coverage of these is **not** claimed. |
| Owner decision (2026-12-14, reconfirmed after the ChatGPT review) | QUI-44 is evaluated on CryptoPulse V2 data, "based on the history since active in V2". No CryptoPredict X / QUI-38 evaluation path is in scope. |

**Reuse for CryptoPredict X (not claimed):**
- The *evaluator* is model-agnostic. It needs, per forecast: origin, issue time, target, price at origin, forecast, optional quantiles, and a price series.
- Whether the *data* can stand in for CryptoPredict X depends on compatibility evidence this folder does not have: the same model versions, context length, input series and cadence, and the same issue pipeline as the QUI-38 production records.
- Until that is shown, this is V2 evidence only.
- A CryptoPredict X evaluation path (QUI-38 production records, 1 h / 4 h / 24 h, supported assets) is out of scope by owner decision (2026-12-14).

### Data lineage (frozen 2026-12-14; hashes in `SHA256SUMS`; sources in `extract/PROVENANCE.json`)

| File | Source |
|---|---|
| `timesfm_12h.json`, `timesfm_24h.json` | Production `GET /research/timesfm-recent?horizon=H&limit=500` (public, read-only, owner-authorised). D1 table `experiment_4_timesfm`. `summary.total` = 100 each, so the full table. |
| `chronos_ledger.json` | Branch `research-data/exp008-chronos` at `a2d6915`, `exp008_chronos/derived/ledger.json` |
| `btc_data.csv` | `data-exports/btc_data.csv`: the daily export of production `btc_data`. 3528 rows, 2026-05-05 → 2026-12-13 21:01, written about every 3 h, two rows per run. |

## 2. Eligibility rules

Each record gets exactly one population and one join class (test enforced).

**Populations, in precedence order:**

| Population | Rule | Scored? |
|---|---|---|
| `duplicate_origin` | A later copy of an already-issued (model, horizon, origin) | Never. Audit trail in `coverage.*.duplicate_audit`. |
| `retrospective` | Issued at or after its own target | Never |
| `stale` | Issued more than 2 h after its origin, so not available at its stated origin | Not in the primary score; `incl_stale` sensitivity only |
| `live` | Everything else | **Primary** |

**Actual price (primary join):** the nearest `btc_data` price to `target_ts`, within **±5 min**.
- The series is written by the same scheduled run that sets the origin. The at-target row lands within seconds of `target_ts`: median offset 0.1 min, 99 % within 0.8 min. The next row is about 3 h away.
- Every join's signed offset is kept in `rows.csv`.
- A target with no price within ±5 min is `no_price_within_tolerance` and is listed in `coverage.*.unmatched`.

**Experiments' own rule (sensitivity only):** the first price with ts ≥ `target_ts`, up to 185 min later. When the at-target row is a few milliseconds early, this skips it and takes the row about 3 h later. The v1 report used this rule (§11).

### Coverage

| | TimesFM 12h | TimesFM 24h | Chronos 12h | Chronos 24h |
|---|---|---|---|---|
| Records | 100 | 100 | 44 | 44 |
| live / stale / retrospective / duplicate | 71 / 28 / 0 / 1 | 71 / 28 / 0 / 1 | 33 / 10 / 1 / 0 | 33 / 11 / 0 / 0 |
| Join ok / no price within ±5 min / not due | 98 / 1 / 1 | 95 / 3 / 2 | 43 / 0 / 1 | 40 / 2 / 2 |
| **Scored (live and joined)** | **69** | **68** | **32** | **31** |

- **Duplicate:** TimesFM origin 2026-12-04 15:01, ids 185/187 (12h) and 186/188 (24h). Issued at 15:12 and 16:11 with identical forecasts; ids 185/186 are kept.
- **Stale:** issue lags range from 2.0 h to 18.1 h (the 18.1 h Chronos 24h record; it is retrospective at 12h); the list is in `coverage.*.stale_issue_lag_h`. Chronos reuses TimesFM origins, so a late TimesFM run makes the Chronos record late too.
- **No price within ±5 min (6 targets):** gaps in `btc_data`, where the nearest row is 113–540 min away.

### Stored actuals vs the export (source-of-truth decision)

| Stored actual equals … | Records |
|---|---|
| The same row under both rules (at-target row at or after target) | 136 |
| The at-target row only | 5 |
| The row about 3 h after target only (experiment rule skipped an at-target row a few ms early) | 131 |
| Neither rule's row in the export | 11 |
| No stored actual (not yet resolved) | 5 |

- **What this shows:** the experiments' resolvers use "first price at or after target". So about half of the stored "12 h / 24 h" actuals in EXP-004 and EXP-008 are really 15 h / 27 h actuals.
- **The 5 v1 "discrepancies"** are cases where the experiment did use the at-target row; my v1 rule did not.
- **The 11 "neither" records** (listed in `coverage.*.stored_actual_neither`) are mostly targets in `btc_data` gaps. The stored value cannot be traced to any export row, possibly because the export is missing rows that D1 had; this is not verified.
- **Decision:** the actual is always recomputed from the frozen export with the ±5 min rule, and stored actuals are never used for scoring.

## 3. Metrics

All metrics use scored rows. `p0` = price at the origin.

| Metric | Definition |
|---|---|
| APE | \|predicted price − actual\| / actual × 100 |
| USD error | \|predicted price − actual\| |
| Signed bias | (predicted − actual) / actual × 100. Positive = forecast too high. |
| Direction | UP if the predicted return is > 0. A hit if the sign matches the actual return. Wilson 95 % interval. |
| z | \|actual return − predicted return\| / horizon volatility |
| Horizon volatility (`vol-1`) | Std of log returns over the 14 days to the origin, × √(h / mean spacing). Point-in-time (test enforced). |
| Interval (Chronos) | Share of actuals inside q10–q90 (nominal 0.80), misses below / above, width as % of `p0` |
| Baselines | No-change (predicted return 0); always-UP direction |
| 7-day trend (`regime-1`) | 7-day return at the origin: down < −5 %, up > +5 %, otherwise range. A segmentation hypothesis, not a finding. |

## 4. Results per model (primary: live forecasts)

| | n | APE median | APE mean | No-change APE median | Direction | Always-UP | Bias mean | USD error median |
|---|---|---|---|---|---|---|---|---|
| TimesFM 12h | 69 | 0.91 % | 1.67 % | 0.73 % | 32/69 | 31/69 | +0.72 % | $646 |
| TimesFM 24h | 68 | 1.54 % | 2.43 % | 1.26 % | 25/68 | 31/68 | +1.06 % | $1 193 |
| Chronos 12h | 32 | 1.27 % | 2.39 % | 1.64 % | 15/32 | 10/32 | +1.13 % | $818 |
| Chronos 24h | 31 | 1.98 % | 3.28 % | 1.68 % | 13/31 | 13/31 | +1.32 % | $1 320 |

Unmatched lanes cover different periods (TimesFM from September, Chronos from 2026-10-30). Compare the models only in §5.

**Sensitivities** (APE median; model vs its own no-change):

| | Primary | Incl. stale | Experiment join rule |
|---|---|---|---|
| TimesFM 12h | 0.91 vs 0.73 | 0.81 vs 0.73 | 1.02 vs 0.80 |
| TimesFM 24h | 1.54 vs 1.26 | 1.44 vs 1.18 | 1.60 vs 1.19 |
| Chronos 12h | 1.27 vs 1.64 | 1.06 vs 1.52 | 1.23 vs 1.54 |
| Chronos 24h | 1.98 vs 1.68 | 1.77 vs 1.52 | 2.03 vs 2.12 |

**Chronos q10–q90 coverage:**
- 12h: 0.66 (Wilson 0.48–0.80); 7 below, 4 above; median width 4.9 %.
- 24h: 0.68 (0.50–0.81); 7 below, 3 above; median width 7.4 %.

## 5. Matched comparison (same origin, both models; primary)

**Cohorts:**
- 12h: 32 pairs on 31 UTC days, 2026-10-31 → 12-13.
- 24h: 31 pairs on 30 days, 2026-10-31 → 12-12.

**Statistics, all on the same cohort and the same paired difference d = APE(a) − APE(b), in pp (positive = a is worse):**
- Effect: mean, median, standard deviation, standardised d_z = mean / sd, and the share of pairs where a is worse.
- **Day-cluster bootstrap:** resample whole UTC days with replacement, B = 10 000, seed 44. Percentile 95 % CI of the pooled **mean** and of the **median**.
- **Cluster sign-flip permutation:** flip the sign of each day's diffs together, 20 000 draws, seed 44. Null = the diffs are symmetric around 0. Statistic = |pooled mean|.
- **Sign test:** exact binomial test of P(d > 0) = 0.5. It tests the **share / median**, not the mean. Shown per pair (assumes independence) and per day (day means, respects clustering).

| a vs b | Mean (bootstrap 95 % CI) | Median (CI) | d_z | a worse | Sign-flip p (mean) | Sign test p, pairs / days |
|---|---|---|---|---|---|---|
| 12h TimesFM vs no-change | **+0.38 [0.07, 0.74]** | +0.17 [−0.06, 0.62] | 0.38 | 19/32 | **0.034** | 0.38 / 0.28 |
| 12h Chronos vs no-change | +0.11 [−0.19, 0.44] | +0.15 [−0.02, 0.33] | 0.12 | 19/32 | 0.50 | 0.38 / 0.28 |
| 12h TimesFM vs Chronos | +0.27 [−0.09, 0.69] | −0.02 [−0.18, 0.44] | 0.23 | 16/32 | 0.22 | 1.0 / 1.0 |
| 24h TimesFM vs no-change | **+0.87 [0.16, 1.75]** | **+0.31 [0.04, 0.85]** | 0.38 | 23/31 | **0.025** | **0.011 / 0.016** |
| 24h Chronos vs no-change | +0.36 [−0.06, 0.82] | **+0.38 [0.20, 0.60]** | 0.29 | 22/31 | 0.12 | **0.029 / 0.016** |
| 24h TimesFM vs Chronos | +0.51 [−0.14, 1.28] | +0.17 [0.01, 0.73] | 0.25 | 21/31 | 0.19 | 0.07 / 0.10 |

**Reconciling the Chronos 24h result** (v1: mean CI crossed 0 while the sign test gave p = 0.006):
- The two statistics answer different questions on the same cohort.
- **The typical pair:** Chronos is a little worse than no-change in 22 of 31 pairs. The median diff is +0.38 pp with a CI clear of 0, and the day-level sign test gives p = 0.016.
- **The mean:** a few large errors, in both directions (sd 1.26 pp), make the mean diff noisy. Its CI crosses 0 and the sign-flip test gives p = 0.12.
- **Conclusion:** Chronos 24h is *usually slightly worse* than no-change. A *mean* loss is not established. This is not a conclusive result in either direction.

**Reading:**
- **TimesFM vs no-change:** worse than no-change on the mean at both horizons, and on mean, median and share at 24h. This is the only result where every statistic agrees.
- **Chronos vs no-change:** not better than no-change at either horizon.
- **TimesFM vs Chronos:** Chronos's lead over TimesFM is **not established**. Every mean CI and permutation test includes 0.
- **Sensitivities:** the incl-stale and experiment-join-rule matched results (`matched.*.incl_stale`, `matched.*.experiment_join_rule`) agree in sign.

## 6. Quality bands (`bands-2`; frozen; calibration rows only)

**Method:**
- **Calibration window:** origins before 2026-11-20; holdout from 2026-11-20. The split is unchanged from v1.
- **Rule:** per horizon, the cut-offs are the 25th / 50th / 75th percentiles of the **model z**, with TimesFM and Chronos live calibration forecasts pooled (n = 61 per horizon: TimesFM 49, Chronos 12).
- **Meaning:** "Excellent" = as good as the models' best quarter of calibration-period errors; "Poor" = their worst quarter. A test shows that changing holdout rows cannot move the cut-offs.

| Horizon | Excellent ≤ | Good ≤ | Middle ≤ | No-change z quartiles | APE equivalent at median calibration vol | No-change share E / G / M / P |
|---|---|---|---|---|---|---|
| 12h | 0.204 | 0.734 | 1.206 | 0.124 / 0.486 / 1.138 | 0.27 / 0.97 / 1.59 % | 0.29 / 0.29 / 0.24 / 0.18 |
| 24h | 0.366 | 0.732 | 1.126 | 0.249 / 0.658 / 1.214 | 0.69 / 1.37 / 2.11 % | 0.31 / 0.22 / 0.14 / 0.33 |

The no-change quartiles sit at or below the model cut-offs. In the calibration window, no-change already lands in Excellent or Good more often than the models' own 50 %.

**Holdout distributions (descriptive only; about 20 rows per lane):**

| | Excellent | Good | Middle | Poor |
|---|---|---|---|---|
| TimesFM 12h (20) | 5 | 6 | 3 | 6 |
| TimesFM 24h (19) | 4 | 4 | 6 | 5 |
| Chronos 12h (20) | 4 | 8 | 2 | 6 |
| Chronos 24h (19) | 5 | 6 | 3 | 5 |
| No-change 12h / 24h | 6 / 9 | 7 / 2 | 2 / 5 | 5 / 3 |

**History and disclosure:**
- v1 used no-change z quartiles, pooled across horizons. It was replaced at the reviewer's request.
- The v1 holdout counts had been seen when `bands-2` was specified. The rule change answers the reviewer's methodological point and was not chosen from holdout results.
- The band shares are descriptive, not proof of model quality.

## 7. Error-pattern evidence (primary, with matched and incl-stale checks)

| Hypothesis | Metric (n) | TimesFM 12h / 24h | Chronos 12h / 24h | No-change / BTC | Holds on matched? / incl-stale? |
|---|---|---|---|---|---|
| **Forecasts lean against the prior move** | r(predicted return, prior 24 h return) (69 / 68; 32 / 31) | **−0.45 [−0.62, −0.24] / −0.55 [−0.69, −0.35]** | +0.30 [−0.06, 0.58] / +0.26 [−0.10, 0.56] | BTC actual r = +0.21 / +0.13 | Yes (TimesFM −0.46 / −0.56) / Yes |
| Errors after a move | r(signed error, prior 24 h return) | −0.31 / −0.35 | −0.13 / −0.05 | No-change −0.21 / −0.13 | Yes / Yes |
| Low amplitude | median \|predicted\| / median \|actual\| | 0.26 / 0.26 | 0.35 / 0.53 | 0 | Yes / Yes |
| No return signal | r(predicted, actual) | −0.26 [−0.47, −0.03] / −0.15 [−0.38, 0.09] | −0.02 / −0.26 | — | Yes / Yes |
| Over-prediction in down-trends | Mean bias, 7-day trend < −5 % (17 per lane) | +2.6 % / +3.9 % | +2.0 % / +2.5 % | Mean actual −1.7 % / −1.8 % | Yes / Yes (n 19–20) |
| Down-trend APE vs no-change | Median APE (17) | 2.42 vs 1.96 / 3.71 vs 3.00 | 1.88 vs 1.96 / 3.06 vs 3.00 | — | Yes / Yes |
| Chronos intervals too narrow | q10–q90 coverage, down / range | — | 0.59 / 0.67 (12h); 0.59 / 0.75 (24h) | Nominal 0.80 | Yes |

**v1 "TimesFM lags after moves" corrected:**
- TimesFM's forecast is strongly *anti*-correlated with the prior 24 h move: it predicts a reversal. In this period BTC mildly continued instead.
- Example: origin 2026-12-05 03:00, after a −15.5 % day. TimesFM 24h predicted +10.1 %; the actual was −0.8 %.
- Chronos does the opposite, mildly extending the move; that effect is not significant.

**Concentration:**
- All down-trend rows fall on 17 days, in two episodes: 11–22 Nov and 3–11 Dec. The largest errors in every lane are the 2026-12-03 and 2026-12-04 crash origins (BTC −6 % to −17 %).
- The down-trend findings are therefore two episodes, not 17 independent observations.

**Plots and examples:**
- `out/signed_error_vs_prior24h.svg`: signed error vs prior 24 h return per lane; model and no-change.
- `out/ape_by_trend.svg`: median APE by trend; model vs no-change.
- Largest errors per lane: `per_model.*.patterns.largest_errors`.
- Weekly medians: `patterns.weekly`.

## 8. Timing

**Not measurable.** Each record holds one value at the target time:
- TimesFM: a point forecast.
- Chronos-2: the median, q10 and q90.

Nothing says *when* within the horizon a move happens, and chart alignment must not be read as timing skill.

**Required to measure timing:**
1. The full per-step forecast path for every origin (one value per price-series step up to the horizon, with timestamps), written at issue time and immutable.
2. Per-step quantiles q10 / q50 / q90.
3. The actual path for the same steps, joined with the same ±5 min rule.
4. A pre-registered event definition, frozen before scoring. Examples: the first crossing of ±k × horizon volatility from the origin price, or the time of the local high / low.
5. A pre-registered timing tolerance (for example ± one 3 h step) and a no-event class, so missed and false events are scored too.

## 9. Ranked improvement backlog (proposals only; nothing applied)

Ranked by measured impact on the primary cohort. Every model change needs its own pre-registered experiment on new data. Do not simply raise responsiveness (overshoot risk; see the 12-05 example).

| # | Item | Evidence | Expected impact |
|---|---|---|---|
| 1 | **Fix actual resolution in EXP-004 / EXP-008 resolvers.** Use the nearest row within ±5 min, not the first row at or after the target. | 131 of 283 stored actuals are the row about 3 h late (§2) | All stored accuracy, and the "actual at target" marker on the app chart; measurement validity |
| 2 | **TimesFM reversal bias after moves** (context length, horizon-specific adapter, or a frozen blend with no-change) | r(pred, prior move) −0.45 / −0.55; worse than no-change at both horizons | Largest model-side error source for TimesFM |
| 3 | **Down-trend up-bias, both models** (regime-conditioned bias correction, tested prospectively) | +2.0 to +3.9 % mean bias in two down-trend episodes | Large, but rests on 2 episodes |
| 4 | **Chronos interval calibration** (conformal widening fitted on the calibration window) | Coverage 0.66 / 0.68 against 0.80; 0.59 in down-trends | Interval reliability |
| 5 | **Issue freshness**: 28 of 100 TimesFM records per horizon and 22 of 88 Chronos records were issued more than 2 h after their origin (one Chronos record after its own target) | §2 | Primary sample size; usefulness to a live user |
| 6 | **Uniqueness constraint** on (model, horizon, origin) and immutable forecast ids | TimesFM origin 2026-12-04 written twice | Data integrity |
| 7 | **Store the forecast path and per-step quantiles** | §8 | Needed before timing can be scored |
| 8 | **Re-run with the frozen `bands-2`** once there are more than 60 matched live holdout pairs | About 20 per lane now | Power |
| 9 | **1 h / 4 h and other assets** can only be collected prospectively | §1 | Coverage |

## 10. Files

| Path | Content |
|---|---|
| `config.json` | Frozen rules (`qui44-scorecard-config-2`) |
| `scorecard.py` | Scorer (`qui44-scorecard-2`) |
| `test_qui44_scorecard.py` | 18 tests: point-in-time features; nearest-join and tolerance; population precedence; duplicates; sign-flip, sign test, bootstrap; paired statistics sharing one cohort; record accounting; one-to-one matching in all cohorts; bands ignoring holdout rows; committed outputs reproducible; extract hashes |
| `extract/`, `SHA256SUMS` | Frozen inputs |
| `out/results.json`, `out/bands.json`, `out/rows.csv` | Outputs. `rows.csv` has every record with population, join, offset, stored actual and the experiment-rule actual. |
| `out/*.svg` | Plots |

## 11. Changes from v1 (after the ChatGPT review, 2026-12-14)

1. **Label and scope.** The report is labelled CryptoPulse V2 evidence. The owner reconfirmed CryptoPulse V2 scope; no CryptoPredict X path (§1).
2. **Join.** v1 used the first price at or after the target within 185 min; v2 uses the nearest price within ±5 min. About half of the v1 joins were the row 3 h late. The old rule is kept as a sensitivity.
3. **Stale records.** Now excluded from the primary score and reported separately and as a sensitivity.
4. **Duplicate audit.** An audit trail is kept, and population precedence is explicit.
5. **Stored-actual reconciliation.** Each stored actual is classified by which rule it matches (§2).
6. **Bands.** `bands-1` (no-change quartiles) replaced by `bands-2` (per-horizon model-error quartiles, with no-change and APE equivalents shown).
7. **Statistics.** Added effect sizes, day-cluster counts, a median bootstrap CI, a cluster sign-flip permutation test and a day-level sign test, plus the Chronos 24h reconciliation (§5).
8. **Patterns.** Each one now has its definition, n, a no-change comparison and matched / incl-stale checks. "TimesFM lags" corrected to "TimesFM forecasts reversals". Plots added.
9. **Timing.** The required instrumentation is now stated precisely.
