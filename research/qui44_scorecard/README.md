# QUI-44 — Historical TimesFM 2.5 + Chronos-2 accuracy scorecard (CryptoPulse V2)

Research only. Reads a frozen extract and writes `out/`. No production change, no deployment, no change to model policy.
Informational, not financial advice.

- **Models:** EXP-004 TimesFM 2.5 (`timesfm-2.5-200m`) and EXP-008 Chronos-2 (`amazon/chronos-2`).
- **Scope:** BTC, 12 h and 24 h. Every stored record from the first one.
- **Run:** `python3 scorecard.py` (stdlib only).
- **Tests:** `python3 -m pytest research/qui44_scorecard` (part of the CI `research/` job).

## 1. Data and provenance

Frozen 2026-12-14. Hashes are in `SHA256SUMS`; sources and fetch times are in `extract/PROVENANCE.json`.

| File | Source |
|---|---|
| `timesfm_12h.json`, `timesfm_24h.json` | Production `GET /research/timesfm-recent?horizon=H&limit=500`. Public, read-only; owner-authorised. `summary.total` = 100 each, so the full table. |
| `chronos_ledger.json` | Branch `research-data/exp008-chronos` at `a2d6915`, `exp008_chronos/derived/ledger.json`. |
| `btc_data.csv` | `data-exports/btc_data.csv`, the daily export of production `btc_data`. 3528 rows, 2026-05-05 → 2026-12-13 21:01, about one price every 3 h. |

**Not evaluable.** LINK, ETH, SOL and HYPE, and the 1 h and 4 h horizons. No TimesFM 2.5 or Chronos-2 forecast was ever stored for them.

## 2. Coverage and data quality

| | TimesFM 12h | TimesFM 24h | Chronos 12h | Chronos 24h |
|---|---|---|---|---|
| Records | 100 | 100 | 44 | 44 |
| First origin | 2026-09-06 15:00 | 2026-09-06 15:00 | 2026-10-30 12:00 | 2026-10-30 12:00 |
| Join ok / late / not due | 96 / 3 / 1 | 94 / 4 / 2 | 42 / 1 / 1 | 40 / 2 / 2 |
| Retrospective (issued ≥ target) | 0 | 0 | 1 | 0 |
| Duplicate origin (later copy) | 1 | 1 | 0 | 0 |
| **Scored** | **95** | **93** | **41** | **40** |
| Stale issue (> 2 h after origin) | 28 | 28 | 11 | 11 |
| Stored vs recomputed actual > 0.005 pp | 2 | 2 | 0 | 1 |

Every record falls in exactly one join class and one population; a test enforces this.

**Rules applied:**
- **Actual price:** the first deduplicated `btc_data` price at or after `target_ts`. This is the rule both experiments use.
- **Join tolerance:** 185 min. A later price makes the record `join_late`; it is shown above but not scored.
- **Out-of-sample:** both experiments feed only prices with ts ≤ `input_end_ts`.
  - A forecast written at or after its own target is a backfill. It is labelled `retrospective` and excluded.
  - A forecast written more than 2 h after its origin is still scored. It is flagged `stale` and also shown in a fresh-only sensitivity.
- **Duplicates:** TimesFM origin 2026-12-04 15:01 was stored twice at each horizon (ids 185/187 and 186/188), from runs at 15:12 and 16:11. The forecasts are identical. Only the first-issued record is scored.
- **Stored-actual mismatches** (up to 0.40 pp): each one is a target where the export's first price comes about 3 h later than the price the experiment used. A sensitivity that excludes them changes no headline number.
- **Chart reconciliation:** the Portfolio chart counts in the screenshot (TimesFM 32, Chronos 31, actual-at-target 30) are the **1M** window, not the full history.
  - Origins in the last 31 days: 32 TimesFM 24h records (including the duplicate) and 31 Chronos 24h records.
  - The chart does not deduplicate, so it draws the 2026-12-04 TimesFM forecast twice.

## 3. Metrics

All are computed on scored rows. `p0` is the price at the forecast origin.

