# PulseWorkerV2 operations and resource controls

**Status:** operational contract updated 2026-11-21 from the independent audit and owner mandate OD-18.
This document describes the current constraints and the implementation targets. Where a figure is not yet measured,
it is explicitly marked unverified.

## 1. Execution priority

The non-tick hourly chain must preserve this order:

1. Event detection / source discovery work already scheduled in the chain.
2. V1 archive synchronisation (read V1; do not modify V1).
3. Sentiment V2 baseline decision.
4. Evidence collector.
5. Optional GLM forecast research trigger, last.

**Invariant:** optional GLM and research work must never defer, block, consume the reserved resources for, or
silently reduce baseline V2 or collector work. Remove the previous `glmTriggerRan` deferral. If GLM cannot safely
fit the remaining D1 budget, it does not run and does not write a marker that would prevent a later offer.

A GLM CPU overrun may terminate the optional final step, but must not undo already committed baseline/collector
writes. Runs left in `started` for more than one hour are treated as failed and become eligible for recovery under
the trigger rules.

## 2. D1 per-invocation budget

Cloudflare D1 has a hard per-invocation query ceiling of 50 in the reviewed configuration. This is distinct from
daily D1 row-read/write allowances. The shared invocation counter must be used by every step; do not create
independent counters that can each spend the full allowance.

| Step | Operational rule |
|---|---|
| Event detection | Preserve its existing bounded query plan and accounting |
| V1 archive sync | Preserve bounded batch path and its fallback cap |
| Sentiment V2 | Reserve its known worst-case query requirement before starting; do not start if the reserve cannot be met |
| Collector | Runs after V2; starts only feeds that fit the remaining shared budget |
| GLM | Runs last; requires conservative headroom for scan, gate, package reads and marker writes (audit estimate ≈12 queries) |

Record per-step query counts in existing run records, preferably in already-batched writes. Do not add an unbounded
diagnostic query path. The exact live headroom varies by invocation and must be read from the recorded counters.

## 3. V2 freshness alert

Add an operations alert when there is no V2 decision for **three consecutive non-tick hourly opportunities**.
The alert must distinguish:
- no scheduled invocation;
- invocation failed;
- invocation ran but V2 was deferred;
- V2 ran but wrote no eligible decision;
- V2 decision exists and is current.

The alert is diagnostic only; it must not automatically change configuration or replay historical inputs.
Regression-test the rule, including a replay of the six-hour gap described in the 2026-11-21 audit.

## 4. GLM trigger completeness and ledger semantics

- Scan forecasts issued within the last 36 hours with no trigger/coverage marker, bounded to at most four candidates
  per provider, oldest first.
- Preserve each forecast's provider, asset, horizon, forecast ref, issue time and original cutoff.
- At most one model inference per Worker invocation.
- Every forecast gets an auditable ledger outcome. A byte-identical package may share an inference: the later
  forecast is recorded as `duplicate_package` / `covered`, linked to the covering run. Do not count this as a
  second independent model inference.
- If the invocation cannot fit a forecast, leave it unmarked for the next hourly scan; do not create a false
  completion/coverage record.
- A `skipped_budget` forecast may be offered once after the next 00:00 UTC budget reset if still within the 36-hour
  freshness window. Do not auto-retry timeout, invalid-output or uncertain-consumption outcomes.
- A `started` run older than one hour is stale and may be marked failed/re-eligible.
- Keep package temporal filtering strict: no item later than the forecast's original cutoff.

## 5. GLM and provider budgets

| Control | Value / status |
|---|---|
| Internal GLM daily budget | 5,000 Neurons/day (`GLM_DAILY_NEURONS`, OD-23; the SV3 400-Neuron sub-cap is inside it). Was 300 before 22 Nov 2026. |
| Hard internal clamp | 5,000 Neurons (`GLM_DAILY_NEURONS_MAX`). Was 1,000 before 22 Nov 2026. |
| GLM opportunities per day | 14 possible, not guaranteed calls: the 07:00 daily run + 13 scheduled hours (02, 05, 08, 10, 11, 13, 14, 16, 17, 19, 20, 22, 23 UTC; `GLM_RUN_HOURS_DEFAULT`). Owner rule (2 Dec 2026, "10 per day or more but no bypass the limit"): the schedule offers **at least 10 opportunities** a day, and no call may pass the budget. It is not a minimum number of completed analyses: the eligibility, idempotency (`package_hash`), D1 and Neuron gates fail closed and can suppress calls. Worst-case reservation 14 × 286.51 + 400 = 4,411 of 5,000. |
| Model timeout | 180 s (`GLM_LIMITS.aiTimeoutMs`) |
| Contract | compact: `glm-input-7` / `glm-prompt-12` / `glm-signal-7` (`GLM_CONTRACT = "compact"`; the compact-hours list applies only in `ramp` mode) |
| Account plan | **Workers Free** (owner-confirmed 2 Dec 2026). The API field `usage_model: standard` does not show the plan. Platform limits: D1 5 M rows read and 100 k written per day (queries fail until 00:00 UTC once passed), 50 queries per invocation, 10 ms CPU, Workers AI 10,000 Neurons/day account-wide. |
| Cloudflare Workers AI account free allocation | Documented as 10,000 Neurons/day, account-wide; actual account-wide usage is **unmeasured** |
| Reservation | Conservative upper-bound reservation; successful calls reconcile to actual usage; timeout retains reservation (fail-closed) |
| Paid fallback / budget increase | Forbidden |

