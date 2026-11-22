# CryptoPulse Global Market Intelligence: CoinMarketCap integration architecture

Status: implemented on branch `ccr-4e891b14-3jy8u2` (both repos). **Not deployed to production; production config ships it OFF.**
Versions: `cmc-client-1`, `cmc-norm-1`, `cmc-intel-0.1`, `cmc-api-1`, migration `0034`.

## Data flow

```
CoinMarketCap Pro API (allowlisted endpoints only, X-CMC_PRO_API_KEY from the Worker secret CMC_API_KEY)
   │  cmc/client.js     timeout 8 s · 1 retry on network/timeout/5xx only · 429 → 60 s cooldown, no retry · 20 calls/min/isolate
   │                    credit ceilings checked BEFORE each call (300/day, 9,000/month; fail closed if the ledger is unreadable)
   │                    key redacted from every message and log line · correlation id per request
   ▼
cmc/normalise.js        shape validation; missing / non-numeric → null + issue (never 0); only displayed fields kept
   ▼
cmc/api.js getDataset   isolate memo → D1 snapshot within TTL → one CMC request → on failure last snapshot labelled STALE
   │                    concurrent requests deduplicated; snapshot = normalised JSON + SHA-256 + versions + git SHA (provenance)
   ▼
cmc/store.js (D1 0034)  cmc_snapshots (30-day retention, bounded prune) · cmc_usage_daily (credit ledger)
   ▼
cmc/intelligence.js     8 descriptive indicators with formula/source/timestamp · cmc/prediction-context.js (read-only)
   ▼
GET /api/cmc/{status,market,history,assets,context}  →  CryptoPulseV2 › Market Intelligence
```

The prediction engine, selection, calibration, GLM, Sentiment V1/V2, TimesFM and Chronos are **untouched**: no module of theirs imports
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
The Basic plan's 15,000/month allows ~480/day, so the ceilings leave headroom and the integration keeps running after 9 December on Basic.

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

Rollback: set `CMC_ENABLED = "0"` (one line) or delete the secret; tables: `.ai/rollback/0034_cmc_market_intelligence.down.sql`.

## Operational monitoring

`GET /api/cmc/status`: health (OK / DEGRADED / DISABLED), ceilings, the Worker's credit ledger (today / month / per endpoint, errors, 429s), CMC's
own account counter (`/v1/key/info`, 0 credits), per-isolate counters (upstream calls, retries, budget blocks, cache memo/D1/miss/stale), last
snapshot per dataset. Every upstream request logs one bounded line `[cmc] {endpoint, ok, error, http, credits, attempts, correlation_id}`.

## Staging enablement (owner actions; cannot be done from this session)

1. Merge the PulseWorkerV2 PR to `main` (the staging workflow takes `wrangler.staging.toml` from `origin/main`).
2. Nothing to do for the migration: this PR adds 0034 to `PLAN` in `scripts/staging-migrations.mjs` (read from `main`), so the staging deploy applies it.
3. `wrangler secret put CMC_API_KEY -c wrangler.staging.toml` (staging Worker only).
4. Dispatch **Deploy Sentiment V2 Staging** with the ref, then open `https://quiquandon-oss.github.io/CryptoPulseV2/?api=staging#market`.

Production enablement is a separate owner decision (licence review §3 of the audit, migration 0034 on production D1, the secret, `CMC_ENABLED`).
