# QUI-13 evidence bundle (section 7)

Offline intake, normalisation and validation of research evidence for the six QUI-13 scopes.
This package is **evidence plumbing only**.

## Boundaries

The package does not do any of these:

- It does not connect to D1, production, the network or any credential store.
- It does not change the Worker, model logic, scoring, thresholds, served values or the GLM lane.
- It does not compute zone/path inference. `scopes.zone_inference` always raises `ProtocolNotFrozen`.
- It makes no performance, promotion or 60% claim. Every summary carries `descriptive_only: true` and `claims: "none"`.
- It never removes a duplicate or a rejected row. Both are reported. `sources/` holds byte-identical input copies.
- It never fills, infers or coerces a missing or ambiguous value.

## Build

Run from `research/`:

```
python3 -m evidence_bundle.build --out OUT --build-ts 2026-12-07T12:00:00Z \
  --chronos-ledger ledger.json --data-exports ../data-exports --github-runs runs.json \
  [--timesfm-export tfm.csv] [--glm-export glm.csv] [--sentiment-export sv2.csv] \
  [--generator-commit "$(git rev-parse HEAD)"]
python3 -m evidence_bundle.build --out OUT --build-ts X --verify-only
```

The build is deterministic. The same inputs and arguments give byte-identical output. The build reads no clock value: `--build-ts` is recorded as given. The output directory must be empty.

### Output

| Path | Content |
|---|---|
| `sources/` | byte-identical copies of the inputs |
| `normalized/<scope>.jsonl` | rows accepted by `validate.py`, sorted by schema key |
| `report.json` | validation results per input (missing/extra columns, rejected rows with reasons, duplicates, transformations), scope summaries, blockers |
| `availability.json` | six-scope matrix: PRESENT / MISSING / OWNER-EXPORT-REQUIRED |
| `manifest.json` | sha256, byte size, row count, source_kind and provenance per file. It also holds `production_credentials_included: false` and `production_access_used: false`. |

The build stops in two cases:

- A file matches a secret pattern (`manifest.SECRET_PATTERNS`).
- Re-verification of the written bundle fails.

## Inputs and source_kind

| Input | source_kind | Notes |
|---|---|---|
| Chronos ledger `research-data/exp008-chronos:exp008_chronos/derived/ledger.json` | repository_research_output | The ledger has no origin field. `origin_ts_utc` stays null. `resolved_ts` maps to `resolved_ts_utc` (when the row was resolved). `resolution_price_ts` maps to `realized_price_ts_utc` (market time of the realized price row). Neither is inferred from the other. |
| `data-exports/btc_data.csv`, `btc_predictions.csv` | repository_research_output | The bundle records only file statistics: rows, `ts` coverage and hash. |
| export-learning-data run list (Actions API JSON) | github_actions_api_metadata | This is run **metadata**, not an artifact. The workflow uploads no artifact. |
| TimesFM `experiment_4_timesfm` | owner_supplied_export | The CSV uses D1 column names, listed in `adapters.TIMESFM_CONTRACT_COLUMNS`. Timestamps are epoch ms. `resolved_ts` maps to `resolved_ts_utc`; `realized_price_ts_utc` stays null. `production_chosen_variant` maps to `chosen_variant` (provenance only). `population` stays null. Export one row per (horizon, input_end_ts). Extra variants appear as `ambiguous` and are not matched. |
| GLM funnel | owner_supplied_export | CSV columns = `schemas.SCOPES["s4_glm_funnel"]` field names. Timestamps are ISO 8601 UTC with `Z`. |
| Sentiment V2 sources | owner_supplied_export | CSV columns = `schemas.SCOPES["s5_sentiment_v2_sources"]` field names. Only versions matching `v2`, `sv2` or `sentiment_v2` (then end or `.`/`_`/`-`) are kept. |

## Authorised one-time D1 export (`--d1-export-dir`)

