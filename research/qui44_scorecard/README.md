# QUI-44 — TimesFM 2.5 + Chronos-2 historical accuracy scorecard

> **CryptoPulse V2 research evidence. Not a CryptoPredict X production-model evaluation.**
> These results describe the CryptoPulse V2 research challengers EXP-004 (TimesFM 2.5, `timesfm-2.5-200m`) and EXP-008 (Chronos-2, `amazon/chronos-2`) on BTC at 12 h and 24 h. Do not use them to infer the performance of any CryptoPredict X production component.

Research only. The scorer reads a frozen extract and writes `out/`. No production change, no deployment, no change to model policy. Informational, not financial advice.

- **Version:** scorer `qui44-scorecard-3`, config `qui44-scorecard-config-3`. Revised after the ChatGPT reviews of 2026-12-14; changes are in §11.
- **Run:** `python3 scorecard.py` (stdlib only).
- **Tests:** `python3 -m pytest research/qui44_scorecard` (21 tests, part of the CI `research/` job).
- **Status of findings:** all model-pattern findings are **exploratory**. Many statistics are reported with no multiplicity adjustment. Nothing here is a basis to replace either model.

## 1. Scope, provenance and configuration lineage

| | |
|---|---|
| What is evaluated | Every stored EXP-004 and EXP-008 forecast, from the first record (TimesFM 2026-09-06; Chronos 2026-10-30) to the extract date |
| Assets / horizons | BTC, 12 h and 24 h. These are the only ones either experiment ever stored. |
| Not evaluable | LINK, ETH, SOL, HYPE; 1 h and 4 h. No V2 record exists for them, and coverage of them is **not** claimed. |
| Owner decision (2026-12-14, reconfirmed after the first ChatGPT review) | QUI-44 is evaluated on CryptoPulse V2 data, "based on the history since active in V2". No CryptoPredict X / QUI-38 path is in scope. |

### Data lineage

Frozen 2026-12-14. Hashes are in `SHA256SUMS`; sources and fetch times are in `extract/PROVENANCE.json`.

| File | Source |
|---|---|
| `timesfm_12h.json`, `timesfm_24h.json` | Production `GET /research/timesfm-recent?horizon=H&limit=500` (public, read-only, owner-authorised). D1 `experiment_4_timesfm`. `summary.total` = 100 each, so the full table. |
| `chronos_ledger.json` | Branch `research-data/exp008-chronos` at `a2d6915`, `exp008_chronos/derived/ledger.json` |
| `btc_data.csv` | `data-exports/btc_data.csv`, the daily export of production `btc_data`. 3528 rows, 2026-05-05 → 2026-12-13 21:01. |

**Price timestamps.** `btc_data.ts` is the time the row was written (`worker.js` `logBtcData`: `Date.now()` at INSERT). The row is written right after fetching that row's Hyperliquid BTC price, so `ts` is within seconds of the quote. It is not an exchange bar time. Origins (`input_end_ts`) and targets use the same convention.

### Configuration lineage

Every record's configuration is in `out/lineage.jsonl`. Counts per configuration are in `coverage.*.config_keys`.

**TimesFM — one configuration for all 200 records:**
- `google/timesfm-2.5-200m-pytorch`, torch-cpu, context 128.
- 4 steps (12 h) or 8 steps (24 h).
- Point forecast only.

**The `production_chosen_variant` field is not a TimesFM setting.**
- `exp004-timesfm/run_experiment.py` reads `selection_decisions.chosen_variant`: the variant the PulseWorkerV2 production *direction* model had selected at that moment.
- It stores the value "for comparison only". The value never changes the TimesFM forecast.

| Label | 12h records (scored) | 24h records (scored) |
|---|---|---|
| original | 92 (63) | 93 (64) |
| experimental | 6 (5) | 1 (1) |
| calibrated | 2 (1) | 2 (2) |
| challenger_calibrated | — | 4 (1) |

This label is still reported as a segment, with an original-only sensitivity (§4, §5).

**Chronos-2 — one real configuration change:**
- Constant for all 88 records: `amazon/chronos-2`, context 128, quantiles [0.1, 0.5, 0.9].
- **Model revision:**
  - `main (unpinned)` for origins 2026-10-30 → 11-14: 30 records, 18 scored.
  - Pinned `29ec376…` from 2026-11-15: 58 records, 45 scored.
- The ledger cannot show whether the unpinned runs loaded the same weights, so revision is treated as a segment.
- `code_sha`, `context_sha256`, `resolution_price_ts` and the forecast and resolution file paths are kept per record in `lineage.jsonl`.

