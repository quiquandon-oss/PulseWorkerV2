-- 0036 (2026-12-03): per-lane audit for the QUI-16 direct lanes (Foufi, macrogeo, positioning). Owner approval of a per-lane
-- audit store on 2026-12-03 (Linear QUI-16); a side table instead of ALTER TABLE glm_adjustments ADD COLUMN, because the
-- production migration runner accepts only retry-safe CREATE statements (scripts/staging-migrations.mjs ADDITIVE).
-- Purely additive: one new table. No existing table, column or row is modified; glm_adjustments keeps baseline, applied
-- and final for every tick. One row per BTC 24 h tick while lanes are enabled, same key as glm_adjustments
-- (INSERT OR IGNORE, so a retried tick cannot duplicate). Written only by glm/runner.js glmTickAdjust.
-- Growth: <= ~24 rows/day, ~2-3 KB each. Rollback: GLM_TOTAL_CAP = "0"; then .ai/rollback/0036_glm_adjustment_lanes.down.sql.
CREATE TABLE IF NOT EXISTS glm_adjustment_lanes (
  coin TEXT NOT NULL,
  horizon_hours INTEGER NOT NULL,
  prediction_ts INTEGER NOT NULL,
  lanes_version TEXT NOT NULL,
  lanes_json TEXT NOT NULL,
  created_ts INTEGER NOT NULL,
  PRIMARY KEY (coin, horizon_hours, prediction_ts)
);
