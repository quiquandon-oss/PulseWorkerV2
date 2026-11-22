# Staging fault tests (2026-11-22, 19:41–19:54 UTC)

| Test | Setup | Result | Ledger / CMC counter |
|---|---|---|---|
| Invalid CMC key | Temporary Worker `pulseworker-v2-cmc-faulttest` (same code, staging D1 only, no cron, its own rate-limit namespaces 7391/7392, fake key as a plain var `invalid-key-for-cmc-fault-test`; the staging secret was not touched). **Deleted at 19:43** | **PASS**: CMC `unauthorized` ("This API Key is invalid."), no retry, data served STALE with the error, fake key in no response. Finding: `/status` health stays OK; the failure shows only under `cmc_account` | reservations released (reported cost 0): reserved 35 → 35, attempts 35 → 37; CMC 119 → 119 |
| Failed credit-ledger write | Staging D1 `cmc_usage_daily` renamed for 34 s, then renamed back (8 rows / 37 calls before and after) | **PASS**: CMC call succeeded and data was served; settlement transaction failed and rolled back; reservation kept at its estimate; isolate paused 10 min; `/status` DEGRADED with `last_ledger_error` | reserved 35 → 37 (actual and attempts unchanged); CMC 119 → 121 (= the 2 reserved) |
| Recovery | after the pause | **PASS**: 3 expired datasets re-fetched and settled; status OK | reserved/actual/attempts +3; CMC 121 → 124 |

The 2 credits of the ledger-failure test remain reserved without settlement (conservative by design): reserved 40 = actual 32 + unknown 6 + 2.
Files: `invalid-key-*.json`, `ledgerfail-*.json`, `recovery-*.json`.