**Pooled results** are historical system-level performance across these labels and revisions. They are not a clean estimate of one current configuration.

## 2. Eligibility and target-price matching

Each record gets exactly one population and one join class (test enforced).

| Population (precedence order) | Rule | Scored? |
|---|---|---|
| `duplicate_origin` | A later copy of an already-issued (model, horizon, origin) | Never; audit trail in `coverage.*.duplicate_audit` |
| `retrospective` | Issued at or after its own target | Never |
| `stale` | Issued more than 2 h after its origin, so not available at its stated origin | Only in the incl-stale sensitivity |
| `live` | Everything else | **Primary** |

**Actual price (frozen):**
- The nearest `btc_data` price to `target_ts`, within **±5 min**.
- Every row's signed offset is kept in `rows.csv`.
- Targets with no price in that window are listed in `coverage.*.unmatched`.

**The experiments' own rule is a sensitivity only.** It takes the first price at or after the target, up to 185 min later, and is not acceptable for headline accuracy.

**Join offset audit** (joined rows, minutes; negative = price before target):

| | Joined | Before / at-or-after target | Median \|offset\| | P90 \|offset\| | Max \|offset\| |
|---|---|---|---|---|---|
| TimesFM 12h | 98 | 55 / 43 | 0.08 | 0.35 | 1.67 |
| TimesFM 24h | 95 | 43 / 52 | 0.10 | 0.59 | 1.10 |
| Chronos 12h | 43 | 25 / 18 | 0.12 | 0.31 | 0.84 |
| Chronos 24h | 40 | 20 / 20 | 0.11 | 0.48 | 0.71 |

### Coverage

The per-model eligible n is the scored row. The matched-pair n is different and is given in §5.

| | TimesFM 12h | TimesFM 24h | Chronos 12h | Chronos 24h |
|---|---|---|---|---|
| Records | 100 | 100 | 44 | 44 |
| live / stale / retrospective / duplicate | 71 / 28 / 0 / 1 | 71 / 28 / 0 / 1 | 33 / 10 / 1 / 0 | 33 / 11 / 0 / 0 |
| Join ok / no price within ±5 min / not due | 98 / 1 / 1 | 95 / 3 / 2 | 43 / 0 / 1 | 40 / 2 / 2 |
| **Eligible and scored (live and joined)** | **69** | **68** | **32** | **31** |

**Notes:**
- **Duplicate:** TimesFM origin 2026-12-04 15:01, ids 185/187 and 186/188. Issued at 15:12 and 16:11 with identical forecasts; ids 185/186 are kept.
- **Stale:** issue lags run from 2.0 h to 18.1 h; all values are in `coverage.*.stale_issue_lag_h`.
- **No price within ±5 min:** 6 targets fall in `btc_data` gaps, where the nearest row is 113–540 min away.

### Stored actuals vs the export (source-of-truth decision)

| Stored actual equals … | Records |
|---|---|
| The same row under both rules | 136 |
| The at-target row only | 5 |
| The row about 3 h after the target only | 131 |
| Neither rule's row in the export | 11 |
| No stored actual | 5 |

- **The experiments' resolvers use "first price at or after target".** About half of the stored EXP-004 / EXP-008 "12 h / 24 h" actuals are therefore really 15 h / 27 h actuals. This is a data-integrity defect in resolution, not a model-accuracy result.
- **The 11 "neither" records** (`coverage.*.stored_actual_neither`) are mostly at gaps. Missing export rows are possible but not verified.
- **Decision:** actuals are always recomputed from the frozen export with the ±5 min rule, and stored actuals are never scored.

## 3. Metrics

| Metric | Definition |
|---|---|
| APE | \|predicted price − actual\| / actual × 100 |
| USD error | \|predicted price − actual\| |
| Signed bias | (predicted − actual) / actual × 100. Positive = forecast too high. |
| Direction | UP if predicted return > 0; a hit if the sign matches the actual. Wilson 95 % interval. |
| z (volatility-normalised) | \|actual − predicted return\| / horizon volatility (`vol-1`: std of log returns over 14 days to the origin × √(h / mean spacing); point-in-time, test enforced) |
| Interval (Chronos) | Share of actuals inside q10–q90 (nominal 0.80), misses below / above, width as % of price |
| Baselines | No-change (predicted return 0); always-UP direction |
| 7-day trend (`regime-1`) | Down < −5 %, up > +5 %, otherwise range. A segmentation hypothesis, not a finding. |

