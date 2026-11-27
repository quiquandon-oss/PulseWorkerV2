# CMC integration: production release report (2026-11-27)

CMC Global Market Intelligence is live in production (`pulseworker-v2`, dashboard https://quiquandon-oss.github.io/CryptoPulseV2/#market).

## Release steps

| Step | Evidence | Result |
|---|---|---|
| Release with CMC disabled (#202) | deploy run 45239114597, 2026-11-23 | success; existing routes unchanged |
| Migration 0034 | run 45244993396, 2026-11-23 19:33 UTC | 5 `cmc_*` objects created; `predictions` 1863→1863, `glm_runs` 27→27 |
| Enable (#207, `CMC_ENABLED = "1"`) | deploy run 45250352934 | deployed, but CMC routes **503 (fail closed)**: see defect below |
| Fix (#208, rate limiters as `[[unsafe.bindings]] type "ratelimit"`) | deploy run 45328976353 | both limiters `configured: true` |
| Owner re-saved `CMC_API_KEY` | `/api/cmc/status` → `cmc_account.ok: true` | key accepted |
| Production smoke | `scripts/cmc-staging-e2e.mjs --base https://pulseworker-v2.quiquandon.workers.dev`, 17:38 UTC | **39/39 PASS** (`cmc-evidence/production/`) |
| Frontend live check (local page → production API) | desktop / tablet 768 / phone 360 | **22/22 PASS**: 7 linked attributions each, no browser request to coinmarketcap.com, no horizontal scroll, no page errors |

## Credits (exact reconciliation)

The CMC account counter moved from 124 to 143 credits this month (+19). The production ledger recorded 19 reserved, 19 actual and 0 unknown, so the two match exactly. Both Worker ceilings held: today 19 of 300, month 19 of 9,000.

The key now reports the hackathon **Startup** tier: 450,000 credits/month, 600 requests/min. The Worker ceilings were not changed.

## Defects found in production and their status

1. **Production wrangler is 3.90.0.** `deploy.yml` deploys with `cloudflare/wrangler-action@v3`, whose wrangler 3.90.0 drops a top-level `[[ratelimits]]` table. Staging uses wrangler 4, so it was not affected. The routes failed closed (503): no CMC call was made and no credits were spent. **Fixed in #208**, and a test now forbids a top-level `[[ratelimits]]` in production.
2. **The first production `CMC_API_KEY` value was rejected** (`unauthorized`). The account key itself was valid. **Fixed** when the owner re-saved the secret.
3. **Open:** with an invalid key, `/api/cmc/status` still reports `health: "OK"`; the failure appears only under `cmc_account`. Follow-up recommended.

## Existing functions after the release (17:39 UTC)

- **`/api/ops/health`:** 27 LIVE, 4 DISABLED (by configuration), 0 DOWN, 1 DELAYED. The DELAYED function is `glm_daily`: the 17:00 UTC GLM run returned `invalid_output` while the 16:00 run succeeded. GLM has no CMC input and none of its files changed in this release.
- **Predictions:** BTC, ETH and LINK at 12 h and 24 h are FRESH for both the core and the challenger forecasts.
- **Same response shape as the 2026-11-23 baseline:** Sentiment V1, Sentiment V2 (status and forecast research), TimesFM, the chart data and prediction freshness.
- **`/api/glm/status`:** its shape changed because the owner's own GLM PRs (#209–#211) added compact-contract fields.
- **`/api/ops/health` and `/api/technical`:** their content changed; both return `ok: true`.

## Kill switch

Either set `CMC_ENABLED = "0"` in `wrangler.toml` and deploy, or delete the `CMC_API_KEY` secret (takes effect immediately). Table rollback: `.ai/rollback/0034_cmc_market_intelligence.down.sql`, only while CMC is disabled.
