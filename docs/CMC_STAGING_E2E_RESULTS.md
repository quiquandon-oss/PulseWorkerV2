# CMC integration: staging end-to-end results (2026-11-22)

Target: deployed `pulseworker-v2-staging` (live CoinMarketCap data) and the PR #73 frontend served locally with `?api=staging`.
Reproduce: `node scripts/cmc-staging-e2e.mjs`, `node tests/e2e/cmc-staging-live.cjs <local page>`, and the deploy variants listed in
`CMC_STAGING_DEPLOYMENT_REPORT.md`. Raw evidence: `docs/cmc-evidence/staging/`; screenshots: CryptoPulseV2 `docs/hackathon/staging/`.

Status legend: **PASS** verified on deployed staging · **PASS (local)** verified by the test suite only · **NOT TESTED** on deployed staging, with the reason.

## Acceptance criteria

**Summary: 34 criteria, each with one explicit status.**
- **28 PASS**: 26 verified on the deployed staging Worker or against production (#1–8, #10–19, #25–31, #34), plus 2 regression/CI results (#32, #33; #33 with the 3 pre-existing `stage2` failures).
- **3 PASS (local)**: #20, #21, #22, verified by the test suite only.
- **3 NOT TESTED on staging**: #9, #23, #24. #23 and #24 also pass in the local test suite; #9 was verified in local live runs with real production rows.

28 + 3 + 3 = 34. (An earlier chat summary said "4 local-only", which gave 35: #23 and #24 were counted twice. The table itself was not affected.)

| # | Criterion | Status | Evidence |
|---|---|---|---|
| 1 | `CMC_API_KEY` exists on staging, checked by name only | **PASS** | secret names: `CMC_API_KEY, EVENT_SEC_USER_AGENT, STAGE7_ADMIN_TOKEN`; value never read |
| 2 | Backend staging deployment verified | **PASS** | versions in the deployment report; final `b1856ebf…` (18:07:21) |
| 3 | Migration 0034 on staging | **PASS** | applied by the staging runner; 3 tables + 2 indexes read back |
| 4 | `/status` | **PASS** | 200, OK, enabled, limiters configured, ceilings, CMC account counter |
| 5 | `/market` (live data, 8 indicators with formulas, provenance, attribution) | **PASS** | cap $2.078T, BTC dominance 58.79 %, data 1 min old |
| 6 | `/history` 24H / 7D / 1M / 3M | **PASS** | 96 / 84 / 30 / 90 points |
| 7 | `/assets` (BTC, ETH, LINK; CMC vs venue spread) | **PASS** | 1.6 / 3.9 / −1.7 bps |
| 8 | `/context` as-of; future timestamp rejected | **PASS** | 200; 400 |
| 9 | Latest resolved 24 h k-NN cross-check | **NOT TESTED on staging** | staging D1 holds no k-NN prediction history ("no resolved 24 h forecast" reported correctly). Verified with real production rows in the local live runs (`docs/cmc-evidence/remediation-run-*`) |
| 10 | Cold request → CMC call, recorded in ledger and snapshots | **PASS** | 14 cache misses → ledger 14 = 14; 14 snapshots with hash + git SHA |
| 11 | Warm request → no CMC call | **PASS** | edge-cache hit; ledger and CMC counter unchanged across the second E2E run and 3 browser runs |
| 12 | Cache expiry → refresh | **PASS** | after the outage, the two expired datasets re-fetched (`live/miss`), others served cached |
| 13 | Stale data labelled STALE, never LIVE | **PASS** | outage at 16 min: `global_latest` and `listings_top100` STALE with the error, last values served; UI tiles STALE, "SOME DATA STALE" |
| 14 | CMC outage and recovery | **PASS** | non-CMC base URL: within TTL served from D1 with 0 calls; past TTL STALE; normal config: LIVE again |
| 15 | Disabled state | **PASS** | `CMC_ENABLED=0`: all five routes answer `switched off`; UI "DISABLED … unaffected"; other areas open |
| 16 | Missing API key | **PASS** | first deploy, before the secret existed: status `"no CMC_API_KEY secret configured"`, routes disabled |
| 17 | Credit accounting reconciles with CMC | **PASS** | ledger actual 18 = CMC counter delta 90 → 108 |
| 18 | Unknown request costs | **PASS** | 6 failed outage attempts kept as `unknown` estimates; CMC counter unchanged |
| 19 | Daily ceiling enforced (atomic reservation) | **PASS** | cap = reserved (24): refresh refused `budget_exhausted`, 0 attempts, CMC counter unchanged, data served STALE |
| 20 | Monthly ceiling | **PASS (local)** | same statement as the daily check (unit tests); not exhausted on staging (would need 9,000 credits) |
| 21 | Atomic reservation under concurrency | **PASS (local)** | 40 concurrent requests vs ceiling 10 → exactly 10 calls. Not reproduced on staging with credit-spending requests: every dataset was cached, and forcing cold concurrency would spend credits for no extra evidence |
| 22 | Retry accounting | **PASS (local)** | each attempt reserved and settled separately |
| 23 | Failed ledger writes → fail closed, DEGRADED | **NOT TESTED on staging** | requires breaking the staging D1 tables (destructive). **PASS (local)**: settlement failure → `ledger_error`, 10-min pause, DEGRADED |
| 24 | Invalid CMC credentials | **NOT TESTED on staging** | would require replacing the owner's secret. **PASS (local)**: 401/1001 → `unauthorized`, no retry |
| 25 | Rate limiting | **PASS** | sustained 90 sequential requests from one IP: first 429 at request 22, 42 × 429, `Retry-After: 60`. A parallel burst of 45 passed unthrottled, as Cloudflare documents (approximate, per location) |
| 26 | No credential leakage | **PASS** | every response body of both E2E runs scanned for key-shaped values: none |
| 27 | No direct CMC calls from the browser | **PASS** | 0 requests to coinmarketcap.com in 3 viewports |
| 28 | No production access from the staging frontend | **PASS** | 0 `/api/cmc` requests to the production Worker with `?api=staging` |
| 29 | Frontend desktop / tablet 768 / phone 360 on live staging | **PASS** | 28/28 live checks; no horizontal scroll; screenshots |
| 30 | Live / cached / historical / stale / unavailable / disabled states in the UI | **PASS** | LIVE, CACHED, HISTORICAL, REFERENCE, STALE and DISABLED on staging screenshots; UNAVAILABLE in the mocked smoke (45/45) |
| 31 | Existing dashboard pages unaffected | **PASS** | Portfolio, Sentiment V1, Sentiment V2 and Comparison open with no page error (live run); all existing smokes pass |
| 32 | Backend regression | **PASS** | 84 files / 1,881 tests; CI run 45050653363 success |
| 33 | Frontend regression | **PASS, with 3 pre-existing failures** | units 188/188; smokes stage7 32, projection 24, holdings 17, ops 74, market-pulse 53, comparison 167, backup 6, cmc 45 (all pass); **stage2 54 pass / 3 fail, identical on base `44eef68`** (stale expectations from earlier PRs); CI run 45050652771 success |
| 34 | Production unchanged | **PASS** | `CMC_PRODUCTION_SAFETY_AUDIT.md`; re-checked again at 18:07:36 UTC |

## Defect found and fixed during this run

An edge-cached response (≤ 60 s) keeps the freshness label it was built with, so near a TTL boundary data could read LIVE for up to a minute
past its TTL. Fix (CryptoPulseV2 `55a4ab7`): the page recomputes freshness from each dataset's `fetched_ts` and `ttl_ms`; tests added.

## Known limitations

- The cross-check of the latest resolved k-NN window cannot be shown on staging (no prediction history there).
- Cloudflare's rate limiter is approximate: short parallel bursts can pass. The hard cost guarantee is the atomic D1 credit ceiling.
- The staging ledger holds 6 `unknown` credits from the simulated outage. They stay in the 2026-11-22 row: the **daily** ceiling starts from zero on the next UTC day (new row), but the 6 stay in the **monthly** total until the month changes on 2026-12-01. They are not released by design (conservative accounting), and the ledger is not edited by hand.
- The CMC licence decision for the public routes (audit §3) is still open.