## 4. Results per model (primary: eligible live forecasts)

| | Eligible n | APE median | APE P90 | No-change APE median | Direction | Always-UP | Bias mean | USD error median |
|---|---|---|---|---|---|---|---|---|
| TimesFM 12h | 69 | 0.91 % | 3.71 % | 0.73 % | 32/69 | 31/69 | +0.72 % | $646 |
| TimesFM 24h | 68 | 1.54 % | 4.57 % | 1.26 % | 25/68 | 31/68 | +1.06 % | $1 193 |
| Chronos 12h | 32 | 1.27 % | 5.70 % | 1.64 % | 15/32 | 10/32 | +1.13 % | $818 |
| Chronos 24h | 31 | 1.98 % | 6.02 % | 1.68 % | 13/31 | 13/31 | +1.32 % | $1 320 |

The unmatched lanes cover different periods. Compare the models only in §5.

**Configuration segments** (APE median; below n = 20 is descriptive only):

| | Segment | n | APE median |
|---|---|---|---|
| TimesFM 12h | label original / non-original | 63 / 6 | 1.04 % / 0.62 % (insufficient) |
| TimesFM 24h | label original / non-original | 64 / 4 | 1.47 % / 3.63 % (insufficient) |
| Chronos 12h | revision pinned / unpinned | 23 / 9 | 1.18 % / 1.76 % (insufficient) |
| Chronos 24h | revision pinned / unpinned | 22 / 9 | 1.99 % / 1.98 % (insufficient) |

**Sensitivities** (APE median, model vs its own no-change):

| | Primary | Incl. stale | Experiment join rule |
|---|---|---|---|
| TimesFM 12h | 0.91 vs 0.73 | 0.81 vs 0.73 | 1.02 vs 0.80 |
| TimesFM 24h | 1.54 vs 1.26 | 1.44 vs 1.18 | 1.60 vs 1.19 |
| Chronos 12h | 1.27 vs 1.64 | 1.06 vs 1.52 | 1.23 vs 1.54 |
| Chronos 24h | 1.98 vs 1.68 | 1.77 vs 1.52 | 2.03 vs 2.12 |

**Chronos q10–q90 coverage** (median width 4.9 % at 12h, 7.4 % at 24h):
- 12h: 0.66 (Wilson 0.483–0.796), n 32.
- 24h: 0.68 (0.501–0.814), n 31.
- **The point estimates are below the nominal 0.80, but the sample is too small to establish under-coverage.**
  - The 24h Wilson interval includes 0.80.
  - The 12h interval ends at 0.796, borderline below. With 32 rows that is not robust evidence.
- The down-trend subset (n 17, 0.59; Wilson 0.36–0.78) is smaller still.

## 5. Matched comparison (same origin, both models)

**Matched pairs:**
- 12h: 32 pairs on 31 UTC days, 2026-10-31 → 12-13.
- 24h: 31 pairs on 30 days, 2026-10-31 → 12-12.

These pair counts are not the per-model samples, which are in §4.

**Statistics, all on the same cohort and the same difference** d = APE(a) − APE(b), in pp (positive = a is worse):
- **Effect:** mean, median, sd, d_z = mean / sd, and the share of pairs where a is worse.
- **Day-cluster bootstrap:** resample whole UTC days, B = 10 000, seed 44. 95 % CI of the pooled mean and of the median.
- **Cluster sign-flip permutation:** each day's diffs are flipped together; 20 000 draws, seed 44. Null = symmetric around 0; statistic = |pooled mean|.
- **Sign tests:** P(d > 0) = 0.5, per day (leads) and per pair (supplementary; assumes independent pairs).

**Interpretation is led by the day-cluster results.**

| a vs b | Mean (day bootstrap 95 % CI) | Median (CI) | d_z | a worse | Sign-flip p | Sign test p, days / pairs |
|---|---|---|---|---|---|---|
| 12h TimesFM vs no-change | **+0.38 [0.07, 0.74]** | +0.17 [−0.06, 0.62] | 0.38 | 19/32 | **0.034** | 0.28 / 0.38 |
| 12h Chronos vs no-change | +0.11 [−0.19, 0.44] | +0.15 [−0.02, 0.33] | 0.12 | 19/32 | 0.50 | 0.28 / 0.38 |
| 12h TimesFM vs Chronos | +0.27 [−0.09, 0.69] | −0.02 [−0.18, 0.44] | 0.23 | 16/32 | 0.22 | 1.0 / 1.0 |
| 24h TimesFM vs no-change | **+0.87 [0.16, 1.75]** | **+0.31 [0.04, 0.85]** | 0.38 | 23/31 | **0.025** | **0.016 / 0.011** |
| 24h Chronos vs no-change | +0.36 [−0.06, 0.82] | **+0.38 [0.20, 0.60]** | 0.29 | 22/31 | 0.12 | **0.016 / 0.029** |
| 24h TimesFM vs Chronos | +0.51 [−0.14, 1.28] | +0.17 [0.01, 0.73] | 0.25 | 21/31 | 0.19 | 0.10 / 0.07 |