`--d1-export-dir` reads the raw D1 API responses on branch `research-data/qui13-d1-export`. Olivier authorised this one-time, read-only export of 6 tables in session on 7 Dec 2026 (QUI-13 cdded840). The bundle itself never connects to D1. The option cannot be combined with the owner-export CSVs. Every copied file gets `source_kind = authorised_d1_readonly_export`.

| Table | Maps to | Rule |
|---|---|---|
| experiment_4_timesfm | s1 TimesFM rows | Same mapping as the owner-export contract. Several variants on one (horizon, input_end) are reported as `ambiguous` and are not matched. |
| glm_runs | s4 run rows | `run_status <- status`; `origin_ts_utc <- decision_cutoff_ts`. |
| glm_adjustments | s4 prediction rows | No funnel stage is filled: `stage_applied` stays null. `recorded_reason_applied` holds the exact `reason` value only: `applied` = yes; `no_signal` and `candidate_not_applied` = no; any other value stays null and is listed in `unmapped_reasons`. `recorded_applied_shift` holds `glm_adjustments.applied`, which is a probability shift. **`recorded_reason_applied = yes` is not proof that a non-zero shift reached the served prediction.** The report splits it into non-zero shift, zero shift and missing shift. The final served effect is not inferred. |
| glm_regime, glm_decision_outcomes | descriptive breakdowns only | Not mapped to funnel stages: they describe other lanes and units. |
| sv2_source_state | s5 lifetime rows | `sentiment_version = sv2` comes from the table name. `attempts = ok_count + fail_count`, because the table has no attempt counter. There are no window counters, so window evidence is MISSING. |

Run rows and prediction rows have no recorded link (`run_id` is null on prediction rows). Their denominators stay separate.

## Rules per scope

- **s3:** every `data-exports/*.csv` file is covered. For each file the bundle records: row count, `ts` coverage, sha256, malformed `ts` values, duplicate `id` values, ragged rows and `ts` decreases in file order.
- **s1:** Matching is exact on (horizon_hours, input_end_ts_utc). Unmatched, pending and ambiguous rows are kept and reported.
- **s1/s6 prospective gate:** a row enters the prospective matched scorecard only if the row itself shows all of these:
  - `population` = `prospective`. `chosen_variant` is never used as a cohort.
  - `origin_ts_utc` is present.
  - `issued_ts_utc <= origin_ts_utc` and `input_end_ts_utc <= origin_ts_utc`.

  Other rows stay in a separate `descriptive_unverified` match, with their reasons in `s1_prospective_eligibility`. Neither source supplies `origin_ts` today, so the prospective denominator is 0. The build reports this as a blocker.
- **s6:**
  - A pair is scored only when both sides are resolved with the same realized direction. A conflict is reported and is not scored.
  - The interval is Wilson 95%. The model comparison is exact McNemar.
  - Without TimesFM, s6 holds only `matched_status: descriptive` rows: Chronos against persistence on Chronos rows. That is not a matched comparison.
- **s2:** The as-of guard admits a row only if `issued_ts <= origin_ts` and `input_end_ts <= origin_ts`. Inference is blocked.
- **s4:**
  - Run-level and prediction-level denominators are kept separate.
  - A missing stage is `not_recorded` and is never inferred from a later stage.
  - A `yes` after an earlier `no` is reported as an inconsistency.
- **s5:**
  - Only V2 rows are kept.
  - Lifetime and window counters are kept in separate sections and are never added together.
  - `attempts != successes + failures` is reported.

## Limitations

- **Timestamps.** An epoch value outside 2000–2100 in ms is rejected as `ambiguous`, because it is probably seconds. An ISO value without a zone, or with `-00:00`, is rejected as `ambiguous`.
- **Learning-export freshness.** The bundle reports run start times and the end of CSV coverage. It does not judge freshness against a clock.
- **Secret scan.** The scan is pattern-based. A negative result is not proof that a file holds no secret.
