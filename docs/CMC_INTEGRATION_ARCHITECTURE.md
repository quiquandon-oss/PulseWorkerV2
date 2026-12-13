# CryptoPulse Global Market Intelligence: CoinMarketCap integration architecture

Status: implemented on branch `ccr-4e891b14-3jy8u2` (both repos). **Not deployed to production; production config ships it OFF.**
Versions: `cmc-client-1`, `cmc-norm-1`, `cmc-intel-0.1`, `cmc-api-1`, migration `0034`.

## Free Basic plan only (2026-12-13)

The hackathon Startup tier has expired: on 2026-12-13 `/v1/key/info` still reported 450,000 credits/month and 600 requests/min, with the notice *"your API Key subscription has expired and will be disabled shortly"*. Nothing in this integration depends on Startup.

| Basic (free) limit (CMC pricing page and endpoint docs, read 2026-12-13) | How the Worker stays inside it |
|---|---|
| 15,000 credits/month | Ceilings of 300/day and 9,000/month (atomic reservation). `cmcConfig` clamps any configured monthly cap to 15,000. Observed use: 964 credits from 1 to 13 Dec. |
| 50 requests/minute | 20 calls/minute per isolate. Any configured value is clamped to 50. The Cloudflare rate limits stay in place. |
| History: intraday intervals 1 month, daily 1 year | `freePlanHistoryViolation` refuses an older window as `plan_unsupported` before any credit is reserved or request is sent. Margins: 28 days and 360 days. Every dashboard and V3 range (24H 15 m, 7D 2 h, 1M and 3M daily) fits. The resolved-window check (15 m) is refused once the window is older than 28 days. |
| Endpoints | All nine allowlisted endpoints are on Basic. `trending/gainers-losers` (not on Basic) was never used. |

Watch item: CMC's docs now list `/v3/cryptocurrency/listings/latest` and `/v3/cryptocurrency/quotes/historical`. The Worker still calls the `v1` listings and `v2` quotes-history paths. They worked on a Basic key on 2026-11-22 and are in daily use. If CMC retires them, the change is one path each in `CMC_ENDPOINTS`.

## Data flow

```
CoinMarketCap Pro API (allowlisted endpoints only, X-CMC_PRO_API_KEY from the Worker secret CMC_API_KEY)
   │  cmc/client.js     timeout 8 s · 1 retry on network/timeout/5xx only · 429 → 60 s cooldown, no retry · 20 calls/min/isolate
   │                    ATOMIC credit reservation before EVERY attempt, retries included (300/day, 9,000/month), settled to
   │                    CMC's reported credit_count; any ledger failure → no request / isolate paused 10 min (fail closed)
   │                    key redacted from every message and log line · correlation id per request
   ▼
cmc/normalise.js        shape validation; missing / non-numeric → null + issue (never 0); only displayed fields kept
   ▼
cmc/api.js getDataset   isolate memo → D1 snapshot within TTL → one CMC request → on failure last snapshot labelled STALE
   │                    concurrent requests deduplicated; snapshot = normalised JSON + SHA-256 + versions + git SHA (provenance)
   ▼
cmc/store.js (D1 0034)  cmc_credit_budget (authoritative ledger) · cmc_usage_daily (stats) · cmc_snapshots (30-day retention)
   ▼
cmc/intelligence.js     8 descriptive indicators with formula/source/timestamp · cmc/prediction-context.js (read-only)
   ▼
GET /api/cmc/{status,market,history,assets,context}  →  CryptoPulseV2 › Market Intelligence
```

**OD-26 (2026-11-27):** CMC is now a model input for **Sentiment V3 only** (`docs/SENTIMENT_V3_CMC.md`), which also refreshes the
latest datasets from the cron. The prediction engine, selection, calibration, the V2 GLM, Sentiment V1/V2, TimesFM and Chronos are **untouched**: no module of theirs imports
`cmc/`, `scheduled()` never reaches it (both enforced by tests), and CMC values are never written to any prediction table.

## Endpoints, cache TTL and credit cost

| Dataset | CMC endpoint | TTL | Credits per refresh |
|---|---|---|---|
| `global_latest` | `/v1/global-metrics/quotes/latest` | 15 min | 1 |
| `listings_top100` | `/v1/cryptocurrency/listings/latest` (start 1, limit 100, USD) | 15 min | 1 |
| `fear_greed`, `altcoin_season`, `cmc100` | `/v3/fear-and-greed/latest`, `/v1/altcoin-season-index/latest`, `/v3/index/cmc100-latest` | 60 min | 1 each |
| `asset_info` | `/v2/cryptocurrency/info?id=1,1027,1975` | 7 days | 1 |
| `global_history:<24H/7D/1M/3M>` | `/v1/global-metrics/quotes/historical` (15m / 2h / daily / daily) | 15 min / 2 h / 12 h / 12 h | 1 |
| `quotes_history:BTC:<range>` | `/v2/cryptocurrency/quotes/historical?id=1` | same | 1 |
| `quotes_window:<asset>:<prediction id>` | `/v2/cryptocurrency/quotes/historical` (15m, around one resolved window) | never refetched | 2 |
| `key_info` (status) | `/v1/key/info` | 5 min (memo) | 0 |