Do not confuse the internal 300-Neuron budget with the Cloudflare account's free allocation. Do not increase either
limit under this mandate. GLM model availability, 3036 handling and reservation logic remain fail-closed.

## 6. Kill switches and rollback

Preserve the existing switches and their exact deployed names. The current GLM contract documents:
- `GLM_INFERENCE_ENABLED` — stop model inference;
- `GLM_TICK_HOOK_ENABLED` — stop the prediction-tick hook;
- `GLM_SIGNAL_ENABLED` — stop the scheduled signal step;
- `GLM_INFLUENCE_CAP = "0"` — return to shadow/no applied influence.

Before any production change, verify the active names and values in the repository and deployed Worker. Do not invent
new secret names or change a switch outside a reviewed PR. For an incident, prefer the narrowest applicable switch;
rollback the Worker through the approved production deployment path if needed.

## 7. Telemetry and evidence

The following remain unverified until read-only Cloudflare Account Analytics access or dashboard exports are
provided:
- account-wide Workers AI Neuron consumption, including V1;
- Worker CPU p50/p99 and CPU-limit overruns per cron;
- D1 analytics by invocation/step;
- Workers Logs / Observability ingestion and account plan.

Until measured, retain the existing 300-Neuron internal budget, hard clamp and fail-closed reservation. No plan,
subscription, billing or quota change is permitted. Per-step D1 query accounting and V2 staleness alerts are
implementation requirements and do not depend on account-level telemetry access.

## 8. Release and verification

- Backend: required CI suites green; PR review; staging where applicable; merge; existing `production` environment
  approval; verify deployed Worker commit and public read-only route/runtime evidence.
- Frontend: test job must pass before Pages deploy; manual dispatch must be restricted to `main`; run mandatory
  Playwright smokes `stage2-smoke`, `stage7-portfolio-smoke` and `projection-smoke`.
- Keep all public APIs bounded, cached where specified and read-only unless the existing contract explicitly says
  otherwise.
- Record commit SHA, workflow run, test counts, deployment result and post-deploy observations in the handoff.
- Never equate a green workflow check with a verified deployment.

## 9. Hard constraints

V1 immutable; no additional spend; no new paid provider or fallback; TimesFM 2.5 and Chronos-2 remain in their
existing GitHub Actions workflows; no automatic promotion/retraining/trading; PEV-1P and GLM-PE-1 protocols remain
frozen; portfolio remains local; no destructive data changes. Any deviation requires a new owner decision.


## 10. Implementation notes (PR "audit review", 2026-11-21)

How the contract above is implemented. The contract wins where they differ.

### Schedules (Workers Free: 5 account cron slots; V1 uses 3)

| Cron | Hours (UTC) | Chain (in order) |
|---|---|---|
| `0 * * * *` | divisible by 3 | production prediction tick (BTC, ETH, LINK × 12 / 24 h), GLM tick hook, report cache |
| `0 * * * *` | every other hour | event detection → V1 archive sync → **Sentiment V2 cycle** → **evidence collector** → **GLM forecast trigger (last)** |
| `0 7 * * *` | 07:00 | daily GLM run (cutoff 07:00) + records pending forecast triggers as covered by it; Gemini daily (if enabled); recalibration |

TimesFM 2.5 (`exp004-timesfm.yml`, 07:30) and Chronos-2 (`exp008-chronos.yml`) run in GitHub Actions. The Worker reads
TimesFM from D1 and the Chronos ledger from the `research-data` branch, at most once per isolate every 10 min.

## The binding limit: 50 D1 queries per invocation

One counter covers the whole non-tick chain (`sv2CountingDb`; a `db.batch` counts as one query).

| Step | Typical queries | Rule |
|---|---|---|
| Event detection | 19–21 | own limit of 44 |
| V1 archive sync | 2 reads (+1 batch when copying) | always reads |
| V2 cycle | needs 17 fixed (worst case) + 1 per reading (AI annotation off; 5 when on) | defers itself (logged as `DEFERRED (D1 budget)`) when the remainder is short |
| Collector | what is left | stops when the remainder is short |
| GLM trigger | 1 scan + 1 gate + about 12 for one analysis + 1 marker batch | runs on what is left; if one analysis does not fit, it defers **without** a marker and the forecast is offered again next hour |

3 queries are held in reserve. Each log line carries `d1_queries_after` per step.

**Incident 2026-11-21:** from 10:00 to 16:00 the V2 cycle deferred every hour (the trigger then ran before V2), and no
alert fired. Fixed by #188 (cheaper trigger, accurate per-reading reservation) and by the audit-review change (GLM moved
after V2 and the collector). `ops/alert_run.py` now reports more than 4 h without a V2 decision.

## GLM budget (fail-closed)

