# CMC integration: Phase 0 architecture and entitlement audit (2026-11-22)

Scope: CoinMarketCap API Hackathon Round 2 integration ("CryptoPulse Global Market Intelligence"). Track: **AI Agents & Automation**.
Everything below was observed in this session. Nothing is assumed from documentation alone.

## 1. What existed before

| Area | Observed state (main @ `8ac6560` PulseWorkerV2, `44eef68` CryptoPulseV2) |
|---|---|
| Backend | One Cloudflare Worker (`worker.js`, ~14k lines) plus modules (`glm/`, `sentiment-v2/`, `technical/`, `comparison/`, `observability/`). Shared D1 `sentiment-history` (with V1). Two cron triggers (account cap 5, all used). Production deploys need the GitHub `production` environment's reviewer (OD-10). |
| Staging | Worker `pulseworker-v2-staging`, separate D1 `5458d504…`, no cron. Deployed only by `deploy-sv2-staging.yml` (dispatched from `main`, config and migration runner taken from `origin/main`). |
| Frontend | Single-page `index.html` (GitHub Pages, deploys on merge to `main` after the `Test` workflow). `?api=staging` switches to the staging Worker. |
| Tests (baseline) | Backend: **83 files / 1,802 tests passing** (vitest). Frontend: **176 unit tests passing** (node --test) + 8 mandatory Playwright smoke suites. |
| D1 budget | Free tier; 97 % of 5M rows/day read on 2026-11-21 (OD-22). Every new read must be bounded. |

### Existing market-data providers and indicators (no duplication allowed)

| Provider | Data | Used by |
|---|---|---|
| Hyperliquid public `info` API | BTC/ETH/LINK mark price, funding, OI; 1h/4h/1d candles | Production tick, technical indicators, Market Pulse |
| V1 `sentiment-ff75` (read-only) | 22 normalised 0–100 sub-scores incl. `fng`, `funding`, `longshort`, **`global`** (a single normalised score, no raw values) | k-NN features, V2 input |
| Binance / Deribit / DeFiLlama (research collectors) | OI, positioning ratios, DVOL, USDT supply | Research experiments only |
| RSS/Atom collector | News evidence | Sentiment V2 / GLM |
| TimesFM 2.5, Chronos-2 (GitHub Actions) | Price forecasts | Research / GLM context |

Indicators CryptoPulse already computes: per-asset technicals (EMA, RSI, Bollinger…), k-NN p_up, V1/V2 sentiment, V1 bottom score.

### Gaps CMC can fill (verified against the list above)

None of these existed in CryptoPulse as raw, timestamped values:
total crypto market cap and its 24 h change, total volume, **BTC/ETH dominance** and its change, altcoin / stablecoin / DeFi market cap,
**market breadth** (advancers/decliners across the top 100), large-cap vs broad-market behaviour, **concentration**, an **aggregated
cross-venue price** (CryptoPulse only sees one venue), CMC Fear & Greed, Altcoin Season Index, CMC100, and historical global metrics.

## 2. CMC entitlement (key validated 2026-11-22 14:30 UTC)

`/v1/key/info` (0 credits): **15,000 credits/month, 50 requests/minute, reset 2026-12-01**. CMC's pricing page lists exactly these
limits for the **Basic (free)** plan. **The promised Startup-tier upgrade is not active on this key.** The integration is therefore built and
capped for Basic, as the mandate requires; nothing depends on a paid plan.

### Endpoint inventory (each probed once with the real key)

