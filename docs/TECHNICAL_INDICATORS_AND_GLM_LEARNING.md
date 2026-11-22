# Technical indicators in Sentiment V2 + GLM decision learning (2026-11-22)

Owner-approved implementation mandate of 2026-11-22 ("Production Technical Indicators + GLM Intelligence + Continuous
Decision Learning"). Extends the existing production V2 / GLM chain additively. The 20 November implementation plan and the
21 November mandate remain controlling; nothing here relaxes them.

Versions: `glm-input-4`, `glm-prompt-4`, `glm-signal-3`, `glm-qual-0.5`, technical `tech-1.0.0` / `tech-rules-1`,
learning `glm-learn-1`. Migration `0033_glm_decision_outcomes.sql` (additive, rollback in `.ai/rollback/`).

## 1. Phase 0 discovery inventory

| Item | Found in V2 (before) | Decision |
|---|---|---|
| V2 baseline | `prediction_snapshots` body → `headlineBaseline()` (BTC 24 h p_up as served) | unchanged |
| GLM model / input / output | `@cf/zai-org/glm-4.7-flash`, `glm-input-3`, `glm-signal-2`, validated in `glm/signal.js` | extended additively (§4) |
| Production influence | `glmTickAdjust` → `computeAdjustment`: ELIGIBLE only, cap `GLM_INFLUENCE_CAP` 0.03, hard max 0.10, no flip across 0.5, BTC 24 h only, `glm_adjustments` ledger | **unchanged** (no new cap, no threshold change) |
| Kill switch | `GLM_INFLUENCE_CAP="0"`, `GLM_INFERENCE_ENABLED="0"`, `GLM_TICK_HOOK_ENABLED="0"` | kept; two new input switches added |
| Decision history / audit | `glm_runs` (package hash, refs, output, usage), `glm_signals` | reused as decision memory |
| Resolved outcomes | `predictions.realized_up/resolved_ts` (authoritative), `/api/glm/evaluation` (ticks) | reused; decisions linked in `glm_decision_outcomes` |
| OHLCV candles | Hyperliquid `candleSnapshot` (public, already used by `backfillCoinHistory`, research candle archive); `btc_data` is a tick price log (no OHLC) | Hyperliquid read, bounded, no storage, no scheduler |
| Existing technicals | `computeSimpleTechnicalScore` (RSI-style 0-100 model feature on tick prices, not RSI14), V1 `technical_eval` (Llama text read); no MACD/EMA/BB/ATR/RV in V2; no Ichimoku, no SMA in V2 | new canonical module; V2's model feature untouched; no Ichimoku/SMA added |
| Asset coverage | GLM: BTC 24 h only; predictions BTC/ETH/LINK | indicators displayed for BTC/ETH/LINK; GLM input BTC only (scope unchanged) |
| Forecast triggers | TimesFM / Chronos-2 each trigger one GLM opportunity (`glmForecastTrigger`), scheduled hours (OD-23), budget gate `glmBudgetGate` | unchanged; technical + learning ride inside these same runs |
| Budget | `sv2_ai_neurons` atomic ledger, `GLM_DAILY_NEURONS` 5000 (clamped 5000), 3036 fail-closed | unchanged; max prompt bytes unchanged so the max-call estimate is unchanged |
| D1 per analysis | `GLM_TRIGGER_RUN_QUERIES` 14 | 17 (+ at most 3 learning calls) |
| Frontend | Sentiment V2 tabs Overview / Forecast / Price models / Evidence (GLM panel) | new tabs Technical and Decisions |

V4 (`CryptoPulseV4/engine/indicators.js`, `regime.js`, `signal.js`) was used as a reference for the algorithms, not as an
architecture: its regime/signal scoring was not imported (the mandate forbids an unexplained single score).

## 2. Canonical formulas (`technical/indicators.js`)

Input: the last 200 **closed** candles (open + interval ≤ as-of time), oldest first.

| Indicator | Formula / convention | vs V4 |
|---|---|---|
| EMA 12 / 26 | k = 2/(n+1), seeded with the SMA of the first n closes | same |
| MACD 12/26/9 | line = EMA12 − EMA26; signal = EMA9 of the line (SMA seed); histogram = line − signal; first signal at candle 34 | same |
| Bollinger 20, 2 | SMA20 ± 2 × **population** SD; %B = (close − lower)/(upper − lower) (undefined for a zero-width band); bandwidth = (upper − lower)/middle | same + %B/bandwidth |
| ATR 14 | Wilder RMA: seed = mean of first 14 TR, then (prev × 13 + TR)/14 | **corrected** (V4: simple mean of last 14 TR) |
| RSI 14 (context only) | Wilder RMA | **corrected** (V4: simple mean) |
| Momentum 10 | close − close[−10] (price units) and ROC% | V4 had ROC% only |
| Realised volatility 20 | population SD of 20 log returns × 100 (% per candle); annualised × √(candles per 365 d) | same + annualised |

Insufficient history: the value is `null` and listed in `quality.unavailable_indicators` (minimums: EMA26 26, MACD signal 34,
ATR 15, RV 21). Nothing is extrapolated.

## 3. Snapshot, provenance, interpretation (`technical/snapshot.js`)

Each snapshot carries asset, timeframe, source, latest candle open/close time, calculation time, parameters, calc and rules
versions, `snapshot_id` (`tech:<asset>:<tf>:<close_ts>:<calc_version>`), SHA-256 hash, coverage (n candles / 200, gaps, invalid
rows) and freshness at the as-of time: fresh ≤ 1 interval + 15 min, stale ≤ 3 intervals, expired beyond (expired = not usable
as GLM evidence). Interpretation is deterministic, labelled and kept separate:

- trend: EMA12 vs EMA26 and close vs EMA26; strength in ATR units (0.1 / 0.5 / 1.5 ATR).
- momentum: MACD histogram sign and change, crossover within 3 candles, momentum10 sign.
- volatility regime and ATR movement risk: percentile of RV20 / ATR% within the last 120 candles (low < 33 ≤ moderate < 67 ≤ elevated) — risk qualifiers, never direction.
- Bollinger position and width state (compression ≤ 20th, expansion ≥ 80th bandwidth percentile) — a touch is never a reversal.
- agreement of the correlated directional group (EMA trend, MACD, momentum10): aligned / mixed / conflicting — one piece of evidence, not three.

Thresholds are provisional, self-referenced and not calibrated; changing one bumps `TECH_RULES_VERSION`.

## 4. GLM integration

- Inputs: in every eligible GLM run (07:00, scheduled hours, TimesFM / Chronos triggers — no new trigger) the BTC 4 h (primary)
  and 1 d snapshots at the run's cutoff are added as `technical_indicators` items. They share the independence key
  `market:btc` and family `market` with the existing market summary: technical data can never add an independent
  corroboration family (no double counting). Failure → the timeframe is listed in `missing`, the run continues.
- Prompt rules 10–11: indicator meaning, correlated group, ATR/volatility as risk only, Bollinger not a reversal, explain
  conflicts, compare with news / V1 / baseline / forecasts; decision history qualifies confidence only.
- Output (`glm-signal-3`): `technical_assessment` and `learning_assessment`, required when the item exists. Validated
  server-side: enums, refs must be technical refs, labels may not contradict the computed trend / momentum sign / volatility
  regime / agreement, no technical claims without data, sample label must equal the supplied one, `more_confidence` only on a
  usable sample, numbers grounded. Any violation → `invalid_output` → NO_SIGNAL → baseline served.
- Qualification (`glm-qual-0.5`): unchanged except that `glm_learning` items are AI-derived (never corroborate).
- Production influence: unchanged path. Technical evidence affects final V2 only through GLM's qualified signal and the
  existing ELIGIBLE, capped, no-flip, BTC 24 h adjustment. No new cap, no weight change, no flip.

## 5. Decision memory and learning

- Memory: `glm_runs.usage_json.decision_context` (written once with the run): baseline, compact technical snapshots (ids,
  hashes, values, labels, quality), learning ref + example signal ids + cohort stats, forecast refs. Plus the existing
  package hash, input refs, output, versions in `glm_runs`, and `glm_signals`.
- Outcome feedback (inside GLM runs, ≤ 12 decisions per run, 21-day queue): a decision with a proposed direction is linked to
  the first production BTC 24 h prediction inside its validity window (the first tick it could influence), using
  `predictions.realized_up` only when `resolved_ts ≤` the current run's cutoff. Evaluation: correct / incorrect / neutral, or
  unresolvable 30 h after the window. Technical alignment (decision-time trend vs outcome), applied adjustment and final
  correctness from `glm_adjustments`. Stored in `glm_decision_outcomes`; decision records are never rewritten.
- Retrieval: one indexed query (≤ 60 outcomes with `resolved_ts ≤ cutoff`), similarity = trend 3 + volatility 2 +
  agreement 2 + momentum 1; 4 examples + cohort stats (same trend & volatility; same agreement). Sample labels: none, <5
  insufficient, <10 limited, ≥10 usable — never "reliable".
- Restrictions: no retraining, no weight / threshold / calibration / selection change, PEV-1P untouched. A decision never sees
  its own outcome (it resolves after its own cutoff); an adjustment never becomes evidence (the `predictions` table keeps
  the baseline; learning items never corroborate).

## 6. APIs (read-only, GET, bounded, edge-cached 5 min)

- `/api/technical?asset=BTC|ETH|LINK&tf=1h|4h|1d` — snapshot + 120-candle chart series + method.
- `/api/glm/technical` — latest decision context, validated technical / learning assessments, signal, latest adjustment.
- `/api/glm/learning?limit=` — outcomes by asset/horizon, trend × volatility, agreement, direction, eligibility; unresolved
  count; freshness.
- `/api/glm/decision?id=<signal_id>` — drill-down: baseline → technical → inputs by class → learning used → interpretation →
  adjustments → outcome.

## 7. Operations and rollback

- Kill switches (wrangler.toml, one line + deploy): `GLM_TECHNICAL_INPUT_ENABLED="0"`, `GLM_LEARNING_ENABLED="0"`; the
  existing `GLM_INFLUENCE_CAP="0"` / `GLM_INFERENCE_ENABLED="0"` still stop all influence.
- Migration 0033 must be applied to production D1 by the owner (as 0031/0032). Until then learning reports `unavailable`
  and GLM runs without history; nothing else is affected.
- Resource bounds: 2 candle subrequests per GLM run (≤ 10 runs/day), +≤ 3 D1 calls per run, prompt size bounded by the
  unchanged 24 KiB limit (Neuron max-call estimate unchanged). `/api/technical` is one subrequest per cache miss.
- No claim of improvement is valid before the existing GLM-PE-1 threshold (≥ 30 resolved applied ticks).