- **Internal share:** `GLM_DAILY_NEURONS = 300`, clamped to 1,000 in code. It changes only with written owner approval.
- **Account allocation:** Workers AI free allocation is 10,000 Neurons/day, account-wide, reset 00:00 UTC (pricing page,
  checked 2026-11-19). Use by V1 and anything else on the account is **not measured**.
- **Reservation:** one call reserves its worst case (about 206–214 Neurons). A successful call reconciles to its actual use
  (staging probe: 30.4). A timeout keeps the full reservation, so later triggers that day record `BUDGET_EXHAUSTED`.
- **Forecast triggers:** one opportunity per TimesFM / Chronos forecast within 36 h; one analysis per invocation.
  Forecasts in the same package are recorded as covered. A budget skip is offered once more after 00:00 UTC if still fresh.
- **History:** every run and trigger record is listed at `GET /api/glm/runs?limit=50`.

## Kill switches (wrangler.toml + deploy through the approval gate)

| Switch | Effect |
|---|---|
| `GLM_INFLUENCE_CAP = "0"` | GLM back to shadow: no production influence |
| `GLM_INFERENCE_ENABLED = "0"` | no model call (daily or triggered) |
| `GLM_TICK_HOOK_ENABLED = "0"` | no tick read or write |
| `SENTIMENT_V2_AI_MODEL = ""` / `SV2_GLM_DAILY_NEURONS = "0"` | per-cycle V2 annotation off (current production) |
| `KNN_V2_SHADOW_ENABLED = "0"` | corrected k-NN shadow core off (current production; see the shadow PR) |

## Runtime couplings to V1 (V1 itself is immutable)

1. **Shared D1:** V2 shares the D1 database `sentiment-history` with V1.
2. **V1 readings:** V1 writes `server_composite_readings` and `history`, and V2 reads them.
3. **Frontend origin:** the frontend runs on the shared GitHub Pages origin `quiquandon-oss.github.io`.

## Not yet measured (owner telemetry needed)

Account-wide Workers AI Neurons, Worker CPU per cron (`exceededCpu`), D1 analytics, and the Workers Logs volume against the
plan and the announced 1 Dec 2026 pricing change. Source: a read-only Account Analytics token, or dashboard exports.
Until then all budgets stay as they are.

## Known limitations

