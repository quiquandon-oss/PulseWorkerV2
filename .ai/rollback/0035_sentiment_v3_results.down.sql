-- Rollback of 0035: drops the Sentiment V3 results (set SV3_ENABLED = "0" first). Nothing else references this table.
DROP INDEX IF EXISTS idx_sv3_asset_version_ts;
DROP TABLE IF EXISTS sentiment_v3_results;
