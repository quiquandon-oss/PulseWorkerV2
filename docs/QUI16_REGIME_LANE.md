# QUI-16 regime lane (glm-regime-2): operating record

Owner decision: Olivier, 2026-12-04 (Linear QUI-16, comment 61925cfe). This is a sole-user beta. It goes to production with a
visible trend prior, then it learns from resolved outcomes and is reviewed and corrected. It is **NOT validated**.

## v2 changes (glm-regime-2, 2026-12-04)
Agreed with ChatGPT on QUI-16 (48a75bb7, 5425aa76, c3d4a293, 452e37ab). Everything else in the v1 contract below is unchanged.
- **Fail-closed labels:** the trend label must be in `GLM_REGIME_TREND_LABELS` = `bullish | bearish | neutral | mixed`, the
  labels `technical/snapshot.js` emits (a contract test compares the two). An unknown 1 d label → `ineligible`
  (`trend_1d_unknown_label`). An unknown 4 h label → `conflict_unknown` (`trend_4h_unknown_label`). An unknown label never
  becomes bearish and never passes the 4 h veto.
- **Fixed daily origin:** the row with the **earliest `prediction_ts`** in the **09:00:00–09:59:59 UTC** slot, in **any**
  state; its `prediction_ts` is the origin ID. DB-enforced: after each write in the slot, one UPDATE sets origin = 1 on the
  slot's minimum `prediction_ts` and 0 on the others (same version only), so write order does not matter. A later row never
  takes it. No row in the slot → the day is `no_tick`.
- **Learning:** only from that origin, and only when its state is `directional`. A non-directional origin trains nothing and
  stays visible as a coverage outcome. Learning and the KPI use the same unit, so 24 h outcomes never overlap.
- **Version:** v1 rows (`glm-regime-1`) never train v2. The v1 learning sample (one prior-only row, 2026-12-04 15:00) is dropped.

## v1 contract
- **State:** the 1 d trend direction (`interpretation.trend.direction`) x the 1 d volatility band (`interpretation.volatility.regime`),
  with closed candles only, at the tick. The 4 h trend is a veto only:
  - 4 h opposite → `transition` (term 0).
  - 4 h not ok → `conflict_unknown` (the lane abstains).
  - 4 h neutral or mixed → the 1 d direction is used.
- **Controls:** 1 d `neutral` / `mixed` give term 0. 1 d not ok or unclassified gives `ineligible` (the lane abstains).
- **Mapping:** logit(pA) = logit(p0) + b_D + u_cell. p0 is the served headline baseline (`headlineBaseline()`).
  The term is pA − p0, capped at `GLM_REGIME_LANE_CAP` (0.06). The sum of all lanes is capped once at `GLM_TOTAL_CAP` (0.10).
  Then the 0.02/0.98 clamp and the no-flip rule apply.
- **Learning:** two-stage partial pooling (empirical Bayes posterior modes):
  - b_D has prior N(+0.25 or −0.25, 0.25²);
  - u_cell has prior N(0, 0.125²).
  - The fit is recomputed at each tick from origin rows of the same `regime_version`, with outcomes resolved before the tick.
    **Origin (v2):** the fixed 09:00 UTC slot row, see "v2 changes". (v1 used the first `directional` tick at or after
    07:00 UTC.) An origin of another regime version does not block the current version.
  - `basis` is `prior_dominated` until a direction has 30 resolved origins, then `data`.
- **Not used in v1:** trend strength, momentum and ATR. They are recorded in `diagnostics` only. They come from the same closes,
  so they are not independent votes. Reversal risk is not modelled. No label uses data after the tick.
- **Provenance per tick (`glm_regime.detail_json`):**
  - baseline p0, source and chosen variant;
  - snapshot hash, status, latest close, calculated time, freshness, age and versions, for 1 d and 4 h;
  - `observed_ts` = the 1 d close; `first_available_ts` = the Worker calculation time.
- **Changes:** any change to the prior, the caps or the rule gets a new `GLM_REGIME_VERSION`. The rule is never changed silently.
  Corrections and overrides stay under owner control.
- **Kill switch:** `GLM_REGIME_LANE_CAP = "0"`.

## Weekly review (Claude; result recorded on QUI-16)
Read-only queries on production D1. Each returns fewer than 1,000 rows.

1. **Coverage by state and exclusion reason** (availability bias, review T3):
```sql
SELECT state, json_extract(detail_json, '$.lane.abstain_reason') AS reason, COUNT(*) AS ticks, SUM(origin) AS origins
FROM glm_regime WHERE coin = 'BTC' AND horizon_hours = 24 AND regime_version = 'glm-regime-2'
GROUP BY state, reason ORDER BY ticks DESC;
```
2. **Baseline vs adjusted Brier, by direction and volatility cell (resolved origins):**
```sql
SELECT r.state, COALESCE(r.cell, '-') AS cell, COUNT(*) AS n,
  AVG((r.p0 - p.realized_up) * (r.p0 - p.realized_up)) AS brier_baseline,
  AVG((a.final_p_up - p.realized_up) * (a.final_p_up - p.realized_up)) AS brier_served,
  AVG((MIN(0.98, MAX(0.02, r.p0 + r.term)) - p.realized_up) * (MIN(0.98, MAX(0.02, r.p0 + r.term)) - p.realized_up)) AS brier_regime_only,
  MAX(json_extract(r.detail_json, '$.lane.basis')) AS basis
FROM glm_regime r
JOIN predictions p ON p.ts = r.prediction_ts AND p.horizon_hours = r.horizon_hours
JOIN glm_adjustments a ON a.coin = r.coin AND a.horizon_hours = r.horizon_hours AND a.prediction_ts = r.prediction_ts
WHERE r.coin = 'BTC' AND r.horizon_hours = 24 AND r.origin = 1 AND r.regime_version = 'glm-regime-2' AND p.realized_up IS NOT NULL
GROUP BY r.state, cell ORDER BY r.state, cell;
```
3. **Errors:** count ticks with `$.lane.train_error` or a `regime_table_missing` audit (from the lanes record in `glm_adjustment_lanes`).