- **k-NN look-ahead:** the cores still join V1 context two-sided, include the predicted row in scaling, and read
  open-stamped backfill rows (`knn-core-v1`).
  - Live predictions use no future data and their recorded accuracy is honest.
  - Replayed backtests are not valid evidence.
  - The corrected core runs only as a switched-off shadow until CPU is measured.
  - **Implemented (2026-11-21):** `knn-core-v2-asof` / `knn-core-v2-selfcontained`, pipeline `fp-asof-v2`
    (PR #110 redone on current main):
    - `pipeline: 'asof'` option on `runPrediction`, `runEthPrediction` and `runLinkPrediction`. The default `'v1'` is
      unchanged, and `'asof'` forces `persist: false`.
    - Fixes: one-sided context join (`asOfRow`, at most `TOL_MS` old), imputation means and z-score statistics fitted
      without the predicted row, and the read-time backfill restamp `bf-restamp-v1`. Stored rows are not rewritten.
    - **Switch:** `KNN_V2_SHADOW_ENABLED`, shipped `"0"`. When it is `"1"`, each persisted production prediction is
      followed by a shadow run (`runKnnV2Shadow`, try/catch, never throws). The run writes one `INSERT OR IGNORE` into
      `knn_v2_shadow` (migration 0032, owner-applied).
    - **Cost when enabled:** 3 extra unbounded reads plus 1 insert per coin and horizon in the tick, and roughly double
      the k-NN CPU. That is why it stays off until `exceededCpu` per cron is measured.
    - **Evidence route:** read-only `GET /api/knn-v2-shadow?limit<=200`, cached 5 min. It shows served vs shadow p_up
      with outcomes resolved through `served_prediction_id`, and per-coin hits and disagreements.
    - **Not included:** the backfill writer fix (stamp at candle close). Backfill is a one-off operator action, and the
      read-time restamp covers the stored rows.
    - Promotion stays a separate owner decision after prospective evidence.
- **Comparison:** V1 is market-wide: the same reading stands for BTC, ETH and LINK.

### Chain record and V2 freshness alert (implements §2-§3)

- **Storage:** each hourly non-tick invocation stores `{steps: {detection, sync, v2, collector, glm}, q_total}` on its
  existing `event_runs` row (`summary_json.chain`).
  - One bounded `UPDATE`, using the reserved queries. No new table.
  - Each step carries its cumulative D1 query count `q`.
  - V2 also records `deferred`, `written` and `reason`.
- **Route:** read-only `GET /api/sentiment-v2/chain?limit<=48`, cached 5 min.
- **Alert:** `ops/alert_run.py` classifies the last three non-tick slots as `no_invocation`, `invocation_failed`,
  `v2_deferred`, `v2_no_decision` or `current`. It raises a finding when none is current, and falls back to the newest
  decision's age while the route is not deployed.
- **Tests:** they include a replay of the 2026-11-21 gap.

## 11. Orchestration validation (owner review 2026-11-21, evening)

The new hourly order is not considered validated until the evidence in §11.6 has been collected on 2026-11-22.

### 11.1 Collector skip reason (implemented)
- **Recorded fields:** `chain.steps.collector` now records `reason`, `auto_stop` (`d1_daily_budget`, `usage_stale`,
  `usage_unreadable`, `usage_recording_off`, or none for a query-headroom skip), `d1_today` (the rows read/written the
  guard compared) and `stops` (the thresholds).
- **Coverage:** every skip path of `sv2CollectGuarded` and `sv2CollectEvidence` returns a reason (tested).
- **19:00 skip on 2026-11-21: very likely, not proven.**
  - Evidence: the step used one D1 query, which is exactly the usage read of the guard, and returned `ok: true`.
    That leaves only the daily-budget stop, since the stale and unreadable stops return `ok: false`. The query-headroom
    skips were impossible with 11 queries left.
  - The day's recorded usage reached 3.69M rows read against the 2.5M stop (50 % of the free 5M).
  - Daily totals cannot show the exact figure at 19:00. Routes last used before 19:00 already account for about 1.9M,
    plus about 0.5M from the hourly cron by then.
  - From the next deploy on, the reason is recorded, not inferred.
- **Where the reads come from:**
  - On 2026-11-21, 3.1M of the 3.7M rows read came from HTTP routes, not the crons:
    - `/chart-data`: 0.92M, 217 calls;
    - `/api/comparison/v1-v2` plus `/summary`: 1.22M, 427 calls;
    - the calibration routes: about 0.6M.
  - The navigation browser smoke (`stage2-smoke`, mandatory in CI by §8) loads these live routes on every run. It ran
    many times on 2026-11-21, in CI and locally. Each page visit also reads them.
  - Owner decision needed: run `stage2-smoke` against fixtures in CI, keeping a live run manual, or accept that a busy
    test day can stop the collector.

### 11.2 GLM budget retry (implemented, stricter than decision 4 as first built)
- **One retry only.** A forecast skipped for budget gets a single further chance, and only when all of these hold:
  - it is offered by the **07:00 daily run** (`glmRecordCoveredByDaily`, `allowRetry`). It is never offered by the
    hourly trigger.
  - the budget skip happened on an earlier UTC day, and is the forecast's only record.
  - it is still the **newest forecast of its provider**. A newer TimesFM or Chronos forecast supersedes it.
  - it is at most **24 h old** at the cutoff (`GLM_RETRY_MAX_AGE_MS`).
- **No extra model call.** The daily run's package already contains every forecast issued before 07:00, so the retry
  is recorded as `covered by daily run <id>`. The hourly chain therefore cannot spend the day's budget at 01:00 and
  starve the 07:00 run.
- **Replay of 2026-11-21:**
  - The three budget skips were Chronos 11-20 15:01, Chronos 11-21 15:01 and TimesFM 162.
  - In the hourly chain after midnight: none is offered.
  - At 07:00 on 11-22: Chronos 11-21 and TimesFM 162 are covered.
  - Chronos 11-20 is never retried: it is superseded and 40 h old.
- **Idempotency.**
  - The retry writes a second record, so the "only record" condition fails afterwards and there is no third chance.
  - Model calls are keyed by `package_hash` (UNIQUE).
  - Influence: `glm_adjustments` has PRIMARY KEY (coin, horizon, prediction_ts) with INSERT OR IGNORE, so a
    prediction is adjusted at most once, by the latest signal at or before it.
  - The 0.03 cap and the qualification thresholds are unchanged.
- **07:00 overlap.**
  - The hourly cron and the daily cron fire in the same minute. In the 07:00 hour the hourly trigger now returns
    `daily_window` without reading, writing or calling the model.
  - Before this change the Neuron reservation already prevented an overrun (one atomic conditional INSERT). But the
    hourly trigger could win the race and leave the daily run without budget.

### 11.3 GLM 120 s timeout: verification (no change needed beyond §11.2)

> **Superseded value (2 Dec 2026):** the timeout is now 180 s (`GLM_LIMITS.aiTimeoutMs = 180000`, `glm/contract.js`). The reasoning below still holds: 180 s is far inside the 15 min cron wall time.

Sources: Cloudflare docs, Workers limits, "Duration" and "Wall time limits by invocation type"; Workers AI limits;
Workers AI bindings (checked 2026-11-21).

| Constraint | Finding | Consequence |
|---|---|---|
| Wall time | Cron Triggers: 15 min per invocation; the runtime waits for the `scheduled()` promise. | 120 s fits, in both the 07:00 and the hourly invocation. |
| CPU time | Waiting for the model is I/O, not CPU. | The Free 10 ms CPU limit is not consumed while waiting; parsing the answer is. |
| Caller timeout | Our own `Promise.race` at `GLM_LIMITS.aiTimeoutMs` (120 s). The binding call is not aborted: it may finish later. | The Neurons reserved before the call (about 206–214) stay counted, so a late completion cannot exceed the ledger. |
| Retries | `env.AI.run` does not retry by itself (retries exist only through AI Gateway, which is not used). The code makes exactly one call per run. | At most one call's Neurons per analysis. |
| Rate limit | Text generation: 300 requests/min per account. | Not reachable (at most two calls per day). |
| Concurrency | Two cron invocations at 07:00, and HTTP owner routes. | Budget: atomic reservation. Daily run's priority: §11.2. |
| Fallback | timeout, 3036, 429 and errors all record a status and produce no signal, so the adjustment stays 0. | V2 and predictions are unaffected. |

The 300-Neuron internal budget is unchanged. The account's 10,000 free Neurons per day are not readable from the
Worker, which is why the internal budget is enforced.

### 11.4 GitHub Pages: production only from `main`
- **Workflow guard (in place):** `deploy.yml` deploys only when `github.ref == 'refs/heads/main'`.
- **Not sufficient alone.** A run started from another branch uses that branch's copy of the workflow, which could
  drop the guard.
- **Owner action, required:** Settings → Environments → `github-pages` → Deployment branches and tags → "Selected
  branches and tags" → add `main` (remove any other rule).
- **Verification after the setting:** a probe workflow on a feature branch requests the `github-pages` environment
  without publishing anything. GitHub must reject it with "not allowed to deploy to github-pages due to environment
  protection rules". The probe is then deleted.
- **Concurrency fix (frontend PR):** the deploy concurrency group is now per ref. A run from another branch no longer
  cancels a `main` deploy in progress.

### 11.5 Account Analytics token (owner-provided, read-only)
- **Permission:** Account → **Account Analytics** → **Read**, scoped to this account only. Nothing else (no Workers
  Scripts, D1 or Pages permissions). It must be provided as an encrypted secret, never committed.
- **Query:** GraphQL `https://api.cloudflare.com/client/v4/graphql`, dataset `workersInvocationsAdaptive`, filter
  `scriptName: "pulseworker-v2"`.
- **Fields:**
  - `sum { requests errors }` and `quantiles { cpuTimeP50 cpuTimeP99 }`;
  - status dimensions, to count `exceededCpu`;
  - D1 per database: `d1AnalyticsAdaptiveGroups`.
- **Scope:** this measures CPU per cron (needed before `KNN_V2_SHADOW_ENABLED` can be considered). The shadow stays off.

### 11.6 Evidence for 2026-11-22 (`ops/verify_orchestration.py`)
- **How it runs:** read-only GETs to `/api/sentiment-v2/chain`, `/api/glm/runs`, `/api/sentiment-v2/status`,
  `/api/sentiment-v2/comparison` and `/d1-usage`. Output is one JSON document.

| Item | Evidence used |
|---|---|
| Collector recovery | ran / skip reason per hourly run, plus the collector's fetch log (subrequests, sources, items) |
| GLM inference | each run's origin, status, cutoff, items / exclusions, covered forecasts |
| Neuron consumption | reserved and actual Neurons and tokens per call, the day's total against 300 |
| Source completeness | `n_items` / `n_excluded` per run and the collector's per-source status |
| V2 persistence | `written` per hourly run and the newest V2 decision served |
| D1 queries | cumulative queries after each step and the total against 50 per invocation |
| D1 rows | the day's recorded rows read / written against the collector stop |

## 12. Ops health route for the Settings control panel (OD-20)
- **Route:** `GET /api/ops/health` (`observability/ops-health.js`). Read-only. Edge-cached 5 min.
- **Reads:** 18 isolated reads, each one the latest row by rowid or a window of at most 60 rows. Plus the cached
  `/prediction-freshness` result and the memoised Chronos ledger. Never writes.
- **Output:**
  - every Worker-side function with LIVE / DELAYED / DOWN / DISABLED / UNKNOWN from evidence (rules in `opsClassify`);
  - D1 usage: rows against the collector stop, queries per hourly run against 50;
  - GLM ledger: actual, reserved-not-reconciled and committed against the budget;
  - Worker analytics.
- **Worker requests and CPU:** shown only when the owner sets the Worker secrets `CF_ANALYTICS_TOKEN` (Account
  Analytics: Read) and `CF_ACCOUNT_ID`. Until then they show NOT AVAILABLE. The token never reaches the browser.
- **GitHub workflow status and usage:** read by the browser from the public GitHub API (no token). Billable minutes and
  the plan allowance are not readable that way and are shown as NOT AVAILABLE.

## 13. GLM output: invalid finding types are dropped, not fatal (owner decision 2026-11-22)

On 2026-11-22 the 07:00 daily run was answered (8,040 input / 1,398 output tokens, 95.1 Neurons, 35 s) and
rejected as `invalid_output` for one error: `$.findings[2].type: invalid value "market_data"`. The day's only
affordable call produced no signal.

Rule `glm-out-0.2` (`glm/signal.js` `validateGlmOutput`):

- A finding whose `type` is outside the allowed list is **dropped**, never relabelled. Its index and type are
  returned as `dropped`, recorded in `glm_runs.reason` ("dropped N finding(s) with invalid type: …") and in
  `usage_json.dropped_findings`.
- Every other rule stays strict, including on the remaining findings: unknown keys, enums, refs, lengths,
  more than 12 findings, horizons and ungrounded numbers still reject the whole answer.
- Findings are explanation only: `qualifySignal` never reads them, so a drop cannot create, strengthen or
  change a signal. Qualification thresholds, the 0.03 influence cap, the 300-Neuron budget and the ledger
  accounting are unchanged.

## 14. D1 read reduction after the free-tier alert (owner decision 2026-11-22)

Cloudflare reported 97 % of the 5M rows-read daily limit on 2026-11-21. This Worker recorded at least 4.06M, mostly
from HTTP reads: `/chart-data` 1.04M (247 calls), `/api/comparison/v1-v2` 0.89M (311), its `/summary` 0.47M (161),
`/api/sentiment-v2/comparison` 0.24M (169), calibration pages about 0.49M. The hourly cron read 0.58M.

1. **Shared edge cache for the read-route cache** (`serveWithRouteCache`). The in-isolate cache missed on most requests
   because requests land on many isolates (two consecutive `/calibration` requests: `miss`, `miss`). A second layer in the
   Cache API (`caches.default`, free, shared by the isolates of a location) now stores each 200 response under the same
   key (URL + epoch). A tick still invalidates everything; writes outside a tick are visible within the hour, as before.
   Responses carry `X-Route-Cache: hit | edge | miss`; the 1 h storage TTL is not sent to browsers. Switch off with
   `ROUTE_EDGE_CACHE = "0"` (`ROUTE_CACHE = "0"` bypasses both layers).
2. **Comparison caches 5 → 15 min** (`/api/comparison/v1-v2[/summary]`, `/api/sentiment-v2/comparison`). The
   comparison page requests 3 summaries and 6 record lists per view; the data changes at most hourly.
3. **Indexes reviewed, none added.** The heavy routes read about what they return: `/chart-data` returns the full price
   series and prediction log (≈ 4.2k rows per call for a 340 KB answer); calibration pages return every resolved
   prediction of a horizon; the comparison query already uses its indexes (1,671 rows for LIMIT 501, measured
   2026-11-20). Call volume was the cause, so caching is the remedy, not a schema change.
4. **CI** (CryptoPulseV2): the stage2 browser smoke serves Worker APIs from a recorded fixture and no longer reads
   production.

## 15. GLM: 5,000-Neuron budget; schedule history (OD-23 of 2026-11-22 said "up to 10 analyses a day"; superseded, see the note)

> **Current schedule (2 Dec 2026):** 14 possible opportunities (07:00 + 13 hours, see §5), after the OD-25 follow-up (13, 16, 20) and OD-28 (08). The 9-hour list below is the OD-23 original. Budget and clamp are unchanged at 5,000.
>
> **Current reservation figures:** the OD-23 numbers below ("reserves about 205, uses about 95, so 10 fit") are historical estimates. The current worst-case reservation is 286.51 Neurons per call (24 KiB prompt + 4 KiB system + 256 B, 3,500 completion tokens), so 14 × 286.51 + the 400 SV3 sub-cap = 4,411 of 5,000. Actual use is measured per call; the compact contract uses about 45–70.

- **Budget:** `GLM_DAILY_NEURONS = "5000"`, code clamp `GLM_DAILY_NEURONS_MAX = 5000` (50 % of the account's free
  10,000 Neurons/day, was 300 / 1,000). One analysis reserves about 205 and uses about 95, so 10 analyses fit with room.
  The account allowance is shared with V1 (`sentiment-ff75` calls a small Workers AI model for catalyst checks, whale,
  liquidation and trader analysis) and staging (≤ 200). If the allowance is ever exhausted, Workers AI answers 3036,
  GLM records `quota_exhausted` and stops for the day; V2 decisions, predictions, TimesFM and Chronos are unaffected
  (GLM only adds a bounded input).
- **Schedule:** the 07:00 daily run plus 9 scheduled hours (02, 05, 10, 11, 14, 17, 19, 22, 23 UTC; never a prediction
  tick hour). The second cron trigger became `0 2,5,7,10,11,14,17,19,22,23 * * *` (still 2 triggers: the account
  allows 5 and V1 uses 3). At 07:00 it runs the daily jobs unchanged; at the other hours only `glmScheduledRun`, in
  its own invocation with a full D1 query budget (the hourly chain has ~5 of its 50 queries left, too few for one
  analysis, so it steps aside with `scheduled_window`).
- **Each scheduled run** is the daily run at an hourly cutoff: budget gate, one analysis, pending forecasts recorded as
  covered. An unchanged package is never sent twice (`duplicate_package`, no Neurons). An unanswered run never replaces
  the signal in force. `GET /api/glm/runs` shows `origin: scheduled`.
- **Unchanged:** qualification thresholds, the 0.03 influence cap and no-flip. Persistence still compares with the
  previous day's signal (cutoff 18–30 h earlier), so more runs a day do not make a direction eligible faster.
- **Frozen protocol GLM-PE-1:** it counts `ELIGIBLE` signals; with more runs a day their validity windows overlap.
  The protocol is not changed; its analysis must group overlapping signals (owner to decide when the analysis is due).
- **Switches:** `GLM_RUN_HOURS_UTC = ""` stops the scheduled hours (07:00 stays); `GLM_INFERENCE_ENABLED = "0"` stops all
  model calls.

## 16. Market Pulse bottom score route (2026-11-22)

`GET /api/market-pulse/bottom` returns V1's own Market Bottom score as V1 logged it (`history.bottom_score`, V1's
`calcBottomScore(false)`: Fear & Greed, BTC RSI 14d, drawdown from the cycle ATH, bear duration, capitulation catalyst,
30-day trend; 0–100). Read-only, one bounded read (5 newest rows by rowid), edge-cached 5 min. `stale` after 36 h; a
missing score is `available: false`, never 0 or 50. Stages are V1's labels (≥ 70 Extreme Capitulation, ≥ 50 High
Bottom Probability, ≥ 30 Early Bottom Setup, else No Bottom Signal Detected). A high score is not a confirmed low.

