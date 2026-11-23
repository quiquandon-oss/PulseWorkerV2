# CMC integration: staging deployment report (2026-11-22)

Scope: CoinMarketCap Global Market Intelligence (PulseWorkerV2 PR #202, CryptoPulseV2 PR #73). **Staging only.** Neither PR is
merged; both remain drafts. Raw evidence: `docs/cmc-evidence/staging/`.

## Owner decisions applied (2026-11-22)

- **Backend: direct staging deploy, no merge.** Merging #202 would start the production deploy workflow (`deploy.yml` runs on any push
  to `main` touching `worker.js` / `wrangler.toml`), so the branch was deployed straight to `pulseworker-v2-staging` with
  `scripts/cmc-staging-deploy.mjs` (guarded: staging Worker and staging D1 only; production identifiers refused).
- **Frontend: local build against deployed staging.** Merging #73 publishes production GitHub Pages; there is no staging frontend. The PR
  build was served locally with `?api=staging` and tested against the deployed staging Worker (no mocks).

## Credentials

| Item | State | Evidence |
|---|---|---|
| Cloudflare token | Owner-created account token `CryptoPulseV2-Staging-Deploy` (D1 Write, Workers Scripts Write, +1), stored by the owner as the environment network secret (rolled after it appeared in chat). Verified `active` on the account endpoint. **It is account-wide: Cloudflare cannot restrict it to one Worker or database.** | `tokens/verify` → active |
| `CMC_API_KEY` | Set by the owner as a **Secret** on `pulseworker-v2-staging` only. Value never read by this session. | secret names (`baseline-17-33Z.txt`) |
| Production secrets | Unchanged; no `CMC_API_KEY` | `final-state-17-52Z.txt` |

## Deployments (all to `pulseworker-v2-staging`, staging D1 `5458d504-2778-49ae-bd25-7751f1c49d50`)

| UTC | Version | Source | Purpose |
|---|---|---|---|
| 17:25:54 | `89ca4153-9b2f-4e56-a835-9dfbb0534dd7` | wrangler, commit `b787384` | First CMC deploy + migrations (secret not yet set → routes disabled) |
| 17:33:23 | `d46319dd-63f6-424f-b6cc-185222c2304c` | dashboard (owner) | `CMC_API_KEY` secret added |
| 17:37:42 | `7e77d3ee-faef-4e85-9cbf-b197a802d3aa` | wrangler `--var CMC_ENABLED:0` | Disabled-state test |
| 17:38:30 | `ee438368-b2ab-432f-8dad-b172b3cee7b9` | wrangler `--var CMC_BASE_URL:<non-CMC host>` | Outage / stale test |
| 17:50:57 | `3501821d-7259-47b2-8d98-26a0dfa04bf3` | wrangler, normal config, commit `17a685f` | Recovery |
| 17:53:17 | `1ed32a92-ca3c-4ff9-80b4-2d27aa80daea` | wrangler `--var CMC_DAILY_CREDIT_CAP:24` | Ceiling test (first attempt, inconclusive) |
| 17:53:40 | `029df242-9e87-4992-bd6c-4309ec690a51` | wrangler, normal config | Restored |

| 18:06:59 | `c44a4f0b-78ec-4615-acb2-2f980ecd1e45` | wrangler `--var CMC_DAILY_CREDIT_CAP:24` | Ceiling test (refused `budget_exhausted`, PASS) |
| 18:07:21 | `b1856ebf-03df-497c-b90f-53f432130bb2` | wrangler, normal config, commit `4016018` | **Final state: normal, enabled** |

The rate-limit bindings **were accepted by the account** (wrangler output: `env.CMC_RATE_LIMITER (30 requests/60s)`,
`env.CMC_GLOBAL_RATE_LIMITER (300 requests/60s)`), so the Workers Free availability question is answered.

## Migration 0034 on staging

Applied by the reviewed staging runner (`scripts/staging-migrations.mjs`: `d1 info` must report the staging id; additive SQL only),
then read back: `cmc_credit_budget, cmc_snapshots, cmc_usage_daily, idx_cmc_credit_budget_month, idx_cmc_snapshots_dataset_fetched`
(+ 2 SQLite autoindexes). Rollback and re-application are verified in the test suite (in-memory SQLite). Rollback was **not** run on the
staging D1: it would delete the evidence. Production D1: **not touched** (0 `cmc*` objects; schema fingerprint unchanged).

## Endpoint results on deployed staging (normal configuration)

| Route | Result |
|---|---|
| `GET /api/cmc/status` | 200, health OK, enabled, `key_configured: true`, both limiters configured, ceilings 300 / 9,000, CMC account counter |
| `GET /api/cmc/market` | 200, live total cap ~$2.08T, BTC dominance 58.8 %, 8 indicators with formulas, 6 provenance entries, attribution |
| `GET /api/cmc/history?range=24H/7D/1M/3M` | 200, 96 / 84 / 30 / 90 points (15m / 2h / daily / daily) |
| `GET /api/cmc/assets` | 200, BTC / ETH / LINK with CMC vs Hyperliquid spread (1.6 / 3.9 / −1.7 bps) |
| `GET /api/cmc/context?ts=` | 200 as-of; 400 for a future timestamp |

## CI

| Repo | Head | Workflow run | Result |
|---|---|---|---|
| PulseWorkerV2 #202 | `17a685f` | Test 45050653363 | success |
| CryptoPulseV2 #73 | `55a4ab7` | Test 45050652771 | success |

## Not done (by decision)

- No merge of #202 or #73; no production deploy; no production secret, configuration or database change.
- Staging was left **enabled** with the normal configuration, with the CMC secret and the rate limiters in place.
