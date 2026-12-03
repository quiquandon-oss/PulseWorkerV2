-- Rollback of 0036: drops the per-lane audit (set GLM_TOTAL_CAP = "0" first). Nothing else references this table.
DROP TABLE IF EXISTS glm_adjustment_lanes;