**Configuration sensitivities** (mean diff, day-bootstrap CI, sign-flip p). **Decision rule (dual):** a difference is *established* only if the day-bootstrap mean CI excludes 0 **and** the cluster sign-flip p < 0.05. None of the sensitivity results below passes it.

| | Pairs | TimesFM vs no-change | Chronos vs no-change | TimesFM vs Chronos |
|---|---|---|---|---|
| 12h, TimesFM label original only | 32 | Identical to primary (every matched 12h TimesFM row is labelled original) | | |
| 24h, TimesFM label original only | 29 | +0.75 [0.04, 1.66], p 0.069: **not established** (CI excludes 0, but p ≥ 0.05) | +0.26 [−0.15, 0.73], p 0.27: not established | +0.49 [−0.18, 1.31], p 0.26: not established |
| 12h, Chronos pinned revision only | 23 | +0.40 [−0.02, 0.90], p 0.11: not established | +0.14 [−0.26, 0.57], p 0.53: not established | +0.26 [−0.18, 0.85], p 0.40: not established |
| 24h, Chronos pinned revision only | 22 | +1.08 [0.09, 2.30], p 0.059: **not established** | +0.56 [0.05, 1.16], p 0.060: **not established** | +0.52 [−0.38, 1.61], p 0.39: not established |

The incl-stale and experiment-join-rule matched results are in `matched.*` and agree in sign.

**Reading:**
- **Neither model beats no-change.**
- **TimesFM 24h is worse than no-change in the pooled primary cohort** (+0.87 pp, CI [0.16, 1.75], p = 0.025). This is the only comparison that passes the dual rule. It is worse on the mean, the median and the share.
  - **The configuration sensitivities point the same way but are not independently established.** Original-label-only: +0.75, CI [0.04, 1.66], p = 0.069. Pinned-revision-only: +1.08, CI [0.09, 2.30], p = 0.059. In each, the CI excludes 0 but p ≥ 0.05.
- **TimesFM 12h** is worse on the mean only (+0.38, CI [0.07, 0.74], p = 0.034), which passes the dual rule. Median and share are not established.
- **Chronos 24h** is usually slightly worse than no-change: median +0.38 pp, worse on 22/31 pairs. A mean loss is not established.
- **The TimesFM vs Chronos difference is not established** in any cohort.

## 6. Relative error buckets (`bands-2`, frozen; renamed in v3)

> **Relative to a small pooled calibration sample. Not an absolute quality grade.** These buckets must not be used as model ratings or as app badges (Excellent / Good …) until a baseline-anchored, operationally meaningful threshold is justified and validated. Raw APE, z and the delta vs no-change stay the primary measures.

**Method:**
- **Calibration window:** origins before 2026-11-20; holdout from 2026-11-20.
- **Cut-offs:** per horizon, the 25th / 50th / 75th percentiles of z in the **pooled TimesFM + Chronos calibration distribution** (n = 61 per horizon: TimesFM 49, Chronos 12).
- **Buckets:** `Q1_best` = within the best quarter of that pooled distribution; `Q4_worst` = its worst quarter.
- **Frozen:** a test shows that changing holdout rows cannot move the cut-offs.
- **What changed in v3:** the values and input hash are unchanged from `bands-2`. Only the labels changed (v2: Excellent / Good / Middle / Poor).

| Horizon | Q1 ≤ | Q2 ≤ | Q3 ≤ | No-change z quartiles | APE equivalent at median calibration vol | No-change share Q1 / Q2 / Q3 / Q4 (calibration) |
|---|---|---|---|---|---|---|
| 12h | 0.204 | 0.734 | 1.206 | 0.124 / 0.486 / 1.138 | 0.27 / 0.97 / 1.59 % | 0.29 / 0.29 / 0.24 / 0.18 |
| 24h | 0.366 | 0.732 | 1.126 | 0.249 / 0.658 / 1.214 | 0.69 / 1.37 / 2.11 % | 0.31 / 0.22 / 0.14 / 0.33 |

