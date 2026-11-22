# CMC integration: release readiness (2026-11-22, updated 19:54 UTC)

Release sequence: `docs/CMC_PRODUCTION_RELEASE_PLAN.md`. Production baseline moved at 19:19:55 UTC by the owner's own release of PR #204 (deployment `7217a293…`, commit `ec0a62e`); it still has no CMC routes.

Phases 1–5 of the licensing green-light mandate are complete. **Phase 6 (production) is stopped before the merge**: one required safety
condition cannot be confirmed from this session, and two steps need the owner (see the last section). Nothing was merged or deployed to
production; production is identical to the recorded baseline (`docs/cmc-evidence/staging/pre-release-baseline.txt`).

## Phase 5: staging validation (deployed `pulseworker-v2-staging`, final version `681168aa-aac2-4d37-8732-9b81c802aa88`)

| Check | Status | Evidence |
|---|---|---|
| All five CMC routes | **PASS** | staging E2E run 4: 41/41 |
| Attribution "Data provided by CoinMarketCap.com", linked, on all CMC views | **PASS** | live check: 7 visible linked attributions on desktop, tablet and phone; header attribution readable without scrolling (y = 262 / 298 / 215 px) |
| Non-endorsement statement; no CMC logo | **PASS** | visible statement; no logo, no metadata/logo request (backend test + staging body scan) |
| Raw response protection | **PASS** | no raw CMC envelope, listing fields, logos or CMC image URLs in any staging route body (runs 3 and 4) |
| Key secrecy | **PASS** | no key-shaped value in any staging body; key is a staging Worker secret only; production has none |
| Hostname allowlist | **PASS** | look-alike `https://pro-api.coinmarketcap.com.evil.example` on deployed staging → integration disabled before any request |
| Account plan and endpoint access | **PASS (Basic)** | `/v1/key/info`: 15,000/month, 50/min; every endpoint used answers |
| Credit usage and ceilings | **PASS** | ledger reserved = actual + unknown; daily ceiling refusal verified earlier (`CMC_STAGING_E2E_RESULTS.md` #19); 119 credits used this month |
| Cold / warm cache | **PASS** | cold misses recorded; warm reloads 0 credits |
| Stale data and outage fallback | **PASS** (earlier run, unchanged code paths) | `CMC_STAGING_E2E_RESULTS.md` #13–#14. The outage was simulated with a non-CMC base URL, which the new allowlist now refuses by design; the fallback logic itself is unchanged |
| Edge cache vs freshness | **PASS** (defect found and fixed) | a cached copy outlived its data's TTL by up to 60 s; edge TTL is now capped by the earliest dataset TTL (`272edc7`); live check 28/28 after the fix |
| Disabled state; missing key | **PASS** | `CMC_STAGING_E2E_RESULTS.md` #15–#16; non-allowlisted base URL → disabled |
| Desktop / tablet 768 / phone 360 | **PASS** | live check 28/28; mocked smoke 49/49 |
| Prediction, model-selection, k-NN, TimesFM, Chronos, GLM, Sentiment V2 unchanged | **PASS** | no file under `glm/`, `sentiment-v2/`, `technical/`, `comparison/`, `events/`, `observability/`, `learning/` changed; `worker.js` = 1 import + 1 route dispatch |
| Invalid CMC key | **PASS (deployed)** | temporary fault-test Worker with a fake key (deleted after); `unauthorized`, no retry, reservations released, data STALE. Finding: `/status` health stays OK (auth failure only under `cmc_account`) |
| Failed credit-ledger write; DEGRADED; recovery | **PASS (deployed staging)** | `cmc_usage_daily` renamed for 34 s: settlement rolled back, reservation kept, isolate pause, DEGRADED; restored with rows intact; recovery settled normally (`docs/cmc-evidence/staging/fault-tests/`) |
| Backend regression | **PASS** | 84 files / 1,889 tests |
| Frontend regression | **PASS, 3 pre-existing failures** | units 189/189; smokes all pass except stage2 54/3 (identical on base `44eef68`) |

## Hackathon Round 2 checklist (requirements from coinmarketcap.com/api/resources/api-hackathon-2026-11/)

| Requirement | Status |
|---|---|
| Deadline | **Wed 9 Dec 2026, 23:59 UTC** (verified on the hackathon page) |
| Public GitHub repository | **Owner: confirm both repos are public** (not verifiable from here) |
| Working demo / deployed link / screen recording | Recording: CryptoPulseV2 `docs/hackathon/cryptopulse-cmc-demo.mp4`; staging screenshots in `docs/hackathon/staging/`. Deployed link: after the production release or via `?api=staging` |
| CMC endpoints named explicitly | CryptoPulseV2 `docs/hackathon/CMC_HACKATHON_SUBMISSION.md` §3 (update: `/v2/cryptocurrency/info` no longer used) |
| Real API call: code and response | same doc §4 |
| What CMC made possible / limitations | same doc §2, §5 |
| One track | AI Agents & Automation |
| X post with DoraHacks link, demo and #BuildwithCMC; URL in the form | **Owner** (draft in the submission doc) |
| Startup-tier entitlement | **Not applied to the key**: register on DoraHacks with the **CoinMarketCap account email** |
| No credentials or sensitive evidence in the public repo | Verified: no key-shaped values in either branch history; evidence files contain only deployment/version IDs, secret **names** and aggregate counts |

## Phase 6 gate: why the merge is stopped

| Gate | Status |
|---|---|
| Staging passes | **PASS** |
| Production baseline and identity | **PASS**: deployment `dfc7a14d-93f2-405e-9535-98eff60a819c`, version `b92f722a-7439-405e-bb44-40bcfb64b7aa`, no `CMC_API_KEY`, D1 72 tables / 80 indexes / 6 triggers / 1 view / 0 cmc, all `/api/cmc/*` 404 |
| No unresolved licensing or entitlement blocker | **PASS**: Basic plan, commercial use, one product, personal non-commercial users; the Startup upgrade is not required |
| **Deployment credentials appropriately scoped** | **NOT VERIFIED → STOP.** The production deploy (`deploy.yml`) and migration (`apply-production-migration.yml`) workflows use the repository's own `CLOUDFLARE_API_TOKEN` in the `production` environment; its scope is not readable from here. The only Cloudflare token this session holds is **account-wide** and must not be used for production (mandate). |
| Production CMC secret | **Owner**: this session never holds the key value |
| Manual approval gates | Present and intact (`production` environment, required reviewer); not bypassed |

## Release plan once the owner clears the gate (each step reversible, CMC off until step 5)

1. Owner: confirm the GitHub `production` environment's `CLOUDFLARE_API_TOKEN` is scoped (Workers Scripts Edit + D1 Edit on this account
   only, ideally a dedicated token), and revoke or roll the account-wide staging token.
2. Merge PulseWorkerV2 #202 → `deploy.yml` runs tests and waits for the `production` approval → owner approves → production Worker deployed
   with `CMC_ENABLED = "0"`. Verify: existing routes unchanged; `/api/cmc/status` returns `DISABLED`, with no D1 read.
3. Dispatch **Apply production D1 migration** with `0034_cmc_market_intelligence.sql` (allow-listed; approval required). Verify the 5 objects
   and that preserved row counts did not drop.
4. Owner: add `CMC_API_KEY` as a Secret on `pulseworker-v2` (dashboard → Variables and Secrets).
5. One-line PR: `CMC_ENABLED = "1"` in `wrangler.toml` (+ the snapshot test) → merge → approve the deploy → production smoke
   (`node scripts/cmc-staging-e2e.mjs --base https://pulseworker-v2.quiquandon.workers.dev`).
6. Merge CryptoPulseV2 #73 (GitHub Pages) → live check with the production API.

Rollback at any step: `CMC_ENABLED = "0"` (one line) or delete the secret; tables: `.ai/rollback/0034_cmc_market_intelligence.down.sql`.