**Worst case with every TTL saturated** (somebody viewing every range continuously): global 96 + listings 96 + 3 × 24 + history ≈ 30 +
windows ≈ 16 ≈ **310 credits/day**, which the 300/day ceiling clips. **Measured:** a cold full page load = **17 credits**; a warm reload = **0**.
The free Basic plan's 15,000/month allows ~480/day, so the ceilings leave headroom and the integration keeps running after 9 December on Basic.

## Credit ledger: atomic reservation (audit remediation 2026-11-22)

The first version checked the total, called CMC, then recorded the cost. Two isolates could both pass the check and overspend. A test
reproduces it: 40 concurrent requests against a ceiling of 10 sent **40** calls with that pattern, and send exactly **10** now.

1. **Reserve** (before every attempt, retries included). One D1 statement, so it is atomic across all isolates (D1 runs statements one at a
   time on its primary):
   ```sql
   INSERT INTO cmc_credit_budget (day, month, reserved, updated_ts) SELECT ?, ?, ?, ?
   WHERE COALESCE((SELECT reserved FROM cmc_credit_budget WHERE day = ?), 0) + ? <= ?          -- daily ceiling
     AND COALESCE((SELECT SUM(reserved) FROM cmc_credit_budget WHERE month = ?), 0) + ? <= ?   -- monthly ceiling
   ON CONFLICT(day) DO UPDATE SET reserved = reserved + excluded.reserved, updated_ts = excluded.updated_ts
   ```
   `changes = 1` means reserved. `changes = 0` means the ceiling is reached and no request is sent. A throw means no request is sent (fail closed).
   The estimate is an upper bound computed from the request (`estimateCredits`: 1 per call, +1 per 100 historical data points).
2. **Attempt.**
3. **Settle**, in one D1 transaction with the per-endpoint statistics: `reserved += actual − estimate` using CMC's `status.credit_count`.
   When CMC reports no cost (timeout, network error, non-JSON body), the estimate stays reserved and is counted as `unknown`.
4. **Ledger failure** (the settlement or statistics write fails): the data already received is returned with `ledger_error`. This isolate
   then sends no CMC request for 10 minutes. The failure is logged (`cmc_ledger_write_failed`) and `/api/cmc/status` reports DEGRADED. The
   unsettled reservation stays counted at its estimate, so the global ceiling still holds.

A call that costs credits is refused when no budget is supplied. Only `/v1/key/info` (0 credits) runs without one.

## Public exposure and abuse protection (audit remediation 2026-11-22)

| Route | Can spend CMC credits? | D1 work | Inputs |
|---|---|---|---|
| `status` | no (`key/info` = 0 credits, memo 5 min) | ≤ 3 bounded reads | none |
| `market` | yes, ≤ 6 datasets per TTL | ≤ 6 indexed reads on a cold isolate | none |
| `history` | yes, 2 datasets per range per TTL | ≤ 2 indexed reads | `range` ∈ {24H, 7D, 1M, 3M} |
| `assets` | yes, 3 datasets + ≤ 3 one-off windows | ≤ 7 bounded reads | none |
| `context` | **never** (D1 only) | 3 indexed reads | `ts` (integer, not in the future) |

No route forwards user input to CMC: datasets, ids and windows are fixed by the code. Unauthenticated traffic therefore cannot raise the
credit spend above what the TTLs allow, and the atomic ceiling caps it regardless. The remaining abuse risk is Worker requests and D1
reads. Protection, in order:
1. **Disabled** (production): every route answers from configuration only, with no D1 read and no CMC call.
2. **Cloudflare Workers Rate Limiting** (`[[ratelimits]]`, staging): `CMC_RATE_LIMITER` per client IP (`CF-Connecting-IP`), 30/min, and
   `CMC_GLOBAL_RATE_LIMITER`, 300/min shared. Cloudflare documents these limits as approximate and per location, so they curb abuse and are
   not a hard limit. Exceeding either returns 429 + `Retry-After`. **If the integration is enabled and a binding is missing or throws, the
   routes answer 503 (fail closed).** The opt-out `CMC_ALLOW_NO_RATE_LIMITER = "1"` exists for local tools and tests only; tests forbid it
   in wrangler files.
3. **Shared edge cache** (Cache API) keyed on the normalised URL (unknown parameters dropped): 30 s status, 60 s market/history/assets,
   300 s context. Repeated requests reach no D1.
4. Input validation before any cache or D1 access; GET only.

**Not authentication.** The routes are public by design (OD-06, same model as every PulseWorkerV2 route). `Origin`/`Referer` are not checked:
any client can set them, so an Origin allowlist would only stop browsers on other sites and would not authenticate anyone.