The weekly record has 5 items:
- the coverage table;
- the Brier table: baseline, served (all lanes) and regime-only, with n and basis per cell;
- the current b_D and u_cell, from the latest tick's `$.fit`;
- errors;
- the proposed action: none, or a recommendation to Olivier.

## Per-direction switch-off (OWNER DECISION Olivier 2026-12-04, option B)
- **Rule, automatic in code (`directionGuard`):** bullish and bearish are scored separately at every tick. The score uses the
  resolved origins of that direction, with the b in force at each origin, as regime-only vs baseline Brier. If a direction has
  30 or more resolved origins and its regime-only Brier is worse than the baseline Brier by more than 0.005, **only that
  direction** stops moving p_up (term 0, `abstain_reason = direction_switched_off`). The other direction continues.
- **Coming back:** a switched-off direction keeps its b and its would-be term (`would_term`) in each record. The guard keeps
  scoring what it would have served. If its record recovers to within 0.005, it switches back on by itself.
- **Worked example** (baseline 0.50, bearish adjustment to 0.44, 30 resolved bearish days):
  - right on 14 of 30 → average Brier worse by 0.0076 → bearish off;
  - right on 15 of 30 → worse by 0.0036 → stays on;
  - right on 18 of 30 → better → on.
- **Manual override:** `GLM_REGIME_DIRECTIONS = "up"` (bullish only), `"down"` (bearish only) or `""` (both off).
  The default is both. `GLM_REGIME_LANE_CAP = "0"` stops the whole lane.
- **Visibility:** each lane record carries `guard` (n, baseline Brier, regime Brier, difference, off). The weekly review
  reports it, and a switch-off is reported on QUI-16 when it happens.

## KPI contract v4 (frozen 2026-12-04; ChatGPT ACCEPT c3d4a293; coverage rule: OWNER DECISION Olivier 2026-12-04)
Start: 2026-12-05. 2026-12-04 is excluded (pre-deploy partial day).

1. **Unit:** one BTC 24 h origin per UTC day = the fixed 09:00 slot row above, in any state. Missing → `no_tick`.
2. **Day status:** resolved, `no_tick`, `no_baseline`, `pending` (target + 24 h grace not passed: listed, not scored, not a
   failure), `unresolved` (grace passed, no outcome: coverage failure). Coverage = resolved / scheduled days. Directional
   coverage = resolved days with served p ≠ 0.5 / resolved days.
3. **Three estimands, never mixed:** (a) baseline `glm_adjustments.baseline_p_up`; (b) regime-only `detail_json.lane.p_a`;
   (c) final served `glm_adjustments.final_p_up`. Value claims use (c) vs (a) on the same matched dates.
4. **Metrics:** **decision hit rate** (owner decision, closes selective abstention, ChatGPT c2a13224): denominator = every
   resolved day on which the unchanged baseline (a) takes a direction (p ≠ 0.5); a day on which the served (c) is exactly 0.5
   counts as a **miss**. So skipping a hard day can never raise it. Also reported, never decisive: conditional hit rate
   (hits / days on which (c) is directional) and unconditional hit rate (hits / resolved days). Brier and log loss on all resolved days, abstentions included (p = 0.5 is scored). Paired differences (c − a),
   (b − a). Calibration descriptive until 100 resolved days.
5. **Uncertainty (pre-registered):** moving-block bootstrap, **7-day blocks primary**, 3 and 14 days sensitivity, 10 000
   resamples, fixed seed recorded. Blocks are drawn over the **full calendar series of fixed-origin days** (every scheduled
   day, whatever its status), so the resample keeps the real calendar dependence. A replicate whose decision denominator is
   0 gives no hit rate: it is **counted** (reported as `zero_denominator_replicates`) and **excluded** from the percentile, never
   imputed. The lower bound = 5th percentile (one-sided 95 %). Wilson 90 % is reported as an IID reference only.
6. **Slices:** by the regime direction recorded at the origin (`up`/`down`, directional state only), then by cell. Controls
   (neutral, mixed, transition, conflict_unknown, ineligible, direction_switched_off) are always shown.
7. **60 % target ("reached"):** primary 7-day bootstrap lower bound of the **decision hit rate** of (c) ≥ 0.60 **and**, for each
   direction, the upper bound of the 7-day block-bootstrap 90 % interval of paired Brier (c − a) ≤ 0. Each direction needs
   ≥ 30 resolved directional days in ≥ 8 distinct 7-day blocks; below that it is "not yet demonstrated", and so is the target.
   About 247 days (exact Wilson) and about 583 days (80 % power, 60 % vs 65 %) are illustrative IID figures only.
8. **400-row learning window:** each weekly review reports the retained date range, up/down counts, the six cell counts and the
   number of older eligible rows outside the window.
