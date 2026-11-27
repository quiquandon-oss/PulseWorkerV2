-- 0035 (2026-11-27): Sentiment V3 (CMC-augmented) results (owner decision OD-26; docs/SENTIMENT_V3_CMC.md).
-- Purely additive: one new table and one index. No existing table, column or row is modified; V1 and V2 tables are never touched.
-- Written only by sentiment-v3/cycle.js runSentimentV3Cycle (GLM_SCHEDULE_CRON invocation); read only by /api/sentiment-v3/*.
-- One row per (asset, calc_version, decision_ts). decision_ts is the decision_ts of the sv2-1.1.0 result V3 starts from, so V1, V2,
-- V3 and BTC share timestamps exactly. A retried run cannot duplicate a row (INSERT OR IGNORE).
-- Distinct outputs stay in distinct columns: the V3 baseline sentiment_score (0-100) is never mixed with confidence, coverage,
-- the research-stage enhanced_score (forecast family + V3 GLM) or the CMC provenance (cmc_json: snapshot hashes and ages).
-- Growth: <= 16 rows/day, ~10-30 KB each. Rollback: SV3_ENABLED = "0"; then .ai/rollback/0035_sentiment_v3_results.down.sql.
CREATE TABLE IF NOT EXISTS sentiment_v3_results (
  result_id INTEGER PRIMARY KEY AUTOINCREMENT,
  asset TEXT NOT NULL,
  decision_ts INTEGER NOT NULL,
  calc_version TEXT NOT NULL,
  base_calc_version TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('OK', 'DEGRADED', 'FAILED')),
  degraded_reason TEXT,
  sentiment_score REAL CHECK (sentiment_score IS NULL OR (sentiment_score >= 0 AND sentiment_score <= 100)),
  sentiment_class TEXT,
  confidence REAL CHECK (confidence IS NULL OR (confidence >= 0 AND confidence <= 1)),
  evidence_coverage REAL CHECK (evidence_coverage IS NULL OR (evidence_coverage >= 0 AND evidence_coverage <= 1)),
  v2_sentiment_score REAL,
  enhanced_score REAL CHECK (enhanced_score IS NULL OR (enhanced_score >= 0 AND enhanced_score <= 100)),
  market_regime TEXT,
  regime_json TEXT NOT NULL DEFAULT '{}',
  event_intensity REAL CHECK (event_intensity IS NULL OR (event_intensity >= 0 AND event_intensity <= 1)),
  event_json TEXT NOT NULL DEFAULT '{}',
  predictive_json TEXT NOT NULL DEFAULT '{}',
  family_json TEXT NOT NULL DEFAULT '{}',
  cmc_json TEXT NOT NULL DEFAULT '{}',
  forecast_json TEXT NOT NULL DEFAULT '{}',
  supporting_ids_json TEXT NOT NULL DEFAULT '[]',
  contradicting_ids_json TEXT NOT NULL DEFAULT '[]',
  missing_json TEXT NOT NULL DEFAULT '{}',
  ai_model TEXT,
  ai_status TEXT NOT NULL,
  ai_json TEXT NOT NULL DEFAULT '{}',
  usage_json TEXT NOT NULL DEFAULT '{}',
  created_ts INTEGER NOT NULL,
  UNIQUE (asset, calc_version, decision_ts)
);
CREATE INDEX IF NOT EXISTS idx_sv3_asset_version_ts ON sentiment_v3_results (asset, calc_version, decision_ts);