## Indicators (cmc-intel-0.1, descriptive only)

| Indicator | Formula (also returned in every response) |
|---|---|
| Global pulse | CMC `total_market_cap_yesterday_percentage_change` |
| BTC dominance + leadership | Δpp = dominance − dominance_yesterday; BTC-led if Δpp > 0.1 and BTC 24 h % > median of other top-100 non-stablecoins; alt-led if the reverse |
| Market breadth | advancers / n over the top 100 excluding stablecoins (24 h; 7 d share also given) |
| Large vs broad | median 24 h % of the 10 largest non-stablecoins − median of the rest of the top 100 |
| Concentration | Σ market cap of ranks 1–10 / total market cap |
| Co-movement | share of assets on the majority side; cross-sectional st. dev. of 24 h % |
| Volatility trend | st. dev. of daily log changes of total market cap, last 7 / last 30 |
| Market regime | 3 votes (24 h direction, 7 d direction, breadth state): ≥ 2 risk-on, ≤ −2 risk-off, else neutral/mixed. **No confidence figure exists.** |
| Asset vs market | asset 24 h % − market 24 h %; divergence = opposite directions; CMC aggregate vs Hyperliquid price spread (bps) |

Label bands (0.5 %, 0.1 pp, 65 %, 1 pp, 25 bps, ×1.25) are a **presentation convention, not validated thresholds**.

## Continuous-learning hook (controlled)

`GET /api/cmc/context?ts=<ms>` returns the CMC context **as known at or before `ts`** (only snapshots fetched ≤ ts; missing stays missing).
A research or audit record (e.g. a resolved prediction, a GLM decision, a ChatGPT audit) can cite the snapshot's `payload_hash`. Nothing
reads this automatically: making any CMC indicator a model feature requires a separately approved, leakage-safe experiment.

The `assets` route adds a **cross-source check** of the latest resolved k-NN window per asset: CryptoPulse's own realised return versus the
CMC aggregate return over the same window. It labels hit/miss from CryptoPulse's own outcome and never claims accuracy from one window.

## Configuration and kill switches

| Variable | Production | Staging | Effect |
|---|---|---|---|
| `CMC_API_KEY` (secret) | **not set** | owner sets it | without it the integration is disabled (fail closed) |
| `CMC_ENABLED` | `"0"` | `"1"` | `"0"` disables every upstream call; `/api/cmc/status` still answers |
| `CMC_DAILY_CREDIT_CAP` / `CMC_MONTHLY_CREDIT_CAP` | default 300 / 9,000 | 300 / 9,000 | hard ceilings |
| `CMC_BASE_URL`, `CMC_TIMEOUT_MS`, `CMC_MAX_CALLS_PER_MINUTE` | defaults | defaults | https only; 1–20 s; ≤ 50 |
| `CMC_RATE_LIMITER`, `CMC_GLOBAL_RATE_LIMITER` (`[[ratelimits]]`) | **absent** (integration off) | 30/min per IP, 300/min global | required when enabled (else 503) |

Rollback: set `CMC_ENABLED = "0"` (one line) or delete the secret; tables: `.ai/rollback/0034_cmc_market_intelligence.down.sql`.

## Operational monitoring

`GET /api/cmc/status`: health (OK / DEGRADED / DISABLED), ceilings, the credit ledger (reserved / actual / unknown, today and month), per-endpoint statistics (calls, errors, 429s), rate-limiter configuration, ledger-pause state, CMC's
own account counter (`/v1/key/info`, 0 credits), per-isolate counters (upstream calls, retries, budget blocks, cache memo/D1/miss/stale), last
snapshot per dataset. Every upstream request logs one bounded line `[cmc] {endpoint, ok, error, http, credits, attempts, correlation_id}`.

## Staging enablement (owner actions; cannot be done from this session)

1. Merge the PulseWorkerV2 PR to `main` (the staging workflow takes `wrangler.staging.toml` from `origin/main`).
2. Nothing to do for the migration: this PR adds 0034 to `PLAN` in `scripts/staging-migrations.mjs` (read from `main`), so the staging deploy applies it.
3. `wrangler secret put CMC_API_KEY -c wrangler.staging.toml` (staging Worker only).
4. Dispatch **Deploy Sentiment V2 Staging** with the ref, then open `https://quiquandon-oss.github.io/CryptoPulseV2/?api=staging#market`.

Staging needs the two `[[ratelimits]]` bindings to be accepted by the account (`deploy-sv2-staging.yml` now allows the key). Cloudflare's
documentation does not state their availability on Workers Free. If the deploy refuses them, remove them: the CMC routes then answer 503
and nothing else changes.

Production enablement is a separate owner decision: licence review (audit §3), migration 0034 on production D1, the secret, the two
rate-limit bindings in `wrangler.toml`, then `CMC_ENABLED`.
