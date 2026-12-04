# QUI-16 regime lane (glm-regime-1): operating record

Owner decision: Olivier, 2026-12-04 (Linear QUI-16, comment 61925cfe). This is a sole-user beta. It goes to production with a
visible trend prior, then it learns from resolved outcomes and is reviewed and corrected. It is **NOT validated**.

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
    **Origin** = the first `directional` tick at or after 07:00 UTC, per UTC day and per regime version. A tick in any other
    state (neutral, mixed, transition, conflict_unknown, ineligible) is written for coverage but never takes the day's origin.
    An origin of another regime version does not block the current version.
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
FROM glm_regime WHERE coin = 'BTC' AND horizon_hours = 24 AND regime_version = 'glm-regime-1'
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
WHERE r.coin = 'BTC' AND r.horizon_hours = 24 AND r.origin = 1 AND r.regime_version = 'glm-regime-1' AND p.realized_up IS NOT NULL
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