## 17. GLM compact contract and per-forecast triggers (owner decision OD-25, 2026-11-27)

**Why.** Of the 42 model answers in the 50 latest ledger rows, 35 (83 %) were `invalid_output`. Causes seen in production: the
model echoing `learning_assessment.sample` wrongly (it confused the overall sample with the matching-condition sample),
long canonical refs truncated or invented, numbers not found in DATA, and answers cut off at the completion cap. The fix is
not another model or a longer prompt: the Worker generates every fact it already knows, and GLM returns only judgements.

**What was added (nothing was removed).** The legacy contract (`glm-input-5` / `glm-prompt-8` / `glm-signal-4`, validator,
fence stripping, trimming, "covered" markers) is untouched and selectable. New code is in `glm/compact.js` plus small hooks in
`glm/runner.js` and an optional `triggerRef` in `glm/package.js` (it changes a hash only for a per-forecast trigger run).

| Flag | Values | Meaning |
|---|---|---|
| `GLM_CONTRACT` | `legacy` (default) / `compact` / `ramp` | contract used per run; `ramp` = compact only at the cutoff hours in `GLM_COMPACT_HOURS_UTC` |
| `GLM_COMPACT_HOURS_UTC` | e.g. `5,10,14,19,22` | cutoff hours that use the compact contract under `ramp` |
| `GLM_TRIGGER_MODE` | `covered` (default) / `per_forecast` | how TimesFM / Chronos forecast triggers are accounted |