| Metric | Definition |
|---|---|
| APE | \|predicted price − actual\| / actual × 100 (mean, median, P90, max) |
| USD error | \|predicted price − actual\| |
| Signed bias | (predicted − actual) / actual × 100. Positive = over-prediction. |
| Direction | UP if the predicted return is > 0. A hit if it has the same sign as the actual return. Wilson 95 % interval. |
| z (volatility-normalised) | \|actual return − predicted return\| / horizon volatility |
| Horizon volatility (`vol-1`) | Std of log returns over the 14 days up to the origin, scaled by √(h / mean spacing). Point-in-time; a test checks it. |
| Interval (Chronos only) | Share of actuals inside q10–q90 (nominal 0.80), plus misses below / above and median width. TimesFM stored no quantiles. |
| Baselines | No-change (predicted return 0) and always-UP |
| Paired tests | On identical (horizon, origin): diff = APE(a) − APE(b). Mean, median, 95 % CI from a bootstrap resampling UTC days (B = 10 000, seed 44), and an exact sign test. |

## 4. Results — each model on all its scored rows

| | n | APE median | APE mean | No-change APE median | Direction | Always-UP | Bias mean | z median |
|---|---|---|---|---|---|---|---|---|
| TimesFM 12h | 95 | 0.83 % | 1.62 % | 0.72 % | 44/95 (46 %) | 45/95 | +0.65 % | 0.58 |
| TimesFM 24h | 93 | 1.44 % | 2.21 % | 1.11 % | 37/93 (40 %) | 41/93 | +0.99 % | 0.62 |
| Chronos 12h | 41 | 1.03 % | 2.31 % | 1.38 % | 20/41 (49 %) | 18/41 | +0.95 % | 0.48 |
| Chronos 24h | 40 | 1.87 % | 2.95 % | 1.78 % | 16/40 (40 %) | 16/40 | +1.23 % | 0.64 |

These rows cover different periods. TimesFM starts on 2026-09-06 and Chronos on 2026-10-30, so compare the two models only in the matched table below.

**Chronos q10–q90 coverage:**
- 12h: 0.71 (Wilson 0.56–0.82); 7 below q10, 5 above q90; median width 4.6 %.
- 24h: 0.68 (0.52–0.80); 8 below, 5 above; median width 6.7 %.

The intervals are too narrow, and misses are slightly more often on the downside.

## 5. Matched cohort (same origin, both models)

| | Pairs | TimesFM APE median | Chronos APE median | No-change APE median | Direction T / C / NC-up |
|---|---|---|---|---|---|
| 12h (2026-10-31 → 12-13) | 41 | 1.26 % | 1.03 % | 1.38 % | 20 / 20 / 23 |
| 24h (2026-10-30 → 12-12) | 40 | 2.46 % | 1.87 % | 1.78 % | 14 / 16 / 24 |

| Paired diff (APE pp; negative = first is better) | Mean | Day-bootstrap 95 % CI | Sign test (worse/better, p) |
|---|---|---|---|
| 12h TimesFM − Chronos | +0.22 | [−0.08, 0.58] | 22/19, p = 0.76 |
| 12h TimesFM − no-change | +0.24 | [−0.02, 0.54] | 22/19, p = 0.76 |
| 12h Chronos − no-change | +0.02 | [−0.24, 0.29] | 23/18, p = 0.53 |
| 24h TimesFM − Chronos | +0.42 | [−0.08, 0.99] | 26/14, p = 0.08 |
| 24h TimesFM − no-change | **+0.76** | **[0.22, 1.45]** | **31/9, p = 0.0007** |
| 24h Chronos − no-change | +0.35 | [−0.02, 0.75] | 29/11, p = 0.006 |

**Reading:**
- **Neither model beats the no-change baseline** at either horizon.
- **At 24h, TimesFM is reliably worse than no-change.**
- **Chronos is ahead of TimesFM at 24h, but the 95 % CI includes zero.** The cohort is 40 pairs over 6 weeks, about 30 days as clusters.

## 6. Quality bands (`bands-1`, frozen before the holdout)

**How the cut-offs were set:**
- They are the 25th, 50th and 75th percentiles of the no-change z in the calibration window: origins before 2026-11-20, n = 143 unique origins, horizons pooled.
- Cut-offs: **Excellent ≤ 0.216**, **Good ≤ 0.574**, **Middle ≤ 1.152**, **Poor > 1.152** (z units).
- They are written to `out/bands.json`. A test shows that changing holdout rows does not move them.
- So "Excellent" means the error is smaller than three quarters of naive no-change errors.

