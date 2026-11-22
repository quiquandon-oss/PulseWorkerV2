-- 0034 (2026-11-22): CoinMarketCap Global Market Intelligence (hackathon integration; docs/CMC_INTEGRATION_ARCHITECTURE.md).
-- Purely additive: two new tables and one index. No existing table, column or row is modified; V1 tables are never touched.
-- Owner: PulseWorkerV2 cmc/ module only. Nothing else reads or writes these tables; no prediction, selection, calibration or
-- GLM path reads them.
--
-- cmc_snapshots: one row per successful upstream CMC response, as NORMALISED (derived) JSON, never the raw response. It is the
--   cache that survives isolate restarts (a request inside an endpoint's TTL is served from here, with no CMC call) and the
--   as-of provenance record for research ("what did CMC say at or before time t", GET /api/cmc/context). Timestamps are UTC ms.
--   Expected growth with all TTLs saturated: <= ~250 rows/day, ~3-20 KB each. Retention: 30 days, enforced by the Worker
--   (bounded DELETE of this table's own rows older than 30 days, at most once per isolate per hour).
-- cmc_usage_daily: credits and calls per UTC day and endpoint, the source of the hard credit ceilings (fail closed if unreadable).
--   <= 10 rows/day; kept (tiny) for the cost report.
-- The Worker tolerates both tables being absent: the integration then reports storage unavailable and makes no CMC request
-- (the budget cannot be checked, so it fails closed).
-- Rollback: .ai/rollback/0034_cmc_market_intelligence.down.sql (drops both tables; nothing else references them).
CREATE TABLE IF NOT EXISTS cmc_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  dataset TEXT NOT NULL,                 -- dataset key, e.g. global_latest, listings_top100, global_history:24H
  endpoint TEXT NOT NULL,                -- CMC endpoint path
  fetched_ts INTEGER NOT NULL,           -- when the Worker received the response
  observed_ts INTEGER,                   -- CMC's own last_updated / snapshot time for the data (null if CMC gave none)
  cmc_timestamp TEXT,                    -- status.timestamp of the response
  credits INTEGER NOT NULL DEFAULT 0,    -- status.credit_count
  status TEXT NOT NULL,                  -- ok (only successful responses are stored)
  issues_json TEXT NOT NULL DEFAULT '[]',-- normalisation issues (missing / non-numeric fields)
  payload_json TEXT NOT NULL,            -- normalised value (cmc-norm-1)
  payload_hash TEXT NOT NULL,            -- SHA-256 of payload_json
  norm_version TEXT NOT NULL,
  client_version TEXT NOT NULL,
  git_sha TEXT,
  correlation_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_cmc_snapshots_dataset_fetched ON cmc_snapshots (dataset, fetched_ts);
CREATE TABLE IF NOT EXISTS cmc_usage_daily (
  day TEXT NOT NULL,                     -- UTC YYYY-MM-DD
  endpoint TEXT NOT NULL,
  calls INTEGER NOT NULL DEFAULT 0,
  credits INTEGER NOT NULL DEFAULT 0,
  errors INTEGER NOT NULL DEFAULT 0,
  rate_limited INTEGER NOT NULL DEFAULT 0,
  updated_ts INTEGER NOT NULL,
  PRIMARY KEY (day, endpoint)
);