**Compact contract (`glm-input-6` / `glm-prompt-9` / `glm-signal-5`).**
- The prompt-visible refs are aliases `R01…`, assigned in package order. The alias list is part of the package hash. The model
  sees and returns aliases only; the Worker resolves them through the exact map of that run (no fuzzy matching, unknown or
  duplicate aliases are invalid) and stores canonical refs. If a canonical ref would stay visible in the DATA block, the compact
  build is refused and that run uses the legacy contract.
- The model returns: `status`, `horizons` (one 24 h horizon), `technical_relation` + `technical_note`, `learning_effect` +
  `learning_note`, up to 3 `gemini_vs_original`, `uncertainty`, up to 4 `limitations`. No findings, no learning ref or sample,
  no technical labels, no forecast directions, no figures.
- The Worker generates and attaches: technical ref, trend, momentum, volatility, indicator agreement and ATR risk (from the
  deterministic snapshot), the learning ref and the authoritative matching-condition sample, TimesFM / Chronos directions and
  agreement (from the forecast records), deterministic limitations for degraded or missing input groups, `findings: []`. The
  normalised output has the same shape as `glm-signal-4`, so qualification, the 0.03 cap, no-flip, persistence, the APIs and the
  frontend are unchanged.
- Strict validation, no repair: raw JSON only (a code fence is rejected, not stripped), exact keys and enums, length and array
  limits, no duplicate aliases, truncation (output tokens reached the cap) is invalid even if the text parses, no figures in
  sentences (model and timeframe names such as V2, TimesFM 2.5, 24h are allowed), `more_confidence` only with a `usable` sample,
  the decision-history item can never be cited as support, and Gemini comparisons must follow the real derivation chain (a
  metadata-only original can only be `unverifiable` / `no_original`).