| Endpoint | Result | Credits (measured) | Freshness observed | History | Used? |
|---|---|---|---|---|---|
| `/v1/global-metrics/quotes/latest` | 200 | 1 | `last_updated` ~1–5 min old | — | **Yes**: regime, dominance, overview |
| `/v1/cryptocurrency/listings/latest?limit=100` | 200 | 1 (200 rows also cost 1) | per-asset `last_updated` ~1 min | — | **Yes**: breadth, movers, assets (also covers BTC/ETH/LINK, so no separate quotes call) |
| `/v2/cryptocurrency/quotes/latest` | 200 | 1 | ~1 min | — | No: duplicate of listings for our 3 assets. **Symbol lookup is ambiguous** (`BTC` returned 14 records), so ids are used everywhere |
| `/v2/cryptocurrency/info?id=1,1027,1975` | 200 | 1 | static | — | Yes (logos; weekly TTL) |
| `/v3/fear-and-greed/latest` | 200 | 1 | updated ~hourly | — | Yes (context only) |
| `/v3/fear-and-greed/historical` | 200 | 1 | daily | yes | No (not needed yet) |
| `/v1/altcoin-season-index/latest` | 200 | 1 | ~5 min | — | Yes (context only) |
| `/v3/index/cmc100-latest` | 200 | 1 | 5 min (`next_update` given) | — | Yes (context only) |
| `/v1/global-metrics/quotes/historical` | 200 | 1 per call observed | 5 m / 2 h / daily intervals | **12 months back verified** (2025-11-23) | **Yes**: chart, 7 d change, volatility |
| `/v2/cryptocurrency/quotes/historical` | 200 | 1–2 | 15 m intervals | yes | **Yes**: BTC chart, resolved-window cross-check |
| `/v1/cryptocurrency/categories` | 200 | 1 | — | — | No: RWA category exists (219 tokens, LINK is #1), kept out of scope (not needed for BTC/ETH/LINK context) |
| `/v4/dex/spot-pairs/latest` | 200 (needs dex slug) | 1 | ~1 min | — | No: DEX pair data does not inform BTC/ETH/LINK market context |
| `/v4/dex/networks/list` | **500** (twice) | 0 | — | — | No (CMC server error) |
| `/v1/cryptocurrency/trending/gainers-losers` | **403 / 1006** "plan doesn't support" | 0 | — | — | No: movers are computed from the top-100 listing instead (0 extra credits) |

Discovery cost: **16 credits** (CMC counter 16 after the probes).

## 3. Licensing assessment (not legal advice: needs real legal review)

What the sources say (read 2026-11-22):
- **CMC API licence** (pricing page; Basic included, labelled "Commercial use"): *"you can use the data inside your own product, but you may not
  redistribute or resell it as a standalone service, whether through your own API or as part of a data distribution product. The data must remain an
  integrated component of a larger product offering."*
- **coinmarketcap.com Terms of Use** (24 Nov 2025): cover the website; they forbid copying Content and using CMC trademarks or logos without permission.

Implications for this integration:
1. **Integrated use.** CMC data appears only inside the CryptoPulse dashboard, next to CryptoPulse's own forecasts, as derived indicators. No raw
   pass-through: the top-100 listing is reduced to indicators and 5 + 5 movers; history is reduced to the charted fields.
2. **Public Worker routes are the grey zone.** `/api/cmc/*` is callable by anyone (CORS `*`, no login: OD-06), so a third party could consume the
   derived JSON directly. That is arguably "access through your own API". Rate limiting reduces *volume*; it does **not** change who can access the
   data, and neither would an Origin check: Origin is a client-supplied header, not authentication.
   Options for the owner: (a) accept it for the hackathon demo on staging only; (b) before production, add real access control (e.g. Cloudflare
   Access on `/api/cmc/*`, which OD-06 deferred); (c) serve CMC-derived data only to authenticated sessions. **Decision and legal check needed
   before any production enablement.**
3. **Attribution.** Every response and the UI carry "Market data provided by CoinMarketCap… not for redistribution". The UI uses a text attribution
   and no CMC logo, and states non-affiliation.
4. **Repository.** Test fixtures and the evidence pack are small trimmed excerpts of real responses, labelled "not for redistribution". If counsel
   reads the licence strictly, they can be replaced by synthetic fixtures of the same schema without changing any test logic.
5. **Plan.** Basic is free and labelled commercial use. The key is still on Basic (§2).

## 3b. Audit remediation (2026-11-22)

| Finding | Remediation |
|---|---|
| Non-atomic credit check (check-then-record) | Atomic conditional upsert per attempt (`cmc_credit_budget`); concurrency test: 40 requests, ceiling 10 → exactly 10 calls (the old pattern: 40) |
| Ceilings across isolates | Enforced in D1, the only shared state; per-isolate memos are no longer part of the guarantee |
| Retries and actual cost | Each attempt reserved and settled separately to CMC's `credit_count`; unknown cost kept at the estimate |
| Swallowed ledger failures | Settlement + statistics in one transaction; failure → `ledger_error`, 10-min isolate pause, DEGRADED status, log line |
| Public exposure | Route-by-route review (architecture doc); disabled mode does no D1/CMC work; Workers Rate Limiting per IP + global, fail closed if missing; normalised edge cache |

## 4. Isolation strategy chosen

New module `cmc/` (client, normalisation, intelligence, store, prediction context, routes), one import and one dispatch block in `worker.js`,
one additive migration (`0034`, two `cmc_*` tables), no cron, no change to any prediction/selection/calibration/GLM/Sentiment V2 code.
Production `wrangler.toml` ships `CMC_ENABLED = "0"` and no secret exists there. Details: `docs/CMC_INTEGRATION_ARCHITECTURE.md`.