| Holdout (origins ≥ 2026-11-20) | Excellent | Good | Middle | Poor |
|---|---|---|---|---|
| TimesFM 12h (n 23) | 4 | 6 | 7 | 6 |
| TimesFM 24h (n 22) | 2 | 5 | 11 | 4 |
| Chronos 12h (n 23) | 3 | 9 | 4 | 7 |
| Chronos 24h (n 22) | 5 | 2 | 9 | 6 |
| No-change 12h / 24h | 6 / 6 | 3 / 5 | 8 / 6 | 6 / 5 |

The holdout is small, about 22 rows per lane. These are distributions, not verdicts.

## 7. Timing

**Not measurable.** Each forecast stores one point at the horizon: TimesFM has no path and no quantiles, and Chronos has q10/q50/q90 at the horizon only. Nothing says *when* a move happens within the horizon.

**Minimum instrumentation needed:**
1. Store the full per-step forecast path with timestamps.
2. Store per-step quantiles. Chronos-2 has them, and so does TimesFM's quantile head.
3. Pre-register an event definition (for example, the first crossing of ±k × horizon volatility, or the local high/low) and a match tolerance, before scoring.

## 8. Error patterns

| | Corr(signed error, prior 24h return) | Amplitude ratio | Corr(predicted, actual return) |
|---|---|---|---|
| TimesFM 12h / 24h | −0.35 / −0.33 | 0.33 / 0.29 | −0.18 / −0.13 |
| Chronos 12h / 24h | −0.18 / −0.01 | 0.28 / 0.48 | 0.10 / −0.22 |

**By trend**, using the 7-day return at the origin (`regime-1`: down below −5 %, up above +5 %):

| Trend | TimesFM 24h | Chronos 24h |
|---|---|---|
| Down (n 19 each) | APE median 3.26 %, bias +3.9 % | APE median 2.25 %, bias +2.4 % |
| Range | APE median 0.98 %, bias +0.3 % | APE median 1.27 %, bias +0.3 % |

The 12h pattern is the same.

**What the patterns show:**
- **Lag and under-reaction (TimesFM).** After a move, the price kept going further than forecast.
- **Low amplitude.** Forecasts move about 0.3–0.5 × as much as the price does, so they sit close to no-change.
- **No useful signal in the predicted return.** Its correlation with the actual return is about 0.
- **Up-bias in downtrends.** In down-trend windows, both models over-predict by +2–4 %. This is where most of the excess error comes from.

**Sensitivities:**
- Fresh issue only: same conclusions, with slightly higher APE.
- Plan period only (origins from 2026-11-01): a falling market, and the worst numbers for TimesFM (24h APE median 2.51 %).

## 9. Ranked improvement backlog (proposals only, not applied)

1. **Down-trend up-bias.** The largest error source for both models. Test a pre-registered bias correction or a regime-conditioned blend with no-change, on new data only.
2. **Shrink towards no-change.** Neither model beats it. A frozen-weight blend (for example 0.5 × model) is the cheapest candidate to evaluate prospectively.
3. **Chronos intervals too narrow** (0.68–0.71 coverage against 0.80). Calibrate them with a conformal widening fitted on the calibration window, then check it on later data.
4. **TimesFM lag after moves.** Compare a longer context or covariates; any change needs its own experiment.
5. **Store the forecast path and quantiles** (§7). Needed before timing can be scored at all.
6. **Run hygiene.** Make sure each origin is written once (unique key on model, horizon, origin). Investigate the 28 stale TimesFM issues, made more than 2 h after their origin.
7. **Resolution consistency.** In 5 of 272 joins, the stored actual differs from the export by up to 0.4 pp. Record the price row id used at resolution.
8. **Coverage gaps.** No 1h/4h forecasts and no non-BTC assets exist. If they are needed, they must be generated prospectively; they cannot be backfilled.
9. **Sample size.** The holdout has about 22 rows per lane. Re-run this scorecard with the same frozen bands once there are more than 60 matched holdout pairs.

## 10. Files

| Path | Content |
|---|---|
| `config.json` | Frozen rules (`qui44-scorecard-config-1`) |
| `scorecard.py` | Scorer (`qui44-scorecard-1`) |
| `test_qui44_scorecard.py` | 15 tests: point-in-time features, join rule, populations, duplicates, statistics, record accounting, one-to-one matching, bands ignoring the holdout, extract hashes |
| `extract/` | Frozen inputs, plus `SHA256SUMS` |
| `out/results.json`, `out/bands.json`, `out/rows.csv` | Outputs. Every record, with its population and join class. |
