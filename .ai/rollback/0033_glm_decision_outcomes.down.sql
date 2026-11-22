-- Rollback of 0033: drops the GLM decision-outcome table. Decision records (glm_runs, glm_signals) are untouched.
DROP INDEX IF EXISTS idx_glm_outcomes_asset_h_resolved;
DROP TABLE IF EXISTS glm_decision_outcomes;
