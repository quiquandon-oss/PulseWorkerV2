"""Six-scope availability matrix: PRESENT / MISSING / OWNER-EXPORT-REQUIRED.

PRESENT: the evidence is in the bundle inputs.
MISSING: the evidence does not exist anywhere Claude can read without production access (no owner export would fix it
         unless the producer starts recording it).
OWNER-EXPORT-REQUIRED: the evidence exists only in production D1; Olivier must export it (§12: Claude has no
         production access, read-only included).
"""
PRESENT, MISSING, OWNER = "PRESENT", "MISSING", "OWNER-EXPORT-REQUIRED"


def matrix(inputs):
    """inputs: dict of booleans: chronos, timesfm, data_exports, github_runs, glm, sentiment."""
    tfm = PRESENT if inputs.get("timesfm") else OWNER
    m = {
        "s1_forecast_matched": [
            ("Chronos forecasts + outcomes (ledger)", PRESENT if inputs.get("chronos") else MISSING),
            ("TimesFM forecasts + outcomes (experiment_4_timesfm)", tfm),
            ("explicit origin_ts in either source", MISSING),
        ],
        "s2_zone_path": [
            ("Chronos quantiles q10/q90", PRESENT if inputs.get("chronos") else MISSING),
            ("TimesFM quantiles", MISSING),
            ("BTC price path (data-exports/btc_data.csv)", PRESENT if inputs.get("data_exports") else MISSING),
            ("frozen, reviewed zone/path protocol (origin, touch rule, vol lookback)", MISSING),
        ],
        "s3_learning_export": [
            ("export-learning-data run metadata (Actions API)", PRESENT if inputs.get("github_runs") else MISSING),
            ("data-exports CSVs on main (hash, rows, coverage)", PRESENT if inputs.get("data_exports") else MISSING),
            ("Actions artifacts for the export", MISSING),
        ],
        "s4_glm_funnel": [
            ("glm_runs / glm_adjustments / glm_regime / glm_decision_outcomes", PRESENT if inputs.get("glm") else OWNER),
        ],
        "s5_sentiment_v2_sources": [
            ("sv2_source_state lifetime counters", PRESENT if inputs.get("sentiment") else OWNER),
            ("sv2 window counters (not recorded by sv2_source_state)", MISSING),
        ],
        "s6_scorecard": [
            ("Chronos side (from ledger)", PRESENT if inputs.get("chronos") else MISSING),
            ("TimesFM side on identical origins", tfm),
        ],
    }
    return {scope: [{"item": i, "status": s} for i, s in items] for scope, items in m.items()}
