# CMC integration: evidence pack

All files were produced by `scripts/cmc-live-smoke.mjs`: the real `worker.js` entry point, an in-memory D1 with migration 0034, and
real CoinMarketCap requests (Basic-plan key, injected by the session's HTTPS proxy; the key never reaches the files, and the script
fails if it does). Prediction rows are the latest public, read-only rows of the production Worker (`/chart-data`, `/eth-chart-data`,
`/link-chart-data`, `/research/timesfm-recent`), copied into the local database only.

| Run | Code | Files | Credits (Worker ledger) | CMC account counter |
|---|---|---|---|---|
| Endpoint discovery (13 + 5 probes, curl) | — | `docs/CMC_INTEGRATION_AUDIT.md` §2 | — | 0 → 16 |
| First live run | PR #202 first commit `d6f2331` | `live-run-2026-11-22-*` | 17 | 16 → 33 |
| Demo video recording (`scripts/cmc-demo-server.mjs`, several range switches) | `d6f2331` | CryptoPulseV2 `docs/hackathon/cryptopulse-cmc-demo.mp4` | (in-memory, not kept) | 33 → 53 |
| Remediation run (atomic reservation) | `05f1c7c` | `remediation-run-2026-11-22-*` | reserved 17 = actual 17, unknown 0, 14 attempts | 53 → 70 |
| Demo video re-recorded ("Available (3M)" label) | `05f1c7c` | CryptoPulseV2 `docs/hackathon/cryptopulse-cmc-demo.mp4` | (in-memory, not kept) | 70 → 90 |

Total spent in the month: **90 of 15,000 credits**, zero currency spent. A warm repeat of every route cost 0 credits in both runs.

CMC-derived values in these files are excerpts for audit, not for redistribution (CoinMarketCap API licence; see the audit doc §3).
