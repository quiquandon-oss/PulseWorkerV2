-- 0037 (2026-12-04): QUI-16 regime lane audit and learning data (glm/regime.js, glm-regime-1). OWNER DECISION 2026-12-04
-- (Linear QUI-16, comment 61925cfe): regime adjustment to production; storage choice delegated to Claude (recorded §12
-- delegation for this one additive migration). Purely additive: one new table and one index. No existing table, column or
-- row is modified. One row per BTC 24 h tick while GLM_REGIME_LANE_CAP > 0, same key as glm_adjustments (INSERT OR IGNORE).
-- origin = 1 marks the first tick at or after 07:00 UTC each day: those rows, once resolved, are the learning samples.
-- Written and read only by glm/runner.js (glmRegimeWrite, glmRegimeInputs). Growth: <= ~24 rows/day, ~2 KB each.
-- Rollback: GLM_REGIME_LANE_CAP = "0"; then .ai/rollback/0037_glm_regime.down.sql.
CREATE TABLE IF NOT EXISTS glm_regime (
  coin TEXT NOT NULL,
  horizon_hours INTEGER NOT NULL,
  prediction_ts INTEGER NOT NULL,
  regime_version TEXT NOT NULL,
  origin INTEGER NOT NULL,
  state TEXT,
  cell TEXT,
  p0 REAL,
  b REAL,
  term REAL,
  train_n INTEGER,
  detail_json TEXT NOT NULL,
  created_ts INTEGER NOT NULL,
  PRIMARY KEY (coin, horizon_hours, prediction_ts)
);
CREATE INDEX IF NOT EXISTS idx_glm_regime_origin ON glm_regime (coin, horizon_hours, origin, prediction_ts);