No-change lands in Q1 or Q2 more often than the pooled models do. This is one reason the buckets carry no quality meaning.

**Holdout distributions (descriptive; about 20 rows per lane):**

| | Q1_best | Q2 | Q3 | Q4_worst |
|---|---|---|---|---|
| TimesFM 12h (20) | 5 | 6 | 3 | 6 |
| TimesFM 24h (19) | 4 | 4 | 6 | 5 |
| Chronos 12h (20) | 4 | 8 | 2 | 6 |
| Chronos 24h (19) | 5 | 6 | 3 | 5 |
| No-change 12h / 24h | 6 / 9 | 7 / 2 | 2 / 5 | 5 / 3 |

**Disclosure:** `bands-1` used no-change quartiles and was replaced at the reviewer's request. Its holdout counts had been seen when `bands-2` was specified; the rule was not chosen from them.

## 7. Error patterns (exploratory)

**How to read the confidence intervals:**
- The **day-block** 95 % CIs resample whole UTC days and lead.
- The Fisher CIs treat overlapping 3-hourly forecasts as independent. They are reported only as `ci95_fisher_indicative`.
- No multiplicity adjustment is applied.

| Pattern | Metric (eligible n) | TimesFM 12h / 24h | Chronos 12h / 24h | Comparison | Status |
|---|---|---|---|---|---|
| Forecast leans against the prior move | r(predicted return, prior 24 h return) (69 / 68; 32 / 31) | −0.45 [−0.80, 0.30] / −0.55 [−0.88, 0.27] | +0.30 [−0.35, 0.71] / +0.26 [−0.46, 0.70] | BTC actual r +0.21 [0.00, 0.42] / +0.13 [−0.12, 0.38] | **Not established.** The point estimates are large, but the day-block CIs include 0. A few extreme days (12-03 to 12-05 crash) dominate. Same on matched pairs. |
| Error correlated with the prior move | r(signed error, prior 24 h return) | −0.31 [−0.57, 0.04] / −0.35 [−0.64, 0.13] | −0.13 / −0.05 | No-change −0.21 [−0.42, 0.00] / −0.13 | Not established |
| Low amplitude | median \|pred\| / median \|actual\| | 0.26 / 0.26 | 0.35 / 0.53 | No-change 0 | Descriptive. Forecasts move much less than the price. |
| No return signal | r(predicted, actual) | −0.26 [−0.49, 0.05] / −0.15 [−0.52, 0.24] | −0.02 / −0.26 | — | No positive signal detected |
| Over-prediction in down-trends | Mean bias, 7-day trend < −5 % (17 rows per lane) | +2.6 % / +3.9 % | +2.0 % / +2.5 % | Mean actual −1.7 % / −1.8 % | Holds on matched and incl-stale data, but **two episodes only** (11–22 Nov, 3–11 Dec): 17 days, not 17 independent regimes |
| Down-trend APE vs no-change | Median APE (17) | 2.42 vs 1.96 / 3.71 vs 3.00 | 1.88 vs 1.96 / 3.06 vs 3.00 | — | Same caveat |
| Chronos interval coverage | q10–q90 coverage, down / range | — | 0.59 / 0.67 (12h); 0.59 / 0.75 (24h) | Nominal 0.80 | Point estimates below nominal. Wilson upper bounds: 0.796 (12h), 0.814 (24h), 0.78 (down-trend). Under-coverage is not established. |

**v2 claim withdrawn.** v2 said "TimesFM forecasts reversals". The day-block CIs do not support that as established.
- **What remains:** a hypothesis, driven by a few large-move days.
- **Example:** after the −15.5 % day at origin 2026-12-05 03:00, TimesFM 24h predicted +10.1 %; the actual was −0.8 %.

**Plots and tables:**
- `out/signed_error_vs_prior24h.svg` and `out/ape_by_trend.svg`.
- The largest errors per lane: `per_model.*.patterns.largest_errors`. All five largest in every lane are crash-period origins.

## 8. Timing

**Not measurable.** Each record holds one value at the target time:
- TimesFM: a point forecast.
- Chronos-2: the median, q10 and q90.

Chart alignment must not be read as timing skill.

**Required to measure timing:**
1. The full per-step forecast path for every origin (one value per price-series step, with timestamps), written at issue time and immutable.
2. Per-step quantiles q10 / q50 / q90.
3. The actual path for the same steps, joined with the ±5 min rule.
4. A pre-registered event definition, for example the first crossing of ±k × horizon volatility, or the local high / low.
5. A pre-registered timing tolerance and a no-event class.