- No retry, no second model, no extra inference. An invalid answer stays accounted in the Neuron ledger and gives `NO_SIGNAL`.

**Per-forecast triggers (`GLM_TRIGGER_MODE = per_forecast`).** Each TimesFM and Chronos forecast ref is its own opportunity and
gets its own analysis. The trigger ref is part of that run's package hash, so two forecasts never collapse into one package; the
same forecast with the same package is idempotent. One inference per invocation (D1 and CPU bounds): the existing scheduled
invocation runs the oldest pending forecast, otherwise the plain scheduled analysis; the others stay unmarked until the next
scheduled hour (no new cron). The 07:00 run and scheduled runs never mark a forecast as covered. At budget exhaustion each pending
forecast gets its own `skipped_budget` record. `covered` mode is unchanged and still available.

**Read-only telemetry.** `GET /api/glm/quality?limit=` (one bounded read of the run ledger, no migration): per contract, model
calls, valid / no-conclusion / invalid answers, invalid answers by cause (schema, alias or ref, numeric figure, truncation,
provenance, logical mismatch, JSON shape), tokens, Neurons, first-attempt validity, and per-trigger states for TimesFM and
Chronos. `GET /api/glm/status` shows `contract` (mode, hours, versions, trigger mode).

**Rollout and rollback.** Deploy 1 sets `GLM_CONTRACT = ramp` with `5,10,14,19,22` and `GLM_TRIGGER_MODE = covered`: the compact
contract runs on 5 of the 10 daily analyses and the legacy contract on the others, so both are measured on the same day at no
extra inference. Deploy 2 (after the ramp is read) sets `compact` on every hour and `per_forecast`. Rollback is a one-line value
change (`GLM_CONTRACT = "legacy"`, `GLM_TRIGGER_MODE = "covered"`) through the normal deploy. Unchanged: the model, the 5,000-Neuron
budget and its atomic reservation, the cron, the output cap (3,500; a lower cap waits for the longest validated compact answer),
qualification thresholds, the 0.03 influence cap, no-flip, persistence, V1 and V2. Response validity is not evidence that GLM
improves prediction accuracy.

