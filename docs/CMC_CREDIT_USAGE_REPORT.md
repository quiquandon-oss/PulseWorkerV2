# CMC integration: credit usage report (2026-11-22)

Plan: CoinMarketCap **Basic** (free): 15,000 credits/month, 50 requests/minute, reset 2026-12-01 (`/v1/key/info`, 0 credits).
Currency spent: **0**. All figures below are CMC's own account counter (`current_month.credits_used`) unless marked "ledger".

| Step | Counter before → after | Credits | Source of the spend |
|---|---|---|---|
| Endpoint discovery (curl probes) | 0 → 16 | 16 | audit §2 |
| First local live run (real worker.js, local D1) | 16 → 33 | 17 | `docs/cmc-evidence/live-run-*` |
| Demo video recording (local demo server) | 33 → 53 | 20 | CryptoPulseV2 `docs/hackathon/` |
| Remediation live run (atomic reservation) | 53 → 70 | 17 | `remediation-run-*` (ledger 17 = 17) |
| Demo video re-recording | 70 → 90 | 20 | |
| **Staging** cold E2E (deployed Worker) | 90 → 104 | 14 | staging ledger: reserved 14 = actual 14 |
| **Staging** warm E2E run, browser checks, disabled test | 104 → 104 | 0 | caches (edge, isolate, D1) |
| **Staging** outage test (CMC base URL replaced) | 104 → 104 | 0 | CMC never contacted; ledger kept 6 unknown estimates |
| **Staging** recovery (stale datasets re-fetched) | 104 → 108 | 4 | |
| **Staging** daily-ceiling test | 108 → 108 | 0 | refused `budget_exhausted` before any request (ledger unchanged) |

**Month total: 108 of 15,000 credits (0.72 %).**

## Staging ledger reconciliation (deployed Worker, staging D1)

| | reserved | actual | unknown | attempts |
|---|---|---|---|---|
| After the cold E2E (17:34) | 14 | 14 | 0 | 14 |
| Final (17:52) | 24 | 18 | 6 | 24 |

- `actual` 18 = CMC counter delta 90 → 108. **Exact match.**
- `unknown` 6 = failed attempts during the simulated outage (the Worker received a non-CMC answer with no credit count). The estimates
  stay reserved (conservative) although CMC charged nothing. **Correction (closeout, 18:13 UTC):** an earlier version said they "free up
  at the daily reset". That is wrong: each UTC day has its own row, so the **daily** ceiling starts from zero on 2026-11-23, but the 6
  remain in `cmc_credit_budget.reserved` for 2026-11-22 and therefore in the **monthly** sum until 2026-12-01. Effect: 6 of the 9,000
  monthly ceiling, held conservatively. By design nothing releases them, and the ledger is not edited by hand.
- Closeout check (2026-11-22 18:13:48 UTC, before midnight): ledger still reserved 24 / actual 18 / unknown 6 / attempts 24; CMC counter
  108 (today 108). No change since 17:52: no CMC spend after the tests.
- Invariant `reserved = actual + unknown` holds: no reservation was left open.

## Ceilings and expected steady-state cost

- Hard ceilings: 300/day and 9,000/month, enforced by the atomic D1 reservation before every attempt (retries included).
- Cold full page (all five routes): about 14–17 credits. Warm reload: 0.
- With every TTL saturated by continuous traffic, the theoretical maximum is about 310 credits/day; the 300/day ceiling clips it. Expected
  real use (a few views a day) is about 20–100 credits/day, well inside Basic's 15,000/month after 9 December.