## 9. Backlog (proposals only; nothing applied)

### A. Data integrity and operations (protect evaluation; these do not improve forecasts)

| # | Item | Evidence |
|---|---|---|
| A1 | **Resolver fix in EXP-004 / EXP-008:** use the nearest row within ±5 min, not the first row at or after the target. This also corrects the app's "actual at target" markers. | 131 of 283 stored actuals are about 3 h late (§2) |
| A2 | **Issue freshness:** 28 of 100 TimesFM records per horizon and 22 of 88 Chronos records were issued more than 2 h after their origin. | §2 |
| A3 | **Uniqueness constraint** on (model, horizon, origin), plus immutable forecast ids | 2026-12-04 duplicate |
| A4 | **Pin model revisions from the first run;** keep configuration fields in every record | Chronos unpinned for 30 records (§1) |
| A5 | **Store the per-step path and quantiles** (instrumentation prerequisite for timing) | §8 |

### B. Model-side hypotheses

Each needs its own pre-registered prospective test against no-change. No unvalidated blends and no responsiveness increase.

| # | Hypothesis | Evidence strength |
|---|---|---|
| B1 | TimesFM is worse than no-change at 24h; investigate why (reversal tendency after large moves, context, horizon adapter) | Worse than no-change: supported (§5). Reversal mechanism: not established (§7). |
| B2 | Down-trend up-bias, both models | Two episodes only |
| B3 | Chronos q10–q90 under-coverage | Point estimate below nominal; not established |
| B4 | Re-run with frozen buckets once there are more than 60 matched live holdout pairs | Power |

**Coverage gap:** 1h / 4h and other assets can only be collected prospectively.

## 10. Files

| Path | Content |
|---|---|
| `config.json` | Frozen rules (`qui44-scorecard-config-3`), including the price-timestamp semantics and configuration lineage notes |
| `scorecard.py` | Scorer (`qui44-scorecard-3`) |
| `test_qui44_scorecard.py` | 21 tests: point-in-time features; nearest join and tolerance; population precedence; duplicates; sign-flip, sign test, bootstrap, day-block correlation CI; paired statistics sharing one cohort; segment insufficiency; lineage on every record; record accounting; one-to-one matching in all cohorts; buckets ignore holdout rows; committed outputs reproducible; extract hashes |
| `extract/`, `SHA256SUMS` | Frozen inputs |
| `out/results.json`, `out/bands.json`, `out/rows.csv`, `out/lineage.jsonl` | Outputs. `rows.csv` has every record with population, join, offset, stored actual, experiment-rule actual, label, revision and configuration key; `lineage.jsonl` has the full per-record configuration and provenance. |
| `out/*.svg` | Plots |
| `export_chart_summary.py`, `chart_summary.schema.json` | QUI-45: generates the read-only `chart_summary.json` for the V2 chart from the frozen outputs (no hand-edited values; dual decision rule applied; input hashes recorded). Published to CryptoPulseV2 branch `research-data/qui44-chart-summary`. |

## 11. Change history

**v2** (first ChatGPT review):
- V2-only label.
- ±5 min nearest-price join.
- Stale records excluded from the primary score.
- Duplicate audit.
- Stored-actual reconciliation.
- `bands-2`.
- Effect sizes, cluster bootstrap, sign-flip test, day sign test.
- Pattern evidence and plots.
- Timing specification.

**v3** (second ChatGPT review, 2026-12-14):
1. **Configuration lineage.** All TimesFM and Chronos configuration and provenance fields kept (`lineage.jsonl`).
   - `production_chosen_variant` documented as a production label, not a TimesFM setting.
   - Segments by label and by Chronos revision, with an insufficient-n marker; original-only and pinned-only matched sensitivities.
   - Pooled results described as system-level.
2. **Join audit summary and price-timestamp semantics** documented.
3. **Buckets renamed** to Q1_best … Q4_worst, with a no-ratings / no-badges warning; wording corrected to "pooled calibration distribution". Cut-offs unchanged.
4. **Correlations:** day-block bootstrap CIs added and leading; Fisher CIs marked indicative; patterns marked exploratory. "TimesFM forecasts reversals" downgraded to "not established".
5. **Chronos interval wording:** "below nominal; sample too small to establish under-coverage".
6. **Sample sizes:** eligible per-model n kept distinct from matched-pair n.
7. **Backlog** split into data-integrity / operations items and model hypotheses.