### 17.1 Amendment, 2026-11-27 (owner request: a result today)

After the first compact run was accepted (1 of 1, against 15.6 % first-attempt validity for the legacy contract over 45 live
calls), the owner asked for more runs so the compact contract can be judged the same day. The ramp is replaced by
`GLM_CONTRACT = "compact"` on every run, and three analysis hours (13, 16, 20 UTC; none is a prediction-tick hour) are added to
the second cron trigger: `0 2,5,7,10,11,13,14,16,17,19,20,22,23 * * *` (still 2 triggers). That is 12 scheduled analyses plus
the 07:00 run per day, an amendment of the "up to 10 a day" of OD-23. At about 45 to 70 Neurons per compact run the daily use stays
far below the 5,000 budget. Persistence still compares with the previous day's signal, so more runs a day do not make a
direction eligible faster. Rollback: `GLM_CONTRACT = "legacy"` and the previous cron string. `GLM_COMPACT_HOURS_UTC` is only read
under `ramp`.

### 17.2 Amendment, 2026-11-27 (schema 6: the Worker writes the Gemini comparison)

First compact results (4 calls: 2 `no_conclusion`, 2 `invalid_output`): every validation error of both invalid runs (13:00 and
14:00 UTC) was in `gemini_vs_original`: the model claimed a relation against a metadata-only original (not allowed) and wrote a
figure in a reason. The rest of those answers (UP, moderate, four supporting refs, technical relation, learning effect) was
complete. Both runs were also near-identical (same evidence, temperature 0), i.e. one failure mode seen twice.

Change (`glm-prompt-10` / `glm-signal-6`, input unchanged): the model no longer returns `gemini_vs_original` (an extra key is
rejected). The Worker builds it from the package: for every Gemini interpretation the model cited, then the newest others up to
three, the relation is `no_original` without an original, otherwise `unverifiable` (an original holding metadata only cannot
verify it, and the model does not assess checkable originals yet), the assessment is `discounted`, and the reason is a fixed
sentence. This is what the schema-5 validator demanded of the model and what qualification already assumed (an AI-only chain never
corroborates; discounted Gemini support is dropped), so signals are qualified exactly as before. When a checkable original exists,
a model judgement can be added under a new schema version.

Diagnostics: a rejected sentence is stored as a snippet of at most 80 characters in its validation error. `GET /api/glm/quality`
adds `distinct_invalid_patterns` and `top_invalid_patterns` (digits and quoted text ignored), because adjacent hourly runs
often see the same evidence. The no-figures rule is unchanged: no other field has failed it yet.

### 17.3 Amendment, 2026-11-28 (schema 7: the Worker writes both notes; impact funnel)

Schema 6 results (2026-11-27, 17:00 to 23:00 UTC): 5 calls, 0 accepted, 5 `invalid_output`. The Gemini block no longer failed;
every run failed on `learning_note`, where the model restated the learning counts and percentages ("2 resolved decisions, 0
correct", "0 % correct"), which the no-figures rule rejects; one run also wrote 5 limitations against a maximum of 4. The 20:00
answer was directional (UP, moderate, five supporting refs) and only that note blocked it.

Change (`glm-prompt-11` / `glm-signal-7`, input unchanged): the model returns only `status`, `horizons`, `technical_relation`,
`learning_effect`, `uncertainty` and `limitations` (an extra key, including a note, is rejected). The Worker writes
`technical_assessment.note` (trend, momentum, volatility and indicator agreement of the 4 h snapshot) and
`learning_assessment.note` (resolved decisions in similar conditions and how many were correct, else the overall counts, else
"no resolved decisions yet", always with the sample label). The prompt asks for at most 3 limitations; the validator still allows 4
and rejects 5 (nothing loosened, nothing trimmed). The no-figures rule is unchanged for the sentences the model still writes.

`GET /api/glm/quality` adds `impact_funnel` (two more bounded reads): signals by direction and eligibility, the top reasons a signal
did not become a candidate, served BTC 24 h ticks, applied ticks and the tick reasons. It shows where GLM's influence is lost
between a run and a served prediction. The cap, persistence, no-flip and thresholds are unchanged.
