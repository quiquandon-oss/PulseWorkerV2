# Sentiment V3 (CMC-augmented): design, rules and pre-registered evaluation

Status: implemented on branch `ccr-38adf4d2-sl3frr` (both repos). Owner decision **OD-26** (2026-11-27): CMC data may be a model
input **for V3 only**; the hourly CMC fetch (~80-120 credits/day, inside the existing ceilings), a share of the GLM budget, all
proposed families, Market Intelligence sub-tab placement, and personal-use licensing are approved.
Versions: `sv3-cmc-0.1` (calculation), `sv3-glm-0.2` (GLM judgement; 0.1 until 2026-11-29), migration `0035`.

## 1. What V3 is

V3 is **the Sentiment V2 model with CoinMarketCap data as extra point-in-time sources**, computed at **every stored V2 decision**
(same `decision_ts`, same asset), so V1, V2, V3 and BTC share timestamps exactly.

| Step | V3 rule (all from V2 unless marked) |
|---|---|
| Starting point | the stored `sv2-1.1.0` result at that decision: family scores, source states, events, regime, analogues, forecast-family readings |
| CMC data | newest `cmc_snapshots` row per dataset **fetched at or before** the decision (no look-ahead; a later snapshot raises an error) |
| Source state | fresh if the snapshot is ≤ 3 h old (daily history ≤ 36 h); stale beyond; missing with no snapshot; insufficient if the field is absent. Stale, missing and insufficient are **excluded, never imputed as 50** |
| Grouping | each CMC reading is its own independent group (as V2's independent evidence sources) |
| Composite | equal family weights (H1), V2's exact composite with the changed families replaced |
| Events | V2's assessment; overlap (H6) re-evaluated against V3's fresh families; V2's formula `10 × intensity × balance` |
| Coverage / confidence | V2 formulas: `0.6 × coverage + 0.4 × agreement` (uncalibrated) |
| Status | `DEGRADED / cmc_unavailable` when no CMC source is fresh (the score then equals V2's); `low_evidence_coverage` below 0.5 |
| Prediction | V2's analogue `p_up` at the same decision (reported); **forecast family**: k-NN (original + calibrated, one vote), TimesFM 2.5, Chronos-2 readings stored by V2, applied to the V3 baseline (V2's `sv2ForecastResearch`) → `enhanced_score` |
| GLM | **V3-only**, see §3; only the research-stage `enhanced_score` |

### CMC sources (proposed, unvalidated mappings; fixed before the first result)

| Source | Family | Reading 0–100 | Hypothesis |
|---|---|---|---|
| `cmc_breadth_24h` | market_structure_breadth (empty in V2) | 100 × share of top-100 non-stablecoins up 24 h | H-V3-2 |
| `cmc_breadth_7d` | market_structure_breadth | 100 × share up 7 d | H-V3-2 |
| `cmc_fear_greed` | market_sentiment_news | native | H-V3-2 |
| `cmc_altcoin_season` | **market_rotation** (new) | native | H-V3-1, H-V3-2 |
| `cmc_dominance_shift` | market_rotation | 50 − 50·tanh(Δdominance pp / 0.5) | H-V3-2 (rising dominance = risk-off) |
| `cmc_mcap_24h` | **global_market** (new) | 50 + 50·tanh(Δ% / 5) | H-V3-2 |
| `cmc_mcap_7d` | global_market | 50 + 50·tanh(Δ% 7 d / 10), daily history | H-V3-2 |

Reported, not scored: CMC market regime, volatility trend, concentration, co-movement, large-vs-broad, CMC100 (Market
Intelligence indicators at the decision time, in `cmc_json.context`).

- **H-V3-1:** two new families joining the equal-weight average improves on V2 (changes the weights from 1/9 to 1/11).
- **H-V3-2:** the directions above read risk appetite correctly.
- **H-V3-3:** the V3 GLM judgement adds information beyond the forecast family.

## 2. Schedule, budgets and isolation

- Runs in the **`GLM_SCHEDULE_CRON` invocation** (its own D1 and subrequest budget), extended to every non-tick hour
  (01, 04, 08 added; no new Cron Trigger; GLM hours unchanged). After the V2 GLM analysis at GLM hours, with GLM's worst case
  (19 queries) reserved. Never in the hourly V2 chain, never in the prediction tick, never at 07:00.
- Per run: ≤ 3 pending V2 decisions (oldest first; the first run takes only the newest: no back-fill). About 5 D1 queries, + 3
  for the GLM call, + ≤ 5 per CMC dataset refreshed (only while the budget allows).
- **CMC credits:** 6 datasets through `cmc/api.js getDataset`, i.e. the audited path: TTL cache, **atomic reservation before
  every attempt**, ceilings 300/day and 9,000/month. Expected ~5 credits per run, ~80/day (fits Basic after 9 December).
- **GLM Neurons:** one call per run at most, `@cf/zai-org/glm-4.7-flash`, through the shared atomic `sv2_ai_neurons` ledger.
  One statement checks both the shared `GLM_DAILY_NEURONS` (5,000) and V3's sub-cap `SV3_GLM_DAILY_NEURONS` (400, ~8 %).
  Ledger rows are tagged `sv3:<model>`.
- **Isolation (tests):** only `sentiment-v3/` imports `cmc/`; scheduled code reaches CMC only through `runSentimentV3Cycle`;
  V3 writes only `sentiment_v3_results` (plus the CMC module's own tables); `worker.js` never reads `sentiment_v3_results`;
  V2 rows are byte-identical before and after a V3 run.

## 3. V3 GLM (`sv3-glm-0.2`)

The package holds the V3 families, fresh CMC readings, forecast-family readings and events, each with a citable id. The model returns
**only** `{direction: UP|DOWN|NONE, strength, cited_ids, contradictions, rationale}`: no number. `rationale` (0.2, prompt
`sv3-glm-prompt-2`) is one or two plain sentences (≤ 300 characters, sanitised) saying why the cited items lead to the direction and
what argues against it. It is optional and display only: it never changes the direction, strength, corroboration or adjustment. The output is validated strictly
(unknown ids or extra keys are rejected). It applies ±5 × (1/3, 2/3, 1) points to `enhanced_score` only when **corroborated**
(it cites ≥ 1 CMC item and ≥ 1 non-CMC item), for 6 h after its decision, and **never across 50** (no-flip). The baseline V3
score never includes GLM.

## 4. Same rules as Market Intelligence

Attribution "Data provided by CoinMarketCap.com" (linked) in every response and on the tab; non-endorsement; no CMC logo;
derived values only (no raw CMC payloads); key only as the Worker secret; Cloudflare rate limits on the public routes, fail
closed when missing; shared edge cache (300 s); provenance (snapshot hash, fetch time, age) for every reading; LIVE/STALE recomputed
in the browser; honest degraded states; kill switches `SV3_ENABLED`, `SV3_GLM_ENABLED`, `CMC_ENABLED`.

## 5. API

- `GET /api/sentiment-v3/comparison?period=24h|7d|30d|90d|all`: V1, V2, BTC from the V2 comparison and V3 / V3-enhanced joined on the
  same timestamps.
- `GET /api/sentiment-v3/latest`: the latest V3 result (families V2 vs V3, CMC readings with provenance, events, forecast family,
  GLM), configuration, governance and attribution.
- Staging/manual: `POST /api/sentiment-v2/run` with `{"steps":["v3"]}` (owner token, as the other V2 steps).

## 6. Pre-registered evaluation (frozen before the first V3 result)

Prospective only, on aligned V2/V3 decisions, both frozen at decision time; no parameter change during the window. Window starts
at the first production V3 result.

| Criterion | Metric |
|---|---|
| Direction | hit rate of (score > 50) vs sign of the next 24 h BTC return, V3 vs V2 (McNemar, paired) |
| Calibration | Brier score of a monotone mapping fitted out of sample |
| Enhanced | the same for `enhanced_score` vs V2's `enhanced_score` |
| GLM (H-V3-3) | enhanced with vs without the V3 GLM adjustment, on decisions where it applied |
| Regime | each metric per V2 regime and per CMC regime |

Minimum sample: **≥ 100 aligned decisions with resolved 24 h outcomes before any conclusion**; ≥ 30 per regime before a
regime-level claim. At V2's cadence the first read is about 3–4 weeks after start. Until then **no accuracy claim is made**.

## 7. Rollback

`SV3_ENABLED = "0"` (one line + deploy) stops V3 (no CMC fetch from the cron, no GLM call). `SV3_GLM_ENABLED = "0"` stops only V3 GLM.
Table: `.ai/rollback/0035_sentiment_v3_results.down.sql`. Cron: restore the 13-hour string (V3 needs it; GLM does not).
