-- 0033 (2026-11-22): GLM decision learning — resolved outcomes of GLM decisions (docs/TECHNICAL_INDICATORS_AND_GLM_LEARNING.md §5).
-- Purely additive: one new table and one index. No existing table, column or row is modified; V1 tables are never touched.
-- Decision-time records stay authoritative and are never rewritten: glm_runs (package, output, and since glm-input-4 the
-- technical snapshot in usage_json.decision_context) and glm_signals. This table only LINKS each answered BTC 24 h decision
-- to the authoritative outcome (the first production BTC 24 h prediction it could influence, `predictions.realized_up`)
-- once that outcome has resolved, plus a retrospective evaluation and the decision-time technical labels used for retrieval.
--
-- The Worker tolerates the table being absent (learning reported as unavailable, GLM continues without it).
-- Expected growth: <= 10 rows/day (one per answered GLM decision), ~0.6 KB each.
-- Rollback: .ai/rollback/0033_glm_decision_outcomes.down.sql (drops the table; nothing else references it).
CREATE TABLE IF NOT EXISTS glm_decision_outcomes (
  signal_id TEXT PRIMARY KEY,              -- glm_signals.signal_id (decision)
  run_id TEXT NOT NULL,                    -- glm_runs.run_id
  asset TEXT NOT NULL,
  horizon_hours INTEGER NOT NULL,
  decision_cutoff_ts INTEGER NOT NULL,     -- information cutoff of the decision
  proposed_direction TEXT,                 -- GLM's own answer (UP/DOWN/NEUTRAL)
  proposed_strength TEXT,
  direction TEXT NOT NULL,                 -- qualified signal direction (UP/DOWN/NO_SIGNAL)
  eligibility TEXT NOT NULL,               -- NO_SIGNAL / CANDIDATE / ELIGIBLE
  outcome_status TEXT NOT NULL,            -- resolved | unresolvable (no resolved prediction inside the validity window)
  outcome_prediction_id INTEGER,           -- predictions.id (authoritative outcome record)
  outcome_prediction_ts INTEGER,
  realized_up INTEGER,                     -- 1 / 0 from predictions.realized_up; NULL when unresolvable
  resolved_ts INTEGER NOT NULL,            -- predictions.resolved_ts (or the evaluation time for unresolvable)
  evaluation TEXT NOT NULL,                -- correct | incorrect | neutral | unresolvable
  technical_alignment TEXT NOT NULL,       -- decision-time technical trend vs outcome: supported | contradicted | neutral | unavailable
  trend TEXT, momentum TEXT, volatility TEXT, agreement TEXT,   -- decision-time deterministic labels (primary timeframe)
  technical_timeframe TEXT,
  technical_snapshot_id TEXT,
  baseline_p_up REAL, applied REAL, final_p_up REAL,            -- glm_adjustments row of the outcome tick, if any
  final_correct INTEGER,
  features_json TEXT NOT NULL DEFAULT '{}',
  eval_version TEXT NOT NULL,
  evaluated_ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_glm_outcomes_asset_h_resolved ON glm_decision_outcomes (asset, horizon_hours, resolved_ts);
