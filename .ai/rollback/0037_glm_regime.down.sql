-- Rollback of 0037: drops the regime lane audit and learning data (set GLM_REGIME_LANE_CAP = "0" first). Nothing else references it.
DROP INDEX IF EXISTS idx_glm_regime_origin;
DROP TABLE IF EXISTS glm_regime;
