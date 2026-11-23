-- Rollback of 0034: removes the CMC integration's own tables. Nothing else references them. Disable the integration first
-- (CMC_ENABLED = "0" or remove the CMC_API_KEY secret), otherwise the Worker reports storage unavailable (it never recreates them).
DROP INDEX IF EXISTS idx_cmc_snapshots_dataset_fetched;
DROP TABLE IF EXISTS cmc_snapshots;
DROP TABLE IF EXISTS cmc_usage_daily;
DROP INDEX IF EXISTS idx_cmc_credit_budget_month;
DROP TABLE IF EXISTS cmc_credit_budget;
