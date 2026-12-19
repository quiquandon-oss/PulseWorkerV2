import { handleCryptoPredictContextApi } from './cpx-context-api.js';
// Research Lab learning loop (MARKET -> RESEARCH -> LEARNING): see learning/learning-core.js.
import { parseAiResearchResponse } from './learning/learning-core.js';
import { getLearningMarket, getLearningCase, confirmLearningFinding } from './learning/learning-api.js';
import { LEARNING_LAB_HTML } from './learning/learning-ui.js';
import { authorizeWrite, getSessionState, signIn, clearedCookieHeader, SIGNIN_HTML } from './learning/learning-session.js';
import { handleEtfOwnerPage } from './cryptoetf/owner-page.js';
import { listCandidates, getCandidate, createCandidate, updateCandidate, decideCandidate, listVersions } from './learning/learning-candidates.js';
// Event Detection Layer (separate from V1 scoring): see events/ and EVENT_DETECTION.md.
import { handleEventRoutes, runAutomaticDetection } from './events/event-api.js';
import { sv2CollectEvidence, SV2_SOURCE_REGISTRY, SV2_COLLECTOR_LIMITS, SV2_COLLECTOR_VERSION } from './sentiment-v2/collector.js';
import { sv2EvidenceReadings, sv2ScoreHeadline, SV2_EVIDENCE_RULES, SV2_LEXICON_SOURCE } from './sentiment-v2/evidence-score.js';
import { logBounded } from './observability/bounded-log.js';
import { handleComparisonRoutes } from './comparison/v1-v2.js';
import { handleSv2ForecastRoute } from './comparison/sv2-forecast.js';
import { handleQui11StatusRoute } from './qui11/status.js';
import { handleTechnicalRoute } from './technical/api.js';
import { glmDailySignalRun, glmTickAdjust, handleGlmRoutes, glmTickProbe, glmStagingProbesEnabled, glmForecastTrigger, glmRecordCoveredByDaily, glmScheduledRun, glmRunHours, GLM_SCHEDULE_CRON } from './glm/runner.js';
import { fetchChronosLedger } from './glm/adapters.js';
import { handleRegimeScorecardRoute } from './glm/scorecard.js';
import { servedCoreP } from './served-p.js';
import { getOpsHealth } from './observability/ops-health.js';
import { handleCmcRoutes } from './cmc/api.js';
import { sv2fModelSource, sv2fForecastSource, sv2fGlm, sv2ForecastResearch, SV2F_EVAL_WINDOW_MS, SV2F_VERSION } from './sentiment-v2/forecast-family.js';
// Sentiment V3 (CMC-augmented, OD-26): its own module; the only path from the cron to cmc/ (docs/SENTIMENT_V3_CMC.md).
import { runSentimentV3Cycle, handleSv3Routes } from './sentiment-v3/cycle.js';
// ---- BTC k-NN historical analog model ----
// Feature vector: the 4 headline gauges already computed and logged by the
// original CryptoPulse pipeline every cycle (sentiment composite, technical
// score, regime magnitude, market-bottom score) — the same inputs the
// Dashboard's own Conclusion banner uses, not an arbitrary new feature set.
// z-score normalized before distance so no single feature dominates purely
// from having a wider numeric range (regime_mag is roughly -1..1, the
// others are 0..100).
//
// Deliberately NOT logistic regression yet — see CryptoPulseV2 README for
// why analog matching is the honest starting point at this data volume.
const FEATURE_KEYS = ['score', 'technical_score', 'regime_mag', 'bottom_score'];
const LAG_MS = 24 * 60 * 60 * 1000; // 24h prediction horizon
const TOL_MS = LAG_MS * 0.2;        // matching tolerance for "nearest row to t+24h", same convention as the existing /analysis endpoint on the original PulseWorker
const MIN_COMPLETE_ROWS = 30;       // below this, refuse to predict rather than overfit noise
const MIN_RESOLVED_ANALOGS = 5;     // below this among the k neighbors, refuse rather than report a probability built on almost nothing

// ---- Continuous-learning ledger: model identity ----
// First formal version tags introduced alongside the prediction ledger
// (see .ai/DATA_CONTRACT.md). Prediction LOGIC is unchanged by this —
// these strings identify "the k-NN core model as it exists today", not a
// new model. Bump the relevant string only when that model's actual
// decision logic changes (feature set, K rule, calibration method, etc.),
// not for unrelated infra work.
const MODEL_VERSIONS = {
  btc_core: 'knn-core-v1',
  link_core: 'knn-core-v1',
  eth_core: 'knn-core-v1-selfcontained', // distinct tag: self-contained feature set, deliberately not sharing BTC's borrowed-context pattern
  challenger: 'regime-trend-v1',
};

// git_commit_sha is captured from an environment var set at deploy time
// (see wrangler.toml [vars] + .github/workflows/deploy.yml), not computed
// at runtime -- Workers have no git access. Falls back to 'unknown' for
// local/test environments where the var isn't injected, never fabricated.
function currentGitSha(env) {
  return (env && env.GIT_COMMIT_SHA) ? env.GIT_COMMIT_SHA : 'unknown';
}

function meanStd(vals) {
  const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
  const variance = vals.reduce((a, b) => a + (b - mean) ** 2, 0) / vals.length;
  return { mean, std: Math.sqrt(variance) || 1 };
}

// Trailing realized volatility (stddev of period-over-period % moves) over
// the last `lookback` rows ending at (and including) `endIdx` in a
// chronologically-sorted array. Used both for today's own volatility and,
// retrospectively, to build a reference distribution of "what volatility
// has looked like historically" so today's reading can be percentile-ranked
// against it rather than compared to an arbitrary hardcoded threshold.
function trailingVolatility(sortedRows, endIdx, lookback = 14, priceField = 'btc_price') {
  const start = Math.max(0, endIdx - lookback + 1);
  const window = sortedRows.slice(start, endIdx + 1);
  if (window.length < 4) return null;
  const rets = [];
  for (let i = 1; i < window.length; i++) {
    rets.push((window[i][priceField] - window[i - 1][priceField]) / window[i - 1][priceField] * 100);
  }
  return meanStd(rets).std;
}

// Percentile rank of `value` within `referenceValues` (0 = lowest ever seen,
// 1 = highest). Used for both the volatility-based K adjustment and the
// regime-anomaly distance check — same self-calibrating idea either way:
// judge today against this dataset's own history, not a fixed number picked
// in advance with no basis.
function percentileRank(value, referenceValues) {
  const valid = referenceValues.filter(v => v != null);
  if (valid.length < 10) return null; // too few points for a percentile to mean anything
  const below = valid.filter(v => v <= value).length;
  return below / valid.length;
}

// Weighted median: same idea as an unweighted median, but each observation
// counts in proportion to its weight (here, inverse distance) rather than
// counting once each. Standard weighted-quantile construction: sort by
// value, walk the accumulated weight until it crosses the target fraction.
function weightedQuantile(pairs, p) {
  const sorted = [...pairs].sort((a, b) => a.value - b.value);
  const total = sorted.reduce((s, x) => s + x.weight, 0);
  let acc = 0;
  for (const x of sorted) {
    acc += x.weight;
    if (acc / total >= p) return x.value;
  }
  return sorted[sorted.length - 1].value;
}

// Regime-anomaly reference distribution: for each candidate i, the distance
// to its closest EARLIER candidate (null for i = 0), in the same z-scored
// feature space as the k-NN distance. Same arithmetic, in the same order, as
// the inline loop it replaces in runPrediction / runEthPrediction /
// runLinkPrediction, so every value is bit-identical -- only each candidate's
// z-scores are computed once instead of once per pair. The pair loop is
// O(n^2) in btc_data/eth_data/link_data rows and was recomputing two
// divisions per feature per pair; at production table sizes that alone was
// most of a cron tick's CPU (BTC 24h + 12h run concurrently in one
// invocation) -- the most likely reason the 3h cron has been terminated
// before its prediction insert (see tests/cron-cpu-anomaly-distances.test.js).
function historicalClosestDistances(candidates, keys, stats) {
  const n = candidates.length, m = keys.length;
  const z = new Float64Array(n * m);
  for (let i = 0; i < n; i++) {
    for (let f = 0; f < m; f++) {
      const k = keys[f];
      z[i * m + f] = (candidates[i][k] - stats[k].mean) / stats[k].std;
    }
  }
  return candidates.map((_, i) => {
    if (i === 0) return null;
    let best = Infinity;
    for (let j = 0; j < i; j++) {
      let d = 0;
      for (let f = 0; f < m; f++) d += (z[i * m + f] - z[j * m + f]) ** 2;
      d = Math.sqrt(d);
      if (d < best) best = d;
    }
    return Number.isFinite(best) ? best : null;
  });
}

// Nearest row to targetTs within tolMs (defaults to the 24h-derived TOL_MS
// for every call site that isn't horizon-specific — enrichment joins, etc.).
// Horizon-specific forward-return lookups pass their own tolerance now that
// 12h predictions need a tighter matching window than 24h ones.
function nearestRow(history, targetTs, tolMs = TOL_MS) {
  let best = null, bestDiff = Infinity;
  for (const r of history) {
    const diff = Math.abs(r.ts - targetTs);
    if (diff <= tolMs && diff < bestDiff) { bestDiff = diff; best = r; }
  }
  return best;
}

// ---- Shadow core knn-core-v2 (PR #110 redone on current main, OD-18 / OPERATIONS.md "k-NN look-ahead") ----
// Production stays knn-core-v1 (pipeline 'v1', byte-identical). Pipeline 'asof' (fp-asof-v2) is computed only as a
// switched-off shadow (KNN_V2_SHADOW_ENABLED, default "0"), never persisted to the prediction tables and never served.
// It fixes three look-ahead paths of knn-core-v1:
//  1. V1 context is joined as-of (latest reading at or before the row, no older than CONTEXT_ASOF_MAX_AGE_MS), never a
//     later reading (nearestRow is two-sided, so an analog could carry a reading from inside its own outcome window);
//  2. imputation means and z-score statistics are fitted on the rows before the predicted row only;
//  3. backfill rows stamped at candle OPEN time (but holding the CLOSE) are read at their availability time
//     (bf-restamp-v1). Stored rows are not rewritten.
// Promotion is a separate owner decision after prospective evidence (knn_v2_shadow), and needs CPU telemetry first.
const KNN_V2_SHADOW_VERSIONS = { BTC: 'knn-core-v2-asof', LINK: 'knn-core-v2-asof', ETH: 'knn-core-v2-selfcontained' };
const FEATURE_PIPELINE_VERSION = 'fp-asof-v2';
const CONTEXT_ASOF_MAX_AGE_MS = TOL_MS;   // same window as knn-core-v1's join, now one-sided

// Latest row at or before targetTs and no older than maxAgeMs, else null. Never a later row. `rows` sorted by ts
// ascending; among equal timestamps the last one in that order wins.
function asOfRow(rows, targetTs, maxAgeMs) {
  let lo = 0, hi = rows.length - 1, idx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (rows[mid].ts <= targetTs) { idx = mid; lo = mid + 1; } else hi = mid - 1;
  }
  if (idx < 0) return null;
  return targetTs - rows[idx].ts <= maxAgeMs ? rows[idx] : null;
}

// bf-restamp-v1: rows up to the per-table cutoff (last mis-stamped backfill row, verified read-only 2026-11-01) that
// sit exactly on the hour were stamped at candle open; they become available one interval later (+24 h for midnight
// daily candles, +1 h otherwise). Live rows carry millisecond jitter, so they are never exactly on the hour.
// Duplicate corrected timestamps keep one row, chosen deterministically (greatest JSON).
const BACKFILL_RESTAMP_VERSION = 'bf-restamp-v1';
const BACKFILL_RESTAMP_CUTOFF_TS = { btc_data: 1785718800000, eth_data: 1786924800000, link_data: 1785726000000 };
function restampBackfillRows(rows, table) {
  const cutoff = BACKFILL_RESTAMP_CUTOFF_TS[table];
  const H = 3600000, D = 24 * H;
  if (!cutoff) return rows;
  const byTs = new Map();
  const out = [];
  for (const r of rows) {
    if (r.ts <= cutoff && r.ts % H === 0) {
      const fixed = { ...r, ts: r.ts + (r.ts % D === 0 ? D : H), restamped: true };
      const prev = byTs.get(fixed.ts);
      if (!prev || JSON.stringify(fixed) > JSON.stringify(prev)) byTs.set(fixed.ts, fixed);
    } else {
      out.push(r);
    }
  }
  return out.concat([...byTs.values()]).sort((a, b) => a.ts - b.ts);
}

function knnV2ShadowEnabled(env) { return String(env?.KNN_V2_SHADOW_ENABLED ?? '0') === '1'; }

// Runs the knn-core-v2 shadow next to a production prediction that was just persisted, and records served vs shadow
// p_up in knn_v2_shadow (migration 0032). Never throws, never touches the production tables, and does nothing unless
// KNN_V2_SHADOW_ENABLED is "1" and the production prediction was actually written (cron path). Outcomes are not
// stored here: they resolve through served_prediction_id on the production prediction tables.
const KNN_V2_SHADOW_RUNNERS = { BTC: (env, h, o) => runPrediction(env, h, o), ETH: (env, h, o) => runEthPrediction(env, h, o), LINK: (env, h, o) => runLinkPrediction(env, h, o) };
async function runKnnV2Shadow(env, coin, horizonHours, served) {
  if (!knnV2ShadowEnabled(env)) return { status: 'disabled' };
  if (!served || served.status !== 'ok' || !served.persisted || served.prediction_id == null) return { status: 'skipped_not_persisted' };
  const t0 = Date.now();
  try {
    const shadow = await KNN_V2_SHADOW_RUNNERS[coin](env, horizonHours, { persist: false, pipeline: 'asof' });
    const ok = shadow && shadow.status === 'ok';
    await env.DB.prepare(
      `INSERT OR IGNORE INTO knn_v2_shadow
       (coin, horizon_hours, served_prediction_id, served_ts, served_model_version, served_p_up, shadow_model_version,
        feature_pipeline, shadow_status, shadow_p_up, shadow_calibrated_p_up, shadow_median_return_pct, shadow_n_analogs,
        elapsed_ms, created_ts)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).bind(
      coin, horizonHours, served.prediction_id, served.ts, MODEL_VERSIONS[coin === 'BTC' ? 'btc_core' : coin === 'ETH' ? 'eth_core' : 'link_core'],
      served.p_up, KNN_V2_SHADOW_VERSIONS[coin], FEATURE_PIPELINE_VERSION, shadow?.status ?? 'error',
      ok ? shadow.p_up : null, ok ? (shadow.calibrated_p_up ?? null) : null, ok ? (shadow.median_analog_return_pct ?? null) : null,
      ok ? (shadow.n_analogs ?? null) : null, Date.now() - t0, Date.now()
    ).run();
    return { status: ok ? 'recorded' : 'recorded_no_prediction', p_up: ok ? shadow.p_up : null };
  } catch (e) {
    // The shadow must never break the production cycle (missing table before migration 0032 included).
    console.error('knn_v2_shadow failed', coin, horizonHours, String(e?.message ?? e).slice(0, 200));
    return { status: 'error' };
  }
}

// Trend-strength guardrail. MA-slope based (no external deps, Workers-safe).
// Returns -1 (strong downtrend) to +1 (strong uptrend), 0 = no clear trend.
function trendStrength(sortedRows, priceField, shortN = 8, longN = 21) {
  if (sortedRows.length < longN + 1) return 0;
  const recent = sortedRows.slice(-longN);
  const avg = (arr) => arr.reduce((a, r) => a + r[priceField], 0) / arr.length;
  const shortMA = avg(recent.slice(-shortN));
  const longMA = avg(recent);
  if (!longMA) return 0;
  const slope = (shortMA - longMA) / longMA;
  return Math.max(-1, Math.min(1, slope * 20)); // capped, bounded multiplier not a raw %
}

// Applies only when a strong trend disagrees with the model's own lean —
// dampens further (does not flip the call outright, same conservatism as
// the anomaly shrink it sits alongside).
function applyTrendGuardrail(pUp, trend) {
  if (trend == null) return pUp;
  const disagreesWithUp = pUp < 0.5 && trend > 0.5;
  const disagreesWithDown = pUp > 0.5 && trend < -0.5;
  if (disagreesWithUp || disagreesWithDown) {
    return 0.5 + (pUp - 0.5) * 0.5;
  }
  return pUp;
}

// ---- Learning Roadmap §3, Experiment 3: trend-persistence/momentum
// overlay (research-only, pure function, logged in parallel exactly like
// flat/tilted/calibrated) ----
// Complements flat's existing anomaly confidence-shrink with a small,
// transparent blend toward pure trend continuation, but ONLY when BOTH
// conditions hold: today is anomalous AND the trend is strong
// (|trendStrength| > threshold). Outside that exact condition, this
// returns pUpFlat completely unchanged -- no new default invented,
// matching the existing flat/tilted fallback discipline precisely
// ("otherwise fall back to the existing flat behaviour").
//
// The momentum signal is "pure trend-persistence": trendStrength (passed
// in already-computed from runPrediction/runLinkPrediction/
// runEthPrediction, reused here exactly as applyTrendGuardrail already
// does above -- never recomputed) is linearly re-expressed as an implied
// continuation probability: trendStrength=+1 (max uptrend) ->
// momentumSignal=1.0, trendStrength=-1 (max downtrend) ->
// momentumSignal=0.0, trendStrength=0 -> momentumSignal=0.5. Fully
// reconstructible from trend_strength alone, no extra data dependency
// beyond what's already logged on the same challenger_predictions row.
//
// applyTrendGuardrail (above) was considered for reuse here but does not
// fit: it is a conditional dampener (pulls toward 0.5 only on
// disagreement with the model's own lean), not a weighted blend toward a
// documented target -- a genuinely different mechanism from what this
// experiment calls for, so this new, explicit, separately-testable
// function is used instead of repurposing it. The trendStrength
// computation function (above) is not called here at all -- the caller
// passes in the already-computed value.
//
// threshold=0.5 (MOMENTUM_TREND_THRESHOLD_V1) matches applyTrendGuardrail's
// own existing definition of "strong trend" (trend > 0.5 / trend < -0.5)
// -- reusing an already-established notion of "strong" in this codebase
// rather than inventing a new, unrelated one. weight=0.20
// (MOMENTUM_BLEND_WEIGHT_V1) is the midpoint of the roadmap's own
// specified 0.15-0.25 range. Both are v1, chosen 2026-08-27, and are
// reasonable INITIAL research parameters -- not empirically tuned or
// proven optimal, same epistemic stance already taken for Experiment 1's
// gap threshold and Experiment 2's margin factor.
const MOMENTUM_TREND_THRESHOLD_V1 = 0.5;
const MOMENTUM_BLEND_WEIGHT_V1 = 0.20;
function computeMomentumBlend(isAnomalous, trendStrength, pUpFlat, threshold, weight) {
  if (!isAnomalous || trendStrength == null || Math.abs(trendStrength) <= threshold) {
    return { pUpMomentum: pUpFlat, momentumTriggered: false };
  }
  const momentumSignal = 0.5 + trendStrength / 2;
  const blended = (1 - weight) * pUpFlat + weight * momentumSignal;
  return { pUpMomentum: Math.max(0.05, Math.min(0.95, blended)), momentumTriggered: true };
}

// Decile-bucket empirical recalibration (hand-rolled — no isotonic
// regression lib available in Workers). Rebuilt periodically from resolved
// predictions; buckets under 10 samples are dropped as untrustworthy.
function buildCalibrationCurve(resolvedRows) {
  const sorted = [...resolvedRows].sort((a, b) => a.p_up - b.p_up);
  const deciles = [];
  const bucketSize = Math.ceil(sorted.length / 10);
  for (let i = 0; i < 10; i++) {
    const bucket = sorted.slice(i * bucketSize, (i + 1) * bucketSize);
    if (bucket.length < 10) continue;
    const midP = bucket.reduce((s, r) => s + r.p_up, 0) / bucket.length;
    const empiricalUp = bucket.reduce((s, r) => s + r.realized_up, 0) / bucket.length;
    deciles.push({ decile: i, predicted_p_up_mid: midP, empirical_up_rate: empiricalUp, n_samples: bucket.length });
  }
  return deciles;
}

// Additive, never replaces the raw model output — falls back to rawPUp if
// no curve exists yet or the nearest bucket is too thin to trust.
function applyCalibratedProbability(rawPUp, curveRows) {
  if (!Array.isArray(curveRows) || curveRows.length === 0) return rawPUp;
  if (typeof rawPUp !== 'number' || rawPUp < 0 || rawPUp > 1) return rawPUp;
  let closest = curveRows[0], bestDiff = Infinity;
  for (const row of curveRows) {
    const diff = Math.abs(row.predicted_p_up_mid - rawPUp);
    if (diff < bestDiff) { bestDiff = diff; closest = row; }
  }
  return closest.n_samples >= 10 ? closest.empirical_up_rate : rawPUp;
}

// Pulls the most recent computed batch for this coin/horizon. Returns []
// (not null) when nothing exists yet — applyCalibratedProbability already
// treats an empty array as "no curve, use raw p_up".
async function getLatestCalibrationCurve(env, coin, horizonHours) {
  const { results } = await env.DB.prepare(
    `SELECT decile, predicted_p_up_mid, empirical_up_rate, n_samples FROM calibration_curve
     WHERE coin = ? AND horizon_hours = ? AND computed_ts = (
       SELECT MAX(computed_ts) FROM calibration_curve WHERE coin = ? AND horizon_hours = ?
     )`
  ).bind(coin, horizonHours, coin, horizonHours).all();
  return results || [];
}

// Challenger's own version of the above two functions -- direct build for
// the stated goal: the final model must adjust based on accumulated
// experience, not stay fixed on constants chosen once from a single past
// analysis. Every number in runChallengerPrediction (the 0.5 anomaly-
// shrink, the trend-guardrail threshold, the +-0.10 tilt) was exactly that
// kind of frozen, one-time-chosen constant before this. This doesn't
// replace those constants -- it adds a genuinely adaptive layer on top,
// tracked as its own new variant (see calibrated_p_up_flat below), proven
// or not over real time, never silently promoted to "the" Challenger
// prediction the way the core model's calibrated_p_up was left unproven
// and unused for months.
async function getLatestChallengerCalibrationCurve(env, coin, horizonHours) {
  const { results } = await env.DB.prepare(
    `SELECT decile, predicted_p_up_mid, empirical_up_rate, n_samples FROM challenger_calibration_curve
     WHERE coin = ? AND horizon_hours = ? AND computed_ts = (
       SELECT MAX(computed_ts) FROM challenger_calibration_curve WHERE coin = ? AND horizon_hours = ?
     )`
  ).bind(coin, horizonHours, coin, horizonHours).all();
  return results || [];
}

async function refreshChallengerCalibrationCurve(env, coin, horizonHours) {
  const { results } = await env.DB.prepare(
    `SELECT p_up_flat as p_up, realized_up FROM challenger_predictions WHERE coin=? AND horizon_hours=? AND realized_up IS NOT NULL`
  ).bind(coin, horizonHours).all();
  if (results.length < 20) {
    return { ok: true, coin, horizon_hours: horizonHours, status: 'insufficient_data', n_resolved: results.length, min_required: 20 };
  }
  const curve = buildCalibrationCurve(results); // same function, same deciles/threshold as the core model's curve
  const computedTs = Date.now();
  for (const row of curve) {
    await env.DB.prepare(
      `INSERT INTO challenger_calibration_curve (coin, horizon_hours, decile, predicted_p_up_mid, empirical_up_rate, n_samples, computed_ts)
       VALUES (?,?,?,?,?,?,?)`
    ).bind(coin, horizonHours, row.decile, row.predicted_p_up_mid, row.empirical_up_rate, row.n_samples, computedTs).run();
  }
  return { ok: true, coin, horizon_hours: horizonHours, status: 'ok', n_resolved: results.length, n_buckets: curve.length, computed_ts: computedTs };
}

const HISTORY_FRESHNESS_MS = 48 * 60 * 60 * 1000; // beyond this, a "history" match is too stale to trust as real, falls back to imputed

// Evidence-based per-feature weights for BTC's conditional calibration.
// Derived from a real audit, not chosen a priori: checked each feature's
// actual discriminative power against 376 resolved BTC 24h predictions.
// regime_mag showed the strongest split (57.4% vs 38.3% up-rate, a 19.1pt
// spread) -- nearly double technical_score's 9.7pt spread. bottom_score
// showed ZERO variance across the entire window (100% of rows fell in one
// bucket -- BTC hasn't been near a cycle bottom in this window), meaning
// it's currently pure noise in the distance computation, diluting the
// genuinely useful signals for no benefit. Not zeroed entirely -- plausible
// it becomes informative again near a real cycle bottom, and zeroing based
// on one evaluation window would be its own overcorrection.
const CONDITIONAL_CALIB_WEIGHTS = { score: 1.0, technical_score: 1.0, regime_mag: 1.5, bottom_score: 0.3 };
const CONDITIONAL_CALIB_K = 30;
const CONDITIONAL_CALIB_MIN_NEIGHBORS = 20;

// Pure function -- given today's feature vector and already-fetched
// historical resolved predictions (each with their own stored feature
// vector and realized outcome), computes a condition-matched calibrated
// probability. Direct fix for a confirmed finding, not a hypothesis:
// global decile calibration was shown to blend two populations with
// OPPOSITE calibration needs (non-anomalous bearish calls that were
// already well-calibrated raw, Brier 0.16, vs anomalous bearish calls that
// genuinely needed correcting) into one curve -- actively hurting the
// population that didn't need correcting (Brier ballooned to 0.55 after
// "correction"). This asks a locally-scoped question instead: "among
// historical moments whose CONDITIONS most resemble today's, what fraction
// actually went up" -- same underlying idea as the Condition-Matched
// Selection layer, applied to calibration instead of variant-choice.
// Extracted separately from D1 fetching specifically so this, the actual
// statistical core, is unit-testable without mocking a database.
function computeConditionalCalibration(todayFeatures, historicalRows, weights, k, minNeighbors) {
  const featureKeys = Object.keys(weights);
  const stats = {};
  for (const fk of featureKeys) {
    const vals = historicalRows.map(r => r.features[fk]).filter(v => v != null);
    if (vals.length < 5) continue;
    const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
    const std = Math.sqrt(vals.reduce((a, b) => a + (b - mean) ** 2, 0) / vals.length) || 1;
    stats[fk] = { mean, std };
  }
  const usableKeys = featureKeys.filter(fk => stats[fk] && todayFeatures[fk] != null);
  if (!usableKeys.length) return null;

  const distances = historicalRows.map(r => {
    let d = 0;
    for (const fk of usableKeys) {
      if (r.features[fk] == null) continue;
      const z1 = (todayFeatures[fk] - stats[fk].mean) / stats[fk].std;
      const z2 = (r.features[fk] - stats[fk].mean) / stats[fk].std;
      d += weights[fk] * (z1 - z2) ** 2;
    }
    return { dist: Math.sqrt(d), realized_up: r.realized_up };
  }).sort((a, b) => a.dist - b.dist);

  const neighbors = distances.slice(0, k);
  if (neighbors.length < minNeighbors) return null;
  const empiricalUpRate = neighbors.reduce((s, n) => s + n.realized_up, 0) / neighbors.length;
  return { p_up: empiricalUpRate, n_neighbors: neighbors.length };
}

// =====================================================================
// ---- Read-only live traffic (data-fix only, no model/selection logic
// touched) ----
// Root cause traced and confirmed: GET /predict, /link-predict,
// /eth-predict each unconditionally wrote a fresh row to btc_data/
// link_data/eth_data (via logXData) AND a fresh row to predictions/
// link_predictions/eth_predictions/challenger_predictions (via each
// runXPrediction's own INSERT), on every single page view -- in addition
// to the cron already doing the same thing once per horizon per 3h
// cycle. Confirmed empirically: ~21-35% of rows in these tables are
// exact-value duplicates, and ~43% of real k-NN neighbor slots in a
// sampled dry-run were exact duplicates of another neighbor, materially
// distorting n_matched and the LCA gate's effective evidence count (see
// the temporal-dependence and LCA-gate audits).
//
// Fix: the cron is now the only path that unconditionally writes. Live
// routes default to persist:false -- they still COMPUTE a live,
// accurate prediction every time (reading whatever btc_data/predictions
// state currently exists, same as before), they just don't ALSO persist
// that computation as a new row. The one exception is the staleness
// fallback below: if the cron has genuinely stalled (no fresh row in
// over 6h, double the normal ~3h cadence), a live call is allowed to
// write once, so predictions don't silently serve stale data forever
// just because nobody visits the page during an outage.
//
// Nothing about the k-NN distance, feature weights, LCA gate,
// MIN_MATCHED, or selection thresholds is touched anywhere in this
// section -- this only ever gates WHETHER a row gets written, never HOW
// a prediction or selection is computed.
// =====================================================================
async function isRecentDataStale(env, table, maxAgeMs = 6 * 60 * 60 * 1000) {
  // table is only ever called with a hardcoded literal from within this
  // file (btc_data/link_data/eth_data), never user input -- same
  // accepted pattern already used elsewhere in this codebase for
  // table-name interpolation (see coreTableForCoin's callers).
  const row = await env.DB.prepare(`SELECT MAX(ts) as latest FROM ${table}`).first();
  if (!row || row.latest == null) return true;
  return (Date.now() - row.latest) > maxAgeMs;
}

// ---- Atomic claim for the staleness fallback (fencing-token design) ----
// Confirmed by audit (concurrency test against this exact PR branch):
// isRecentDataStale + a plain conditional write is a check-then-act race
// -- two or more concurrent live requests arriving during a genuine cron
// stall would each independently see stale data and each write their own
// fallback snapshot, reproducing the very duplicate-row bug this whole
// change was built to fix, just gated behind a rarer trigger.
//
// First fix (this branch's earlier commits) used a plain boolean claim,
// idempotent-insert-then-conditional-UPDATE, same pattern
// reserveGeminiQuotaSlot already uses. A second, deeper audit found that
// boolean alone wasn't enough: predictAndLog can spend well over 60s in
// its own unbounded, backlog-sized backfill loops (backfillPredictions,
// backfillChallengerPredictions, backfillGeminiBiasShort all do one
// sequential D1 round-trip per pending row, no cap) BEFORE the actual
// write happens -- and confirmed via Cloudflare's own documentation that
// there is no platform wall-clock ceiling on an HTTP-triggered Worker
// while the client stays connected. A caller could hold a boolean
// "shouldWrite = true" decided minutes earlier, long after another
// caller has legitimately reclaimed the window.
//
// Fix: claimStaleRefresh now returns a unique fencing token instead of a
// boolean, and every actual INSERT this token authorizes is itself
// conditioned on that token still being the current one in
// stale_refresh_claim, via INSERT ... SELECT ... FROM stale_refresh_claim
// WHERE coin = ? AND claim_token = ? in place of a plain INSERT ...
// VALUES. This makes the check and the write the SAME atomic statement --
// there is no longer any gap, of any duration, between "am I still
// allowed to write" and "write", because the permission check IS the
// write's own WHERE clause, evaluated by D1 at the moment the statement
// executes, not by application code at some earlier moment. A caller
// whose token has since been superseded doesn't get told no and then
// choose not to write -- its INSERT structurally inserts zero rows,
// proven directly (see staleness-fallback-concurrency.test.js).
//
// claimWindowMs (60s) is now only a LIVENESS mechanism -- how long a
// caller gets to hold the claim before another is allowed to try again
// if the first one stalls or crashes outright -- not a correctness
// mechanism. Even if this window is too short or too long, at most one
// writer can ever succeed; a too-short window only risks the fallback
// firing more times than strictly necessary during a very slow backfill,
// never a duplicate write.
async function claimStaleRefresh(env, coin, nowTs, claimWindowMs = 60 * 1000) {
  await env.DB.prepare(
    `INSERT INTO stale_refresh_claim (coin, claimed_ts, claim_token) VALUES (?, 0, NULL) ON CONFLICT(coin) DO NOTHING`
  ).bind(coin).run();

  const token = crypto.randomUUID();
  const result = await env.DB.prepare(
    `UPDATE stale_refresh_claim SET claimed_ts = ?, claim_token = ?
     WHERE coin = ? AND claimed_ts <= ? RETURNING coin`
  ).bind(nowTs, token, coin, nowTs - claimWindowMs).all();

  return result.results.length > 0 ? token : null;
}

// ---- Resolves whether/how a caller may write ----
// Returns { persist, claimToken }. Three shapes:
//   allowWrite:true (cron)         -> { persist: true,  claimToken: null }  (unconditional insert, unchanged from before any of this)
//   live, data fresh               -> { persist: false, claimToken: null }  (no write at all)
//   live, data stale, claim won    -> { persist: true,  claimToken: '<uuid>' } (conditional insert, authorized by this token)
//   live, data stale, claim lost   -> { persist: false, claimToken: null }
// Any error from isRecentDataStale or claimStaleRefresh (D1's own
// documented concurrency model is optimistic and may reject a losing
// concurrent operation with a thrown error, not just a clean zero-rows
// result) is treated identically to losing the claim -- safe by
// construction rather than trying to distinguish conflict-errors from
// genuine outages.
async function resolveWriteAuthorization(env, table, coin, allowWrite) {
  if (allowWrite) return { persist: true, claimToken: null };
  try {
    const stale = await isRecentDataStale(env, table);
    if (!stale) return { persist: false, claimToken: null };
    const claimToken = await claimStaleRefresh(env, coin, Date.now());
    return { persist: claimToken !== null, claimToken };
  } catch (err) {
    console.error(`resolveWriteAuthorization(${coin}) failed, defaulting to read-only:`, err);
    return { persist: false, claimToken: null };
  }
}

async function runPrediction(env, horizonHours = 24, { persist = true, claimToken = null, pipeline = 'v1' } = {}) {
  const asof = pipeline === 'asof';
  if (asof) persist = false;   // shadow core: never written to predictions
  const lagMs = horizonHours * 60 * 60 * 1000;
  const tolMs = lagMs * 0.2;

  const { results: btcRowsStored } = await env.DB.prepare(
    'SELECT ts, btc_price, technical_score FROM btc_data ORDER BY ts ASC'
  ).all();
  const btcRows = asof ? restampBackfillRows(btcRowsStored, 'btc_data') : btcRowsStored;
  if (btcRows.length < MIN_COMPLETE_ROWS) {
    return { ok: true, status: 'insufficient_data', n_available: btcRows.length, min_required: MIN_COMPLETE_ROWS };
  }

  // Optional enrichment from V1's history table — sentiment/regime/bottom
  // score aren't things this Worker can cheaply replicate (V1's composite
  // is a ~19-source weighted engine, not worth duplicating for a bonus
  // feature). But V1's history only updates when someone opens V1 in a
  // browser, so a stale match here must NOT silently be used as if it were
  // current — freshness-checked per row, falls back to the dataset's own
  // mean when missing or too old, same technique already proven for LINK's
  // borrowed BTC context.
  const { results: history } = await env.DB.prepare(
    'SELECT ts, score, regime_mag, bottom_score FROM history ORDER BY ts ASC'
  ).all();

  const rawRows = [];
  const realScoreVals = [], realRegimeVals = [], realBottomVals = [];
  for (const r of btcRows) {
    if (r.technical_score == null) continue;
    const nearestHist = asof ? asOfRow(history, r.ts, CONTEXT_ASOF_MAX_AGE_MS) : nearestRow(history, r.ts);
    const fresh = nearestHist && Math.abs(nearestHist.ts - r.ts) <= HISTORY_FRESHNESS_MS;
    rawRows.push({
      ts: r.ts, btc_price: r.btc_price, technical_score: r.technical_score,
      score: fresh ? nearestHist.score : null,
      regime_mag: fresh ? nearestHist.regime_mag : null,
      bottom_score: fresh ? nearestHist.bottom_score : null,
    });
    if (fresh) {
      if (nearestHist.score != null) realScoreVals.push(nearestHist.score);
      if (nearestHist.regime_mag != null) realRegimeVals.push(nearestHist.regime_mag);
      if (nearestHist.bottom_score != null) realBottomVals.push(nearestHist.bottom_score);
    }
  }
  const meanOf = (arr, fallback) => arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : fallback;
  // asof: imputation means from the rows before the predicted (last) row only.
  const trainRaw = rawRows.slice(0, -1);
  const realOf = (k) => trainRaw.map(r => r[k]).filter(v => v != null);
  const meanScore = meanOf(asof ? realOf('score') : realScoreVals, 50);
  const meanRegime = meanOf(asof ? realOf('regime_mag') : realRegimeVals, 0);
  const meanBottom = meanOf(asof ? realOf('bottom_score') : realBottomVals, 25);
  const complete = rawRows.map(r => ({
    ts: r.ts, btc_price: r.btc_price, technical_score: r.technical_score,
    score: r.score ?? meanScore,
    regime_mag: r.regime_mag ?? meanRegime,
    bottom_score: r.bottom_score ?? meanBottom,
    context_imputed: r.score == null || r.regime_mag == null || r.bottom_score == null,
  }));
  if (complete.length < MIN_COMPLETE_ROWS) {
    return { ok: true, status: 'insufficient_data', n_available: complete.length, min_required: MIN_COMPLETE_ROWS };
  }

  const stats = {};
  for (const k of FEATURE_KEYS) stats[k] = meanStd((asof ? complete.slice(0, -1) : complete).map(r => r[k]));

  const today = complete[complete.length - 1];
  // Exclude candidates too recent to possibly have a resolved forward
  // outcome yet (their own +lagMs point would land after "today", which
  // doesn't exist) — otherwise a dense recent cluster (heavy testing,
  // frequent live snapshots) can crowd every k-NN slot with unresolvable
  // candidates even though genuinely resolvable ones exist further back.
  // Confirmed happening for real: a live run returned 15 neighbors, 0
  // resolved, entirely because of this.
  const candidates = complete.slice(0, -1).filter(r => r.ts <= today.ts - (lagMs + tolMs));

  const distances = candidates.map(r => {
    let d = 0;
    for (const k of FEATURE_KEYS) {
      const z1 = (today[k] - stats[k].mean) / stats[k].std;
      const z2 = (r[k] - stats[k].mean) / stats[k].std;
      d += (z1 - z2) ** 2;
    }
    return { row: r, dist: Math.sqrt(d) };
  }).sort((a, b) => a.dist - b.dist);

  const K = Math.min(15, Math.max(5, Math.floor(candidates.length / 3)));
  const neighbors = distances.slice(0, K);

  const resolved = neighbors
    .map(n => {
      const fwd = nearestRow(btcRows, n.row.ts + lagMs, tolMs);
      if (!fwd) return null;
      return { analog_ts: n.row.ts, dist: n.dist, return_pct: (fwd.btc_price - n.row.btc_price) / n.row.btc_price * 100 };
    })
    .filter(Boolean);

  if (resolved.length < MIN_RESOLVED_ANALOGS) {
    return { ok: true, status: 'insufficient_resolved_analogs', n_neighbors: neighbors.length, n_resolved: resolved.length, min_required: MIN_RESOLVED_ANALOGS };
  }

  const returns = resolved.map(r => r.return_pct).sort((a, b) => a - b);
  const nUp = returns.filter(r => r > 0).length;
  const pUp = nUp / returns.length;
  const pct = (p) => returns[Math.min(returns.length - 1, Math.floor(returns.length * p))];
  const median = pct(0.5);
  const p25 = pct(0.25);
  const p75 = pct(0.75);

  // ---- Experimental: adaptive K + distance-weighted aggregation ----
  // Built and logged ALONGSIDE the fixed-K/unweighted numbers above, not
  // instead of them — the headline p_up/median above stays exactly what
  // it's been, already being calibrated. This experiment runs in parallel,
  // gets its own columns, and only gets compared against the original once
  // there's enough resolved data for that comparison to mean anything (see
  // /calibration). Built now, trusted later — not the other way round.
  //
  // Adaptive K: today's trailing volatility is percentile-ranked against
  // the same measure computed retrospectively at every historical point
  // (not a hardcoded threshold) — high-volatility days use a smaller,
  // more selective K; calm days use a wider pool.
  const historicalVol = candidates.map((_, i) => trailingVolatility(candidates, i));
  const todayVol = trailingVolatility(complete, complete.length - 1);
  const volPercentile = todayVol != null ? percentileRank(todayVol, historicalVol) : null;
  let kAdaptive = K;
  if (volPercentile != null) {
    if (volPercentile >= 0.66) kAdaptive = Math.max(5, Math.floor(K * 0.6));   // volatile: fewer, closer analogs
    else if (volPercentile <= 0.33) kAdaptive = Math.min(candidates.length, Math.floor(K * 1.4)); // calm: wider pool is safer
  }
  const neighborsAdaptive = distances.slice(0, kAdaptive);
  const resolvedAdaptive = neighborsAdaptive
    .map(n => {
      const fwd = nearestRow(btcRows, n.row.ts + lagMs, tolMs);
      if (!fwd) return null;
      return { dist: n.dist, return_pct: (fwd.btc_price - n.row.btc_price) / n.row.btc_price * 100 };
    })
    .filter(Boolean);

  let pUpExperimental = null, medianReturnExperimental = null;
  if (resolvedAdaptive.length >= MIN_RESOLVED_ANALOGS) {
    const EPS = 0.05; // avoids divide-by-zero for a near-exact historical match
    const weighted = resolvedAdaptive.map(r => ({ value: r.return_pct, weight: 1 / (r.dist + EPS) }));
    const totalWeight = weighted.reduce((s, w) => s + w.weight, 0);
    const upWeight = weighted.filter(w => w.value > 0).reduce((s, w) => s + w.weight, 0);
    pUpExperimental = upWeight / totalWeight;
    medianReturnExperimental = weightedQuantile(weighted, 0.5);
  }

  // Regime-anomaly tripwire: is even the single closest analog unusually
  // far away compared to every closest-match distance seen historically?
  // If so, today's setup doesn't resemble anything in history well, and
  // the prediction above is honestly built on weaker matches than usual —
  // flagged rather than silently reported with the same confidence as any
  // other day.
  const closestDist = distances[0].dist;
  const historicalClosestDists = historicalClosestDistances(candidates, FEATURE_KEYS, stats);
  const closestDistPercentile = percentileRank(closestDist, historicalClosestDists);
  const isRegimeAnomaly = closestDistPercentile != null && closestDistPercentile >= 0.9;

  // Trend-strength: MA-slope over the same price series already loaded
  // above (complete, ascending). Guardrail only — never a distance-metric
  // feature, so K/weight tuning elsewhere is untouched.
  const trend = trendStrength(complete, 'btc_price');

  // Additive decile recalibration — falls back to raw pUp if no curve
  // exists yet or the closest bucket is too thin (see applyCalibratedProbability).
  const curveRows = await getLatestCalibrationCurve(env, 'BTC', horizonHours);
  const calibratedPUp = applyCalibratedProbability(pUp, curveRows);

  const nowTs = Date.now();
  const features = Object.fromEntries(FEATURE_KEYS.map(k => [k, today[k]]));

  // Conditional calibration -- reuses the same historical-resolved-rows
  // pattern already proven in selectBestVariant's meta-neighborhood, not a
  // new data-fetching approach.
  const { results: calibHistoryRows } = await env.DB.prepare(
    `SELECT features_json, realized_up FROM predictions WHERE horizon_hours=? AND realized_up IS NOT NULL AND features_json IS NOT NULL AND ts < ? ORDER BY ts DESC LIMIT 300`
  ).bind(horizonHours, today.ts).all();
  const parsedCalibHistory = calibHistoryRows.map(r => {
    try { return { features: JSON.parse(r.features_json), realized_up: r.realized_up }; } catch { return null; }
  }).filter(Boolean);
  const conditionalResult = computeConditionalCalibration(features, parsedCalibHistory, CONDITIONAL_CALIB_WEIGHTS, CONDITIONAL_CALIB_K, CONDITIONAL_CALIB_MIN_NEIGHBORS);
  const calibratedConditionalPUp = conditionalResult ? conditionalResult.p_up : null; // null, not a raw fallback -- distinct from calibrated_p_up's own fallback semantics, makes "not enough neighbors yet" visible rather than silently indistinguishable from a real score

  let insert = null;
  if (persist) {
    if (claimToken === null) {
      insert = await env.DB.prepare(
        `INSERT INTO predictions
         (ts, target_ts, btc_price_at_prediction, p_up, n_analogs, median_analog_return, return_p25, return_p75, features_json,
          k_used, volatility_percentile, closest_analog_dist, is_regime_anomaly, p_up_experimental, median_return_experimental, horizon_hours,
          trend_strength, calibrated_p_up, calibrated_conditional_p_up, model_version, git_commit_sha)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      ).bind(
        nowTs, nowTs + lagMs, today.btc_price, pUp, resolved.length, median, p25, p75, JSON.stringify(features),
        kAdaptive, volPercentile, closestDist, isRegimeAnomaly ? 1 : 0, pUpExperimental, medianReturnExperimental, horizonHours,
        trend, calibratedPUp, calibratedConditionalPUp, MODEL_VERSIONS.btc_core, currentGitSha(env)
      ).run();
    } else {
      // Conditional insert -- see logBtcData's comment for the full
      // reasoning. Authorized only if claimToken is still the current
      // holder for BTC at the exact moment this statement executes.
      insert = await env.DB.prepare(
        `INSERT INTO predictions
         (ts, target_ts, btc_price_at_prediction, p_up, n_analogs, median_analog_return, return_p25, return_p75, features_json,
          k_used, volatility_percentile, closest_analog_dist, is_regime_anomaly, p_up_experimental, median_return_experimental, horizon_hours,
          trend_strength, calibrated_p_up, calibrated_conditional_p_up, model_version, git_commit_sha)
         SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?
         FROM stale_refresh_claim WHERE coin = 'BTC' AND claim_token = ?`
      ).bind(
        nowTs, nowTs + lagMs, today.btc_price, pUp, resolved.length, median, p25, p75, JSON.stringify(features),
        kAdaptive, volPercentile, closestDist, isRegimeAnomaly ? 1 : 0, pUpExperimental, medianReturnExperimental, horizonHours,
        trend, calibratedPUp, calibratedConditionalPUp, MODEL_VERSIONS.btc_core, currentGitSha(env), claimToken
      ).run();
    }
  }

  return {
    ok: true,
    status: 'ok',
    prediction_id: insert ? insert.meta.last_row_id : null,
    persisted: persist,
    ts: nowTs,
    horizon_hours: horizonHours,
    p_up: Number(pUp.toFixed(3)),
    calibrated_p_up: Number(calibratedPUp.toFixed(3)),
    ...servedCoreP(Number(pUp.toFixed(3)), Number(calibratedPUp.toFixed(3))),
    calibrated_conditional_p_up: calibratedConditionalPUp != null ? Number(calibratedConditionalPUp.toFixed(3)) : null,
    conditional_calibration_n_neighbors: conditionalResult ? conditionalResult.n_neighbors : null,
    trend_strength: Number(trend.toFixed(3)),
    n_analogs: resolved.length,
    median_analog_return_pct: Number(median.toFixed(2)),
    return_range_pct: [Number(p25.toFixed(2)), Number(p75.toFixed(2))],
    btc_price_now: today.btc_price,
    features,
    top_analogs: resolved.slice(0, 5).map(r => ({ date: new Date(r.analog_ts).toISOString().slice(0, 10), return_pct: Number(r.return_pct.toFixed(2)) })),
    regime_anomaly: isRegimeAnomaly,
    experimental: {
      k_used: kAdaptive,
      volatility_percentile: volPercentile != null ? Number(volPercentile.toFixed(2)) : null,
      p_up: pUpExperimental != null ? Number(pUpExperimental.toFixed(3)) : null,
      median_return_pct: medianReturnExperimental != null ? Number(medianReturnExperimental.toFixed(2)) : null,
      note: 'Adaptive-K + distance-weighted variant, logged in parallel — not yet trusted over the headline number above. See /calibration once enough of these resolve.',
    },
    note: isRegimeAnomaly
      ? `Today's setup doesn't closely resemble anything in ${candidates.length} days of history — the analogs behind this number are weaker matches than usual. Read with extra caution.`
      : `Based on the ${resolved.length} most similar days in ${candidates.length} days of history. Small sample — read as a rough lean and a plausible range, not a forecast.`,
    ...(asof ? { model_version: KNN_V2_SHADOW_VERSIONS.BTC, feature_pipeline: FEATURE_PIPELINE_VERSION, data_ts: today.ts } : {}),
  };
}

// Self-computed regime signal for ETH, purely from ETH's own price series —
// deliberately NOT borrowed from another asset. Direct response to what was
// found investigating LINK: its model draws 2 of its 3 features
// (btc_regime_mag AND sentiment_score) from BTC's own data, only
// technical_score is genuinely LINK's. That's a real, confirmed design
// smell, not a hypothesis — ETH's model is built to not repeat it, even
// though that means a narrower feature set than BTC (4 features, itself
// partly enriched from V1's BTC-centric history table) or LINK (3, mostly
// borrowed). Same short-MA vs long-MA deviation technique already proven
// in trendStrength, but uncapped here since it's a distance-metric input
// (z-score normalized downstream) rather than a bounded guardrail multiplier.
function computeEthRegimeMag(sortedRows, endIdx, shortN = 8, longN = 21) {
  if (endIdx + 1 < longN) return null;
  const recent = sortedRows.slice(endIdx + 1 - longN, endIdx + 1);
  const avg = (arr) => arr.reduce((a, r) => a + r.eth_price, 0) / arr.length;
  const shortMA = avg(recent.slice(-shortN));
  const longMA = avg(recent);
  if (!longMA) return null;
  return (shortMA - longMA) / longMA * 100;
}

const ETH_FEATURE_KEYS = ['technical_score', 'eth_regime_mag'];
const ETH_MIN_COMPLETE_ROWS = 30;
const ETH_MIN_RESOLVED_ANALOGS = 5;

async function runEthPrediction(env, horizonHours = 24, { persist = true, claimToken = null, pipeline = 'v1' } = {}) {
  const asof = pipeline === 'asof';
  if (asof) persist = false;   // shadow core: never written to eth_predictions
  const lagMs = horizonHours * 60 * 60 * 1000;
  const tolMs = lagMs * 0.2;

  const { results: ethRowsStored } = await env.DB.prepare(
    'SELECT ts, eth_price, technical_score FROM eth_data ORDER BY ts ASC'
  ).all();
  const ethRows = asof ? restampBackfillRows(ethRowsStored, 'eth_data') : ethRowsStored;
  if (ethRows.length < ETH_MIN_COMPLETE_ROWS) {
    return { ok: true, status: 'insufficient_data', n_available: ethRows.length, min_required: ETH_MIN_COMPLETE_ROWS };
  }

  const complete = ethRows
    .map((r, i) => ({
      ts: r.ts, eth_price: r.eth_price, technical_score: r.technical_score,
      eth_regime_mag: computeEthRegimeMag(ethRows, i),
    }))
    .filter(r => r.technical_score != null && r.eth_regime_mag != null);
  if (complete.length < ETH_MIN_COMPLETE_ROWS) {
    return { ok: true, status: 'insufficient_data', n_available: complete.length, min_required: ETH_MIN_COMPLETE_ROWS };
  }

  const stats = {};
  for (const k of ETH_FEATURE_KEYS) stats[k] = meanStd((asof ? complete.slice(0, -1) : complete).map(r => r[k]));

  const today = complete[complete.length - 1];
  const candidates = complete.slice(0, -1).filter(r => r.ts <= today.ts - (lagMs + tolMs));

  const distances = candidates.map(r => {
    let d = 0;
    for (const k of ETH_FEATURE_KEYS) {
      const z1 = (today[k] - stats[k].mean) / stats[k].std;
      const z2 = (r[k] - stats[k].mean) / stats[k].std;
      d += (z1 - z2) ** 2;
    }
    return { row: r, dist: Math.sqrt(d) };
  }).sort((a, b) => a.dist - b.dist);

  const K = Math.min(15, Math.max(5, Math.floor(candidates.length / 3)));
  const neighbors = distances.slice(0, K);

  const resolved = neighbors
    .map(n => {
      const fwd = nearestRow(ethRows, n.row.ts + lagMs, tolMs);
      if (!fwd) return null;
      return { analog_ts: n.row.ts, dist: n.dist, return_pct: (fwd.eth_price - n.row.eth_price) / n.row.eth_price * 100 };
    })
    .filter(Boolean);

  if (resolved.length < ETH_MIN_RESOLVED_ANALOGS) {
    return { ok: true, status: 'insufficient_resolved_analogs', n_neighbors: neighbors.length, n_resolved: resolved.length, min_required: ETH_MIN_RESOLVED_ANALOGS };
  }

  const returns = resolved.map(r => r.return_pct).sort((a, b) => a - b);
  const nUp = returns.filter(r => r > 0).length;
  const pUp = nUp / returns.length;
  const pct = (p) => returns[Math.min(returns.length - 1, Math.floor(returns.length * p))];
  const median = pct(0.5);
  const p25 = pct(0.25);
  const p75 = pct(0.75);

  // Adaptive K + distance-weighted variant, same technique as BTC/LINK,
  // logged alongside the headline number, not replacing it.
  const historicalVol = candidates.map((_, i) => trailingVolatility(candidates, i, 14, 'eth_price'));
  const todayVol = trailingVolatility(complete, complete.length - 1, 14, 'eth_price');
  const volPercentile = todayVol != null ? percentileRank(todayVol, historicalVol) : null;
  let kAdaptive = K;
  if (volPercentile != null) {
    if (volPercentile >= 0.66) kAdaptive = Math.max(5, Math.floor(K * 0.6));
    else if (volPercentile <= 0.33) kAdaptive = Math.min(candidates.length, Math.floor(K * 1.4));
  }
  const neighborsAdaptive = distances.slice(0, kAdaptive);
  const resolvedAdaptive = neighborsAdaptive
    .map(n => {
      const fwd = nearestRow(ethRows, n.row.ts + lagMs, tolMs);
      if (!fwd) return null;
      return { dist: n.dist, return_pct: (fwd.eth_price - n.row.eth_price) / n.row.eth_price * 100 };
    })
    .filter(Boolean);

  let pUpExperimental = null, medianReturnExperimental = null;
  if (resolvedAdaptive.length >= ETH_MIN_RESOLVED_ANALOGS) {
    const EPS = 0.05;
    const weighted = resolvedAdaptive.map(r => ({ value: r.return_pct, weight: 1 / (r.dist + EPS) }));
    const totalWeight = weighted.reduce((s, w) => s + w.weight, 0);
    const upWeight = weighted.filter(w => w.value > 0).reduce((s, w) => s + w.weight, 0);
    pUpExperimental = upWeight / totalWeight;
    medianReturnExperimental = weightedQuantile(weighted, 0.5);
  }

  const closestDist = distances[0].dist;
  const historicalClosestDists = historicalClosestDistances(candidates, ETH_FEATURE_KEYS, stats);
  const closestDistPercentile = percentileRank(closestDist, historicalClosestDists);
  const isRegimeAnomaly = closestDistPercentile != null && closestDistPercentile >= 0.9;

  const trend = trendStrength(complete, 'eth_price');

  const curveRows = await getLatestCalibrationCurve(env, 'ETH', horizonHours);
  const calibratedPUp = applyCalibratedProbability(pUp, curveRows);

  const nowTs = Date.now();
  const features = Object.fromEntries(ETH_FEATURE_KEYS.map(k => [k, today[k]]));

  let insert = null;
  if (persist) {
    if (claimToken === null) {
      insert = await env.DB.prepare(
        `INSERT INTO eth_predictions
         (ts, target_ts, eth_price_at_prediction, p_up, n_analogs, median_analog_return, return_p25, return_p75, features_json,
          k_used, volatility_percentile, closest_analog_dist, is_regime_anomaly, p_up_experimental, median_return_experimental, horizon_hours,
          trend_strength, calibrated_p_up, model_version, git_commit_sha)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      ).bind(
        nowTs, nowTs + lagMs, today.eth_price, pUp, resolved.length, median, p25, p75, JSON.stringify(features),
        kAdaptive, volPercentile, closestDist, isRegimeAnomaly ? 1 : 0, pUpExperimental, medianReturnExperimental, horizonHours,
        trend, calibratedPUp, MODEL_VERSIONS.eth_core, currentGitSha(env)
      ).run();
    } else {
      insert = await env.DB.prepare(
        `INSERT INTO eth_predictions
         (ts, target_ts, eth_price_at_prediction, p_up, n_analogs, median_analog_return, return_p25, return_p75, features_json,
          k_used, volatility_percentile, closest_analog_dist, is_regime_anomaly, p_up_experimental, median_return_experimental, horizon_hours,
          trend_strength, calibrated_p_up, model_version, git_commit_sha)
         SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?
         FROM stale_refresh_claim WHERE coin = 'ETH' AND claim_token = ?`
      ).bind(
        nowTs, nowTs + lagMs, today.eth_price, pUp, resolved.length, median, p25, p75, JSON.stringify(features),
        kAdaptive, volPercentile, closestDist, isRegimeAnomaly ? 1 : 0, pUpExperimental, medianReturnExperimental, horizonHours,
        trend, calibratedPUp, MODEL_VERSIONS.eth_core, currentGitSha(env), claimToken
      ).run();
    }
  }

  return {
    ok: true, status: 'ok', prediction_id: insert ? insert.meta.last_row_id : null, persisted: persist, ts: nowTs, horizon_hours: horizonHours,
    p_up: Number(pUp.toFixed(3)), calibrated_p_up: Number(calibratedPUp.toFixed(3)), ...servedCoreP(Number(pUp.toFixed(3)), Number(calibratedPUp.toFixed(3))), trend_strength: Number(trend.toFixed(3)),
    n_analogs: resolved.length, median_analog_return_pct: Number(median.toFixed(2)),
    return_range_pct: [Number(p25.toFixed(2)), Number(p75.toFixed(2))], eth_price_now: today.eth_price, features,
    top_analogs: resolved.slice(0, 5).map(r => ({ date: new Date(r.analog_ts).toISOString().slice(0, 10), return_pct: Number(r.return_pct.toFixed(2)) })),
    regime_anomaly: isRegimeAnomaly,
    experimental: {
      k_used: kAdaptive, volatility_percentile: volPercentile != null ? Number(volPercentile.toFixed(2)) : null,
      p_up: pUpExperimental != null ? Number(pUpExperimental.toFixed(3)) : null,
      median_return_pct: medianReturnExperimental != null ? Number(medianReturnExperimental.toFixed(2)) : null,
      note: 'Adaptive-K + distance-weighted variant, logged in parallel — not yet trusted over the headline number above.',
    },
    note: isRegimeAnomaly
      ? `Today's setup doesn't closely resemble anything in ${candidates.length} days of history — the analogs behind this number are weaker matches than usual. Read with extra caution.`
      : `Based on the ${resolved.length} most similar days in ${candidates.length} days of history. Small sample — read as a rough lean and a plausible range, not a forecast. ETH's model has far less history than BTC/LINK right now — treat every number here as considerably less proven.`,
  };
}

// Fills in what actually happened for any prediction whose 24h horizon has
// passed but hasn't been resolved yet. This is the calibration loop — the
// part that actually lets the model be checked against reality over time.
async function backfillPredictions(env) {
  const { results: btcRows } = await env.DB.prepare(
    'SELECT ts, btc_price FROM btc_data ORDER BY ts ASC'
  ).all();
  const { results: unresolved } = await env.DB.prepare(
    'SELECT id, target_ts, btc_price_at_prediction FROM predictions WHERE realized_up IS NULL AND target_ts <= ?'
  ).bind(Date.now()).all();

  let resolvedCount = 0;
  for (const p of unresolved) {
    const match = nearestRow(btcRows, p.target_ts);
    if (!match) continue;
    const ret = (match.btc_price - p.btc_price_at_prediction) / p.btc_price_at_prediction * 100;
    await env.DB.prepare(
      'UPDATE predictions SET realized_btc_price=?, realized_return=?, realized_up=?, resolved_ts=? WHERE id=?'
    ).bind(match.btc_price, ret, ret > 0 ? 1 : 0, Date.now(), p.id).run();
    resolvedCount++;
  }
  return resolvedCount;
}

// Mirrors backfillPredictions exactly, same reasoning: this is the loop
// that actually lets ETH's model be checked against reality over time.
async function backfillEthPredictions(env) {
  const { results: ethRows } = await env.DB.prepare(
    'SELECT ts, eth_price FROM eth_data ORDER BY ts ASC'
  ).all();
  const { results: unresolved } = await env.DB.prepare(
    'SELECT id, target_ts, eth_price_at_prediction FROM eth_predictions WHERE realized_up IS NULL AND target_ts <= ?'
  ).bind(Date.now()).all();

  let resolvedCount = 0;
  for (const p of unresolved) {
    const match = nearestRow(ethRows, p.target_ts);
    if (!match) continue;
    const ret = (match.eth_price - p.eth_price_at_prediction) / p.eth_price_at_prediction * 100;
    await env.DB.prepare(
      'UPDATE eth_predictions SET realized_eth_price=?, realized_return=?, realized_up=?, resolved_ts=? WHERE id=?'
    ).bind(match.eth_price, ret, ret > 0 ? 1 : 0, Date.now(), p.id).run();
    resolvedCount++;
  }
  return resolvedCount;
}

// Challenger added below, mirroring linkPredictAndLog exactly --
// runChallengerPrediction was already fully coin-agnostic (confirmed by
// inspection: it only ever reads generic fields off coreResult, never
// anything BTC/LINK-specific), so no changes were needed to that function
// itself, only to this call site and the coin-to-table mappings a few
// other places incorrectly assumed only BTC/LINK would ever appear
// (backfillChallengerPredictions, getChallengerCalibration, and three
// route handlers all had a real bug: coin === 'LINK' ? ... : 'BTC' would
// have silently resolved ETH's data against BTC's price table).
async function ethPredictAndLog(env, horizonHours = 24, { allowWrite = false } = {}) {
  const resolvedCount = await backfillEthPredictions(env); // resolution is unconditional, same reasoning as predictAndLog
  const challengerResolvedCount = await backfillChallengerPredictions(env); // moved ahead of the claim, same reasoning as predictAndLog
  const { persist, claimToken } = await resolveWriteAuthorization(env, 'eth_data', 'ETH', allowWrite);
  if (persist) await logEthData(env, claimToken);
  const result = await runEthPrediction(env, horizonHours, { persist, claimToken });
  if (knnV2ShadowEnabled(env)) result.knn_v2_shadow = await runKnnV2Shadow(env, 'ETH', horizonHours, result);
  result.backfilled_this_call = resolvedCount;
  if (!challengerEnabled(env)) {
    result.challenger = { ok: true, status: 'paused', reason: 'CHALLENGER_ENABLED = "0"' };
    result.challenger_backfilled_this_call = challengerResolvedCount;
  } else try {
    const challengerResult = await runChallengerPrediction(env, {
      coin: 'ETH', horizonHours, priceTable: 'eth_data', priceCol: 'eth_price', priceNow: result.eth_price_now, coreResult: result,
    }, { persist, claimToken });
    result.challenger = challengerResult;
    result.challenger_backfilled_this_call = challengerResolvedCount;
  } catch (e) {
    result.challenger = { ok: false, error: String(e) };
  }
  return result;
}

// ============================================================
// Condition-Matched Selection layer ("the council build")
// ============================================================
// Direct build from a real 4-AI consultation (Claude architecture + Gemini's
// DCS-LA algorithm + ChatGPT's schema/significance design + Grok's catalyst-
// checking pattern reused for the "why" attachment). Selects which variant's
// prediction to trust RIGHT NOW, per coin/horizon, using Dynamic Classifier
// Selection with Local Class Accuracy (LCA) scoring -- not "who has the best
// recent accuracy globally" (the naive, explicitly-rejected approach this
// session already identified as reintroducing shallow number-chasing), but
// "among historical moments that looked like THIS one, which variant was
// actually right when it made THIS SAME directional call." Gated by a
// Bonferroni-corrected significance bar scaled to how many variants are
// actually being compared (never a flat six) -- multiple-testing correction
// borrowed directly from the Deflated Sharpe Ratio literature's core insight:
// comparing many things and picking the best inflates the winner's apparent
// edge even with zero real skill anywhere in the pool.

// Challenger pause (owner decision 2026-11-17). CHALLENGER_ENABLED = "0" stops NEW challenger predictions and the daily
// challenger calibration refresh, and removes the three challenger variants from selection (otherwise selection would
// keep scoring their last, stale row as "today's call"). Pending challenger rows still resolve; history is untouched.
// Unset or any other value = enabled (unchanged behaviour).
function challengerEnabled(env) { return String((env && env.CHALLENGER_ENABLED) ?? '1') !== '0'; }
function selectionVariantsFor(env, coin) {
  const defs = SELECTION_VARIANTS[coin];
  if (!defs || challengerEnabled(env)) return defs;
  return defs.filter(v => !v.key.startsWith('challenger_'));
}

// Registry: which variants exist for which coin.
const SELECTION_VARIANTS = {
  BTC: [
    { key: 'original', table: 'predictions', field: 'p_up', coinFilter: false },
    { key: 'experimental', table: 'predictions', field: 'p_up_experimental', coinFilter: false },
    { key: 'calibrated', table: 'predictions', field: 'calibrated_p_up', coinFilter: false },
    { key: 'challenger_flat', table: 'challenger_predictions', field: 'p_up_flat', coinFilter: true },
    { key: 'challenger_tilted', table: 'challenger_predictions', field: 'p_up_tilted', coinFilter: true },
    { key: 'challenger_calibrated', table: 'challenger_predictions', field: 'calibrated_p_up_flat', coinFilter: true },
  ],
  LINK: [
    { key: 'original', table: 'link_predictions', field: 'p_up', coinFilter: false },
    { key: 'experimental', table: 'link_predictions', field: 'p_up_experimental', coinFilter: false },
    { key: 'calibrated', table: 'link_predictions', field: 'calibrated_p_up', coinFilter: false },
    { key: 'challenger_flat', table: 'challenger_predictions', field: 'p_up_flat', coinFilter: true },
    { key: 'challenger_tilted', table: 'challenger_predictions', field: 'p_up_tilted', coinFilter: true },
    { key: 'challenger_calibrated', table: 'challenger_predictions', field: 'calibrated_p_up_flat', coinFilter: true },
  ],
  ETH: [
    { key: 'original', table: 'eth_predictions', field: 'p_up', coinFilter: false },
    { key: 'experimental', table: 'eth_predictions', field: 'p_up_experimental', coinFilter: false },
    { key: 'calibrated', table: 'eth_predictions', field: 'calibrated_p_up', coinFilter: false },
    { key: 'challenger_flat', table: 'challenger_predictions', field: 'p_up_flat', coinFilter: true },
    { key: 'challenger_tilted', table: 'challenger_predictions', field: 'p_up_tilted', coinFilter: true },
    { key: 'challenger_calibrated', table: 'challenger_predictions', field: 'calibrated_p_up_flat', coinFilter: true },
  ],
};
const SELECTION_MIN_HISTORY = 50; // matches Model Health's own recent/prior threshold, not a new number invented for this
const SELECTION_MIN_MATCHED = 3; // minimum same-direction neighborhood matches before a variant's LCA score is trusted at all
// One-sided critical z-values for alpha=0.05, Bonferroni-corrected for
// m=1..6 simultaneous comparisons. Exact standard-normal quantiles, not an
// approximation -- comparison count is bounded 1-6 by the variant registry
// above, so a small lookup table is more reliable than an inverse-CDF
// approximation function that could have its own subtle error.
const SELECTION_CRITICAL_Z = { 1: 1.6449, 2: 1.9600, 3: 2.1280, 4: 2.2414, 5: 2.3263, 6: 2.3940 };

function coreTableForCoin(coin) {
  return coin === 'BTC' ? 'predictions' : coin === 'LINK' ? 'link_predictions' : 'eth_predictions';
}

// Pure function -- takes already-fetched rows, computes LCA score for one
// variant against one neighborhood. Extracted separately from the D1-coupled
// orchestration below specifically so this, the actual statistical core, is
// unit-testable without mocking a database.
function computeLcaScore(variantRows, neighborhood, todaysCallUp, tolMs) {
  let numerator = 0, denominator = 0;
  for (const n of neighborhood) {
    const match = nearestRow(variantRows, n.ts, tolMs);
    if (!match) continue;
    const callUp = match.p_up >= 0.5;
    if (callUp !== todaysCallUp) continue; // LCA restricts to same-direction historical calls, per Gemini's formula
    denominator++;
    if ((match.p_up >= 0.5) === (match.realized_up === 1)) numerator++;
  }
  if (denominator < SELECTION_MIN_MATCHED) return null;
  return { lca: numerator / denominator, n_matched: denominator };
}

// Pure function -- given each eligible variant's LCA score, decides the
// winner and whether it clears the significance bar. Separated from the
// data-fetching orchestration for the same testability reason as above.
function decideSelection(scores) {
  if (!scores.length) return { chosen: null, clearedGate: false, winner: null, requiredMargin: null };
  const sorted = [...scores].sort((a, b) => b.lca - a.lca);
  const winner = sorted[0];
  const m = Math.min(6, Math.max(1, scores.length));
  const z = SELECTION_CRITICAL_Z[m];
  const requiredMargin = z * Math.sqrt(0.25 / winner.n_matched);
  const clearedGate = (winner.lca - 0.5) > requiredMargin;
  return { chosen: clearedGate ? winner.variant : 'original', clearedGate, winner, requiredMargin, m };
}

// =====================================================================
// ---- Subrequest-batching helpers, added to fix the Challenger cron
// persistence stall (2026-09-01) ----
//
// Root cause: SELECTION_VARIANTS-driven eligibility/scoring loops
// (selectBestVariant, logAnomalyGateExperiment, logMomentumSelectionExperiment)
// each independently ran ONE D1 query per variant for eligibility and
// another per ELIGIBLE variant for scoring. With 6 concurrent coin/horizon
// chains per 3h cron tick, each running all three of these loops plus
// core+challenger prediction generation, per-invocation D1 subrequest
// volume had grown (via ETH's challenger addition, the fencing-token
// backfill/claim overhead, and Experiments 1-3) to a point where the
// heaviest chains (BTC, whose core model does extra conditional-
// calibration work LINK/ETH don't) were failing to complete their
// Challenger insert -- confirmed by direct reproduction: fed real
// current production data, runChallengerPrediction itself never throws,
// so the failure has to be resource pressure from everything running
// alongside it in the same invocation, not a logic bug in that function.
//
// These two helpers collapse the N-queries-per-variant pattern into a
// small constant number of queries, with IDENTICAL WHERE conditions --
// same eligibility threshold, same resolved/non-null filtering, same
// rows ultimately handed to computeLcaScore. This is a pure
// round-trip-count reduction: given the same D1 contents, every caller
// gets back the exact same counts and the exact same variantRows arrays
// as the original per-variant loops. Verified side-by-side against the
// original loop logic in tests/challenger-cron-stall-fix.test.js.
// =====================================================================

// Replaces "one COUNT(*) query per variant" with one query returning all
// counts as named columns. Returns counts in the same order as `defs`.
async function fetchEligibilityCounts(env, defs, coin, horizonHours) {
  const parts = [];
  const params = [];
  defs.forEach((v, i) => {
    const whereCoin = v.coinFilter ? `coin = ? AND ` : '';
    parts.push(`(SELECT COUNT(*) FROM ${v.table} WHERE ${whereCoin}horizon_hours=? AND realized_up IS NOT NULL AND ${v.field} IS NOT NULL) as n${i}`);
    if (v.coinFilter) params.push(coin);
    params.push(horizonHours);
  });
  const row = await env.DB.prepare(`SELECT ${parts.join(', ')}`).bind(...params).first();
  return defs.map((v, i) => row[`n${i}`]);
}

// Replaces "one SELECT ts/field/realized_up query per variant" with one
// query per DISTINCT (table, coinFilter) pair among `defs` -- variants
// sharing a table (e.g. the 3 challenger_* variants all read from
// challenger_predictions) are fetched together, then split back out per
// variant in JS by filtering on that variant's own field being non-null,
// which is exactly what each variant's own WHERE clause did before.
// Returns a Map keyed by variant `key` -> array of {ts, p_up, realized_up},
// same shape and same rows the original per-variant query produced.
async function fetchVariantRowsByTable(env, defs, coin, horizonHours) {
  const groups = new Map(); // "table|coinFilter" -> variant defs sharing it
  for (const v of defs) {
    const groupKey = `${v.table}|${v.coinFilter ? 1 : 0}`;
    if (!groups.has(groupKey)) groups.set(groupKey, []);
    groups.get(groupKey).push(v);
  }
  const rowsByVariant = new Map();
  for (const variantsInGroup of groups.values()) {
    const { table, coinFilter } = variantsInGroup[0];
    const whereCoin = coinFilter ? `coin = ? AND ` : '';
    const fields = [...new Set(variantsInGroup.map(v => v.field))];
    const params = coinFilter ? [coin, horizonHours] : [horizonHours];
    const { results } = await env.DB.prepare(
      `SELECT ts, ${fields.join(', ')}, realized_up FROM ${table} WHERE ${whereCoin}horizon_hours=? AND realized_up IS NOT NULL ORDER BY ts ASC`
    ).bind(...params).all();
    for (const v of variantsInGroup) {
      rowsByVariant.set(v.key, results
        .filter(r => r[v.field] != null)
        .map(r => ({ ts: r.ts, p_up: r[v.field], realized_up: r.realized_up })));
    }
  }
  return rowsByVariant;
}

// =====================================================================
// ---- Selection provenance (2026-11) ----
//
// selection_decisions.chosen_p_up (and chosen_p_up_anomaly) store the
// chosen variant's p_up on its latest RESOLVED prediction at selection
// time, not the prediction of the cycle named by prediction_ts. This has
// been the behaviour since the selection layer was introduced (60729d8,
// 2026-08-17) and is documented in research/README.md (PR5a). Whether it
// is intended is an open owner decision; see
// research/evaluations/2026-11-09-chosen-p-up-semantics.md.
//
// Nothing about selection changes here. Each selection row gets one row in
// selection_provenance recording, without recalculating anything:
//   - which resolved prediction chosen_p_up came from (source_ts);
//   - the chosen variant's p_up for the cycle itself (cycle_p_up), read
//     from the row written for that cycle;
//   - what triggered the selection (scheduled tick, daily shadow job, or a
//     request that persisted a prediction).
// Existing tables and rows are untouched. Without the table (migration
// 0025 not applied) the recording is skipped. The cycle value is also
// added to the returned selection (cycle_p_up, cycle_p_up_ts). Never throws.
// =====================================================================
const SELECTION_SEMANTICS_VERSION = 'sel-v1: chosen_p_up = chosen variant p_up on its latest resolved prediction at selection time';
const SELECTION_PROVENANCE_RETRY_MS = 10 * 60 * 1000;
const CHALLENGER_CYCLE_WINDOW_MS = 15 * 60 * 1000; // challenger rows are written in the same chain, seconds after the core row
let selectionProvenanceUnavailableUntil = 0;

async function cycleValueForVariant(env, coin, horizonHours, predictionTs, variantKey) {
  const def = (SELECTION_VARIANTS[coin] || []).find((v) => v.key === variantKey);
  if (!def || predictionTs == null) return { p: null, ts: null };
  const row = def.coinFilter
    ? await env.DB.prepare(
      `SELECT ts, ${def.field} AS p FROM ${def.table} WHERE coin = ? AND horizon_hours = ? AND ts >= ? AND ts <= ? ORDER BY ts ASC LIMIT 1`
    ).bind(coin, horizonHours, predictionTs - 60000, predictionTs + CHALLENGER_CYCLE_WINDOW_MS).first()
    : await env.DB.prepare(
      `SELECT ts, ${def.field} AS p FROM ${def.table} WHERE horizon_hours = ? AND ts = ? LIMIT 1`
    ).bind(horizonHours, predictionTs).first();
  return row ? { p: row.p == null ? null : row.p, ts: row.ts } : { p: null, ts: null };
}

async function recordSelectionProvenance(env, selection_table, coin, horizonHours, result, trigger) {
  if (!env || !env.DB || env.SELECTION_PROVENANCE === '0') return false;
  if (!result || result.selection_row_id == null) return false; // nothing was inserted (early return or failure)
  const chosenVariant = selection_table === 'selection_decisions' ? result.chosen_variant : result.chosen_variant_anomaly;
  const predictionTs = result.prediction_ts;
  let cycle;
  try {
    // Also returned to the caller (additive response fields), so the dashboard can show the chosen
    // variant's prediction for this cycle without a further request.
    cycle = await cycleValueForVariant(env, coin, horizonHours, predictionTs, chosenVariant);
    result.cycle_p_up = cycle.p;
    result.cycle_p_up_ts = cycle.ts;
  } catch (err) {
    logBounded('error', '', ({ evt: 'selection_provenance_error', selection_table, where: 'cycle_value', error_message: String(err && err.message || err) }));
    return false;
  }
  if (Date.now() < selectionProvenanceUnavailableUntil) return false;
  try {
    const rowId = result.selection_row_id;
    await env.DB.prepare(
      `INSERT INTO selection_provenance (selection_table, selection_row_id, recorded_ts, coin, horizon_hours, prediction_ts, chosen_variant,
        chosen_p_up_source_ts, cycle_p_up, cycle_p_up_ts, selection_trigger, semantics_version)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
    ).bind(
      selection_table, rowId, Date.now(), coin, horizonHours, predictionTs, chosenVariant,
      result.chosen_p_up_source_ts != null ? result.chosen_p_up_source_ts : null, cycle.p, cycle.ts, trigger, SELECTION_SEMANTICS_VERSION
    ).run();
    return true;
  } catch (err) {
    if (/no such table/i.test(String(err && err.message || err))) selectionProvenanceUnavailableUntil = Date.now() + SELECTION_PROVENANCE_RETRY_MS;
    logBounded('error', '', ({ evt: 'selection_provenance_error', selection_table, error_message: String(err && err.message || err) }));
    return false;
  }
}

async function selectBestVariant(env, coin, horizonHours) {
  const variantDefs = selectionVariantsFor(env, coin);
  if (!variantDefs) return { ok: false, error: 'unknown coin' };
  const coreTable = coreTableForCoin(coin);

  // Step 1: eligibility. A variant must have its OWN 50+ resolved
  // predictions before it's even considered -- same bar Model Health
  // already uses, not a new one invented for this. One combined query
  // instead of one per variant -- see fetchEligibilityCounts's own
  // comment for why.
  const eligibilityCounts = await fetchEligibilityCounts(env, variantDefs, coin, horizonHours);
  const eligible = variantDefs.filter((v, i) => eligibilityCounts[i] >= SELECTION_MIN_HISTORY);
  if (!eligible.length) {
    return { ok: true, status: 'no_eligible_variants', chosen_variant: 'original', cleared_gate: false, reason: `No variant has ${SELECTION_MIN_HISTORY}+ resolved predictions yet -- defaulting to Original k-NN.` };
  }

  // Step 2: today's query condition, from the core table's own stored
  // features_json (already computed by the underlying model, not
  // recomputed here).
  const latestCore = await env.DB.prepare(
    `SELECT ts, features_json FROM ${coreTable} WHERE horizon_hours=? ORDER BY ts DESC LIMIT 1`
  ).bind(horizonHours).first();
  if (!latestCore || !latestCore.features_json) {
    return { ok: true, status: 'no_query_features', chosen_variant: 'original', cleared_gate: false, reason: 'No recent prediction with feature data to match a condition against.' };
  }
  let queryFeatures;
  try { queryFeatures = JSON.parse(latestCore.features_json); } catch { return { ok: true, status: 'bad_features', chosen_variant: 'original', cleared_gate: false, reason: 'Could not parse the latest feature vector.' }; }
  const featureKeys = Object.keys(queryFeatures);

  // Step 3: meta-neighborhood. The core table's own resolved history
  // (up to 300 most recent, well within D1's comfort zone at this scale)
  // defines the shared "condition timeline" every variant is matched
  // against -- the condition is a property of the MOMENT, not the variant.
  const { results: coreHistory } = await env.DB.prepare(
    `SELECT ts, features_json, realized_up FROM ${coreTable} WHERE horizon_hours=? AND realized_up IS NOT NULL AND features_json IS NOT NULL AND ts < ? ORDER BY ts DESC LIMIT 300`
  ).bind(horizonHours, latestCore.ts).all();
  if (coreHistory.length < 15) {
    return { ok: true, status: 'insufficient_meta_history', chosen_variant: 'original', cleared_gate: false, reason: `Only ${coreHistory.length} historical moments with feature data -- not enough to define a neighborhood yet.` };
  }

  const stats = {};
  for (const k of featureKeys) {
    const vals = [];
    for (const r of coreHistory) { try { const f = JSON.parse(r.features_json); if (f[k] != null) vals.push(f[k]); } catch {} }
    if (vals.length < 5) continue;
    const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
    const std = Math.sqrt(vals.reduce((a, b) => a + (b - mean) ** 2, 0) / vals.length) || 1;
    stats[k] = { mean, std };
  }
  const usableKeys = featureKeys.filter(k => stats[k]);

  const distances = coreHistory.map(r => {
    let feat;
    try { feat = JSON.parse(r.features_json); } catch { return null; }
    let d = 0;
    for (const k of usableKeys) {
      if (feat[k] == null || queryFeatures[k] == null) continue;
      const z1 = (queryFeatures[k] - stats[k].mean) / stats[k].std;
      const z2 = (feat[k] - stats[k].mean) / stats[k].std;
      d += (z1 - z2) ** 2;
    }
    return { ts: r.ts, dist: Math.sqrt(d) };
  }).filter(Boolean).sort((a, b) => a.dist - b.dist);

  // K_SEL per Gemini's guidance: literature standard [7,15], scaled to
  // available history rather than fixed, floored/ceilinged to that range.
  const kSel = Math.min(15, Math.max(7, Math.floor(distances.length / 10)));
  const neighborhood = distances.slice(0, kSel);
  const TOL_MS_META = 6 * 3600000; // 6h tolerance matching a variant's own prediction to a neighborhood timestamp

  // Step 4: LCA score per eligible variant. One query per distinct table
  // among the eligible variants instead of one per variant -- see
  // fetchVariantRowsByTable's own comment for why.
  const rowsByVariant = await fetchVariantRowsByTable(env, eligible, coin, horizonHours);
  const scores = [];
  for (const v of eligible) {
    const variantRows = rowsByVariant.get(v.key) || [];
    if (!variantRows.length) continue;
    const latestVariantRow = variantRows[variantRows.length - 1];
    const todaysCallUp = latestVariantRow.p_up >= 0.5;
    const scored = computeLcaScore(variantRows, neighborhood, todaysCallUp, TOL_MS_META);
    if (scored) scores.push({ variant: v.key, p_up: latestVariantRow.p_up, source_ts: latestVariantRow.ts, ...scored });
  }
  if (!scores.length) {
    return { ok: true, status: 'no_scorable_variants', chosen_variant: 'original', cleared_gate: false, reason: `No eligible variant had ${SELECTION_MIN_MATCHED}+ same-direction matches in the neighborhood -- defaulting to Original k-NN.` };
  }

  // Step 5: significance-gated decision.
  const decision = decideSelection(scores);
  const winnerScore = scores.find(s => s.variant === decision.winner.variant);
  const chosenScore = scores.find(s => s.variant === decision.chosen) || winnerScore;

  const reason = decision.clearedGate
    ? `${decision.winner.variant} locally outperformed (${(decision.winner.lca * 100).toFixed(0)}% correct on ${decision.winner.n_matched} same-direction matches among the ${kSel} most similar historical moments), clearing the significance bar for ${decision.m} variant(s) compared.`
    : `No variant's local edge cleared the significance bar (needed >${(decision.requiredMargin * 100).toFixed(1)}pts above 50%, best was ${decision.winner.variant} at +${((decision.winner.lca - 0.5) * 100).toFixed(1)}pts on n=${decision.winner.n_matched}) -- defaulting to Original k-NN.`;

  const ts = Date.now();
  const scoresJson = JSON.stringify(scores.map(s => ({ variant: s.variant, p_up: Number(s.p_up.toFixed(3)), lca: Number(s.lca.toFixed(3)), n_matched: s.n_matched })));
  const selectionInsert = await env.DB.prepare(
    `INSERT INTO selection_decisions (ts, coin, horizon_hours, chosen_variant, chosen_p_up, lca_score, comparison_count, corrected_alpha, cleared_gate, k_sel, neighborhood_json, reason, prediction_ts, scores_json)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  ).bind(
    ts, coin, horizonHours, decision.chosen, chosenScore ? chosenScore.p_up : null, decision.winner.lca, decision.m,
    0.05 / decision.m, decision.clearedGate ? 1 : 0, kSel,
    JSON.stringify(neighborhood.map(n => ({ ts: n.ts, dist: Number(n.dist.toFixed(3)) }))),
    reason, latestCore.ts, scoresJson
  ).run();

  return {
    ok: true, status: 'ok', coin, horizon_hours: horizonHours, chosen_variant: decision.chosen,
    chosen_p_up: chosenScore ? Number(chosenScore.p_up.toFixed(3)) : null,
    cleared_gate: decision.clearedGate, comparison_count: decision.m, k_sel: kSel,
    scores: scores.map(s => ({ variant: s.variant, p_up: Number(s.p_up.toFixed(3)), lca: Number(s.lca.toFixed(3)), n_matched: s.n_matched })),
    reason,
    // Additive provenance fields (2026-11); see "Selection provenance".
    selection_row_id: selectionInsert && selectionInsert.meta ? selectionInsert.meta.last_row_id : null,
    prediction_ts: latestCore.ts,
    chosen_p_up_source_ts: chosenScore && chosenScore.source_ts != null ? chosenScore.source_ts : null,
  };
}

// =====================================================================
// ---- Learning Roadmap §3, Experiment 2: softened selection gate under
// high anomaly (research-only, logged-only) ----
//
// Experiment 1 found that in high-anomaly regimes the core k-NN
// systematically under-performs the always-up baseline (largest clean
// sample: BTC 24h anomaly_trendpos_continuation, n=146/23 episodes,
// 32.2% accuracy vs 67.8% always-up). This raised the question of
// whether the Bonferroni significance gate is overly strict precisely
// when the core model is weakest and a variant switch would matter most.
//
// This experiment does NOT touch selectBestVariant, decideSelection,
// computeLcaScore, or any SELECTION_* constant in any way -- everything
// below is a separate, self-contained, logged-only alternative decision
// path. selectBestVariant's own source is not called, imported into, or
// refactored by any of this; the eligibility/neighborhood/scoring steps
// below are an INDEPENDENT re-implementation of the same four steps,
// duplicated rather than shared, specifically so selectBestVariant
// remains provably byte-identical and untouched -- the same "independent
// copy over shared dependency" choice already established elsewhere in
// this codebase when auditability matters more than avoiding
// duplication (see computeContextHashIndependently's own precedent).
//
// Option A chosen (softened margin), per the roadmap's own preference
// for clarity, over Option B (n_matched-only gate) -- not implementing
// both.
// =====================================================================

// The single softening knob for this experiment. Applied as a
// multiplier on TOP OF the existing Bonferroni-corrected required
// margin (SELECTION_CRITICAL_Z is read, never modified) -- not a new
// z-table, not a new alpha, just a documented scale-down of the same
// bar selectBestVariant already computes. 0.5 halves the bar: a
// reasonable INITIAL research parameter chosen for being easy to reason
// about and directly answering "does halving the bar change the
// outcome", not an empirically tuned or proven-optimal value -- same
// epistemic stance already taken for Experiment 1's 6h gap threshold.
// Entirely separate from every SELECTION_* production constant; never
// read by selectBestVariant or decideSelection.
const ANOMALY_GATE_MARGIN_FACTOR = 0.5;

// Pure. NOT a wrapper around decideSelection -- a fully separate
// function with the identical formula, scaled by marginFactor, so
// decideSelection itself is never called, imported, or modified by this
// experiment. This one function is the entire "softening" logic.
function decideSelectionSoftened(scores, marginFactor) {
  if (!scores.length) return { chosen: null, clearedGate: false, winner: null, requiredMargin: null, baseRequiredMargin: null };
  const sorted = [...scores].sort((a, b) => b.lca - a.lca);
  const winner = sorted[0];
  const m = Math.min(6, Math.max(1, scores.length));
  const z = SELECTION_CRITICAL_Z[m];
  const baseRequiredMargin = z * Math.sqrt(0.25 / winner.n_matched);
  const requiredMargin = baseRequiredMargin * marginFactor;
  const clearedGate = (winner.lca - 0.5) > requiredMargin;
  return { chosen: clearedGate ? winner.variant : 'original', clearedGate, winner, requiredMargin, baseRequiredMargin, m };
}

// Activates ONLY when the query prediction's is_regime_anomaly = 1 --
// for every other cycle this returns immediately and writes nothing.
// The absence of a row for a given ts/coin/horizon in
// selection_decisions_anomaly is itself fully reconstructible without
// any ambiguity: cross-reference that ts against the core table's own
// is_regime_anomaly column (already stored independently of this
// feature) to confirm it was 0.
//
// Never calls selectBestVariant and never writes to selection_decisions
// -- calling selectBestVariant again from here would itself create a
// second, redundant write to the PRODUCTION table on every cron cycle,
// exactly the kind of duplicate-row pollution earlier fixes on this
// branch were built to eliminate. This function's only write target is
// the new, separate selection_decisions_anomaly table.
//
// Any failure here is caught by the caller and must never affect the
// production predict/select cycle -- same resilience contract already
// established for Challenger.
//
// Scope restriction (2026-09-05): Experiment 2 restricted to BTC only,
// same guard pattern as Experiment 3's MOMENTUM_EXPERIMENT_COINS (PR #32)
// -- checked before any D1 query, computation, or write. Production
// predictions, Challenger, SELECTION_VARIANTS, selection_decisions, and
// normal learning/selection are completely unaffected for LINK and ETH;
// this guard only prevents them from entering this research-only
// anomaly-gate comparison. Part of the same 2026-09-05 change that
// reduces Cron Triggers back to the account's actual Workers Free
// budget (5 total account-wide; V1 already uses 3) by returning
// BTC+LINK+ETH production dispatch to one shared 3h cron trigger while
// cutting the two most expensive research-only passes (this one and
// Experiment 3) down to BTC only, rather than needing separate cron
// triggers per coin for research purposes.
const EXPERIMENT_2_COINS = ['BTC'];

async function logAnomalyGateExperiment(env, coin, horizonHours) {
  // Guard is the very first thing this function does -- LINK and ETH
  // return before any D1 query, computation, or write, for any horizon.
  if (!EXPERIMENT_2_COINS.includes(coin)) {
    return { ok: true, status: 'coin_not_in_experiment', logged: false };
  }

  const variantDefs = SELECTION_VARIANTS[coin];
  if (!variantDefs) return { ok: false, error: 'unknown coin' };
  const coreTable = coreTableForCoin(coin);

  const latestCore = await env.DB.prepare(
    `SELECT ts, features_json, is_regime_anomaly FROM ${coreTable} WHERE horizon_hours=? ORDER BY ts DESC LIMIT 1`
  ).bind(horizonHours).first();
  if (!latestCore || latestCore.is_regime_anomaly !== 1) {
    return { ok: true, status: 'not_anomalous_skip', logged: false };
  }
  if (!latestCore.features_json) {
    return { ok: true, status: 'no_query_features', logged: false };
  }
  let queryFeatures;
  try { queryFeatures = JSON.parse(latestCore.features_json); } catch { return { ok: true, status: 'bad_features', logged: false }; }
  const featureKeys = Object.keys(queryFeatures);

  const eligibilityCounts = await fetchEligibilityCounts(env, variantDefs, coin, horizonHours);
  const eligible = variantDefs.filter((v, i) => eligibilityCounts[i] >= SELECTION_MIN_HISTORY);
  if (!eligible.length) {
    return { ok: true, status: 'no_eligible_variants', logged: false };
  }

  const { results: coreHistory } = await env.DB.prepare(
    `SELECT ts, features_json, realized_up FROM ${coreTable} WHERE horizon_hours=? AND realized_up IS NOT NULL AND features_json IS NOT NULL AND ts < ? ORDER BY ts DESC LIMIT 300`
  ).bind(horizonHours, latestCore.ts).all();
  if (coreHistory.length < 15) {
    return { ok: true, status: 'insufficient_meta_history', logged: false };
  }

  const stats = {};
  for (const k of featureKeys) {
    const vals = [];
    for (const r of coreHistory) { try { const f = JSON.parse(r.features_json); if (f[k] != null) vals.push(f[k]); } catch {} }
    if (vals.length < 5) continue;
    const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
    const std = Math.sqrt(vals.reduce((a, b) => a + (b - mean) ** 2, 0) / vals.length) || 1;
    stats[k] = { mean, std };
  }
  const usableKeys = featureKeys.filter(k => stats[k]);

  const distances = coreHistory.map(r => {
    let feat;
    try { feat = JSON.parse(r.features_json); } catch { return null; }
    let d = 0;
    for (const k of usableKeys) {
      if (feat[k] == null || queryFeatures[k] == null) continue;
      const z1 = (queryFeatures[k] - stats[k].mean) / stats[k].std;
      const z2 = (feat[k] - stats[k].mean) / stats[k].std;
      d += (z1 - z2) ** 2;
    }
    return { ts: r.ts, dist: Math.sqrt(d) };
  }).filter(Boolean).sort((a, b) => a.dist - b.dist);

  const kSel = Math.min(15, Math.max(7, Math.floor(distances.length / 10)));
  const neighborhood = distances.slice(0, kSel);
  const TOL_MS_META = 6 * 3600000;

  const rowsByVariant = await fetchVariantRowsByTable(env, eligible, coin, horizonHours);
  const scores = [];
  for (const v of eligible) {
    const variantRows = rowsByVariant.get(v.key) || [];
    if (!variantRows.length) continue;
    const latestVariantRow = variantRows[variantRows.length - 1];
    const todaysCallUp = latestVariantRow.p_up >= 0.5;
    const scored = computeLcaScore(variantRows, neighborhood, todaysCallUp, TOL_MS_META);
    if (scored) scores.push({ variant: v.key, p_up: latestVariantRow.p_up, source_ts: latestVariantRow.ts, ...scored });
  }
  if (!scores.length) {
    return { ok: true, status: 'no_scorable_variants', logged: false };
  }

  const decision = decideSelectionSoftened(scores, ANOMALY_GATE_MARGIN_FACTOR);
  const chosenScore = scores.find(s => s.variant === decision.chosen) || decision.winner;
  const scoresJson = JSON.stringify(scores.map(s => ({ variant: s.variant, p_up: Number(s.p_up.toFixed(3)), lca: Number(s.lca.toFixed(3)), n_matched: s.n_matched })));
  const reason = decision.clearedGate
    ? `[SOFTENED x${ANOMALY_GATE_MARGIN_FACTOR}] ${decision.winner.variant} cleared the softened bar (needed >${(decision.requiredMargin * 100).toFixed(1)}pts, base bar was >${(decision.baseRequiredMargin * 100).toFixed(1)}pts) on n=${decision.winner.n_matched}.`
    : `[SOFTENED x${ANOMALY_GATE_MARGIN_FACTOR}] No variant cleared even the softened bar (needed >${(decision.requiredMargin * 100).toFixed(1)}pts, base bar was >${(decision.baseRequiredMargin * 100).toFixed(1)}pts, best was ${decision.winner.variant} at +${((decision.winner.lca - 0.5) * 100).toFixed(1)}pts on n=${decision.winner.n_matched}).`;

  const anomalyTs = Date.now();
  const anomalyInsert = await env.DB.prepare(
    `INSERT INTO selection_decisions_anomaly
     (ts, coin, horizon_hours, prediction_ts, is_regime_anomaly, margin_factor, chosen_variant_anomaly, chosen_p_up_anomaly, lca_score_anomaly, comparison_count_anomaly, base_required_margin, required_margin_anomaly, cleared_gate_anomaly, k_sel_anomaly, reason_anomaly, scores_json_anomaly)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  ).bind(
    anomalyTs, coin, horizonHours, latestCore.ts, 1, ANOMALY_GATE_MARGIN_FACTOR,
    decision.chosen, chosenScore ? chosenScore.p_up : null, decision.winner.lca, decision.m,
    decision.baseRequiredMargin, decision.requiredMargin, decision.clearedGate ? 1 : 0, kSel, reason, scoresJson
  ).run();

  return {
    ok: true, status: 'logged', logged: true, coin, horizon_hours: horizonHours,
    chosen_variant_anomaly: decision.chosen, cleared_gate_anomaly: decision.clearedGate,
    margin_factor: ANOMALY_GATE_MARGIN_FACTOR, reason,
    // Additive provenance fields (2026-11); see "Selection provenance".
    selection_row_id: anomalyInsert && anomalyInsert.meta ? anomalyInsert.meta.last_row_id : null,
    prediction_ts: latestCore.ts,
    chosen_p_up_source_ts: chosenScore && chosenScore.source_ts != null ? chosenScore.source_ts : null,
  };
}

// =====================================================================
// ---- Learning Roadmap §3, Experiment 3 correction: challenger_momentum
// parallel scoring (research-only, logged-only, decision-free) ----
//
// Audit finding on the original PR #24: adding challenger_momentum
// directly into SELECTION_VARIANTS made it a live production selection
// candidate -- selectBestVariant() could actually choose it -- while
// simultaneously leaving decideSelection's m = Math.min(6, ...) clamp
// in place, which silently under-corrects the Bonferroni bar the moment
// a 7th variant becomes eligible (the clamp reports "6 compared" even
// when 7 really were). SELECTION_VARIANTS has been reverted to exactly
// the original 6 entries per coin; challenger_momentum is deliberately
// NOT in that registry, so selectBestVariant, decideSelection, and
// Experiment 2's logAnomalyGateExperiment (which reads the same
// registry) are all back to seeing only the 6 they were audited against.
//
// This function is the replacement: an independent, duplicated
// re-implementation (same "independent copy over shared dependency"
// precedent as Experiment 2) that scores challenger_momentum ALONGSIDE
// the 6 production variants for comparison purposes only. It deliberately
// does NOT compute a Bonferroni-gated chosen/cleared_gate verdict for the
// 7-way comparison -- doing that correctly requires its own critical
// z-value for m=7, and per the audit's own guidance, extending the
// Bonferroni machinery to genuinely support 7+ variants belongs to a
// future, separately audited experiment IF momentum is ever intentionally
// promoted to selection-eligible. Bundling that silently into this fix
// would repeat the exact mistake being corrected. Until then, this stays
// strictly descriptive: where would momentum have ranked, next to what
// production actually chose.
// =====================================================================

// Standalone -- deliberately NOT part of SELECTION_VARIANTS. Same shape
// as the other challenger_* entries so it can reuse computeLcaScore
// unmodified, but kept out of the shared registry so nothing that reads
// SELECTION_VARIANTS (selectBestVariant, decideSelection,
// logAnomalyGateExperiment) can ever see or select it.
const MOMENTUM_EXPERIMENT_VARIANT = { key: 'challenger_momentum', table: 'challenger_predictions', field: 'p_up_momentum', coinFilter: true };

// Scope change (2026-09-02): ETH removed from Experiment 3 specifically.
// Production predictions, Challenger predictions, SELECTION_VARIANTS,
// selection_decisions, normal learning/selection, and the production
// cron are completely unaffected for ETH -- this constant only gates
// entry into the research-only momentum comparison below. BTC and LINK
// are unchanged.
// Scope restriction (2026-09-05): further narrowed from ['BTC','LINK']
// (PR #32) to BTC only, same reasoning -- see EXPERIMENT_2_COINS's own
// comment for the full context (Cron Trigger account budget).
const MOMENTUM_EXPERIMENT_COINS = ['BTC'];

// Never calls selectBestVariant or decideSelection, never writes to
// selection_decisions or selection_decisions_anomaly -- its only write
// target is the new, separate selection_decisions_momentum table. Any
// failure here is caught by the caller and must never affect the
// production predict/select cycle, same resilience contract as
// Experiment 2.
async function logMomentumSelectionExperiment(env, coin, horizonHours) {
  // Guard is the very first thing this function does -- ETH returns
  // before any D1 query, computation, ranking, or write, for any
  // horizon. This is the sole change implementing the Experiment 3
  // scope reduction; nothing else in this function is touched.
  if (!MOMENTUM_EXPERIMENT_COINS.includes(coin)) {
    return { ok: true, status: 'coin_not_in_experiment', logged: false };
  }

  const productionVariants = SELECTION_VARIANTS[coin];
  if (!productionVariants) return { ok: false, error: 'unknown coin' };
  const coreTable = coreTableForCoin(coin);
  // The 6 production variants plus momentum, for THIS diagnostic only --
  // a fresh array, never assigned back into SELECTION_VARIANTS.
  const experimentVariants = [...productionVariants, MOMENTUM_EXPERIMENT_VARIANT];

  const eligibilityCounts = await fetchEligibilityCounts(env, experimentVariants, coin, horizonHours);
  const eligible = experimentVariants.filter((v, i) => eligibilityCounts[i] >= SELECTION_MIN_HISTORY);
  if (!eligible.find(v => v.key === 'challenger_momentum')) {
    return { ok: true, status: 'momentum_not_eligible', logged: false };
  }

  const latestCore = await env.DB.prepare(
    `SELECT ts, features_json FROM ${coreTable} WHERE horizon_hours=? ORDER BY ts DESC LIMIT 1`
  ).bind(horizonHours).first();
  if (!latestCore || !latestCore.features_json) {
    return { ok: true, status: 'no_query_features', logged: false };
  }
  let queryFeatures;
  try { queryFeatures = JSON.parse(latestCore.features_json); } catch { return { ok: true, status: 'bad_features', logged: false }; }
  const featureKeys = Object.keys(queryFeatures);

  const { results: coreHistory } = await env.DB.prepare(
    `SELECT ts, features_json, realized_up FROM ${coreTable} WHERE horizon_hours=? AND realized_up IS NOT NULL AND features_json IS NOT NULL AND ts < ? ORDER BY ts DESC LIMIT 300`
  ).bind(horizonHours, latestCore.ts).all();
  if (coreHistory.length < 15) {
    return { ok: true, status: 'insufficient_meta_history', logged: false };
  }

  const stats = {};
  for (const k of featureKeys) {
    const vals = [];
    for (const r of coreHistory) { try { const f = JSON.parse(r.features_json); if (f[k] != null) vals.push(f[k]); } catch {} }
    if (vals.length < 5) continue;
    const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
    const std = Math.sqrt(vals.reduce((a, b) => a + (b - mean) ** 2, 0) / vals.length) || 1;
    stats[k] = { mean, std };
  }
  const usableKeys = featureKeys.filter(k => stats[k]);

  const distances = coreHistory.map(r => {
    let feat;
    try { feat = JSON.parse(r.features_json); } catch { return null; }
    let d = 0;
    for (const k of usableKeys) {
      if (feat[k] == null || queryFeatures[k] == null) continue;
      const z1 = (queryFeatures[k] - stats[k].mean) / stats[k].std;
      const z2 = (feat[k] - stats[k].mean) / stats[k].std;
      d += (z1 - z2) ** 2;
    }
    return { ts: r.ts, dist: Math.sqrt(d) };
  }).filter(Boolean).sort((a, b) => a.dist - b.dist);

  const kSel = Math.min(15, Math.max(7, Math.floor(distances.length / 10)));
  const neighborhood = distances.slice(0, kSel);
  const TOL_MS_META = 6 * 3600000;

  // Step 4: LCA score per eligible variant, INCLUDING momentum -- this is
  // the "scored in parallel" part. Reuses computeLcaScore unmodified.
  const rowsByVariant = await fetchVariantRowsByTable(env, eligible, coin, horizonHours);
  const scores = [];
  for (const v of eligible) {
    const variantRows = rowsByVariant.get(v.key) || [];
    if (!variantRows.length) continue;
    const latestVariantRow = variantRows[variantRows.length - 1];
    const todaysCallUp = latestVariantRow.p_up >= 0.5;
    const scored = computeLcaScore(variantRows, neighborhood, todaysCallUp, TOL_MS_META);
    if (scored) scores.push({ variant: v.key, p_up: latestVariantRow.p_up, ...scored });
  }
  const momentumScore = scores.find(s => s.variant === 'challenger_momentum');
  if (!momentumScore) {
    return { ok: true, status: 'momentum_not_scorable', logged: false };
  }

  // Descriptive ranking only -- no significance gate, no "chosen" verdict.
  const ranked = [...scores].sort((a, b) => b.lca - a.lca);
  const momentumRank = ranked.findIndex(s => s.variant === 'challenger_momentum') + 1;

  // What production actually chose this same cycle, for side-by-side
  // comparison -- read, never recomputed, so this can't drift from what
  // selectBestVariant really decided.
  const productionRow = await env.DB.prepare(
    `SELECT chosen_variant, chosen_p_up, lca_score FROM selection_decisions WHERE coin=? AND horizon_hours=? ORDER BY ts DESC LIMIT 1`
  ).bind(coin, horizonHours).first();

  const scoresJson = JSON.stringify(scores.map(s => ({ variant: s.variant, p_up: Number(s.p_up.toFixed(3)), lca: Number(s.lca.toFixed(3)), n_matched: s.n_matched })));
  const ts = Date.now();
  await env.DB.prepare(
    `INSERT INTO selection_decisions_momentum
     (ts, coin, horizon_hours, prediction_ts, momentum_p_up, momentum_lca, momentum_n_matched, momentum_rank, total_scored, production_chosen_variant, production_chosen_p_up, production_chosen_lca, k_sel, scores_json)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  ).bind(
    ts, coin, horizonHours, latestCore.ts, momentumScore.p_up, momentumScore.lca, momentumScore.n_matched, momentumRank, scores.length,
    productionRow ? productionRow.chosen_variant : null, productionRow ? productionRow.chosen_p_up : null, productionRow ? productionRow.lca_score : null,
    kSel, scoresJson
  ).run();

  return {
    ok: true, status: 'logged', logged: true, coin, horizon_hours: horizonHours,
    momentum_lca: Number(momentumScore.lca.toFixed(3)), momentum_rank: momentumRank, total_scored: scores.length,
    production_chosen_variant: productionRow ? productionRow.chosen_variant : null,
  };
}

// Read-only. Serves the frontend's display route (GET /select-variant)
// WITHOUT recomputing anything -- was previously calling selectBestVariant
// directly, which meant every single page view re-ran the full live k-NN
// computation AND wrote a fresh row to selection_decisions, indistinguishable
// from a real prediction-triggered selection. selectBestVariant itself is
// unchanged and still called directly (compute + write) immediately after a
// new prediction from /predict, /link-predict, /eth-predict -- that write is
// legitimate and necessary there. This function only reads what's already
// there.
async function getLatestSelection(env, coin, horizonHours) {
  const row = await env.DB.prepare(
    `SELECT * FROM selection_decisions WHERE coin=? AND horizon_hours=? ORDER BY ts DESC LIMIT 1`
  ).bind(coin, horizonHours).first();

  if (!row) {
    return { ok: true, status: 'no_selection_yet', chosen_variant: 'original', cleared_gate: false, reason: 'No selection has been computed yet for this coin/horizon -- one will be written the next time a real prediction runs.' };
  }

  let scores = [];
  try { scores = row.scores_json ? JSON.parse(row.scores_json) : []; } catch { /* older row predates scores_json -- empty, not fabricated */ }

  return {
    ok: true, status: 'ok', coin: row.coin, horizon_hours: row.horizon_hours, chosen_variant: row.chosen_variant,
    chosen_p_up: row.chosen_p_up, cleared_gate: !!row.cleared_gate, comparison_count: row.comparison_count, k_sel: row.k_sel,
    scores, reason: row.reason, ts: row.ts,
  };
}

async function getCalibration(env, horizonHours = 24) {
  const { results } = await env.DB.prepare(
    'SELECT p_up, realized_up, p_up_experimental FROM predictions WHERE realized_up IS NOT NULL AND horizon_hours = ?'
  ).bind(horizonHours).all();
  const n = results.length;
  if (n === 0) return { ok: true, n_resolved: 0, note: `No resolved ${horizonHours}h predictions yet.` };

  const accuracy = results.filter(r => (r.p_up >= 0.5) === (r.realized_up === 1)).length / n;
  const brier = results.reduce((s, r) => s + (r.p_up - r.realized_up) ** 2, 0) / n;

  const upRate = results.filter(r => r.realized_up === 1).length / n;
  const brierAlways5050 = 0.25;
  const brierAlwaysBaseRate = results.reduce((s, r) => s + (upRate - r.realized_up) ** 2, 0) / n;
  const bestNaiveBrier = Math.min(brierAlways5050, brierAlwaysBaseRate);
  const beatsNaiveBaseline = brier < bestNaiveBrier;

  // The tracker for the adaptive-K/weighted-distance experiment: only
  // meaningful once enough resolved predictions actually have an
  // experimental value logged (early predictions, before this was built,
  // won't). Reports "not enough data yet" honestly rather than a number
  // built on a handful of rows.
  const withExperimental = results.filter(r => r.p_up_experimental != null);
  let experimentalComparison = { available: false, note: 'Not enough resolved predictions with the experimental variant logged yet.' };
  if (withExperimental.length >= 20) {
    const nExp = withExperimental.length;
    const accuracyExp = withExperimental.filter(r => (r.p_up_experimental >= 0.5) === (r.realized_up === 1)).length / nExp;
    const brierExp = withExperimental.reduce((s, r) => s + (r.p_up_experimental - r.realized_up) ** 2, 0) / nExp;
    const brierOrigSameSet = withExperimental.reduce((s, r) => s + (r.p_up - r.realized_up) ** 2, 0) / nExp;
    experimentalComparison = {
      available: true,
      n_resolved: nExp,
      accuracy_experimental: Number(accuracyExp.toFixed(3)),
      brier_experimental: Number(brierExp.toFixed(3)),
      brier_original_same_set: Number(brierOrigSameSet.toFixed(3)),
      experimental_wins: brierExp < brierOrigSameSet,
      note: brierExp < brierOrigSameSet
        ? 'The adaptive-K/weighted variant is currently outperforming the original on the same set of days — worth considering promoting it, but check this again once n is larger.'
        : 'The original fixed-K/unweighted approach is still doing as well or better — no reason to switch yet.',
    };
  }

  return {
    ok: true,
    n_resolved: n,
    accuracy: Number(accuracy.toFixed(3)),
    brier_score: Number(brier.toFixed(3)),
    historical_up_rate: Number(upRate.toFixed(3)),
    brier_baseline_5050: brierAlways5050,
    brier_baseline_up_rate: Number(brierAlwaysBaseRate.toFixed(3)),
    beats_naive_baseline: beatsNaiveBaseline,
    experimental_vs_original: experimentalComparison,
    note: n < 20
      ? `Only ${n} resolved predictions — this comparison is noise at this size, not a real verdict yet. Revisit past ~20-30.`
      : beatsNaiveBaseline
        ? `Beats the best naive baseline (${bestNaiveBrier.toFixed(3)}) — there's a real, if modest, edge here.`
        : `Does NOT beat the best naive baseline (${bestNaiveBrier.toFixed(3)}) — right now a constant guess would have done as well or better. Worth taking seriously, not explaining away.`,
  };
}

// Mirrors getCalibration exactly, scoped to eth_predictions.
async function getEthCalibration(env, horizonHours = 24) {
  const { results } = await env.DB.prepare(
    'SELECT p_up, realized_up, p_up_experimental FROM eth_predictions WHERE realized_up IS NOT NULL AND horizon_hours = ?'
  ).bind(horizonHours).all();
  const n = results.length;
  if (n === 0) return { ok: true, n_resolved: 0, note: `No resolved ETH ${horizonHours}h predictions yet — the model is brand new, this is expected.` };

  const accuracy = results.filter(r => (r.p_up >= 0.5) === (r.realized_up === 1)).length / n;
  const brier = results.reduce((s, r) => s + (r.p_up - r.realized_up) ** 2, 0) / n;

  const upRate = results.filter(r => r.realized_up === 1).length / n;
  const brierAlways5050 = 0.25;
  const brierAlwaysBaseRate = results.reduce((s, r) => s + (upRate - r.realized_up) ** 2, 0) / n;
  const bestNaiveBrier = Math.min(brierAlways5050, brierAlwaysBaseRate);
  const beatsNaiveBaseline = brier < bestNaiveBrier;

  const withExperimental = results.filter(r => r.p_up_experimental != null);
  let experimentalComparison = { available: false, note: 'Not enough resolved predictions with the experimental variant logged yet.' };
  if (withExperimental.length >= 20) {
    const nExp = withExperimental.length;
    const accuracyExp = withExperimental.filter(r => (r.p_up_experimental >= 0.5) === (r.realized_up === 1)).length / nExp;
    const brierExp = withExperimental.reduce((s, r) => s + (r.p_up_experimental - r.realized_up) ** 2, 0) / nExp;
    const brierOrigSameSet = withExperimental.reduce((s, r) => s + (r.p_up - r.realized_up) ** 2, 0) / nExp;
    experimentalComparison = {
      available: true, n_resolved: nExp,
      accuracy_experimental: Number(accuracyExp.toFixed(3)), brier_experimental: Number(brierExp.toFixed(3)),
      brier_original_same_set: Number(brierOrigSameSet.toFixed(3)), experimental_wins: brierExp < brierOrigSameSet,
      note: brierExp < brierOrigSameSet
        ? 'The adaptive-K/weighted variant is currently outperforming the original on the same set of days.'
        : 'The original fixed-K/unweighted approach is still doing as well or better.',
    };
  }

  return {
    ok: true, n_resolved: n, accuracy: Number(accuracy.toFixed(3)), brier_score: Number(brier.toFixed(3)),
    historical_up_rate: Number(upRate.toFixed(3)), brier_baseline_5050: brierAlways5050,
    brier_baseline_up_rate: Number(brierAlwaysBaseRate.toFixed(3)), beats_naive_baseline: beatsNaiveBaseline,
    experimental_vs_original: experimentalComparison,
    note: n < 20
      ? `Only ${n} resolved predictions — this is noise at this size, not a real verdict. ETH's model is new; expect this for a while.`
      : beatsNaiveBaseline
        ? `Beats the best naive baseline (${bestNaiveBrier.toFixed(3)}) — a real, if modest, edge.`
        : `Does NOT beat the best naive baseline (${bestNaiveBrier.toFixed(3)}) — a constant guess would currently do as well or better.`,
  };
}

// Mirrors getCalibrationHistory exactly, scoped to eth_predictions.
async function getEthCalibrationHistory(env, horizonHours = 24) {
  const { results } = await env.DB.prepare(
    'SELECT resolved_ts, p_up, p_up_experimental, calibrated_p_up, realized_up FROM eth_predictions WHERE realized_up IS NOT NULL AND horizon_hours = ? ORDER BY resolved_ts ASC'
  ).bind(horizonHours).all();
  let sumOrig = 0, nOrig = 0, sumExp = 0, nExp = 0, sumCal = 0, nCal = 0;
  let correctOrig = 0, correctExp = 0, correctCal = 0;
  const points = results.map(r => {
    sumOrig += (r.p_up - r.realized_up) ** 2;
    nOrig++;
    if ((r.p_up > 0.5) === (r.realized_up === 1)) correctOrig++;
    if (r.p_up_experimental != null) {
      sumExp += (r.p_up_experimental - r.realized_up) ** 2;
      nExp++;
      if ((r.p_up_experimental > 0.5) === (r.realized_up === 1)) correctExp++;
    }
    if (r.calibrated_p_up != null) {
      sumCal += (r.calibrated_p_up - r.realized_up) ** 2;
      nCal++;
      if ((r.calibrated_p_up > 0.5) === (r.realized_up === 1)) correctCal++;
    }
    return {
      ts: r.resolved_ts,
      brier_original: Number((sumOrig / nOrig).toFixed(4)), n_original: nOrig, accuracy_original: Number((correctOrig / nOrig).toFixed(3)),
      brier_experimental: nExp > 0 ? Number((sumExp / nExp).toFixed(4)) : null, n_experimental: nExp, accuracy_experimental: nExp > 0 ? Number((correctExp / nExp).toFixed(3)) : null,
      brier_calibrated: nCal > 0 ? Number((sumCal / nCal).toFixed(4)) : null, n_calibrated: nCal, accuracy_calibrated: nCal > 0 ? Number((correctCal / nCal).toFixed(3)) : null,
    };
  });
  return { ok: true, points, naive_baseline_5050: 0.25 };
}

// Expanding cumulative Brier score over time — deliberately NOT another
// single snapshot number. The point is to see whether an apparent edge
// (like the experimental variant's early lead) is stable as more data
// comes in, or was a fluke from one market stretch — exactly the trap the
// V1 Track Record tile fell into (a 99% "hit rate" that just reflected one
// persistent-trend period, never actually tested against a reversal).
// Each point is "the Brier score using every resolved prediction up to and
// including this one," so early noise settles as the line matures instead
// of being judged on a single cherry-pickable snapshot.
async function getCalibrationHistory(env, horizonHours = 24) {
  const { results } = await env.DB.prepare(
    'SELECT resolved_ts, p_up, p_up_experimental, calibrated_p_up, calibrated_conditional_p_up, realized_up FROM predictions WHERE realized_up IS NOT NULL AND horizon_hours = ? ORDER BY resolved_ts ASC'
  ).bind(horizonHours).all();

  // Accuracy tracking added alongside the existing Brier tracking (not a
  // replacement) — for the Lab tab's combined multi-model history chart,
  // which needs the same metric (accuracy%) across k-NN and Challenger to
  // be comparable on one axis. Brier stays as the primary calibration
  // metric everywhere else that already reads this endpoint.
  //
  // calibrated_p_up scored here for the first time — it's been computed
  // and stored on every prediction for a while, but nothing ever actually
  // tracked whether it performs any differently from the raw p_up it's
  // derived from. Direct build for the "must adjust based on accumulated
  // experience, and prove it before it's trusted" goal — this is the
  // proving, not an assumption that it already helps.
  //
  // calibrated_conditional_p_up scored the same way, from its first
  // prediction on — direct build from the confirmed finding that global
  // decile calibration blends two populations with opposite calibration
  // needs. This is the actual test of whether condition-matching that
  // fixes it, not an assumption it does.
  let sumOrig = 0, nOrig = 0, sumExp = 0, nExp = 0, sumCal = 0, nCal = 0, sumCondCal = 0, nCondCal = 0;
  let correctOrig = 0, correctExp = 0, correctCal = 0, correctCondCal = 0;
  const points = results.map(r => {
    sumOrig += (r.p_up - r.realized_up) ** 2;
    nOrig++;
    if ((r.p_up > 0.5) === (r.realized_up === 1)) correctOrig++;
    if (r.p_up_experimental != null) {
      sumExp += (r.p_up_experimental - r.realized_up) ** 2;
      nExp++;
      if ((r.p_up_experimental > 0.5) === (r.realized_up === 1)) correctExp++;
    }
    if (r.calibrated_p_up != null) {
      sumCal += (r.calibrated_p_up - r.realized_up) ** 2;
      nCal++;
      if ((r.calibrated_p_up > 0.5) === (r.realized_up === 1)) correctCal++;
    }
    if (r.calibrated_conditional_p_up != null) {
      sumCondCal += (r.calibrated_conditional_p_up - r.realized_up) ** 2;
      nCondCal++;
      if ((r.calibrated_conditional_p_up > 0.5) === (r.realized_up === 1)) correctCondCal++;
    }
    return {
      ts: r.resolved_ts,
      brier_original: Number((sumOrig / nOrig).toFixed(4)),
      n_original: nOrig,
      accuracy_original: Number((correctOrig / nOrig).toFixed(3)),
      brier_experimental: nExp > 0 ? Number((sumExp / nExp).toFixed(4)) : null,
      n_experimental: nExp,
      accuracy_experimental: nExp > 0 ? Number((correctExp / nExp).toFixed(3)) : null,
      brier_calibrated: nCal > 0 ? Number((sumCal / nCal).toFixed(4)) : null,
      n_calibrated: nCal,
      accuracy_calibrated: nCal > 0 ? Number((correctCal / nCal).toFixed(3)) : null,
      brier_calibrated_conditional: nCondCal > 0 ? Number((sumCondCal / nCondCal).toFixed(4)) : null,
      n_calibrated_conditional: nCondCal,
      accuracy_calibrated_conditional: nCondCal > 0 ? Number((correctCondCal / nCondCal).toFixed(3)) : null,
    };
  });
  return { ok: true, points, naive_baseline_5050: 0.25 };
}

// Rebuilds the decile calibration curve for one coin/horizon from every
// currently-resolved prediction, replacing the previous batch for that
// coin/horizon (old rows kept under their own computed_ts for history,
// getLatestCalibrationCurve only ever reads the newest batch). Cheap and
// safe to call manually — cron runs it once daily (see scheduled()).
async function refreshCalibrationCurve(env, coin, horizonHours) {
  // Explicit per-coin mapping, not a binary ternary — a ternary defaulting
  // anything-not-LINK to 'predictions' would have silently pointed ETH at
  // BTC's own table, corrupting ETH's calibration curve with BTC's data.
  const table = coin === 'LINK' ? 'link_predictions' : coin === 'ETH' ? 'eth_predictions' : 'predictions';
  const { results } = await env.DB.prepare(
    `SELECT p_up, realized_up FROM ${table} WHERE realized_up IS NOT NULL AND horizon_hours = ?`
  ).bind(horizonHours).all();
  if (results.length < 20) {
    return { ok: true, coin, horizon_hours: horizonHours, status: 'insufficient_data', n_resolved: results.length, min_required: 20 };
  }
  const curve = buildCalibrationCurve(results);
  const computedTs = Date.now();
  for (const row of curve) {
    await env.DB.prepare(
      `INSERT INTO calibration_curve (coin, horizon_hours, decile, predicted_p_up_mid, empirical_up_rate, n_samples, computed_ts)
       VALUES (?,?,?,?,?,?,?)`
    ).bind(coin, horizonHours, row.decile, row.predicted_p_up_mid, row.empirical_up_rate, row.n_samples, computedTs).run();
  }
  return { ok: true, coin, horizon_hours: horizonHours, status: 'ok', n_resolved: results.length, n_buckets: curve.length, computed_ts: computedTs };
}

// =====================================================================
// ---- Continuous-Learning Engine: daily audit metrics ----
// See .ai/DAILY_AUDIT.md and .ai/DATA_CONTRACT.md for the contract this
// implements. Pure, unit-testable functions below; D1-coupled
// orchestration (buildDailyReport) further down. Nothing here writes to
// or alters predictions/link_predictions/eth_predictions/challenger_predictions
// — this is a read-only measurement layer over data those models already
// produced.
// =====================================================================

const LEARNING_MIN_SAMPLE = 20; // same bar refreshCalibrationCurve already uses -- not a new threshold invented for this

function computeBrierScore(rows) {
  if (!rows.length) return null;
  const sum = rows.reduce((s, r) => s + (r.p - r.realized_up) ** 2, 0);
  return sum / rows.length;
}

function computeLogLoss(rows) {
  if (!rows.length) return null;
  const EPS = 1e-9;
  const sum = rows.reduce((s, r) => {
    const p = Math.min(1 - EPS, Math.max(EPS, r.p));
    return s - (r.realized_up * Math.log(p) + (1 - r.realized_up) * Math.log(1 - p));
  }, 0);
  return sum / rows.length;
}

function computeDirectionalAccuracy(rows) {
  if (!rows.length) return null;
  const correct = rows.filter(r => (r.p >= 0.5 ? 1 : 0) === r.realized_up).length;
  return correct / rows.length;
}

// Reuses buildCalibrationCurve exactly as-is (same decile logic already
// proven for the live /calibration route) rather than a second, possibly
// inconsistent calibration-error formula.
function computeCalibrationError(rows) {
  if (rows.length < LEARNING_MIN_SAMPLE) return null;
  const curve = buildCalibrationCurve(rows.map(r => ({ p_up: r.p, realized_up: r.realized_up })));
  const totalN = curve.reduce((s, c) => s + c.n_samples, 0);
  if (!totalN) return null;
  const weighted = curve.reduce((s, c) => s + c.n_samples * Math.abs(c.predicted_p_up_mid - c.empirical_up_rate), 0);
  return weighted / totalN;
}

const CONFIDENCE_BUCKET_BOUNDS = [0.50, 0.55, 0.60, 0.65, 0.70, 0.75, 0.80, 1.001];

// Buckets by DISTANCE FROM 50/50 (i.e. how confident the call was),
// matching .ai/DAILY_AUDIT.md's literal bucket list (0.50-0.55 ... 0.80+),
// which only makes sense as a confidence scale, not a raw p_up scale.
function bucketByConfidence(rows) {
  const buckets = [];
  for (let i = 0; i < CONFIDENCE_BUCKET_BOUNDS.length - 1; i++) {
    const lo = CONFIDENCE_BUCKET_BOUNDS[i], hi = CONFIDENCE_BUCKET_BOUNDS[i + 1];
    buckets.push({ range: hi > 1 ? `${lo.toFixed(2)}+` : `${lo.toFixed(2)}-${hi.toFixed(2)}`, lo, hi, n: 0, correct: 0 });
  }
  for (const r of rows) {
    const conf = Math.max(r.p, 1 - r.p);
    const b = buckets.find(b => conf >= b.lo && conf < b.hi);
    if (b) { b.n++; if ((r.p >= 0.5 ? 1 : 0) === r.realized_up) b.correct++; }
  }
  return buckets.map(b => ({
    range: b.range,
    n: b.n,
    accuracy: b.n ? Number((b.correct / b.n).toFixed(3)) : null,
    // "predicted confidence exceeds realized accuracy by >5pts" -- a fixed,
    // documented threshold, not a statistically-derived significance test.
    // Flags direction for a human/ChatGPT to investigate, doesn't itself
    // conclude miscalibration.
    overconfident_flag: b.n ? ((b.lo + Math.min(b.hi, 1)) / 2 - (b.correct / b.n)) > 0.05 : null,
  }));
}

function mostConfidentMistakes(rows, limit = 5) {
  return rows
    .filter(r => (r.p >= 0.5 ? 1 : 0) !== r.realized_up)
    .map(r => ({ ts: r.ts, p: Number(r.p.toFixed(3)), confidence: Number(Math.max(r.p, 1 - r.p).toFixed(3)), realized_up: r.realized_up, horizon_hours: r.horizon_hours }))
    .sort((a, b) => b.confidence - a.confidence)
    .slice(0, limit);
}

// Heuristic regime tags derived ONLY from fields the core models already
// store per prediction (volatility_percentile, trend_strength,
// is_regime_anomaly) -- no new inputs, no effect on any prediction.
// Thresholds are a documented first pass for reporting purposes, not a
// statistically fitted boundary; revisit once enough regime-split evidence
// accumulates (see .ai/DAILY_AUDIT.md section 5).
function classifyRegime(row) {
  let trend_regime = 'neutral';
  if (row.trend_strength != null) {
    if (row.trend_strength > 0.15) trend_regime = 'bullish';
    else if (row.trend_strength < -0.15) trend_regime = 'bearish';
  }
  let vol_regime = 'normal_volatility';
  if (row.volatility_percentile != null) {
    if (row.volatility_percentile >= 0.85) vol_regime = 'high_volatility';
    else if (row.volatility_percentile <= 0.15) vol_regime = 'low_volatility';
  }
  return { trend_regime, vol_regime, is_anomaly: !!row.is_regime_anomaly };
}

function groupByRegime(rows) {
  const groups = {};
  for (const r of rows) {
    const { trend_regime, vol_regime, is_anomaly } = classifyRegime(r);
    for (const key of [`trend:${trend_regime}`, `volatility:${vol_regime}`, is_anomaly ? 'anomaly:yes' : 'anomaly:no']) {
      (groups[key] ||= []).push(r);
    }
  }
  const out = {};
  for (const key of Object.keys(groups)) out[key] = summarizeRows(groups[key]);
  return out;
}

// Single insufficient-sample gate reused everywhere in this engine so the
// "explicitly report insufficient evidence, never manufacture a
// conclusion" rule can't accidentally be skipped in one call site.
function summarizeRows(rows, minSample = LEARNING_MIN_SAMPLE) {
  if (rows.length < minSample) {
    return { status: 'insufficient_data', n: rows.length, min_required: minSample };
  }
  return {
    status: 'ok',
    n: rows.length,
    accuracy: Number(computeDirectionalAccuracy(rows).toFixed(4)),
    brier_score: Number(computeBrierScore(rows).toFixed(4)),
    log_loss: Number(computeLogLoss(rows).toFixed(4)),
    calibration_error: computeCalibrationError(rows) != null ? Number(computeCalibrationError(rows).toFixed(4)) : null,
    realized_up_rate: Number((rows.reduce((s, r) => s + r.realized_up, 0) / rows.length).toFixed(4)),
    avg_predicted_p_up: Number((rows.reduce((s, r) => s + r.p, 0) / rows.length).toFixed(4)),
  };
}

// ---- Catalyst timestamp integrity (.ai/MARKET_CATALYST.md) ----
// T1 <= T0 => available_before_prediction = true. Pure function, the only
// place this comparison is allowed to happen, so it can't drift between
// call sites.
function classifyCatalystTiming(catalystEventTs, predictionTs) {
  if (catalystEventTs == null || predictionTs == null) return null;
  return catalystEventTs <= predictionTs;
}

// ---- Model drift (.ai/DAILY_AUDIT.md section 10) ----
function computeDrift(rows, nowTs) {
  const DAY = 24 * 3600 * 1000;
  const windows = { last_24h: nowTs - DAY, last_7d: nowTs - 7 * DAY, last_30d: nowTs - 30 * DAY, full_history: 0 };
  const out = {};
  for (const [label, cutoff] of Object.entries(windows)) {
    out[label] = summarizeRows(rows.filter(r => r.resolved_ts != null && r.resolved_ts >= cutoff));
  }
  // Flag only when both windows have enough evidence to compare -- an
  // insufficient-data window is never silently treated as "no drift".
  let flag = null;
  if (out.last_7d.status === 'ok' && out.full_history.status === 'ok') {
    const delta = out.last_7d.accuracy - out.full_history.accuracy;
    flag = Math.abs(delta) > 0.15 ? { deviation: Number(delta.toFixed(4)), note: 'last 7d accuracy differs from full-history accuracy by >15pts' } : null;
  }
  return { windows: out, flag };
}

// ---- Market catalyst layer (.ai/MARKET_CATALYST.md) ----
// Schema + data contract only, per IMPLEMENTATION_PLAN Phase 6 -- this is
// NOT an automatic ingestion pipeline and catalysts are NOT fed into any
// prediction. recordCatalyst exists so there's a single correct way to
// write a row (human-entered, or a future explicitly-scoped ingestion job);
// nothing currently calls it automatically. available_before_prediction is
// deliberately NOT computed here -- it depends on WHICH prediction a
// catalyst is being compared against (classifyCatalystTiming above), so a
// catalyst row itself only stores its own timestamps, not a precomputed
// verdict that would silently go stale as it's reused against different predictions.
async function recordCatalyst(env, opts) {
  const { coin, ts, category, direction, priceMovePct, headlineSource, sourceUrl, extractedReason, discoveryTimestamp, confidence, marketClassification, firstPublicTimestamp, investigationId, sourceGrounded, timestampSource, timestampConfidence } = opts;
  const insert = await env.DB.prepare(
    `INSERT INTO coin_catalyst_log
     (ts, coin, price_move_pct, headline_source, extracted_reason, category, direction, source_url, discovery_timestamp, confidence, market_classification, first_public_timestamp, investigation_id, source_grounded, timestamp_source, timestamp_confidence)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  ).bind(
    ts, coin, priceMovePct ?? null, headlineSource ?? null, extractedReason ?? null,
    category ?? null, direction ?? null, sourceUrl ?? null, discoveryTimestamp ?? null,
    confidence ?? null, marketClassification ?? null, firstPublicTimestamp ?? null, investigationId ?? null,
    sourceGrounded == null ? null : (sourceGrounded ? 1 : 0), timestampSource ?? null, timestampConfidence ?? null
  ).run();
  return { ok: true, id: insert.meta.last_row_id };
}

// Read-only. `ts` is used as the period filter (when the catalyst was
// logged) since it's the one column guaranteed populated on every row,
// including the 2 pre-existing V1 rows that predate this contract and
// were left untouched by the migration (their new columns are NULL,
// reported as-is, never backfilled with guessed values).
async function fetchCatalystsForPeriod(env, sinceTs, untilTs) {
  let sql = `SELECT id, ts, coin, category, direction, price_move_pct, source_url, headline_source,
                    discovery_timestamp, confidence, market_classification
             FROM coin_catalyst_log`;
  const params = [];
  if (sinceTs != null && untilTs != null) {
    sql += ' WHERE ts >= ? AND ts < ?';
    params.push(sinceTs, untilTs);
  }
  sql += ' ORDER BY ts DESC LIMIT 100';
  const { results } = await env.DB.prepare(sql).bind(...params).all();
  return results;
}

// =====================================================================
// ---- Gemini Market Intelligence: PLANNING-ONLY building blocks ----
// See .ai/GEMINI_MARKET_INTELLIGENCE.md. NONE of the functions below are
// called from any HTTP route or from scheduled() -- they exist so the
// deterministic, side-effect-free parts of the eventual integration
// (trigger thresholds, payload validation, deduplication) can be designed,
// reviewed, and unit-tested BEFORE any Gemini API call, D1 write from this
// path, or Worker route is added. See learning/GEMINI_IMPLEMENTATION_PLAN.md
// for where these are intended to be wired in, once that plan is reviewed
// and a separate PR implements the actual integration.
// =====================================================================

const GEMINI_TRIGGER_CONFIG = {
  MARKET_MOVE_TRIGGER_PCT: 3,          // trailing-window price move %, see plan doc for which window
  HIGH_CONFIDENCE_TRIGGER: 0.85,       // retained for shouldTriggerInvestigation (superseded design, see below) -- NOT the doc's example 0.75, see plan doc's call-volume analysis for why
  MULTI_ASSET_TRIGGER_COUNT: 3,
  // ---- CANARY CONFIG -- deliberately 1/1, not the design's 8/2 ----
  // Set for a single controlled production canary call per explicit
  // human go-ahead. The objective of this canary is NOT to gather useful
  // catalyst data yet -- it's to verify the full chain (scheduled() ->
  // candidate -> ranking -> budget -> Gemini -> grounding -> validation ->
  // D1) actually works end-to-end against the real API. Do NOT raise these
  // back to the design values (8/2) without a fresh, explicit go-ahead
  // after the canary result has been independently audited.
  MAX_GEMINI_INVESTIGATIONS_PER_DAY: 1,
  MAX_GEMINI_INVESTIGATIONS_PER_HOUR: 1,
  MAX_ASSETS_PER_INVESTIGATION: 3,
};

// Provisional weights for computeInvestigationPriority below -- a starting
// point for design review, explicitly NOT a fitted or validated scoring
// model. See learning/GEMINI_IMPLEMENTATION_PLAN.md section 2 for the
// worked examples these were chosen to make sense against, and the
// implementation PR should revisit these once real trigger data exists.
const INVESTIGATION_PRIORITY_WEIGHTS = {
  priceMovePct: 0.5,            // per absolute percentage point of the largest affected asset's move
  confidenceAdjustedError: 3,   // 0..1 range (see computeInvestigationPriority) -- contributes 0..3
  correlatedAssetCount: 2,      // per asset beyond the first that failed together
  volatilityAnomaly: 1.5,       // flat bonus if today's setup was flagged is_regime_anomaly
  repeatedFailureCount: 0.5,    // per additional recent failure in the trailing window
  regimeChangeFlag: 2,          // flat bonus if a regime-change signal fired
};

// Below this score, an event is LOW priority and should be skipped without
// calling Gemini -- matches ChatGPT's "Normal error -> skip" branch.
// Provisional, same caveat as the weights above.
const INVESTIGATION_PRIORITY_THRESHOLD = 4;

const ALLOWED_CATALYST_CATEGORIES = [
  'MACRO', 'FED_RATES', 'INFLATION', 'EMPLOYMENT', 'USD', 'ETF_FLOWS', 'REGULATION',
  'EXCHANGE', 'STABLECOIN', 'LIQUIDATION', 'LEVERAGE', 'TECHNICAL', 'ON_CHAIN',
  'GEOPOLITICAL', 'SECURITY', 'PROTOCOL', 'OTHER',
];

const ALLOWED_MARKET_CLASSIFICATIONS = ['MARKET_WIDE', 'SECTOR_SPECIFIC', 'ASSET_SPECIFIC', 'NO_CLEAR_CATALYST'];

// SUPERSEDED by computeInvestigationPriority/rankInvestigationCandidates
// below -- kept only for the tests already written against it and as a
// simple reference implementation of the design this PR's review rejected
// (a single OR-of-thresholds gate can't express "a 65% call during a
// 12%-correlated-multi-asset move matters more than a 90% call during a
// quiet market", which is exactly the distinction the review asked for).
// Do not wire this one in -- see the plan doc.
function shouldTriggerInvestigation(signals, config = GEMINI_TRIGGER_CONFIG) {
  const reasons = [];
  if (signals.priceMovePct != null && Math.abs(signals.priceMovePct) >= config.MARKET_MOVE_TRIGGER_PCT) {
    reasons.push(`price_move_${signals.priceMovePct >= 0 ? 'up' : 'down'}_${Math.abs(signals.priceMovePct).toFixed(1)}pct`);
  }
  if (signals.highConfidenceFailureConfidence != null && signals.highConfidenceFailureConfidence >= config.HIGH_CONFIDENCE_TRIGGER) {
    reasons.push(`high_confidence_failure_${signals.highConfidenceFailureConfidence.toFixed(2)}`);
  }
  if (signals.correlatedFailureAssetCount != null && signals.correlatedFailureAssetCount >= config.MULTI_ASSET_TRIGGER_COUNT) {
    reasons.push(`correlated_failures_${signals.correlatedFailureAssetCount}_assets`);
  }
  return { trigger: reasons.length > 0, reasons };
}

// Pure. Replaces shouldTriggerInvestigation's single-threshold-OR design
// with a continuous priority score, per PR #2 review. Deliberately keeps
// PREDICTION CONFIDENCE and INVESTIGATION PRIORITY separate: confidence
// only enters via confidenceAdjustedError, and even then it's gated on the
// prediction having actually been wrong -- a correct 90%-confidence call
// contributes nothing to priority no matter how confident it was, while a
// wrong 65%-confidence call during a large correlated multi-asset move can
// score far higher. See learning/GEMINI_IMPLEMENTATION_PLAN.md section 2
// for three fully worked examples this was calibrated against.
//
// signals:
//   priceMovePct              abs % move of the largest-moving affected asset
//   wasWrong                  boolean -- did the prediction miss?
//   confidence                0.5-1.0, max(p, 1-p) at prediction time
//   correlatedFailureAssetCount  how many assets failed together (0/1 = not correlated)
//   isVolatilityAnomaly       boolean, e.g. today's is_regime_anomaly flag
//   recentFailureCount        count of recent failures in a trailing window
//   isRegimeChange            boolean
function computeInvestigationPriority(signals, weights = INVESTIGATION_PRIORITY_WEIGHTS) {
  const confidenceAdjustedError = signals.wasWrong && signals.confidence != null
    ? Math.max(0, (signals.confidence - 0.5) * 2)
    : 0;
  const score =
    weights.priceMovePct * Math.abs(signals.priceMovePct || 0) +
    weights.confidenceAdjustedError * confidenceAdjustedError +
    weights.correlatedAssetCount * Math.max(0, (signals.correlatedFailureAssetCount || 0) - 1) +
    weights.volatilityAnomaly * (signals.isVolatilityAnomaly ? 1 : 0) +
    weights.repeatedFailureCount * (signals.recentFailureCount || 0) +
    weights.regimeChangeFlag * (signals.isRegimeChange ? 1 : 0);
  return score;
}

// Pure. LOW/HIGH classification per ChatGPT's proposed
// "Normal error -> skip / Anomaly-error -> Investigation Score -> HIGH -> Gemini"
// branch. threshold is provisional -- see INVESTIGATION_PRIORITY_THRESHOLD.
function isHighInvestigationPriority(score, threshold = INVESTIGATION_PRIORITY_THRESHOLD) {
  return score >= threshold;
}

// Pure. Ranks candidate events by investigation priority, highest first --
// "process the highest-value candidates first" rather than investigating
// every high-confidence failure. Each candidate must carry an `id` (or
// similar caller-defined identifier) and a `signals` object as consumed by
// computeInvestigationPriority.
function rankInvestigationCandidates(candidates, weights = INVESTIGATION_PRIORITY_WEIGHTS) {
  return candidates
    .map(c => ({ ...c, priority: Number(computeInvestigationPriority(c.signals, weights).toFixed(3)) }))
    .sort((a, b) => b.priority - a.priority);
}

// Pure. How many more investigations can run right now, the smaller of the
// daily and hourly remaining allowance. Separate from withinGeminiRateLimit
// (a simple yes/no gate, still useful on its own) because ranking needs a
// COUNT to slice the ranked list by, not just a boolean.
function remainingGeminiBudget({ investigationsToday, investigationsThisHour }, config = GEMINI_TRIGGER_CONFIG) {
  const dailyRemaining = Math.max(0, config.MAX_GEMINI_INVESTIGATIONS_PER_DAY - (investigationsToday || 0));
  const hourlyRemaining = Math.max(0, config.MAX_GEMINI_INVESTIGATIONS_PER_HOUR - (investigationsThisHour || 0));
  return Math.min(dailyRemaining, hourlyRemaining);
}

// Pure. Takes a ranked candidate list (highest priority first, from
// rankInvestigationCandidates) and a budget count, and splits it into what
// gets investigated now vs. deferred. Candidates below
// INVESTIGATION_PRIORITY_THRESHOLD are deferred regardless of remaining
// budget -- a LOW-priority event doesn't become worth investigating just
// because the budget happens to be free that hour.
function selectWithinBudget(rankedCandidates, budget, threshold = INVESTIGATION_PRIORITY_THRESHOLD) {
  const eligible = rankedCandidates.filter(c => c.priority >= threshold);
  return {
    selected: eligible.slice(0, Math.max(0, budget)),
    deferred: eligible.slice(Math.max(0, budget)).concat(rankedCandidates.filter(c => c.priority < threshold)),
  };
}

// Pure, given already-known counts (caller queries D1 for today's/this-hour's
// investigation count -- not done here, keeps this testable without a
// database). Bounds Gemini usage per .ai/GEMINI_MARKET_INTELLIGENCE.md's
// Rate Limiting section.
function withinGeminiRateLimit({ investigationsToday, investigationsThisHour }, config = GEMINI_TRIGGER_CONFIG) {
  if (investigationsToday >= config.MAX_GEMINI_INVESTIGATIONS_PER_DAY) return { allowed: false, reason: 'daily_limit_reached' };
  if (investigationsThisHour >= config.MAX_GEMINI_INVESTIGATIONS_PER_HOUR) return { allowed: false, reason: 'hourly_limit_reached' };
  return { allowed: true, reason: null };
}

// Pure. The exact three-state contract from PR #2 review: CryptoPulse (not
// Gemini) computes this, from first_public_timestamp vs prediction_timestamp
// ONLY -- never from event_timestamp, per .ai/MARKET_CATALYST.md's
// Deterministic Availability section. Returns the string 'unknown' (not
// null/undefined) when first_public_timestamp isn't established, matching
// the review's explicit spec, distinct from classifyCatalystTiming (PR #1)
// which is a generic two-timestamp comparator used elsewhere and returns
// null for "don't know" -- this function is specifically the
// available_before_prediction contract and always returns one of exactly
// three values.
function computeAvailableBeforePrediction(firstPublicTimestamp, predictionTimestamp) {
  if (firstPublicTimestamp == null) return 'unknown';
  return firstPublicTimestamp <= predictionTimestamp;
}

// Pure. Validates a candidate catalyst payload BEFORE it's ever written to
// D1 -- per .ai/GEMINI_MARKET_INTELLIGENCE.md's "Catalyst Validation"
// checklist (items 1-6; items 7-9, duplicate/fabrication detection, are
// separate concerns -- see isDuplicateCatalyst below; fabrication can't be
// mechanically detected, only guarded against by never inventing a value
// when Gemini returns null, which is a call-site discipline, not something
// this function can enforce).
function validateCatalystPayload(catalyst) {
  const errors = [];
  if (!catalyst.coin) errors.push('missing coin');
  if (!catalyst.category) errors.push('missing category');
  else if (!ALLOWED_CATALYST_CATEGORIES.includes(catalyst.category)) errors.push(`invalid category: ${catalyst.category}`);
  if (catalyst.marketClassification && !ALLOWED_MARKET_CLASSIFICATIONS.includes(catalyst.marketClassification)) {
    errors.push(`invalid market_classification: ${catalyst.marketClassification}`);
  }
  if (catalyst.sourceUrl != null && !/^https?:\/\/\S+$/.test(catalyst.sourceUrl)) {
    errors.push('source_url is not a well-formed http(s) URL');
  }
  // Timestamp ordering sanity checks -- generous tolerance for clock skew
  // (1h) since these come from an external LLM's own timestamp parsing,
  // not a system clock.
  const TOLERANCE_MS = 60 * 60 * 1000;
  if (catalyst.eventTimestamp != null && catalyst.firstPublicTimestamp != null) {
    if (catalyst.firstPublicTimestamp < catalyst.eventTimestamp - TOLERANCE_MS) {
      errors.push('first_public_timestamp is implausibly before event_timestamp');
    }
  }
  if (catalyst.firstPublicTimestamp != null && catalyst.discoveryTimestamp != null) {
    if (catalyst.discoveryTimestamp < catalyst.firstPublicTimestamp - TOLERANCE_MS) {
      errors.push('discovery_timestamp is implausibly before first_public_timestamp');
    }
  }
  return { valid: errors.length === 0, errors };
}

// Pure. "One market event + multiple affected assets" preferred over
// duplicate rows, per .ai/MARKET_CATALYST.md's Duplicate Detection section.
// Same coin + same category within toleranceMs of an existing catalyst's
// `ts` counts as a duplicate candidate.
function isDuplicateCatalyst(candidate, existingCatalysts, toleranceMs = 6 * 60 * 60 * 1000) {
  return existingCatalysts.some(existing =>
    existing.coin === candidate.coin &&
    existing.category === candidate.category &&
    Math.abs(existing.ts - candidate.ts) <= toleranceMs
  );
}

// =====================================================================
// ---- Market Intelligence: Analyst Relay is now the ONLY investigation
// mechanism ----
// The automated grounded API investigation (investigateMarketEvent,
// evaluateGeminiTriggers, a dedicated cron dispatch) was removed entirely
// -- see the git history for the full root-cause story: Google Search
// grounding requires a billing-enabled, funded Cloud project, and the
// prepayment balance kept depleting (RESOURCE_EXHAUSTED), regardless of
// how tightly the application-side budget was scoped. That's a cost this
// project no longer pays. Candidate detection and the rich shared
// investigation context are UNCHANGED and still real -- they just now
// feed a human copy-pasting into the free Gemini consumer app
// (/analyst-relay/prompt, /analyst-relay/submit) instead of a paid API
// call this Worker makes itself.
//
// Flow:
//   predictions already stored (by the six predictThenSelect calls)
//     -> buildInvestigationCandidates (read-only, this cycle's fresh signals)
//     -> rankInvestigationCandidates / selectWithinBudget (pure)
//     -> buildInvestigationContext (real multi-asset evidence, unchanged)
//     -> GET /analyst-relay/prompt shows it to a human
//     -> POST /analyst-relay/submit -> recordAnalystRelay
//          -> validateGeminiInvestigationResponse / validateCatalystPayload (pure)
//          -> isDuplicateCatalyst (pure)
//          -> recordCatalyst (D1 write)
//          -> analyst_relay_log (audit row, always written, success or failure)
//
// gemini_investigations (the old table) and its historical rows are left
// alone -- real record of the API-grounding attempts that were made and
// why they stopped. Nothing writes new rows to it anymore.
// =====================================================================


// ---- Candidate generation (read-only D1 queries) ----
// Builds one candidate per core asset from THIS cycle's freshly-resolved
// predictions (a ~3.5h trailing window -- slightly wider than one 3-hourly
// cron tick so a resolution that lands just before/after this invocation
// still gets picked up next cycle rather than silently skipped).
// Module-level, shared between buildInvestigationCandidates and the new
// buildInvestigationContext below -- was previously a local const inside
// buildInvestigationCandidates only, duplicated here would have meant two
// asset lists to keep in sync.
const INVESTIGATION_ASSETS = [
  { coin: 'BTC', table: 'predictions', dataTable: 'btc_data', priceCol: 'btc_price' },
  { coin: 'LINK', table: 'link_predictions', dataTable: 'link_data', priceCol: 'link_price' },
  { coin: 'ETH', table: 'eth_predictions', dataTable: 'eth_data', priceCol: 'eth_price' },
];
// 3.5h trailing, last 5 resolved cycles per asset -- the SAME window
// buildInvestigationCandidates already queried before this change (just
// discarded down to a single recentFailureCount integer). Deliberately not
// a new/larger window -- per the build spec, prefer existing resolved
// cycles over introducing something arbitrary.
const INVESTIGATION_WINDOW_MS = 3.5 * 3600 * 1000;

// =====================================================================
// ---- Shared investigation context builder ----
// The ONE place that gathers factual evidence for an investigation. Used
// by Analyst Relay (getAnalystRelayCandidate) -- kept as a genuinely
// shared builder (not folded back into that function) because it used to
// also serve the automated Gemini investigation, and keeping it separate
// means that division of labor is trivial to restore if the cost picture
// ever changes. formatContextForGemini/formatContextForAnalyst below
// still format the SAME context two ways for presentation, but only one
// consumer reads either of them now.
//
// Never fabricates a missing observation -- an asset with no resolved
// prediction in the window is marked available:false, not silently
// dropped or guessed.
// =====================================================================
async function buildInvestigationContext(env, candidate, nowTs) {
  const observations = {};

  for (const a of INVESTIGATION_ASSETS) {
    const { results } = await env.DB.prepare(
      `SELECT ts, resolved_ts, p_up, calibrated_p_up, realized_up, is_regime_anomaly
       FROM ${a.table} WHERE resolved_ts IS NOT NULL AND resolved_ts >= ? ORDER BY resolved_ts DESC LIMIT 5`
    ).bind(nowTs - INVESTIGATION_WINDOW_MS).all();

    if (!results.length) {
      observations[a.coin] = { available: false };
      continue;
    }

    const oldest = await env.DB.prepare(
      `SELECT ${a.priceCol} as price FROM ${a.dataTable} WHERE ts >= ? ORDER BY ts ASC LIMIT 1`
    ).bind(nowTs - INVESTIGATION_WINDOW_MS).first();
    const newest = await env.DB.prepare(
      `SELECT ${a.priceCol} as price FROM ${a.dataTable} ORDER BY ts DESC LIMIT 1`
    ).first();
    const actualMovePct = (oldest?.price && newest?.price) ? ((newest.price - oldest.price) / oldest.price) * 100 : null;

    const toCycle = (row) => {
      const p = row.calibrated_p_up ?? row.p_up;
      return {
        predictedDirection: p >= 0.5 ? 'UP' : 'DOWN',
        confidencePct: Math.round(Math.max(p, 1 - p) * 1000) / 10,
        actualDirection: row.realized_up === 1 ? 'UP' : 'DOWN',
        wasWrong: (p >= 0.5 ? 1 : 0) !== row.realized_up,
        isRegimeAnomaly: !!row.is_regime_anomaly,
        resolvedTs: row.resolved_ts,
      };
    };

    const latestCycle = toCycle(results[0]);
    observations[a.coin] = {
      available: true,
      ...latestCycle,
      actualMovePct, // trailing-window aggregate price delta, null if price data unavailable
      recentCycles: results.map(toCycle), // bounded to the same LIMIT 5 above, oldest-to-newest not required -- consumers sort if needed
    };
  }

  const correlatedFailureAssets = INVESTIGATION_ASSETS
    .map(a => a.coin)
    .filter(coin => observations[coin].available && observations[coin].wasWrong);

  const context = {
    candidateId: candidate.id,
    primaryAsset: candidate.assets[0],
    generatedTs: nowTs,
    windowMs: INVESTIGATION_WINDOW_MS,
    windowLabel: '3.5h trailing, last 5 resolved cycles per asset',
    observations, // always all three assets, available:false where no data exists -- never fabricated
    correlatedFailureAssetCount: correlatedFailureAssets.length,
    correlatedFailureAssets, // the actual list, not just a count
  };
  context.contextHash = await computeContextHash(context);
  return context;
}

// Pure-ish (crypto.subtle is available in the Workers runtime, no network,
// no secrets touched). SHA-256 over a canonical (sorted-key) JSON
// serialization of the DETERMINISTIC factual fields only -- deliberately
// excludes generatedTs, so two builds of the identical underlying D1 state
// hash the same even if built moments apart, and comparing hashes across a
// Gemini investigation and a later Analyst Relay submission is meaningful
// evidence they saw the same facts, not just that they ran at different
// times.
async function computeContextHash(context) {
  const canonical = {
    candidateId: context.candidateId,
    primaryAsset: context.primaryAsset,
    windowMs: context.windowMs,
    observations: context.observations,
    correlatedFailureAssetCount: context.correlatedFailureAssetCount,
    correlatedFailureAssets: context.correlatedFailureAssets,
  };
  const json = JSON.stringify(canonical, Object.keys(canonical).sort());
  const bytes = new TextEncoder().encode(json);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

// Pure. Formats the shared context for Gemini's grounded-search
// instruction. Same underlying observations as formatContextForAnalyst
// below -- only the framing instruction differs, never the facts.
function formatContextForGemini(context) {
  const lines = [];
  for (const coin of ['BTC', 'ETH', 'LINK']) {
    const o = context.observations[coin];
    if (!o.available) { lines.push(`${coin}: no resolved prediction in this window`); continue; }
    lines.push(`${coin}: predicted ${o.predictedDirection} (confidence ${o.confidencePct}%), actual ${o.actualDirection}${o.actualMovePct != null ? ` (${o.actualMovePct.toFixed(2)}% move)` : ''}, ${o.wasWrong ? 'WRONG' : 'correct'}${o.isRegimeAnomaly ? ', regime anomaly flagged' : ''}`);
  }
  const historyLines = [];
  for (const coin of ['BTC', 'ETH', 'LINK']) {
    const o = context.observations[coin];
    if (!o.available || o.recentCycles.length <= 1) continue;
    historyLines.push(`${coin} recent cycles: ` + o.recentCycles.map(c => `${c.predictedDirection}/${c.actualDirection}${c.wasWrong ? '(wrong)' : ''}`).join(', '));
  }

  return `You are a market intelligence analyst investigating a specific crypto market event. Use web search to find real, current, verifiable sources -- do not rely on general knowledge alone for this task.

EVENT CONTEXT (already computed by CryptoPulse, not your job to re-derive):
Primary asset under investigation: ${context.primaryAsset}
Window: ${context.windowLabel}

Cross-asset observations this cycle:
${lines.join('\n')}

Correlated failures: ${context.correlatedFailureAssetCount} asset(s) wrong this cycle${context.correlatedFailureAssetCount ? ` (${context.correlatedFailureAssets.join(', ')})` : ''}.
${historyLines.length ? '\nRecent history:\n' + historyLines.join('\n') : ''}

TASK: Investigate what likely caused this price movement, considering both the primary asset and whether the cross-asset pattern above suggests a market-wide event rather than an asset-specific one. Search for real news, announcements, or events from credible sources (official announcements, regulatory sources, established financial/crypto news outlets) published around this time window.

RULES:
- Only report a catalyst if you find credible, verifiable evidence. If you cannot find a credible catalyst, return an empty catalysts array -- do not invent one.
- Never fabricate a source URL, publisher name, or timestamp. If a timestamp cannot be verified, omit that field (do not guess).
- For each catalyst, report event_timestamp (when it happened) and first_public_timestamp (when credible public information became available) as SEPARATE fields if you can establish them -- they are often different.
- Report first_public_timestamp_confidence as exactly one of HIGH, MEDIUM, LOW, or UNKNOWN, reflecting how confident you are in the first_public_timestamp value specifically (not your confidence in the catalyst overall). If first_public_timestamp is null, this must be UNKNOWN.
- Category must be exactly one of: MACRO, FED_RATES, INFLATION, EMPLOYMENT, USD, ETF_FLOWS, REGULATION, EXCHANGE, STABLECOIN, LIQUIDATION, LEVERAGE, TECHNICAL, ON_CHAIN, GEOPOLITICAL, SECURITY, PROTOCOL, OTHER.
- market_classification must be exactly one of: MARKET_WIDE, SECTOR_SPECIFIC, ASSET_SPECIFIC, NO_CLEAR_CATALYST.

Respond with ONLY valid JSON, no other text, in exactly this shape:
{"investigation_id":"","assets":${JSON.stringify([context.primaryAsset])},"market_classification":"","catalysts":[{"category":"","event_timestamp":null,"first_public_timestamp":null,"first_public_timestamp_confidence":"HIGH|MEDIUM|LOW|UNKNOWN","direction":"","confidence":"HIGH|MEDIUM|LOW","description":"","assets":[],"sources":[{"title":"","publisher":"","url":"","published_at":null}]}]}`;
}

// Pure. Same factual content as formatContextForGemini -- section headers
// differ (human-readable "Review this evidence" vs Gemini's grounded-
// search instruction) but every observation, every number, is identical.
// Returns structured pieces (not one flat string) so the frontend can
// render FACTUAL DATA and the copy-paste prompt as visually separate
// blocks, per the build spec's explicit UI requirement.
function formatContextForAnalyst(context) {
  const factualLines = [];
  for (const coin of ['BTC', 'ETH', 'LINK']) {
    const o = context.observations[coin];
    if (!o.available) { factualLines.push(`${coin}: no resolved prediction in this window`); continue; }
    factualLines.push(`${coin}: predicted ${o.predictedDirection} (${o.confidencePct}% confidence) -> actual ${o.actualDirection}${o.actualMovePct != null ? ` (${o.actualMovePct.toFixed(2)}%)` : ''} -- ${o.wasWrong ? 'WRONG' : 'correct'}${o.isRegimeAnomaly ? ' [regime anomaly]' : ''}`);
  }
  const factualSummary = `Primary asset: ${context.primaryAsset}\nWindow: ${context.windowLabel}\n\n${factualLines.join('\n')}\n\nCorrelated failures: ${context.correlatedFailureAssetCount} asset(s)${context.correlatedFailureAssetCount ? ` (${context.correlatedFailureAssets.join(', ')})` : ''}`;

  return {
    factualSummary, // for the UI's separate "FACTUAL DATA" block
    prompt: formatContextForGemini(context), // same underlying facts, Gemini's own instruction framing -- still what gets copy-pasted, since the human is relaying TO Gemini
  };
}


async function buildInvestigationCandidates(env, nowTs) {
  const resolvedByAsset = {};
  for (const a of INVESTIGATION_ASSETS) {
    const { results } = await env.DB.prepare(
      `SELECT ts, p_up, calibrated_p_up, realized_up, is_regime_anomaly
       FROM ${a.table} WHERE resolved_ts IS NOT NULL AND resolved_ts >= ? ORDER BY resolved_ts DESC LIMIT 5`
    ).bind(nowTs - INVESTIGATION_WINDOW_MS).all();
    resolvedByAsset[a.coin] = results;
  }

  const wasAssetWrong = (row) => {
    const p = row.calibrated_p_up ?? row.p_up;
    return (p >= 0.5 ? 1 : 0) !== row.realized_up;
  };
  const failedAssetCount = INVESTIGATION_ASSETS.filter(a => resolvedByAsset[a.coin].some(wasAssetWrong)).length;

  const candidates = [];
  for (const a of INVESTIGATION_ASSETS) {
    const rows = resolvedByAsset[a.coin];
    if (!rows.length) continue; // nothing resolved this window for this asset -- no candidate, not an error
    const latest = rows[0];
    const p = latest.calibrated_p_up ?? latest.p_up;
    const wasWrong = wasAssetWrong(latest);
    const confidence = Math.max(p, 1 - p);

    const oldest = await env.DB.prepare(
      `SELECT ${a.priceCol} as price FROM ${a.dataTable} WHERE ts >= ? ORDER BY ts ASC LIMIT 1`
    ).bind(nowTs - INVESTIGATION_WINDOW_MS).first();
    const newest = await env.DB.prepare(
      `SELECT ${a.priceCol} as price FROM ${a.dataTable} ORDER BY ts DESC LIMIT 1`
    ).first();
    const priceMovePct = (oldest?.price && newest?.price)
      ? ((newest.price - oldest.price) / oldest.price) * 100
      : 0;

    candidates.push({
      id: a.coin,
      assets: [a.coin],
      signals: {
        priceMovePct,
        wasWrong,
        confidence,
        correlatedFailureAssetCount: failedAssetCount,
        isVolatilityAnomaly: !!latest.is_regime_anomaly,
        recentFailureCount: rows.filter(wasAssetWrong).length,
        // No clean existing regime-change signal yet (see plan doc's
        // "Recommended next steps" #4) -- defaulting to false rather than
        // fabricating a heuristic. Documented, not silently guessed.
        isRegimeChange: false,
      },
    });
  }
  return candidates;
}

// ---- Budget accounting (read-only D1 query). SUPERSEDED for the live
// path by peekGeminiQuotaRemaining/reserveGeminiQuotaSlot (shared-quota
// gate, see below) -- kept only because remainingGeminiBudget is still
// unit-tested against it and it's a reasonable rolling-window reference
// implementation. Do not wire this back in without also reconciling it
// with the shared ledger, or the two budgets would silently disagree. ----
async function getGeminiInvestigationCounts(env, nowTs) {
  const DAY_MS = 24 * 3600 * 1000, HOUR_MS = 3600 * 1000;
  const dayRow = await env.DB.prepare('SELECT COUNT(*) as n FROM gemini_investigations WHERE request_ts >= ?').bind(nowTs - DAY_MS).first();
  const hourRow = await env.DB.prepare('SELECT COUNT(*) as n FROM gemini_investigations WHERE request_ts >= ?').bind(nowTs - HOUR_MS).first();
  return { investigationsToday: dayRow?.n || 0, investigationsThisHour: hourRow?.n || 0 };
}

// =====================================================================
// ---- Shared Gemini quota gate ----
// All THREE Gemini consumers in this Worker (market-intelligence
// investigation, BTC daily narrative, LINK daily narrative) call the same
// model under the same env.GEMINI_API_KEY. Per Google's own docs, rate
// limits are enforced PER PROJECT, NOT PER API KEY -- so these three
// consumers silently share one provider-side quota pool even though, before
// this change, only the investigation consumer had any application-level
// budget at all. Root cause write-up: the investigation's own 1/day+1/hour
// budget was never exceeded, but /run-analysis and /run-link-analysis had
// NO budget whatsoever and fire on every app boot, so they could exhaust
// the shared pool before the investigation's tightly-budgeted call ever got
// its turn.
//
// Design: one shared ledger table (gemini_quota_ledger), with a separate
// row per (consumer, bucket_type, bucket_key). "consumer" is not just the
// three features -- each of the two narrative features gets a CRON lane
// and a separate MANUAL lane (see GEMINI_SHARED_QUOTA_CONFIG), so the
// 07:00 UTC daily cron always has its own guaranteed slot that manual
// "Run Analysis" clicks / app-boot calls can never exhaust -- directly
// satisfying "don't let routine narrative generation starve the daily
// analyses OR crowd out investigation capacity" without needing a real
// priority queue.
//
// Buckets are FIXED UTC calendar day/hour windows (e.g. 'day:2026-08-21',
// 'hour:2026-08-21T09'), not rolling windows -- deliberately different
// from the old investigation consumer's rolling-24h COUNT(*) check
// (getGeminiInvestigationCounts/remainingGeminiBudget below, kept only as
// tested reference functions -- nothing live calls them anymore since the
// automated investigation was removed). Fixed buckets are what make the
// reservation atomic with a single UPDATE ... WHERE ... RETURNING statement: SQLite/D1
// serializes writes to a given row, so two concurrent reservations against
// the same bucket can never both read "under cap" and both proceed -- a
// rolling-window COUNT-then-INSERT can't offer that guarantee without a
// separate lock. The numeric caps (1/day, 1/hour) for the investigation
// consumer are UNCHANGED from GEMINI_TRIGGER_CONFIG -- only the mechanism
// enforcing them is now shared infrastructure.
// =====================================================================

// NOT derived from a verified Google AI Studio project quota number -- see
// the root-cause audit's Phase 10 finding (GOOGLE LIVE QUOTA NUMBERS NOT
// VERIFIED; the actual live RPM/RPD for this project is only visible at
// https://aistudio.google.com/rate-limit, which this environment has no
// access to). These are conservative, clearly-provisional internal safety
// ceilings: 1 guaranteed cron slot/day for each narrative feature, plus a
// small amount of headroom for manual/app-boot triggers, each still capped
// at 1/hour so a burst of page loads can't consume a day's allowance in a
// few minutes. Revisit once the real project quota is confirmed.
const GEMINI_SHARED_QUOTA_CONFIG = {
  btc_narrative_cron: { day: 1, hour: 1 },
  btc_narrative_manual: { day: 3, hour: 1 },
  link_narrative_cron: { day: 1, hour: 1 },
  link_narrative_manual: { day: 3, hour: 1 },
};

// Pure. UTC calendar-day key, e.g. 1787302854816 -> '2026-08-21'.
function utcDayBucket(ts) {
  return new Date(ts).toISOString().slice(0, 10);
}

// Pure. UTC calendar-hour key, e.g. 1787302854816 -> '2026-08-21T09'.
function utcHourBucket(ts) {
  return new Date(ts).toISOString().slice(0, 13);
}

// Pure. Deterministic ledger row keys for a given consumer + instant.
// Namespaced by consumer so every lane in GEMINI_SHARED_QUOTA_CONFIG gets
// its own independent counters in the same shared table.
function buildQuotaBucketKeys(consumer, nowTs) {
  return {
    dayKey: `${consumer}:day:${utcDayBucket(nowTs)}`,
    hourKey: `${consumer}:hour:${utcHourBucket(nowTs)}`,
  };
}

// ---- Atomic reservation against the shared ledger (impure, D1). ----
// Reserves ONE slot for `consumer` from BOTH its day and hour bucket, or
// neither. Each bucket check is a single `UPDATE ... WHERE reserved < cap
// RETURNING reserved` statement -- SQLite/D1 serializes writes to a given
// row, so if two isolates race for the last slot, only one UPDATE's WHERE
// clause can still see `reserved < cap` by the time it actually runs; the
// other sees the already-incremented value and matches zero rows. That is
// the entire concurrency guarantee this function relies on -- it does not
// use or need an application-level lock.
//
// The day and hour checks are two separate statements (D1 Workers don't
// have interactive multi-statement transactions), so a day-reservation
// that succeeds followed by an hour-reservation that fails is explicitly
// compensated by decrementing the day bucket back down -- see the
// `dayResult` handling below. This makes the overall reservation
// effectively all-or-nothing even though it isn't a single atomic
// statement.
//
// Counts EVERY reservation, regardless of whether the Gemini call that
// follows succeeds, times out, or gets a provider 429 -- a provider request
// was attempted either way, per the root-cause audit's Phase 2 requirement.
// A rejected RESERVATION (this function returning admitted:false) is
// different: no network call is made at all, so nothing was attempted, and
// callers must record that distinctly (quota_decision, not a provider
// response_status) -- see recordGeminiProviderCall.
async function reserveGeminiQuotaSlot(env, consumer, config, nowTs) {
  const { dayKey, hourKey } = buildQuotaBucketKeys(consumer, nowTs);

  // Idempotent bucket creation. ON CONFLICT DO NOTHING means a race here is
  // harmless -- whichever insert loses just no-ops, the row already exists
  // with the same cap either way (this shared table is not repurposed for
  // per-request dynamic caps, so a stale cap on an existing row is not a
  // concern).
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO gemini_quota_ledger (bucket_key, consumer, bucket_type, reserved, cap, updated_ts)
       VALUES (?, ?, 'day', 0, ?, ?) ON CONFLICT(bucket_key) DO NOTHING`
    ).bind(dayKey, consumer, config.day, nowTs),
    env.DB.prepare(
      `INSERT INTO gemini_quota_ledger (bucket_key, consumer, bucket_type, reserved, cap, updated_ts)
       VALUES (?, ?, 'hour', 0, ?, ?) ON CONFLICT(bucket_key) DO NOTHING`
    ).bind(hourKey, consumer, config.hour, nowTs),
  ]);

  const dayResult = await env.DB.prepare(
    `UPDATE gemini_quota_ledger SET reserved = reserved + 1, updated_ts = ?
     WHERE bucket_key = ? AND reserved < cap RETURNING reserved`
  ).bind(nowTs, dayKey).all();
  if (!dayResult.results.length) {
    return { admitted: false, reason: 'daily_limit_reached' };
  }

  const hourResult = await env.DB.prepare(
    `UPDATE gemini_quota_ledger SET reserved = reserved + 1, updated_ts = ?
     WHERE bucket_key = ? AND reserved < cap RETURNING reserved`
  ).bind(nowTs, hourKey).all();
  if (!hourResult.results.length) {
    // Compensate: release the day slot this call just reserved, since the
    // overall reservation is being rejected. Floor at 0 defensively, even
    // though this call is the one that just incremented it, in case a
    // concurrent compensation from a different failed reservation is
    // racing on the same bucket.
    await env.DB.prepare(
      `UPDATE gemini_quota_ledger SET reserved = MAX(0, reserved - 1), updated_ts = ? WHERE bucket_key = ?`
    ).bind(nowTs, dayKey).run();
    return { admitted: false, reason: 'hourly_limit_reached' };
  }

  return { admitted: true, reason: null };
}

// ---- Cross-consumer observability (impure, D1). Never throws -- callers
// wrap this the same defensive way recordGeminiInvestigation already is.
// This is the table that answers "how many Gemini requests did the
// application actually make" (root-cause audit Phase 6/15), independent of
// and in addition to each consumer's own richer table
// (gemini_investigations / gemini_daily_analysis / link_gemini_analysis,
// all of which are UNCHANGED by this PR and still hold their
// success-specific content). quotaDecision is 'admitted' when a real
// network call was attempted, or 'deferred_daily' / 'deferred_hourly' when
// reserveGeminiQuotaSlot rejected the reservation and NO network call was
// made. httpStatus is null whenever no network call happened. ----
async function recordGeminiProviderCall(env, { correlationId, consumer, asset, requestTs, model, quotaDecision, httpStatus, responseStatus, errorCategory }) {
  await env.DB.prepare(
    `INSERT INTO gemini_provider_calls
     (correlation_id, consumer, asset, request_ts, provider, model, quota_decision, http_status, response_status, error_category, created_ts)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`
  ).bind(
    correlationId, consumer, asset ?? null, requestTs, 'google_generative_language', model,
    quotaDecision, httpStatus ?? null, responseStatus, errorCategory ?? null, Date.now()
  ).run();
}

// ---- Shared low-level Gemini caller (impure, the only place either
// narrative consumer calls fetch() against Google). Consolidates what were
// originally two duplicated fetch blocks (no timeout, no consistent error
// classification) into one {ok, status, text, errorCategory} shape.
// Grounding (Google Search) support was removed entirely along with the
// automated Market Intelligence investigation that used it -- see the
// comment above INVESTIGATION_ASSETS for the full story. Nothing in this
// codebase requests it anymore. ----
const GEMINI_CALL_TIMEOUT_MS = 20000;

async function callGeminiGenerateContent(env, { model, prompt }) {
  if (!env.GEMINI_API_KEY) {
    return { ok: false, status: null, text: null, errorCategory: 'error', errorMessage: 'GEMINI_API_KEY not configured on this Worker' };
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), GEMINI_CALL_TIMEOUT_MS);
  try {
    const body = { contents: [{ parts: [{ text: prompt }] }] };
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
      { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY }, body: JSON.stringify(body), signal: controller.signal }
    );
    if (res.status === 429) {
      // Read the real body -- confirmed via V1's PulseWorker investigation
      // that a bare 429 can mean genuinely different things ("rate limited"
      // vs "RESOURCE_EXHAUSTED: prepayment credits depleted", which needs a
      // completely different fix). Previously hardcoded to a generic
      // string here, discarding exactly the detail that mattered.
      const errBody = await res.text().catch(() => '');
      return { ok: false, status: 429, text: null, errorCategory: 'rate_limited', errorMessage: `Gemini API 429: ${errBody.slice(0, 500)}` };
    }
    if (!res.ok) {
      const errBody = await res.text();
      return { ok: false, status: res.status, text: null, errorCategory: 'error', errorMessage: `Gemini API returned ${res.status}: ${errBody.slice(0, 500)}` };
    }
    const data = await res.json();
    const text = data?.candidates?.[0]?.content?.parts?.map(p => p.text).join('') ?? '';
    if (!text) {
      return { ok: false, status: res.status, text: null, errorCategory: 'malformed_response', errorMessage: 'Empty or unexpected Gemini response shape' };
    }
    return { ok: true, status: res.status, text, errorCategory: null, errorMessage: null };
  } catch (err) {
    const errorCategory = err.name === 'AbortError' ? 'timeout' : 'error';
    return { ok: false, status: null, text: null, errorCategory, errorMessage: String(err?.message || err).slice(0, 1000) };
  } finally {
    clearTimeout(timeout);
  }
}

// Pure. Maps a runGeminiDailyAnalysis/runLinkGeminiAnalysis result status to
// an honest HTTP status code -- the frontend (or anything reading this
// route directly) must be able to tell "we chose not to call Gemini right
// now" (429, quota_deferred) apart from "Gemini/the network genuinely
// failed" (502/504) apart from a real success (200). Never collapses these
// into a single generic 500 the way the old catch-all did.
function geminiStatusToHttpCode(status) {
  if (status === 'ok') return 200;
  if (status === 'quota_deferred' || status === 'rate_limited') return 429;
  if (status === 'timeout') return 504;
  if (status === 'malformed_response' || status === 'error') return 502;
  return 500;
}


// Pure. PR #2 review, BLOCKER 3: never invents a value. timestamp_source is
// 'gemini_reported' whenever a first_public_timestamp was actually provided
// (currently the only source of this data), or 'unknown' when it wasn't --
// there is no third case, since nothing else in this system populates
// first_public_timestamp yet. timestamp_confidence trusts Gemini's own
// reported confidence ONLY if it's one of the four allowed values;
// anything else (missing, malformed, hallucinated) is downgraded to
// 'UNKNOWN' rather than passed through or guessed. discovery_timestamp is
// never substituted for first_public_timestamp anywhere in this function or
// its callers -- see the dedicated regression test.
function deriveTimestampProvenance(firstPublicTimestamp, reportedConfidence) {
  if (firstPublicTimestamp == null) {
    return { timestampSource: 'unknown', timestampConfidence: 'UNKNOWN' };
  }
  const ALLOWED = ['HIGH', 'MEDIUM', 'LOW', 'UNKNOWN'];
  const timestampConfidence = ALLOWED.includes(reportedConfidence) ? reportedConfidence : 'UNKNOWN';
  return { timestampSource: 'gemini_reported', timestampConfidence };
}

// Pure. Strips markdown code fences if Gemini wraps its JSON despite
// instructions, then parses. Throws (caller catches) on genuinely malformed
// JSON -- never silently returns a partial/guessed structure.
function parseGeminiInvestigationResponse(rawText) {
  const cleaned = rawText.trim().replace(/^```json\s*/i, '').replace(/^```\s*/i, '').replace(/```\s*$/i, '').trim();
  return JSON.parse(cleaned);
}

// Pure. Structural validation of the parsed response, BEFORE any per-
// catalyst field validation (validateCatalystPayload handles that, per
// catalyst). Checks the shape Gemini must return, not the content quality.
function validateGeminiInvestigationResponse(parsed) {
  const errors = [];
  if (parsed == null || typeof parsed !== 'object') { return { valid: false, errors: ['response is not a JSON object'] }; }
  if (!Array.isArray(parsed.assets)) errors.push('missing or invalid assets array');
  if (parsed.market_classification != null && !ALLOWED_MARKET_CLASSIFICATIONS.includes(parsed.market_classification)) {
    errors.push(`invalid market_classification: ${parsed.market_classification}`);
  }
  if (parsed.catalysts != null && !Array.isArray(parsed.catalysts)) errors.push('catalysts must be an array');
  for (const catalyst of parsed.catalysts || []) {
    const sourceCheck = validateCatalystSources(catalyst.sources);
    if (!sourceCheck.valid) errors.push(...sourceCheck.errors);
  }
  return { valid: errors.length === 0, errors };
}

// Pure. Source validation per .ai/GEMINI_MARKET_INTELLIGENCE.md's "Source
// Requirements" -- every source needs at minimum a URL, and if a source
// array is present it must not be empty (a catalyst with zero sources is
// not evidence, per "Gemini must not invent URLs" -- an empty/missing
// source list should have produced NO_CLEAR_CATALYST instead of a catalyst
// entry at all).
function validateCatalystSources(sources) {
  const errors = [];
  if (!Array.isArray(sources) || sources.length === 0) {
    errors.push('catalyst has no sources -- a catalyst without at least one source is not valid evidence');
    return { valid: false, errors };
  }
  for (const [i, source] of sources.entries()) {
    if (!source.url) errors.push(`source[${i}] missing url`);
    else if (!/^https?:\/\/\S+$/.test(source.url)) errors.push(`source[${i}] url is not well-formed: ${source.url}`);
  }
  return { valid: errors.length === 0, errors };
}

// ---- Orchestrates one investigation end-to-end. NEVER throws -- every
// failure path (timeout, malformed response, rate limit, network error,
// validation failure, no credible catalyst) is caught and recorded as an
// audit row, never propagated. Callers (evaluateGeminiTriggers) rely on
// this never throwing so one candidate's failure can't stop the others in
// the same cycle. ----
// ---- Analyst Relay: the investigation mechanism. ----
// Was originally built as a fallback for when the paid grounded API path
// was rate-limited; the automated investigateMarketEvent/
// evaluateGeminiTriggers it was a fallback FOR has since been removed
// entirely (Google Search grounding requires a funded, billing-enabled
// Cloud project -- a recurring cost this project stopped paying). This is
// now the only investigation mechanism, not a fallback for anything.
//
// - Writes to its own table (analyst_relay_log) only -- NEVER to
//   gemini_investigations. That table and its historical rows are left
//   alone as a record of the grounded-API attempts that were made, but
//   nothing writes new rows to it anymore.
// - Uses a distinct ID prefix (AR-) on the catalysts it writes to
//   coin_catalyst_log, so real catalyst data stays usable by the rest of
//   the app (tiles, other reads) while remaining traceable to its source.
// - sourceGrounded is unconditionally false -- a pasted chat response has
//   no verifiable {searchQueries, groundedSources} the way a real API
//   response would, regardless of what the model may actually have done.
// - Never touches reserveGeminiQuotaSlot / GEMINI_SHARED_QUOTA_CONFIG --
//   this path was never budgeted, since it was never the thing that could
//   run up a bill.
// =====================================================================

// Read-only. Surfaces the same candidate the automated investigation would
// have picked up next, using the exact same ranking/threshold logic --
// "worth pasting into Gemini yourself" means the same thing "worth
// spending the automated budget on" does, deliberately not a separate,
// looser bar. selectWithinBudget's budget of 1 here just means "return at
// most one candidate for the single prompt slot the UI shows" -- it has
// nothing to do with any Gemini API quota.
async function getAnalystRelayCandidate(env) {
  const nowTs = Date.now();
  const candidates = await buildInvestigationCandidates(env, nowTs);
  if (candidates.length === 0) return { ok: true, hasCandidate: false };
  const ranked = rankInvestigationCandidates(candidates);
  const { selected } = selectWithinBudget(ranked, 1);
  if (selected.length === 0) return { ok: true, hasCandidate: false };
  const candidate = selected[0];
  // Same shared builder investigateMarketEvent uses -- see
  // buildInvestigationContext's own comment for why that's the point.
  const context = await buildInvestigationContext(env, candidate, nowTs);
  const { factualSummary, prompt } = formatContextForAnalyst(context);
  return {
    ok: true, hasCandidate: true,
    candidateId: candidate.id, assets: candidate.assets,
    promptRequestedTs: nowTs,
    factualSummary, // for the UI's separate FACTUAL DATA block
    prompt, // the copy-paste text -- same underlying facts as Gemini receives
    contextHash: context.contextHash,
    context, // full structured context, so recordAnalystRelay can persist exactly what was shown
  };
}

// Parses and records a human-pasted Gemini-app response. Reuses the exact
// same parse/validate/catalyst-write pipeline investigateMarketEvent uses
// for a real API response -- no separate parsing logic to maintain or
// drift out of sync.
async function recordAnalystRelay(env, { candidateId, assets, promptRequestedTs, rawResponseText, context }) {
  const relayId = `AR-${Date.now()}-${candidateId}`;
  const submittedTs = Date.now();
  let validationStatus = 'error', errorMessage = null, catalystsWritten = 0, parsed = null;

  try {
    parsed = parseGeminiInvestigationResponse(rawResponseText);
    const structureCheck = validateGeminiInvestigationResponse(parsed);

    if (!structureCheck.valid) {
      validationStatus = 'invalid_response';
      errorMessage = structureCheck.errors.join('; ');
    } else if (!parsed.catalysts || parsed.catalysts.length === 0) {
      validationStatus = 'no_catalyst_found';
    } else {
      validationStatus = 'ok';
      const existing = await fetchCatalystsForPeriod(env, submittedTs - 24 * 3600 * 1000, submittedTs + 1);
      for (const catalyst of parsed.catalysts) {
        const affectedAssets = Array.isArray(catalyst.assets) && catalyst.assets.length ? catalyst.assets : (assets || []);
        for (const asset of affectedAssets) {
          const eventTimestamp = catalyst.event_timestamp ? Date.parse(catalyst.event_timestamp) : null;
          const firstPublicTimestamp = catalyst.first_public_timestamp ? Date.parse(catalyst.first_public_timestamp) : null;
          const payload = {
            coin: asset, category: catalyst.category, marketClassification: parsed.market_classification,
            sourceUrl: catalyst.sources?.[0]?.url,
            eventTimestamp: Number.isFinite(eventTimestamp) ? eventTimestamp : null,
            firstPublicTimestamp: Number.isFinite(firstPublicTimestamp) ? firstPublicTimestamp : null,
            discoveryTimestamp: submittedTs,
          };
          const payloadCheck = validateCatalystPayload(payload);
          if (!payloadCheck.valid) continue;

          const dedupeCandidate = { coin: asset, category: catalyst.category, ts: payload.eventTimestamp ?? submittedTs };
          if (isDuplicateCatalyst(dedupeCandidate, existing)) continue;

          const { timestampSource, timestampConfidence } = deriveTimestampProvenance(payload.firstPublicTimestamp, catalyst.first_public_timestamp_confidence);

          await recordCatalyst(env, {
            coin: asset, ts: payload.eventTimestamp ?? submittedTs, category: catalyst.category,
            direction: catalyst.direction ?? null, marketClassification: parsed.market_classification ?? null,
            sourceUrl: payload.sourceUrl ?? null, discoveryTimestamp: submittedTs,
            firstPublicTimestamp: payload.firstPublicTimestamp, confidence: catalyst.confidence ?? null,
            investigationId: relayId,
            sourceGrounded: false,
            timestampSource, timestampConfidence,
          });
          catalystsWritten++;
        }
      }
    }
  } catch (err) {
    validationStatus = err instanceof SyntaxError ? 'malformed_response' : 'error';
    errorMessage = String(err?.message || err).slice(0, 1000);
  }

  await env.DB.prepare(
    `INSERT INTO analyst_relay_log
     (relay_id, candidate_id, assets_json, prompt_requested_ts, submitted_ts, raw_response_text, parsed_json, validation_status, error_message, catalysts_written, source, context_json, context_hash)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`
  ).bind(
    relayId, candidateId ?? null, JSON.stringify(assets || []), promptRequestedTs ?? null, submittedTs,
    String(rawResponseText || '').slice(0, 20000), parsed ? JSON.stringify(parsed) : null,
    validationStatus, errorMessage, catalystsWritten, 'human_relay',
    context ? JSON.stringify(context) : null, context?.contextHash ?? null
  ).run();

  return { ok: true, relayId, validationStatus, errorMessage, catalystsWritten, contextHash: context?.contextHash ?? null };
}


// ---- D1 orchestration: gathers rows, never mutates anything ----
async function fetchResolvedRows(env, table, { coin, horizonHours, sinceResolvedTs, probColumn = 'p_up', calibratedColumn = 'calibrated_p_up' } = {}) {
  const conditions = ['realized_up IS NOT NULL'];
  const params = [];
  if (coin) { conditions.push('coin = ?'); params.push(coin); }
  if (horizonHours) { conditions.push('horizon_hours = ?'); params.push(horizonHours); }
  if (sinceResolvedTs) { conditions.push('resolved_ts >= ?'); params.push(sinceResolvedTs); }
  // challenger_predictions has no volatility_percentile column (only
  // predictions/link_predictions/eth_predictions do) -- selecting it
  // unconditionally threw a real SQLITE_ERROR ("no such column") on every
  // call for that table, which buildDailyReport's Challenger-vs-Production
  // comparison makes unconditionally for BTC and LINK. That's why
  // /api/learning/daily (and /api/learning/chatgpt, same underlying call)
  // 500'd on every single request -- not a connectivity issue, a genuine
  // column mismatch. NULL AS keeps the shape identical for every caller
  // (mostConfidentMistakes/groupByRegime read volatility_percentile off
  // the mapped row either way) rather than branching the row-mapping logic
  // per table.
  const volatilityExpr = table === 'challenger_predictions' ? 'NULL' : 'volatility_percentile';
  const sql = `SELECT ts, resolved_ts, horizon_hours, realized_up, ${volatilityExpr} as volatility_percentile, trend_strength, is_regime_anomaly,
                      ${probColumn} as raw_p, ${calibratedColumn} as calibrated_p
               FROM ${table} WHERE ${conditions.join(' AND ')} ORDER BY ts ASC`;
  const { results } = await env.DB.prepare(sql).bind(...params).all();
  return results.map(r => ({
    ts: r.ts, resolved_ts: r.resolved_ts, horizon_hours: r.horizon_hours, realized_up: r.realized_up,
    volatility_percentile: r.volatility_percentile, trend_strength: r.trend_strength, is_regime_anomaly: r.is_regime_anomaly,
    // Prefer the calibrated probability when present -- same fallback
    // semantics runPrediction itself uses (calibrated_p_up falls back to
    // raw pUp when no curve exists yet).
    p: r.calibrated_p != null ? r.calibrated_p : r.raw_p,
  }));
}

const LEARNING_ASSETS = [
  { key: 'BTC', table: 'predictions', coinFilter: false, probColumn: 'p_up', calibratedColumn: 'calibrated_p_up' },
  { key: 'LINK', table: 'link_predictions', coinFilter: false, probColumn: 'p_up', calibratedColumn: 'calibrated_p_up' },
  { key: 'ETH', table: 'eth_predictions', coinFilter: false, probColumn: 'p_up', calibratedColumn: 'calibrated_p_up' },
];

// =====================================================================
// ---- Daily report caching ----
// buildDailyReport (below) scans every resolved row across predictions/
// link_predictions/eth_predictions/challenger_predictions -- ~3,000+ rows
// and growing every cron cycle -- to compute calibration curves, regime
// grouping, drift, confidence buckets. GET /api/learning/daily and
// /api/learning/chatgpt were recomputing this FRESH on every single page
// view, with no caching at all, unconditionally, even though the
// underlying data only actually changes once per 3-hourly cron cycle.
//
// Only caches the all-time report (dateStr == null) -- the case the
// frontend actually calls on every page load. A specific ?date= filter is
// a rarer, smaller-scoped historical-browsing path and still computes
// live; not worth the complexity of a per-date cache for something this
// infrequent.
//
// Single-row table (id=1, enforced by a CHECK constraint) -- there's only
// ever one "current" cached report, upserted via INSERT OR REPLACE.
// =====================================================================
async function getCachedDailyReport(env) {
  const row = await env.DB.prepare('SELECT report_json, generated_ts FROM daily_report_cache WHERE id = 1').first();
  if (!row) return null;
  try {
    return { report: JSON.parse(row.report_json), generatedTs: row.generated_ts };
  } catch {
    return null; // corrupt cache row (should never happen) -- treated as a miss, not a crash
  }
}

async function refreshDailyReportCache(env) {
  const report = await buildDailyReport(env, {});
  await env.DB.prepare(
    'INSERT INTO daily_report_cache (id, report_json, generated_ts) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET report_json = excluded.report_json, generated_ts = excluded.generated_ts'
  ).bind(JSON.stringify(report), Date.now()).run();
  return report;
}

async function buildDailyReport(env, { dateStr } = {}) {
  const nowTs = Date.now();
  const DAY = 24 * 3600 * 1000;
  let sinceResolvedTs = null, untilResolvedTs = null;
  if (dateStr) {
    const dayStart = Date.parse(`${dateStr}T00:00:00Z`);
    if (Number.isNaN(dayStart)) return { ok: false, error: 'invalid date, expected YYYY-MM-DD' };
    sinceResolvedTs = dayStart;
    untilResolvedTs = dayStart + DAY;
  }

  const report = {
    ok: true,
    generated_at: nowTs,
    date: dateStr || 'all_time',
    dataset_health: {},
    overall_performance: {},
    confidence_analysis: {},
    model_comparison: {},
    regime_analysis: {},
    error_analysis: {},
    market_catalysts: { status: 'no_catalysts_logged_for_period', catalysts: [] },
    model_drift: {},
    candidate_experiments: [],
    status: 'GREEN',
  };

  const perAsset = {};
  for (const asset of LEARNING_ASSETS) {
    let rows = await fetchResolvedRows(env, asset.table, { horizonHours: null, probColumn: asset.probColumn, calibratedColumn: asset.calibratedColumn });
    if (untilResolvedTs) rows = rows.filter(r => r.resolved_ts >= sinceResolvedTs && r.resolved_ts < untilResolvedTs);
    perAsset[asset.key] = rows;
  }

  // ---- Dataset health ----
  for (const asset of LEARNING_ASSETS) {
    const { results } = await env.DB.prepare(`SELECT COUNT(*) as n, SUM(realized_up IS NULL) as unresolved FROM ${asset.table}`).all();
    report.dataset_health[asset.key] = { total_rows: results[0].n, unresolved: results[0].unresolved, resolved_in_period: perAsset[asset.key].length };
  }

  // ---- Overall performance + confidence + regime + error + drift, per asset+horizon ----
  for (const asset of LEARNING_ASSETS) {
    const rows = perAsset[asset.key];
    report.overall_performance[asset.key] = summarizeRows(rows);
    report.confidence_analysis[asset.key] = rows.length >= LEARNING_MIN_SAMPLE
      ? { buckets: bucketByConfidence(rows), most_confident_mistakes: mostConfidentMistakes(rows) }
      : { status: 'insufficient_data', n: rows.length };
    report.regime_analysis[asset.key] = groupByRegime(rows);
    report.error_analysis[asset.key] = mostConfidentMistakes(rows, 10);
    report.model_drift[asset.key] = computeDrift(rows, nowTs);

    for (const h of [12, 24]) {
      const hRows = rows.filter(r => r.horizon_hours === h);
      report.overall_performance[`${asset.key}_${h}h`] = summarizeRows(hRows);
    }
  }

  // ---- Challenger vs Production comparison (all three coins now that ETH has a challenger too) ----
  for (const coin of ['BTC', 'LINK', 'ETH']) {
    const coreRows = perAsset[coin];
    const challengerRows = await fetchResolvedRows(env, 'challenger_predictions', { coin, probColumn: 'p_up_tilted', calibratedColumn: 'calibrated_p_up_flat' });
    const filteredChallenger = untilResolvedTs ? challengerRows.filter(r => r.resolved_ts >= sinceResolvedTs && r.resolved_ts < untilResolvedTs) : challengerRows;
    report.model_comparison[coin] = {
      production: summarizeRows(coreRows),
      challenger: summarizeRows(filteredChallenger),
    };
  }

  // ---- Market catalysts (real query, see fetchCatalystsForPeriod) ----
  const catalystRows = await fetchCatalystsForPeriod(env, sinceResolvedTs, untilResolvedTs);
  report.market_catalysts = catalystRows.length
    ? { status: 'ok', catalysts: catalystRows }
    : { status: 'no_catalysts_logged_for_period', catalysts: [] };

  // ---- Status rollup ----
  const anyInsufficient = Object.values(report.overall_performance).every(v => v.status === 'insufficient_data');
  const anyDriftFlag = LEARNING_ASSETS.some(a => report.model_drift[a.key]?.flag);
  if (anyInsufficient) report.status = 'YELLOW';
  if (anyDriftFlag) report.status = report.status === 'GREEN' ? 'YELLOW' : report.status;

  return report;
}

// Compact, AI-analysis-optimized projection of the same report -- smaller
// payload, no secrets, no raw DB access, read-only (per .ai/ARCHITECTURE.md
// Security section).
function compactForChatGpt(report) {
  return {
    generated_at: report.generated_at,
    date: report.date,
    status: report.status,
    dataset_health: report.dataset_health,
    key_metrics: report.overall_performance,
    model_comparison: report.model_comparison,
    regime_changes: Object.fromEntries(LEARNING_ASSETS.map(a => [a.key, report.model_drift[a.key]?.flag || null])),
    important_errors: Object.fromEntries(LEARNING_ASSETS.map(a => [a.key, report.error_analysis[a.key]])),
    market_catalysts: report.market_catalysts,
    candidate_experiments: report.candidate_experiments,
  };
}

//
// Deliberately separate from the original PulseWorker (sentiment-ff75) so
// prediction-model experimentation here can never destabilize the working
// V1 sentiment/alert pipeline. Shares the same D1 database (sentiment-history)
// by design — see wrangler.toml — so the model has real history to learn
// from immediately instead of starting from zero.
//
// Architecture principle carried over from V1: this Worker computes
// deterministically and/or calls Gemini for narration. It never asks an LLM
// to invent a price or a probability — those come from the model itself.

// Shared by the /predict HTTP route and the cron handler below, so both
// paths run identical logic rather than the schedule quietly drifting from
// what a manual visit does.
// ---- Challenger model: regime-conditional trend/reversion ----
// Deliberately NOT a k-NN variant, and deliberately NOT wired into the
// original model in any way — this is a genuinely different approach,
// logged in parallel for comparison, same "log but don't replace"
// discipline already proven with adaptive-K. Motivated by a specific,
// confirmed finding: the 35 resolved is_regime_anomaly=1 predictions
// scored 22.9% accuracy (worse than the original model's own opposite-of-
// coinflip miss rate) against a naive "trend continues" baseline that
// would have scored 97.1% in that same window. The tripwire correctly
// flags novel conditions; the k-NN's own read during those conditions has
// now been empirically bad twice (once in the offline fear/greed regime
// split, once here) — this tests whether a simple, transparent,
// deterministic trend-persistence read does better specifically in the
// conditions the tripwire flags, while deferring to the existing model
// when today's setup DOES resemble history well.
//
// Isolation is deliberate: this function does NOT import or recompute any
// part of runPrediction's k-NN distance matrix — it reads the SAME
// is_regime_anomaly value runPrediction already computed for today in
// this same cycle (passed in via coreResult), rather than an independent
// approximation that could quietly drift from the original definition.
// Everything else here — trailing return, the Foufi driver tilt — is
// fully separate logic that cannot affect the original model even if it
// has a bug.
async function runChallengerPrediction(env, { coin, horizonHours, priceTable, priceCol, priceNow, coreResult }, { persist = true, claimToken = null } = {}) {
  if (!coreResult || coreResult.status !== 'ok') {
    return { ok: true, status: 'skipped_core_not_ok' };
  }
  const lagMs = horizonHours * 60 * 60 * 1000;
  const nowTs = coreResult.ts;
  const isAnomalous = !!coreResult.regime_anomaly;

  // Trailing return over the SAME window as the horizon being predicted
  // (24h trailing to inform a 24h-forward guess, 12h to inform 12h) —
  // symmetric and easy to audit, not tuned for best fit.
  const { results: priceRows } = await env.DB.prepare(
    `SELECT ts, ${priceCol} as price FROM ${priceTable} WHERE ts <= ? ORDER BY ts DESC LIMIT 200`
  ).bind(nowTs).all();
  const trailingTarget = nowTs - lagMs;
  const trailingRow = priceRows.find(r => r.ts <= trailingTarget) || priceRows[priceRows.length - 1];
  const trailingReturnPct = trailingRow && trailingRow.price
    ? (priceNow - trailingRow.price) / trailingRow.price * 100
    : null;

  // Flat variant: pure regime gate. Anomalous -> shrink the core k-NN's
  // own p_up toward 0.5 (same direction, less confidence) instead of
  // betting on trailing-return continuation. Calibration check (2026-08)
  // showed the old trend-persistence bet was backwards: of 29 resolved
  // BTC anomaly cases, 18 had a negative trailing return, and all 18
  // resolved up -- dips inside an anomaly got bought back within the
  // horizon essentially every time in this dataset. Flipping the sign
  // would just overfit to that same bull-market pattern. "Anomalous"
  // only means no good historical analog exists; the honest response to
  // that is less confidence, not a punchier directional call either way.
  // Not anomalous -> defer to the original model's own p_up, on the
  // theory that when today's setup DOES resemble history well, the
  // k-NN's own logic is the more trustworthy read.
  const ANOMALY_SHRINK = 0.5; // halve the distance from 0.5 when no good analog exists
  let pUpFlat;
  if (isAnomalous) {
    pUpFlat = 0.5 + (coreResult.p_up - 0.5) * ANOMALY_SHRINK;
  } else {
    pUpFlat = coreResult.p_up;
  }
  pUpFlat = Math.max(0.05, Math.min(0.95, pUpFlat));

  // Trend-strength guardrail: if a strong trend disagrees with pUpFlat's
  // own lean (in either direction), dampen further. Reuses the core
  // model's trend_strength (computed once in runPrediction/runLinkPrediction)
  // rather than recomputing here.
  pUpFlat = applyTrendGuardrail(pUpFlat, coreResult.trend_strength);
  pUpFlat = Math.max(0.05, Math.min(0.95, pUpFlat));

  // Genuinely adaptive layer: decile-bucket recalibration built from
  // CHALLENGER'S OWN resolved track record (not the core model's), same
  // technique already proven safe for the core model (buildCalibrationCurve/
  // applyCalibratedProbability, unchanged, reused as-is). Additive -- never
  // replaces pUpFlat, which stays exactly what it's always been. Tracked as
  // its own separate, scored variant (see getChallengerCalibrationHistory)
  // so whether this actually helps gets decided by real accumulated
  // evidence, not assumed on the way in.
  const challengerCurveRows = await getLatestChallengerCalibrationCurve(env, coin, horizonHours);
  const calibratedPUpFlat = applyCalibratedProbability(pUpFlat, challengerCurveRows);

  // Tilted variant: identical to flat UNLESS today is anomalous AND a
  // fresh (<=30h, same convention as V1's srcFoufi) Foufi digest names a
  // driver this Worker has a mapped lean for (macro/tradfi only - micro
  // has no mapped lean, logged as uncovered rather than faked). When
  // available, Foufi's stated lean for that category either reinforces
  // (agrees with trailing-return direction -> push further from 0.5) or
  // dampens (disagrees -> pull toward 0.5) the flat read. Fixed +-0.10,
  // same "modest, not an override" conservatism as V1's own driver boost.
  let pUpTilted = pUpFlat, driverUsed = null, driverAgreement = null, foufiVideoId = null;
  if (isAnomalous && trailingReturnPct != null) {
    try {
      const digest = await env.DB.prepare(
        'SELECT video_id, published_ts, transcript_status, summary_json FROM foufi_digest ORDER BY published_ts DESC LIMIT 1'
      ).first();
      if (digest && digest.transcript_status === 'ok' && digest.published_ts && (nowTs - digest.published_ts) / 3600000 <= 30) {
        const summary = JSON.parse(digest.summary_json || '{}');
        const drivers = [summary.dominant_driver, summary.secondary_driver].filter(d => d && d !== 'none');
        const driverLeanMap = { macro: summary.macro?.lean, tradfi: summary.tradfi?.lean };
        const mappedDriver = drivers.find(d => driverLeanMap[d]);
        if (mappedDriver) {
          const lean = driverLeanMap[mappedDriver];
          const trailingDir = trailingReturnPct > 0 ? 'bullish' : trailingReturnPct < 0 ? 'bearish' : 'neutral';
          driverUsed = mappedDriver;
          foufiVideoId = digest.video_id;
          if (lean === trailingDir) {
            driverAgreement = 'agree';
            pUpTilted = pUpFlat + (pUpFlat >= 0.5 ? 0.10 : -0.10);
          } else if (lean !== 'neutral' && trailingDir !== 'neutral') {
            driverAgreement = 'disagree';
            pUpTilted = 0.5 + (pUpFlat - 0.5) * 0.5; // dampen toward neutral, don't flip
          } else {
            driverAgreement = 'na';
          }
        } else if (drivers.includes('micro')) {
          driverUsed = 'micro'; driverAgreement = 'uncovered'; // no mapped lean - logged, not faked
        }
      }
    } catch (e) {
      // Foufi lookup failing must never break the challenger prediction itself
      driverAgreement = 'lookup_error';
    }
  }
  pUpTilted = Math.max(0.05, Math.min(0.95, pUpTilted));

  // Learning Roadmap §3, Experiment 3: trend-persistence/momentum
  // overlay -- see computeMomentumBlend's own comment for full
  // reasoning, threshold/weight documentation, and why
  // applyTrendGuardrail wasn't reused for this specific mechanism.
  const { pUpMomentum, momentumTriggered } = computeMomentumBlend(
    isAnomalous, coreResult.trend_strength, pUpFlat, MOMENTUM_TREND_THRESHOLD_V1, MOMENTUM_BLEND_WEIGHT_V1
  );

  let insert = null;
  if (persist) {
    if (claimToken === null) {
      insert = await env.DB.prepare(
        `INSERT INTO challenger_predictions
         (coin, ts, target_ts, horizon_hours, price_at_prediction, is_regime_anomaly, trailing_return_pct,
          p_up_flat, p_up_tilted, driver_used, driver_agreement, foufi_digest_video_id, trend_strength, calibrated_p_up_flat,
          p_up_momentum, momentum_triggered,
          model_version, git_commit_sha)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      ).bind(
        coin, nowTs, nowTs + lagMs, horizonHours, priceNow, isAnomalous ? 1 : 0, trailingReturnPct,
        pUpFlat, pUpTilted, driverUsed, driverAgreement, foufiVideoId, coreResult.trend_strength ?? null,
        Number(calibratedPUpFlat.toFixed(3)),
        Number(pUpMomentum.toFixed(3)), momentumTriggered ? 1 : 0,
        MODEL_VERSIONS.challenger, currentGitSha(env)
      ).run();
    } else {
      insert = await env.DB.prepare(
        `INSERT INTO challenger_predictions
         (coin, ts, target_ts, horizon_hours, price_at_prediction, is_regime_anomaly, trailing_return_pct,
          p_up_flat, p_up_tilted, driver_used, driver_agreement, foufi_digest_video_id, trend_strength, calibrated_p_up_flat,
          p_up_momentum, momentum_triggered,
          model_version, git_commit_sha)
         SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?
         FROM stale_refresh_claim WHERE coin = ? AND claim_token = ?`
      ).bind(
        coin, nowTs, nowTs + lagMs, horizonHours, priceNow, isAnomalous ? 1 : 0, trailingReturnPct,
        pUpFlat, pUpTilted, driverUsed, driverAgreement, foufiVideoId, coreResult.trend_strength ?? null,
        Number(calibratedPUpFlat.toFixed(3)),
        Number(pUpMomentum.toFixed(3)), momentumTriggered ? 1 : 0,
        MODEL_VERSIONS.challenger, currentGitSha(env), coin, claimToken
      ).run();
    }
  }

  return {
    ok: true, status: 'ok', id: insert ? insert.meta.last_row_id : null, persisted: persist, coin, horizon_hours: horizonHours,
    is_regime_anomaly: isAnomalous, trailing_return_pct: trailingReturnPct != null ? Number(trailingReturnPct.toFixed(2)) : null,
    p_up_flat: Number(pUpFlat.toFixed(3)), p_up_tilted: Number(pUpTilted.toFixed(3)),
    calibrated_p_up_flat: Number(calibratedPUpFlat.toFixed(3)),
    p_up_momentum: Number(pUpMomentum.toFixed(3)), momentum_triggered: momentumTriggered,
    driver_used: driverUsed, driver_agreement: driverAgreement, trend_strength: coreResult.trend_strength ?? null,
  };
}

// Resolves any challenger prediction whose horizon has passed. Fully
// separate from backfillPredictions (the original model's resolver) -
// same isolation principle as the prediction function itself.
async function backfillChallengerPredictions(env) {
  const nowTs = Date.now();
  const { results: pending } = await env.DB.prepare(
    'SELECT * FROM challenger_predictions WHERE resolved_ts IS NULL AND target_ts <= ?'
  ).bind(nowTs).all();
  let resolvedCount = 0;
  for (const p of pending) {
    const priceTable = p.coin === 'LINK' ? 'link_data' : p.coin === 'ETH' ? 'eth_data' : 'btc_data';
    const priceCol = p.coin === 'LINK' ? 'link_price' : p.coin === 'ETH' ? 'eth_price' : 'btc_price';
    const tolMs = p.horizon_hours * 60 * 60 * 1000 * 0.2;
    const { results: rows } = await env.DB.prepare(
      `SELECT ts, ${priceCol} as price FROM ${priceTable} WHERE ts BETWEEN ? AND ? ORDER BY ABS(ts - ?) ASC LIMIT 1`
    ).bind(p.target_ts - tolMs, p.target_ts + tolMs, p.target_ts).all();
    if (!rows.length) continue;
    const realizedPrice = rows[0].price;
    const realizedReturn = (realizedPrice - p.price_at_prediction) / p.price_at_prediction * 100;
    await env.DB.prepare(
      'UPDATE challenger_predictions SET realized_price=?, realized_return=?, realized_up=?, resolved_ts=? WHERE id=?'
    ).bind(realizedPrice, realizedReturn, realizedReturn > 0 ? 1 : 0, nowTs, p.id).run();
    resolvedCount++;
  }
  return resolvedCount;
}

// =====================================================================
// ---- Variant-aware calibration summary ----
// Answers one specific question for whichever variant selectBestVariant
// currently has chosen: "is this number trustworthy, and how much so" --
// in ONE consistent shape regardless of which of the 6 possible variants
// it is. Deliberately NOT reusing getCalibration's or
// getChallengerCalibration's full output shapes below -- each has fields
// specific to itself (driver_usage, ma_crossover_baseline, the
// experimental sub-object) that don't generalize across all 6 variants.
// This exists specifically to back the Dashboard tile, which needs to
// show a trust indicator for whatever's currently headlined, not the
// full diagnostic detail those richer functions provide elsewhere (Lab).
// =====================================================================
async function getVariantCalibrationSummary(env, coin, horizonHours, variant) {
  const coreTable = coreTableForCoin(coin);
  let rows;

  if (variant === 'original' || variant === 'calibrated' || variant === 'experimental') {
    const probField = variant === 'original' ? 'p_up' : variant === 'calibrated' ? 'calibrated_p_up' : 'p_up_experimental';
    const { results } = await env.DB.prepare(
      `SELECT ${probField} as p, realized_up FROM ${coreTable} WHERE horizon_hours=? AND realized_up IS NOT NULL AND ${probField} IS NOT NULL`
    ).bind(horizonHours).all();
    rows = results;
  } else if (variant === 'challenger_flat' || variant === 'challenger_tilted' || variant === 'challenger_calibrated') {
    const probField = variant === 'challenger_flat' ? 'p_up_flat' : variant === 'challenger_tilted' ? 'p_up_tilted' : 'calibrated_p_up_flat';
    const { results } = await env.DB.prepare(
      `SELECT ${probField} as p, realized_up FROM challenger_predictions WHERE coin=? AND horizon_hours=? AND realized_up IS NOT NULL AND ${probField} IS NOT NULL`
    ).bind(coin, horizonHours).all();
    rows = results;
  } else {
    return { ok: false, error: `unknown variant: ${variant}` };
  }

  const n = rows.length;
  if (n === 0) return { ok: true, variant, n_resolved: 0, note: 'No resolved predictions for this variant yet.' };

  const accuracy = rows.filter(r => (r.p >= 0.5) === (r.realized_up === 1)).length / n;
  const brier = rows.reduce((s, r) => s + (r.p - r.realized_up) ** 2, 0) / n;
  const upRate = rows.filter(r => r.realized_up === 1).length / n;
  const bestNaiveBrier = Math.min(0.25, upRate * (1 - upRate));
  const beatsNaiveBaseline = brier < bestNaiveBrier;

  return {
    ok: true, variant, n_resolved: n,
    accuracy: Number(accuracy.toFixed(3)),
    brier: Number(brier.toFixed(3)),
    naive_baseline_brier: Number(bestNaiveBrier.toFixed(3)),
    beats_naive_baseline: beatsNaiveBaseline,
    note: beatsNaiveBaseline
      ? 'Currently beats the best naive baseline.'
      : 'Does NOT beat the best naive baseline right now — a constant guess would have done as well or better.',
  };
}

// =====================================================================
// ---- Regime-directional research report ----
// READ-ONLY instrumentation. No writes, no effect on selectBestVariant,
// runPrediction, or any production behavior whatsoever -- a research tool,
// not a model input. Exists to let the regime-anomaly-directional-split
// audit (is_regime_anomaly conflating bullish/bearish conditions) be
// re-checked periodically as more independent episodes accumulate,
// without re-deriving the analysis by hand each time. The original
// ad-hoc version of this exact analysis found the hypothesis
// INCONCLUSIVE on ~3 real episodes over 24 days -- recommendation was to
// accumulate more data (weeks, not days) before any OOS test, let alone
// a production change. This function is that accumulation mechanism.
// =====================================================================

// Pure. Same bucket definitions used throughout the audit: normal (not
// anomalous), or anomalous split by trend_strength's sign at the moment
// the anomaly was flagged. trend_strength can be null for older rows
// (the column was added partway through this system's history) --
// those get their own bucket rather than being silently dropped or
// miscategorized.
function classifyRegimeBucket(isRegimeAnomaly, trendStrength) {
  if (isRegimeAnomaly !== 1) return 'normal';
  if (trendStrength == null) return 'no_trend_data';
  if (trendStrength > 0) return 'anomaly_pos_trend';
  if (trendStrength < 0) return 'anomaly_neg_trend';
  return 'anomaly_zero_trend';
}

async function computeRegimeDirectionalReport(env, coin, horizonHours) {
  const table = coreTableForCoin(coin);
  const { results: rows } = await env.DB.prepare(
    `SELECT ts, p_up, realized_up, is_regime_anomaly, trend_strength FROM ${table} WHERE resolved_ts IS NOT NULL AND horizon_hours=? ORDER BY ts ASC`
  ).bind(horizonHours).all();

  // ---- Prediction-level bucket table -- same shape as the ad-hoc audit
  // SQL, so results are directly comparable to that report. ----
  const buckets = {};
  for (const r of rows) {
    const b = classifyRegimeBucket(r.is_regime_anomaly, r.trend_strength);
    if (!buckets[b]) buckets[b] = { n: 0, correct: 0, up: 0 };
    buckets[b].n++;
    if ((r.p_up >= 0.5) === (r.realized_up === 1)) buckets[b].correct++;
    if (r.realized_up === 1) buckets[b].up++;
  }
  const bucketSummary = {};
  for (const [name, s] of Object.entries(buckets)) {
    bucketSummary[name] = {
      n: s.n,
      original_accuracy: Number((100 * s.correct / s.n).toFixed(1)),
      pct_actually_up: Number((100 * s.up / s.n).toFixed(1)),
      always_up_baseline_accuracy: Number((100 * s.up / s.n).toFixed(1)),
      always_down_baseline_accuracy: Number((100 * (s.n - s.up) / s.n).toFixed(1)),
    };
  }

  // ---- Challenger comparison -- BTC/LINK only. Challenger does not run
  // for ETH (ethPredictAndLog never calls runChallengerPrediction, same
  // fact already confirmed and handled in /challenger-calibration). ----
  let challengerBucketSummary = null;
  if (coin === 'BTC' || coin === 'LINK') {
    const { results: chRows } = await env.DB.prepare(
      `SELECT p_up_flat, p_up_tilted, realized_up, is_regime_anomaly, trend_strength FROM challenger_predictions WHERE coin=? AND horizon_hours=? AND realized_up IS NOT NULL`
    ).bind(coin, horizonHours).all();
    const chBuckets = {};
    for (const r of chRows) {
      const b = classifyRegimeBucket(r.is_regime_anomaly, r.trend_strength);
      if (!chBuckets[b]) chBuckets[b] = { n: 0, correctFlat: 0, correctTilted: 0 };
      chBuckets[b].n++;
      if ((r.p_up_flat >= 0.5) === (r.realized_up === 1)) chBuckets[b].correctFlat++;
      if ((r.p_up_tilted >= 0.5) === (r.realized_up === 1)) chBuckets[b].correctTilted++;
    }
    challengerBucketSummary = {};
    for (const [name, s] of Object.entries(chBuckets)) {
      challengerBucketSummary[name] = {
        n: s.n,
        challenger_flat_accuracy: Number((100 * s.correctFlat / s.n).toFixed(1)),
        challenger_tilted_accuracy: Number((100 * s.correctTilted / s.n).toFixed(1)),
      };
    }
  }

  // ---- Episode detection: day-level majority-vote bucket, then group
  // consecutive days sharing the same bucket into one episode. The whole
  // point -- 345 anomaly-flagged predictions in the original audit were
  // ~3 real episodes, not 345 independent observations, and treating
  // them as independent would manufacture false statistical confidence. ----
  const dayBuckets = {};
  for (const r of rows) {
    const date = new Date(r.ts).toISOString().slice(0, 10);
    const b = classifyRegimeBucket(r.is_regime_anomaly, r.trend_strength);
    if (!dayBuckets[date]) dayBuckets[date] = {};
    dayBuckets[date][b] = (dayBuckets[date][b] || 0) + 1;
  }
  const sortedDates = Object.keys(dayBuckets).sort();
  const dayBucketSeq = sortedDates.map(date => {
    const counts = dayBuckets[date];
    const dominant = Object.entries(counts).sort((a, b) => b[1] - a[1])[0][0];
    return { date, bucket: dominant };
  });
  const episodes = [];
  for (const { date, bucket } of dayBucketSeq) {
    const last = episodes[episodes.length - 1];
    if (last && last.bucket === bucket) {
      last.end_date = date;
      last.n_days++;
    } else {
      episodes.push({ bucket, start_date: date, end_date: date, n_days: 1 });
    }
  }
  const episodeCountByBucket = {};
  for (const ep of episodes) {
    episodeCountByBucket[ep.bucket] = (episodeCountByBucket[ep.bucket] || 0) + 1;
  }

  return {
    ok: true, coin, horizon_hours: horizonHours, generated_at: Date.now(),
    raw_prediction_count: rows.length,
    bucket_summary: bucketSummary,
    challenger_bucket_summary: challengerBucketSummary,
    episode_count_by_bucket: episodeCountByBucket,
    episodes,
    note: 'Read-only research report -- does not feed into any prediction, selection, or calibration logic. See the regime-anomaly-directional-split audit for full methodology. Episode counts, not raw prediction counts, are what matter for statistical significance here.',
  };
}

// =====================================================================
// ---- Anomaly-conditioned performance audit (Learning Roadmap §3,
// Experiment 1) ----
// Extends the regime-directional report above with a second split
// dimension. That report only separates anomaly rows by trend_strength
// sign; this adds trailing-return sign (has price actually moved over
// the trailing window, independent of the MA-based trend_strength
// signal) as a SECOND axis, giving a genuine two-way cross for anomaly
// rows specifically -- normal (non-anomalous) rows are deliberately left
// as a single, unsplit bucket, matching the experiment's stated scope
// ("for anomaly rows, split by...").
//
// A completely separate function and route from computeRegimeDirectional
// Report / /research/regime-directional -- neither of those is modified
// by anything below. Read-only, deterministic, zero writes, zero
// interaction with prediction/selection/calibration logic of any kind.
// =====================================================================

// Pure. Deterministic two-way bucket classification for anomaly rows.
// Same null-handling philosophy as classifyRegimeBucket: missing data
// gets its own explicit bucket rather than being silently dropped or
// coerced into a default.
function classifyAnomalyConditionedBucket(isRegimeAnomaly, trendStrength, trailingReturnPct) {
  if (isRegimeAnomaly !== 1) return 'normal';
  const trendPart = trendStrength == null ? 'trendnodata'
    : trendStrength > 0 ? 'trendpos'
    : trendStrength < 0 ? 'trendneg'
    : 'trendzero';
  const trailingPart = trailingReturnPct == null ? 'trailingnodata'
    : trailingReturnPct > 0 ? 'continuation'
    : trailingReturnPct < 0 ? 'dip'
    : 'trailingflat';
  return `anomaly_${trendPart}_${trailingPart}`;
}

// Pure. Causal trailing return, single pass over pre-sorted data, no
// per-row D1 round trips (a naive per-prediction query here would be
// exactly the unbounded-round-trip-count pattern already confirmed
// elsewhere in this codebase to be a real production risk).
//
// Same window convention as runChallengerPrediction's own
// trailingReturnPct field (trailing over the SAME duration as the
// horizon being predicted -- 24h trailing informs a 24h-forward guess,
// 12h informs 12h) -- independently re-derived here rather than joined
// from challenger_predictions, since not every core prediction has a
// corresponding challenger row (Challenger persists on its own
// claim-token path and can be skipped independently of the core
// prediction) and this needs to cover every resolved core prediction,
// not just the subset with a challenger counterpart.
//
// priceRows and predictionRows MUST both already be sorted ascending by
// ts -- this is what makes the single forward-only pointer walk valid
// (O(n+m) total, never re-scans backward). For each prediction, finds
// the LATEST price row with ts <= (prediction.ts - lagMs): strictly
// backward-looking relative to the prediction's own timestamp, the same
// causal guarantee already established for Challenger's own trailing
// return. No row here is ever chosen using information from after the
// prediction moment.
function computeTrailingReturns(priceRows, predictionRows, lagMs) {
  const out = new Map(); // prediction id -> trailingReturnPct (or null)
  let priceIdx = 0;
  for (const pred of predictionRows) {
    const targetTs = pred.ts - lagMs;
    while (priceIdx + 1 < priceRows.length && priceRows[priceIdx + 1].ts <= targetTs) {
      priceIdx++;
    }
    const candidate = priceRows[priceIdx];
    const trailingPrice = (candidate && candidate.ts <= targetTs) ? candidate.price : null;
    const priceNow = pred.price_at_prediction;
    const trailingReturnPct = (trailingPrice != null && trailingPrice !== 0 && priceNow != null)
      ? (priceNow - trailingPrice) / trailingPrice * 100
      : null;
    out.set(pred.id, trailingReturnPct);
  }
  return out;
}

// Below this n OR this many independent episodes, a bucket is marked
// insufficient_sample -- never silently reported as if it were a
// reliable finding. MIN_SAMPLE_N=5 matches MIN_RESOLVED_ANALOGS's value
// elsewhere in this file, chosen independently here for the identical
// reasoning (below this, a rate is built on almost nothing), not
// imported as a shared constant. MIN_EPISODES=3 matches the explicit
// precedent set by the original regime-anomaly audit, which concluded
// INCONCLUSIVE specifically because it had ~3 real episodes -- not
// enough to distinguish a real pattern from one unusual stretch. Neither
// number is a selection/production threshold; both are purely about
// whether THIS REPORT should let a reader treat a bucket's numbers as
// meaningful.
const ANOMALY_AUDIT_MIN_SAMPLE_N = 5;
const ANOMALY_AUDIT_MIN_EPISODES = 3;

// Maximum gap, in ms, between two consecutive same-bucket cycles for them
// to still count as the same episode. 6h = double the real ~3h cron
// cadence (predictAndLog runs every 3h for every coin/horizon under
// normal operation) -- tolerates a single missed cycle without
// artificially fragmenting one genuine continuous stretch into several,
// while still being far short of the multi-day gaps a real separate
// occurrence would show.
//
// This is a reasonable INITIAL research parameter, not an empirically
// derived or proven-optimal one -- no sensitivity analysis has been run
// on it. The invariant that actually matters, and that this value is
// chosen to satisfy: it must comfortably tolerate the normal 3h cadence
// (including one missed cycle) while never bridging genuine multi-day
// gaps. 6h clears that bar with margin on both sides; a future revision
// with real sensitivity analysis behind it would not be surprising.
const ANOMALY_AUDIT_MAX_GAP_MS = 6 * 60 * 60 * 1000;

async function computeAnomalyConditionedReport(env, coin, horizonHours) {
  const table = coreTableForCoin(coin);
  const priceTable = coin === 'LINK' ? 'link_data' : coin === 'ETH' ? 'eth_data' : 'btc_data';
  const priceCol = coin === 'LINK' ? 'link_price' : coin === 'ETH' ? 'eth_price' : 'btc_price';
  const priceAtPredictionCol = coin === 'LINK' ? 'link_price_at_prediction' : coin === 'ETH' ? 'eth_price_at_prediction' : 'btc_price_at_prediction';
  const lagMs = horizonHours * 60 * 60 * 1000;

  const { results: rows } = await env.DB.prepare(
    `SELECT id, ts, p_up, realized_up, is_regime_anomaly, trend_strength, ${priceAtPredictionCol} as price_at_prediction
     FROM ${table} WHERE resolved_ts IS NOT NULL AND horizon_hours=? ORDER BY ts ASC`
  ).bind(horizonHours).all();

  const { results: priceRows } = await env.DB.prepare(
    `SELECT ts, ${priceCol} as price FROM ${priceTable} ORDER BY ts ASC`
  ).all();

  const trailingReturnById = computeTrailingReturns(priceRows, rows, lagMs);
  const bucketOf = (r) => classifyAnomalyConditionedBucket(r.is_regime_anomaly, r.trend_strength, trailingReturnById.get(r.id));

  // ---- Episode detection FIRST (bucket_summary needs episode_count to
  // compute insufficient_sample) ----
  //
  // Cycle-level consecutive-run detection directly on the ts-ordered
  // rows (already ORDER BY ts ASC from the query above) -- replaces an
  // earlier day-level majority-vote design that had two confirmed
  // defects, both rooted in the same reduction step:
  //   1. Grouping only checked "same bucket as the previous entry",
  //      never actual date/time adjacency -- two same-bucket
  //      observations separated by a real multi-day data gap (e.g.
  //      Aug 18 and Aug 25, nothing resolved in between) were merged
  //      into one episode instead of counted as two separate ones.
  //   2. Reducing each day to a single "dominant" bucket before episode
  //      detection could attribute an entire day to a bucket that only
  //      a minority of that day's actual cycles belonged to (confirmed
  //      concretely: a day with 3 anomaly / 3 normal / 2 different-
  //      anomaly cycles was attributed entirely to the 3-cycle bucket
  //      on a tie, discarding the other 5 cycles from episode counting
  //      entirely).
  // Operating cycle-by-cycle instead of day-by-day removes the
  // reduction step that caused both: two rows extend the same episode
  // only if they share the same bucket AND the gap between them is
  // <= ANOMALY_AUDIT_MAX_GAP_MS (see that constant's own comment for
  // the exact threshold and its rationale). No day-level aggregation,
  // no majority vote, no information discarded -- every resolved cycle
  // is represented in exactly one episode. Fully deterministic: no
  // randomness, no wall-clock dependency beyond the data's own stored
  // timestamps, the same input rows always produce the same episodes.
  const episodes = [];
  for (const r of rows) {
    const b = bucketOf(r);
    const last = episodes[episodes.length - 1];
    const withinGap = last && (r.ts - last.end_ts) <= ANOMALY_AUDIT_MAX_GAP_MS;
    if (last && last.bucket === b && withinGap) {
      last.end_ts = r.ts;
      last.n_cycles++;
    } else {
      episodes.push({ bucket: b, start_ts: r.ts, end_ts: r.ts, n_cycles: 1 });
    }
  }
  for (const ep of episodes) {
    ep.start_date = new Date(ep.start_ts).toISOString().slice(0, 10);
    ep.end_date = new Date(ep.end_ts).toISOString().slice(0, 10);
  }
  const episodeCountByBucket = {};
  for (const ep of episodes) {
    episodeCountByBucket[ep.bucket] = (episodeCountByBucket[ep.bucket] || 0) + 1;
  }

  // ---- Prediction-level bucket table ----
  const buckets = {};
  for (const r of rows) {
    const b = bucketOf(r);
    if (!buckets[b]) buckets[b] = { n: 0, correct: 0, up: 0, brierSum: 0 };
    buckets[b].n++;
    if ((r.p_up >= 0.5) === (r.realized_up === 1)) buckets[b].correct++;
    if (r.realized_up === 1) buckets[b].up++;
    buckets[b].brierSum += (r.p_up - r.realized_up) ** 2; // same Brier formula used throughout this file
  }
  const bucketSummary = {};
  for (const [name, s] of Object.entries(buckets)) {
    const episodeCount = episodeCountByBucket[name] || 0;
    bucketSummary[name] = {
      n: s.n,
      episode_count: episodeCount,
      directional_accuracy: Number((100 * s.correct / s.n).toFixed(1)),
      brier_score: Number((s.brierSum / s.n).toFixed(4)),
      always_up_baseline_accuracy: Number((100 * s.up / s.n).toFixed(1)),
      always_down_baseline_accuracy: Number((100 * (s.n - s.up) / s.n).toFixed(1)),
      insufficient_sample: s.n < ANOMALY_AUDIT_MIN_SAMPLE_N || episodeCount < ANOMALY_AUDIT_MIN_EPISODES,
    };
  }

  return {
    ok: true, coin, horizon_hours: horizonHours, generated_at: Date.now(),
    raw_prediction_count: rows.length,
    min_sample_n: ANOMALY_AUDIT_MIN_SAMPLE_N,
    min_episodes: ANOMALY_AUDIT_MIN_EPISODES,
    bucket_summary: bucketSummary,
    episodes,
    note: 'Read-only research report (Learning Roadmap §3 Experiment 1) -- does not feed into any prediction, selection, or calibration logic. insufficient_sample=true means do not treat that bucket\'s numbers as a finding, regardless of how confident the raw percentage looks.',
  };
}

// Orchestrates computeAnomalyConditionedReport across all 3 coins x 2
// horizons -- the "analyze BTC, ETH, LINK for 12h and 24h" scope in one
// call, rather than requiring 6 separate requests. Still read-only,
// still zero writes; each coin/horizon combination is fully independent
// (a failure in one does not block the others, surfaced per-combination
// rather than failing the whole audit).
async function computeFullAnomalyConditionedAudit(env) {
  const coins = ['BTC', 'ETH', 'LINK'];
  const horizons = [12, 24];
  const results = {};
  for (const coin of coins) {
    results[coin] = {};
    for (const h of horizons) {
      try {
        results[coin][h] = await computeAnomalyConditionedReport(env, coin, h);
      } catch (err) {
        results[coin][h] = { ok: false, coin, horizon_hours: h, error: String(err) };
      }
    }
  }
  return {
    ok: true, generated_at: Date.now(),
    min_sample_n: ANOMALY_AUDIT_MIN_SAMPLE_N,
    min_episodes: ANOMALY_AUDIT_MIN_EPISODES,
    results,
    note: 'Read-only research report (Learning Roadmap §3 Experiment 1) covering all 3 coins x 2 horizons -- does not feed into any prediction, selection, or calibration logic.',
  };
}

// =====================================================================
// ---- Learning Roadmap §3, Experiment 2 read side: /research/anomaly-gate
// (research-only, read-only) ----
//
// Experiment 2's write side (logAnomalyGateExperiment, decideSelectionSoftened,
// selection_decisions_anomaly) already exists and is untouched by this
// section -- this is purely a reader over that existing evidence, exactly
// the "Owner: Claude (research endpoint)" pattern already established by
// computeAnomalyConditionedReport/computeFullAnomalyConditionedAudit above
// for Experiment 1. Never calls selectBestVariant, decideSelection,
// computeLcaScore, or logAnomalyGateExperiment -- only .all() reads
// against env.DB, no .run() anywhere in this section. Episode-detection
// constants (ANOMALY_AUDIT_MIN_SAMPLE_N / MIN_EPISODES / MAX_GAP_MS) are
// the SAME constants Experiment 1's report uses, referenced directly
// rather than redefined, per the roadmap's own §5 requirement that the
// episode definition be identical across all new reports.
// =====================================================================

// Pure. Given the anomaly-gate rows (already ordered by prediction_ts ASC)
// for one coin/horizon, groups consecutive cycles into episodes using the
// exact same adjacency rule as computeAnomalyConditionedReport's episode
// detection above (same gap tolerance, same "no day-level reduction"
// discipline) -- every selection_decisions_anomaly row is already
// is_regime_anomaly=1 by construction (logAnomalyGateExperiment only ever
// writes when the query row is anomalous), so unlike the Experiment 1
// report there is no bucket to split on: an episode here is simply a run
// of anomaly-gate cycles close enough in time to be the same underlying
// market episode, not independent observations of it.
function groupAnomalyGateEpisodes(rows) {
  const episodes = [];
  for (const r of rows) {
    const last = episodes[episodes.length - 1];
    const withinGap = last && (r.prediction_ts - last.end_ts) <= ANOMALY_AUDIT_MAX_GAP_MS;
    if (last && withinGap) {
      last.end_ts = r.prediction_ts;
      last.n_cycles++;
      if (r.resolved) last.n_resolved++;
    } else {
      episodes.push({ start_ts: r.prediction_ts, end_ts: r.prediction_ts, n_cycles: 1, n_resolved: r.resolved ? 1 : 0 });
    }
  }
  return episodes;
}

// Pure. Given the fully-joined per-cycle rows and their episode grouping,
// computes the aggregate comparison -- or explicitly marks it unavailable
// rather than inventing a number from too little data. Never called on
// anything but resolved rows for the accuracy/agreement computation itself;
// insufficient_sample uses the SAME two thresholds as Experiment 1's
// report (ANOMALY_AUDIT_MIN_SAMPLE_N / MIN_EPISODES), not new ones.
function computeAnomalyGateAggregate(rows, episodes) {
  const resolvedRows = rows.filter(r => r.resolved);
  if (resolvedRows.length === 0) {
    return {
      available: false,
      reason: 'no_resolved_observations',
      note: 'No resolved (realized_up known) anomaly-gate observations yet for this coin/horizon -- accuracy and production-vs-alternative comparison cannot be computed. Raw rows are still returned above.',
    };
  }
  const episodesWithResolved = episodes.filter(e => e.n_resolved > 0).length;
  let prodCorrect = 0, prodComparable = 0;
  let gateCorrect = 0, gateComparable = 0;
  let agree = 0, agreeComparable = 0;
  for (const r of resolvedRows) {
    const actualUp = r.realized_up === 1;
    if (r.anomaly_gate_chosen_p_up != null) {
      gateComparable++;
      if ((r.anomaly_gate_chosen_p_up >= 0.5) === actualUp) gateCorrect++;
    }
    if (r.production_chosen_p_up != null) {
      prodComparable++;
      if ((r.production_chosen_p_up >= 0.5) === actualUp) prodCorrect++;
    }
    if (r.decisions_agree != null) {
      agreeComparable++;
      if (r.decisions_agree) agree++;
    }
  }
  const insufficientSample = resolvedRows.length < ANOMALY_AUDIT_MIN_SAMPLE_N || episodesWithResolved < ANOMALY_AUDIT_MIN_EPISODES;
  return {
    available: true,
    n_observations: rows.length,
    n_resolved: resolvedRows.length,
    episode_count_total: episodes.length,
    episode_count_with_resolved_data: episodesWithResolved,
    min_sample_n: ANOMALY_AUDIT_MIN_SAMPLE_N,
    min_episodes: ANOMALY_AUDIT_MIN_EPISODES,
    insufficient_sample: insufficientSample,
    production_accuracy: prodComparable ? Number((100 * prodCorrect / prodComparable).toFixed(1)) : null,
    production_n: prodComparable,
    anomaly_gate_accuracy: gateComparable ? Number((100 * gateCorrect / gateComparable).toFixed(1)) : null,
    anomaly_gate_n: gateComparable,
    agreement_rate: agreeComparable ? Number((100 * agree / agreeComparable).toFixed(1)) : null,
    agreement_n: agreeComparable,
    note: insufficientSample
      ? 'insufficient_sample=true -- do not treat these accuracy/agreement numbers as a finding regardless of how the raw percentages look. Too few resolved observations and/or independent episodes (episode-level, not row-level, is the significance unit here per Learning Roadmap §3 Experiment 2 / §5).'
      : 'Episode-level sample size requirement met. Still corroborate against /research/anomaly-conditioned-audit and requires ChatGPT audit before any promotion discussion -- this endpoint reports evidence, it does not itself constitute a promotion decision.',
  };
}

// env.DB reads only -- never .run(), never selectBestVariant/decideSelection/
// computeLcaScore/logAnomalyGateExperiment. Joins selection_decisions_anomaly
// (the Experiment 2 log) against the production selection_decisions table
// and the coin's own core prediction table, purely to expose the two
// decisions and the eventual outcome side by side -- it does not recompute
// or reinterpret either variant's stored numbers, it reads them as-is.
async function computeAnomalyGateReport(env, coin, horizonHours) {
  const coreTable = coreTableForCoin(coin);

  const { results: anomalyRows } = await env.DB.prepare(
    `SELECT ts, prediction_ts, is_regime_anomaly, margin_factor, chosen_variant_anomaly,
            chosen_p_up_anomaly, lca_score_anomaly, comparison_count_anomaly,
            base_required_margin, required_margin_anomaly, cleared_gate_anomaly,
            k_sel_anomaly, reason_anomaly, scores_json_anomaly
     FROM selection_decisions_anomaly WHERE coin=? AND horizon_hours=? ORDER BY prediction_ts ASC`
  ).bind(coin, horizonHours).all();

  if (!anomalyRows.length) {
    return {
      ok: true, coin, horizon_hours: horizonHours, generated_at: Date.now(),
      raw_observation_count: 0, rows: [], episodes: [], aggregate: null,
      note: 'No selection_decisions_anomaly rows yet for this coin/horizon -- the anomaly gate (Learning Roadmap §3 Experiment 2) has not logged a high-anomaly cycle here yet. This is not an error; there is simply nothing to audit until is_regime_anomaly=1 occurs for this coin/horizon.',
    };
  }

  // Production's own decision for the SAME cycle, read from the untouched
  // selection_decisions table -- joined in JS on (prediction_ts), never
  // recomputed. If more than one production row exists for a given
  // prediction_ts, the latest by its own ts wins (ORDER BY ts ASC below,
  // Map overwrite keeps the last one).
  const { results: prodRows } = await env.DB.prepare(
    `SELECT ts, prediction_ts, chosen_variant, chosen_p_up, cleared_gate, comparison_count
     FROM selection_decisions WHERE coin=? AND horizon_hours=? ORDER BY ts ASC`
  ).bind(coin, horizonHours).all();
  const prodByTs = new Map();
  for (const r of prodRows) prodByTs.set(r.prediction_ts, r);

  // Resolved outcome for the same cycle, read from the coin's own core
  // prediction table -- same resolved_ts/realized_up columns Experiment 1's
  // report already reads, joined here on ts=prediction_ts.
  const { results: coreRows } = await env.DB.prepare(
    `SELECT ts, realized_up, resolved_ts FROM ${coreTable} WHERE horizon_hours=?`
  ).bind(horizonHours).all();
  const coreByTs = new Map(coreRows.map(r => [r.ts, r]));

  const rows = anomalyRows.map(r => {
    let scores = [];
    try { scores = JSON.parse(r.scores_json_anomaly || '[]'); } catch { scores = []; }
    const winnerScore = scores.find(s => s.variant === r.chosen_variant_anomaly) || null;
    const prod = prodByTs.get(r.prediction_ts) || null;
    const core = coreByTs.get(r.prediction_ts) || null;
    const resolved = !!(core && core.resolved_ts != null && core.realized_up != null);
    return {
      coin, horizon_hours: horizonHours,
      prediction_ts: r.prediction_ts,
      logged_ts: r.ts,
      is_regime_anomaly: r.is_regime_anomaly,
      production_chosen_variant: prod ? prod.chosen_variant : null,
      production_chosen_p_up: prod ? prod.chosen_p_up : null,
      production_cleared_gate: prod ? !!prod.cleared_gate : null,
      production_comparison_count: prod ? prod.comparison_count : null,
      production_decision_available: !!prod,
      anomaly_gate_chosen_variant: r.chosen_variant_anomaly,
      anomaly_gate_chosen_p_up: r.chosen_p_up_anomaly,
      anomaly_gate_lca_score: r.lca_score_anomaly,
      anomaly_gate_n_matched: winnerScore ? winnerScore.n_matched : null,
      margin_factor: r.margin_factor,
      base_required_margin: r.base_required_margin,
      required_margin_anomaly: r.required_margin_anomaly,
      cleared_gate_anomaly: !!r.cleared_gate_anomaly,
      comparison_count_anomaly: r.comparison_count_anomaly,
      k_sel_anomaly: r.k_sel_anomaly,
      reason_anomaly: r.reason_anomaly,
      scores_anomaly: scores,
      decisions_agree: prod ? (prod.chosen_variant === r.chosen_variant_anomaly) : null,
      resolved,
      realized_up: resolved ? core.realized_up : null,
      resolved_ts: core ? core.resolved_ts : null,
    };
  });

  const episodes = groupAnomalyGateEpisodes(rows);
  const aggregate = computeAnomalyGateAggregate(rows, episodes);

  return {
    ok: true, coin, horizon_hours: horizonHours, generated_at: Date.now(),
    raw_observation_count: rows.length,
    rows,
    episodes,
    aggregate,
    note: 'Read-only research report (Learning Roadmap §3 Experiment 2) over selection_decisions_anomaly -- does not feed into any prediction, selection, or calibration logic, and never calls selectBestVariant, decideSelection, computeLcaScore, or logAnomalyGateExperiment. production_chosen_variant is the actual live decision that was served; anomaly_gate_chosen_variant is the logged-only alternative from the softened gate and never replaces it.',
  };
}

// Orchestrates computeAnomalyGateReport across all 3 coins x 2 horizons,
// same "one request instead of six" convenience as
// computeFullAnomalyConditionedAudit above. Still read-only, still zero
// writes; a failure in one coin/horizon does not block the others.
async function computeFullAnomalyGateAudit(env) {
  const coins = ['BTC', 'ETH', 'LINK'];
  const horizons = [12, 24];
  const results = {};
  for (const coin of coins) {
    results[coin] = {};
    for (const h of horizons) {
      try {
        results[coin][h] = await computeAnomalyGateReport(env, coin, h);
      } catch (err) {
        results[coin][h] = { ok: false, coin, horizon_hours: h, error: String(err) };
      }
    }
  }
  return {
    ok: true, generated_at: Date.now(),
    min_sample_n: ANOMALY_AUDIT_MIN_SAMPLE_N,
    min_episodes: ANOMALY_AUDIT_MIN_EPISODES,
    results,
    note: 'Read-only research report (Learning Roadmap §3 Experiment 2) covering all 3 coins x 2 horizons -- production_chosen_variant vs the logged-only anomaly-gate alternative from selection_decisions_anomaly. Does not feed into any prediction, selection, or calibration logic.',
  };
}

// =====================================================================
// ---- Learning Roadmap §3, Experiment 3 read side: p_up_momentum /
// selection_decisions_momentum evaluation (research-only, read-only) ----
//
// Two genuinely separate populations, per the LR-3 gap analysis -- do not
// conflate them:
//   1. challenger_predictions.p_up_momentum/momentum_triggered -- written
//      for ALL THREE coins on every challenger prediction (see
//      computeMomentumBlend's call site above), resolved via the same
//      realized_up column as p_up_flat/p_up_tilted. Falls back to
//      p_up_flat unchanged when not triggered, so this population is the
//      SAME SIZE as flat/tilted's own resolved population.
//   2. selection_decisions_momentum -- BTC-only (MOMENTUM_EXPERIMENT_COINS),
//      written only once momentum itself clears its own 50+ resolved-row
//      eligibility bar (SELECTION_MIN_HISTORY), by logMomentumSelectionExperiment.
//      As of the last data export this table has zero rows.
// Never calls selectBestVariant, decideSelection, computeLcaScore, or
// logMomentumSelectionExperiment -- only .all() reads against env.DB, no
// .run() anywhere in this section, exactly the same read-only contract
// computeAnomalyGateReport already established for Experiment 2.
// =====================================================================

// Read-only, part 1: p_up_momentum's own resolved-outcome accuracy.
// Deliberately mirrors getChallengerCalibration()'s exact metric set and
// n<5 sample-size convention (not getCalibration()'s n<20 -- that
// threshold belongs to a different table/context) rather than inventing
// a new LR-3-specific methodology. accuracy_momentum/brier_momentum are
// computed over ALL resolved rows, including untriggered ones where
// p_up_momentum == p_up_flat by construction; triggered_only breaks out
// the subset where momentum_triggered=1, since that is the only subset
// where momentum's behavior actually differs from the already-evaluated
// flat variant.
async function getMomentumCalibration(env, coin, horizonHours) {
  // Population-labeling note (post-implementation audit, IMPORTANT #1):
  // p_up_momentum is written for all 3 coins by the shared challenger
  // prediction path, but the LR-3 selection EXPERIMENT itself (its
  // episode-audit/promotion-gate framework, selection_decisions_momentum)
  // is scoped to BTC only (MOMENTUM_EXPERIMENT_COINS). This function only
  // ever evaluates the raw signal for whichever coin it's called with --
  // that is correct and unchanged -- but the response must say so
  // explicitly rather than let a reader infer "LR-3 experiment" from the
  // surrounding endpoint/section naming. Computed once, reused in every
  // return branch below (including the n<5 branch) so the caveat is
  // present regardless of sample size. No success/failure/promotion
  // language, by design.
  const populationScopeNote = coin === 'BTC'
    ? 'This evaluates p_up_momentum -- the raw momentum signal -- for BTC. It is not itself the LR-3 selection experiment: that is the separate selection_evaluation section (selection_decisions_momentum), which compares momentum\'s LCA rank against production\'s actual pick that cycle. This section alone is not a promotion signal either way.'
    : `p_up_momentum exists in the shared challenger prediction population for all 3 coins (the momentum blend runs inside the general challenger-prediction path, not gated by MOMENTUM_EXPERIMENT_COINS). This evaluates the raw momentum signal for ${coin} specifically. The LR-3 selection experiment itself (selection_decisions_momentum, the LCA-vs-production comparison with its own episode-audit/promotion gate) is scoped to BTC only (MOMENTUM_EXPERIMENT_COINS) and never runs for ${coin} -- these numbers describe the signal only and must not be read as an LR-3 selection-experiment result for this coin.`;

  const { results: rows } = await env.DB.prepare(
    'SELECT * FROM challenger_predictions WHERE coin=? AND horizon_hours=? AND resolved_ts IS NOT NULL AND p_up_momentum IS NOT NULL ORDER BY ts ASC'
  ).bind(coin, horizonHours).all();
  const n = rows.length;
  if (n < 5) {
    return {
      ok: true, coin, horizon_hours: horizonHours, n_resolved: n,
      population_scope_note: populationScopeNote,
      note: 'Not enough resolved p_up_momentum observations yet — check back once more have accumulated (same n<5 convention as getChallengerCalibration).',
    };
  }

  const priceTable = coin === 'LINK' ? 'link_data' : coin === 'ETH' ? 'eth_data' : 'btc_data';
  const priceCol = coin === 'LINK' ? 'link_price' : coin === 'ETH' ? 'eth_price' : 'btc_price';
  const { results: allPrices } = await env.DB.prepare(
    `SELECT ts, ${priceCol} as price FROM ${priceTable} ORDER BY ts ASC`
  ).all();

  // Identical to getChallengerCalibration's own helper -- duplicated
  // rather than shared because that function is not exported/module-
  // scoped in a way this section can import from in isolation; same
  // exact semantics (trailing 20-point MA at prediction time).
  function maCrossoverPrediction(predTs, priceAtPred) {
    const priorRows = allPrices.filter(r => r.ts <= predTs).slice(-20);
    if (priorRows.length < 10 || !priceAtPred) return null;
    const ma = priorRows.reduce((s, r) => s + r.price, 0) / priorRows.length;
    return priceAtPred > ma ? 1 : 0;
  }

  let accMomentum = 0, accMa = 0, upCount = 0;
  let brierMomentum = 0;
  let maCount = 0;
  let triggeredN = 0, triggeredCorrect = 0, triggeredBrier = 0;
  for (const r of rows) {
    const actual = r.realized_up;
    if (actual === 1) upCount++;
    if ((r.p_up_momentum > 0.5) === (actual === 1)) accMomentum++;
    brierMomentum += (r.p_up_momentum - actual) ** 2;
    const maPred = maCrossoverPrediction(r.ts, r.price_at_prediction);
    if (maPred != null) { maCount++; if (maPred === actual) accMa++; }
    if (r.momentum_triggered) {
      triggeredN++;
      if ((r.p_up_momentum > 0.5) === (actual === 1)) triggeredCorrect++;
      triggeredBrier += (r.p_up_momentum - actual) ** 2;
    }
  }
  const upRate = upCount / n;
  const naiveBest = Math.max(upRate, 1 - upRate);
  const maAcc = maCount >= 5 ? accMa / maCount : null;

  return {
    ok: true, coin, horizon_hours: horizonHours, n_resolved: n,
    population_scope_note: populationScopeNote,
    historical_up_rate: Number(upRate.toFixed(3)),
    accuracy_momentum: Number((accMomentum / n).toFixed(3)),
    brier_momentum: Number((brierMomentum / n).toFixed(3)),
    naive_baseline_accuracy: Number(naiveBest.toFixed(3)),
    brier_baseline_5050: 0.25,
    brier_baseline_up_rate: Number((upRate * (1 - upRate)).toFixed(3)),
    ma_crossover_baseline: maAcc != null ? { n: maCount, accuracy: Number(maAcc.toFixed(3)) } : { n: maCount, note: 'not enough trailing price history yet' },
    beats_naive_momentum: (accMomentum / n) > naiveBest,
    beats_ma_crossover_momentum: maAcc != null ? (accMomentum / n) > maAcc : null,
    triggered_only: triggeredN >= 5
      ? { n: triggeredN, accuracy_momentum: Number((triggeredCorrect / triggeredN).toFixed(3)), brier_momentum: Number((triggeredBrier / triggeredN).toFixed(3)) }
      : { n: triggeredN, note: 'Fewer than 5 resolved momentum_triggered=1 rows — not enough to evaluate the momentum overlay\'s triggered behavior separately from its untriggered p_up_flat fallback.' },
    note: 'beats_naive alone is a low bar (matches getChallengerCalibration\'s own established convention) — beats_ma_crossover is the more meaningful claim. accuracy_momentum/brier_momentum are computed over ALL resolved rows including untriggered fallback ones (p_up_momentum==p_up_flat there); see triggered_only for the overlay\'s behavior specifically when momentum_triggered=1.',
  };
}

// Read-only, part 2: groups selection_decisions_momentum rows into
// episodes using the exact same time-adjacency rule as
// groupAnomalyGateEpisodes (consecutive prediction_ts within
// ANOMALY_AUDIT_MAX_GAP_MS belong to one episode) -- reused, not
// reinvented, because correlated/non-independent successive cycles is
// exactly the same risk LR-2's grouping exists to guard against.
//
// groupAnomalyGateEpisodes itself is NOT reused directly: it also tracks
// n_resolved per episode from a `resolved` field that has no persisted
// equivalent on selection_decisions_momentum (that table stores no
// realized-outcome column at all -- see getMomentumSelectionReport's own
// comment below for why that is not fabricated here). Tracking only what
// is actually persisted instead: cycle count, and how many of those
// cycles saw momentum's own LCA outrank what production actually chose.
//
// Caveat, documented rather than papered over: ANOMALY_AUDIT_MAX_GAP_MS
// (6h) was tuned for the ~3h predictAndLog cadence LR-1/LR-2 were
// originally built against. logMomentumSelectionExperiment (like
// logAnomalyGateExperiment) now runs once per coin/horizon from the
// daily 07:00 UTC cron only (see the cron-dispatch tests), so consecutive
// selection_decisions_momentum rows are typically ~24h apart -- well
// outside a 6h gap. Under that cadence this grouping will usually yield
// one-cycle episodes, which is expected given current write frequency,
// not a defect in the grouping logic; it makes the episode-count gate
// track the row-count gate closely, which is the stricter direction, not
// a loosened one. Reusing the existing constant unchanged (rather than
// inventing a new LR-3-specific gap value) is deliberate per this task's
// "do not invent a new threshold" instruction.
function groupMomentumEpisodes(rows) {
  const episodes = [];
  for (const r of rows) {
    const last = episodes[episodes.length - 1];
    const withinGap = last && (r.prediction_ts - last.end_ts) <= ANOMALY_AUDIT_MAX_GAP_MS;
    if (last && withinGap) {
      last.end_ts = r.prediction_ts;
      last.n_cycles++;
      if (r.momentum_outranks_production) last.n_momentum_outranks_production++;
    } else {
      episodes.push({ start_ts: r.prediction_ts, end_ts: r.prediction_ts, n_cycles: 1, n_momentum_outranks_production: r.momentum_outranks_production ? 1 : 0 });
    }
  }
  return episodes;
}

// Read-only, part 2 (continued): aggregate over selection_decisions_momentum
// rows. Deliberately does NOT reuse computeAnomalyGateAggregate's exact
// field names/terminology (production_accuracy, anomaly_gate_accuracy,
// agreement_rate) -- that function measures resolved-outcome-based
// accuracy (each variant's chosen_p_up scored against realized_up), and
// selection_decisions_momentum persists no realized-outcome column at
// all. Fabricating one by joining back to the core prediction table was
// considered and rejected: the task this function serves is strictly
// "how did momentum's own logged LCA compare to what production actually
// chose that cycle", and every field that answers that question
// (momentum_lca, production_chosen_lca, momentum_rank, total_scored) is
// already persisted on the row as-is, read here and never recomputed.
// Outcome-based accuracy for momentum is a separate, already-answered
// question -- see getMomentumCalibration above.
function computeMomentumSelectionAggregate(rows, episodes) {
  if (rows.length === 0) {
    return {
      available: false,
      reason: 'no_resolved_observations',
      note: 'No selection_decisions_momentum rows yet — momentum (BTC-only) has not yet reached its own 50+ resolved-prediction eligibility bar (SELECTION_MIN_HISTORY) at this horizon. This is not a failure or a success signal for momentum; there is simply nothing logged yet to evaluate.',
    };
  }
  const withProduction = rows.filter(r => r.production_chosen_lca != null);
  const outranks = withProduction.filter(r => r.momentum_lca > r.production_chosen_lca).length;
  const rank1 = rows.filter(r => r.momentum_rank === 1).length;
  const episodeCount = episodes.length;
  const insufficientSample = rows.length < ANOMALY_AUDIT_MIN_SAMPLE_N || episodeCount < ANOMALY_AUDIT_MIN_EPISODES;
  return {
    available: true,
    n_observations: rows.length,
    episode_count: episodeCount,
    min_sample_n: ANOMALY_AUDIT_MIN_SAMPLE_N,
    min_episodes: ANOMALY_AUDIT_MIN_EPISODES,
    insufficient_sample: insufficientSample,
    n_scored_with_production_comparison: withProduction.length,
    momentum_outranks_production_lca_count: outranks,
    momentum_outranks_production_lca_rate: withProduction.length ? Number((outranks / withProduction.length).toFixed(3)) : null,
    momentum_rank1_count: rank1,
    momentum_rank1_rate: Number((rank1 / rows.length).toFixed(3)),
    outcome_based_accuracy_note: 'unavailable from this table — selection_decisions_momentum persists no realized-outcome column; see this endpoint\'s prediction_evaluation section (p_up_momentum vs realized_up on challenger_predictions) for outcome-based accuracy.',
    note: insufficientSample
      ? 'insufficient_sample=true — do not treat momentum_outranks_production_lca_rate or momentum_rank1_rate as a finding regardless of how the raw rate looks. Too few logged cycles and/or independent episodes (episode-level, not row-level, is the significance unit here, same convention as Learning Roadmap §3 Experiment 2).'
      : 'Episode-level sample size requirement met. This describes within-cycle LCA ranking only, not real-world outcome accuracy, and does not itself constitute a promotion decision — requires ChatGPT audit before any promotion discussion, same as Experiment 2.',
  };
}

// Read-only, part 2 (continued): the report itself, joining nothing --
// selection_decisions_momentum already stores production_chosen_variant/
// production_chosen_p_up/production_chosen_lca inline at write time (read,
// never recomputed, by logMomentumSelectionExperiment), unlike
// selection_decisions_anomaly which needed a live join in
// computeAnomalyGateReport to get production's decision. So this function
// needs no join to selection_decisions or any core prediction table.
async function getMomentumSelectionReport(env, coin, horizonHours) {
  const { results: momentumRows } = await env.DB.prepare(
    `SELECT ts, coin, horizon_hours, prediction_ts, momentum_p_up, momentum_lca, momentum_n_matched,
            momentum_rank, total_scored, production_chosen_variant, production_chosen_p_up,
            production_chosen_lca, k_sel, scores_json
     FROM selection_decisions_momentum WHERE coin=? AND horizon_hours=? ORDER BY prediction_ts ASC`
  ).bind(coin, horizonHours).all();

  if (!momentumRows.length) {
    return {
      ok: true, coin, horizon_hours: horizonHours, generated_at: Date.now(),
      raw_observation_count: 0, rows: [], episodes: [],
      aggregate: { available: false, reason: 'no_resolved_observations', note: 'No selection_decisions_momentum rows yet for this coin/horizon — Learning Roadmap §3 Experiment 3 has not logged a momentum-eligible cycle here yet. This is not an error; there is simply nothing to evaluate until momentum clears its own 50+ resolved-prediction bar.' },
      note: 'No selection_decisions_momentum rows yet for this coin/horizon.',
    };
  }

  const rows = momentumRows.map(r => ({
    ...r,
    momentum_outranks_production: r.production_chosen_lca != null ? (r.momentum_lca > r.production_chosen_lca) : null,
  }));
  const episodes = groupMomentumEpisodes(rows);
  const aggregate = computeMomentumSelectionAggregate(rows, episodes);

  return {
    ok: true, coin, horizon_hours: horizonHours, generated_at: Date.now(),
    raw_observation_count: rows.length,
    rows,
    episodes,
    aggregate,
    note: 'Read-only research report (Learning Roadmap §3 Experiment 3) over selection_decisions_momentum — does not feed into any prediction, selection, or calibration logic, and never calls selectBestVariant, decideSelection, computeLcaScore, or logMomentumSelectionExperiment. production_chosen_variant/production_chosen_p_up/production_chosen_lca are the actual live decision that was served, read as persisted; momentum_lca is the logged-only alternative from the momentum experiment and never replaces it.',
  };
}

// Read-only, part 3: orchestrates both evaluations across BTC x [12,24] --
// the only coin/horizon combinations selection_decisions_momentum can ever
// contain (MOMENTUM_EXPERIMENT_COINS). prediction_evaluation is still
// reported per-coin for all 3 coins, since p_up_momentum itself is NOT
// coin-restricted (see this section's header comment) -- conflating the
// two would misrepresent which population is actually BTC-only.
async function computeFullMomentumAudit(env) {
  const coins = ['BTC', 'ETH', 'LINK'];
  const horizons = [12, 24];
  const predictionEvaluation = {};
  for (const coin of coins) {
    predictionEvaluation[coin] = {};
    for (const h of horizons) {
      try {
        predictionEvaluation[coin][h] = await getMomentumCalibration(env, coin, h);
      } catch (err) {
        predictionEvaluation[coin][h] = { ok: false, coin, horizon_hours: h, error: String(err) };
      }
    }
  }
  const selectionEvaluation = { BTC: {} };
  for (const h of horizons) {
    try {
      selectionEvaluation.BTC[h] = await getMomentumSelectionReport(env, 'BTC', h);
    } catch (err) {
      selectionEvaluation.BTC[h] = { ok: false, coin: 'BTC', horizon_hours: h, error: String(err) };
    }
  }
  return {
    ok: true, generated_at: Date.now(),
    min_sample_n: ANOMALY_AUDIT_MIN_SAMPLE_N,
    min_episodes: ANOMALY_AUDIT_MIN_EPISODES,
    prediction_evaluation: predictionEvaluation,
    selection_evaluation: selectionEvaluation,
    note: 'Read-only research report (Learning Roadmap §3 Experiment 3) — prediction_evaluation covers all 3 coins (p_up_momentum is written for all of them); selection_evaluation covers BTC only (selection_decisions_momentum is BTC-only, MOMENTUM_EXPERIMENT_COINS). Neither feeds into any prediction, selection, or calibration logic.',
  };
}

// Calibration for the challenger: both variants (flat/tilted) against BOTH
// naive-baseline (low bar — always guess the historically-more-common
// direction) AND a real MA-crossover momentum strategy (higher bar — price
// vs. its own trailing 20-point average at prediction time). Beating naive
// baseline alone isn't a meaningful claim; beating a real momentum strategy
// is closer to one.
async function getChallengerCalibration(env, coin, horizonHours) {
  const { results: rows } = await env.DB.prepare(
    'SELECT * FROM challenger_predictions WHERE coin=? AND horizon_hours=? AND resolved_ts IS NOT NULL ORDER BY ts ASC'
  ).bind(coin, horizonHours).all();
  const n = rows.length;
  if (n < 5) return { ok: true, coin, horizon_hours: horizonHours, n_resolved: n, note: 'Not enough resolved challenger predictions yet — check back once more have accumulated.' };

  const priceTable = coin === 'LINK' ? 'link_data' : coin === 'ETH' ? 'eth_data' : 'btc_data';
  const priceCol = coin === 'LINK' ? 'link_price' : coin === 'ETH' ? 'eth_price' : 'btc_price';
  const { results: allPrices } = await env.DB.prepare(
    `SELECT ts, ${priceCol} as price FROM ${priceTable} ORDER BY ts ASC`
  ).all();

  function maCrossoverPrediction(predTs, priceAtPred) {
    const priorRows = allPrices.filter(r => r.ts <= predTs).slice(-20);
    if (priorRows.length < 10 || !priceAtPred) return null;
    const ma = priorRows.reduce((s, r) => s + r.price, 0) / priorRows.length;
    return priceAtPred > ma ? 1 : 0;
  }

  let accFlat = 0, accTilted = 0, accMa = 0, upCount = 0;
  let brierFlat = 0, brierTilted = 0;
  let maCount = 0;
  for (const r of rows) {
    const actual = r.realized_up;
    if (actual === 1) upCount++;
    if ((r.p_up_flat > 0.5) === (actual === 1)) accFlat++;
    if ((r.p_up_tilted > 0.5) === (actual === 1)) accTilted++;
    brierFlat += (r.p_up_flat - actual) ** 2;
    brierTilted += (r.p_up_tilted - actual) ** 2;
    const maPred = maCrossoverPrediction(r.ts, r.price_at_prediction);
    if (maPred != null) { maCount++; if (maPred === actual) accMa++; }
  }
  const upRate = upCount / n;
  const naiveBest = Math.max(upRate, 1 - upRate);
  const maAcc = maCount >= 5 ? accMa / maCount : null;

  return {
    ok: true, coin, horizon_hours: horizonHours, n_resolved: n,
    historical_up_rate: Number(upRate.toFixed(3)),
    accuracy_flat: Number((accFlat / n).toFixed(3)),
    accuracy_tilted: Number((accTilted / n).toFixed(3)),
    brier_flat: Number((brierFlat / n).toFixed(3)),
    brier_tilted: Number((brierTilted / n).toFixed(3)),
    naive_baseline_accuracy: Number(naiveBest.toFixed(3)),
    brier_baseline_5050: 0.25,
    brier_baseline_up_rate: Number((upRate * (1 - upRate)).toFixed(3)),
    ma_crossover_baseline: maAcc != null ? { n: maCount, accuracy: Number(maAcc.toFixed(3)) } : { n: maCount, note: 'not enough trailing price history yet' },
    beats_naive_flat: (accFlat / n) > naiveBest,
    beats_naive_tilted: (accTilted / n) > naiveBest,
    beats_ma_crossover_flat: maAcc != null ? (accFlat / n) > maAcc : null,
    beats_ma_crossover_tilted: maAcc != null ? (accTilted / n) > maAcc : null,
    driver_usage: {
      agree: rows.filter(r => r.driver_agreement === 'agree').length,
      disagree: rows.filter(r => r.driver_agreement === 'disagree').length,
      uncovered: rows.filter(r => r.driver_agreement === 'uncovered').length,
      no_driver_applied: rows.filter(r => !r.driver_agreement).length,
    },
    note: 'beats_naive alone is a low bar (matches this app\'s own established convention elsewhere) — beats_ma_crossover is the more meaningful claim.',
  };
}

// Expanding-window accuracy + Brier over time for Challenger's flat/tilted
// variants — same "not a single cherry-pickable snapshot" principle as the
// core model's getCalibrationHistory, applied here for the Lab tab's
// precision-over-time graph. Unlike the core model (split across
// predictions/link_predictions tables), challenger_predictions already
// has a coin column, so one function covers both coins.
async function getChallengerCalibrationHistory(env, coin, horizonHours) {
  const { results } = await env.DB.prepare(
    'SELECT resolved_ts, p_up_flat, p_up_tilted, calibrated_p_up_flat, realized_up FROM challenger_predictions WHERE coin=? AND horizon_hours=? AND resolved_ts IS NOT NULL ORDER BY resolved_ts ASC'
  ).bind(coin, horizonHours).all();

  let correctFlat = 0, correctTilted = 0, correctCal = 0, n = 0, nCal = 0;
  let sumBrierFlat = 0, sumBrierTilted = 0, sumBrierCal = 0;
  const points = results.map(r => {
    n++;
    if ((r.p_up_flat > 0.5) === (r.realized_up === 1)) correctFlat++;
    if ((r.p_up_tilted > 0.5) === (r.realized_up === 1)) correctTilted++;
    sumBrierFlat += (r.p_up_flat - r.realized_up) ** 2;
    sumBrierTilted += (r.p_up_tilted - r.realized_up) ** 2;
    const point = {
      ts: r.resolved_ts,
      n,
      accuracy_flat: Number((correctFlat / n).toFixed(3)),
      accuracy_tilted: Number((correctTilted / n).toFixed(3)),
      brier_flat: Number((sumBrierFlat / n).toFixed(4)),
      brier_tilted: Number((sumBrierTilted / n).toFixed(4)),
    };
    // Calibrated-flat scored here for the first time — genuinely new
    // variant, not previously computed at all for Challenger. n_calibrated
    // lags n (the curve needs 20+ resolved rows before it exists, see
    // refreshChallengerCalibrationCurve) — early points will correctly show
    // null rather than a misleading number.
    if (r.calibrated_p_up_flat != null) {
      nCal++;
      if ((r.calibrated_p_up_flat > 0.5) === (r.realized_up === 1)) correctCal++;
      sumBrierCal += (r.calibrated_p_up_flat - r.realized_up) ** 2;
      point.accuracy_calibrated_flat = Number((correctCal / nCal).toFixed(3));
      point.brier_calibrated_flat = Number((sumBrierCal / nCal).toFixed(4));
      point.n_calibrated = nCal;
    } else {
      point.accuracy_calibrated_flat = null;
      point.brier_calibrated_flat = null;
      point.n_calibrated = nCal;
    }
    return point;
  });
  return { ok: true, coin, horizon_hours: horizonHours, points };
}

// ---- Prediction persistence freshness (read-only monitoring) ----
// Answers "is the 3h cron actually persisting predictions?" without reading
// whole tables: per coin and horizon, the latest core and Challenger row,
// how many rows landed in the last 24h, how many of those are on the 3h cron
// grid (written by scheduled(), whose rows are stamped within a few minutes
// of 00/03/.../21 UTC -- live stale-refresh rows land at arbitrary minutes),
// and which deployed commit wrote the latest row. Plus each price table's
// latest row, since the cron refreshes those before predicting. Small
// aggregate queries over tables of a few thousand rows; no writes.
const FRESHNESS_COINS = [
  { coin: 'BTC', core: 'predictions', price: 'btc_data' },
  { coin: 'ETH', core: 'eth_predictions', price: 'eth_data' },
  { coin: 'LINK', core: 'link_predictions', price: 'link_data' },
];
const CRON_TICK_MS = 3 * 60 * 60 * 1000;
const CRON_GRID_SLACK_MS = 5 * 60 * 1000;
const FRESHNESS_STALE_MS = 6 * 60 * 60 * 1000; // same 6h bound isRecentDataStale uses

function isCronGridTs(ts) {
  return Number.isFinite(ts) && (ts % CRON_TICK_MS) < CRON_GRID_SLACK_MS;
}

function summarizeFreshness(rows, latestTs, nowTs) {
  const recent = rows.filter(r => r.ts > nowTs - 24 * 60 * 60 * 1000);
  const latestRow = rows.length ? rows.reduce((a, b) => (b.ts > a.ts ? b : a)) : null;
  const cronTs = rows.filter(r => isCronGridTs(r.ts)).map(r => r.ts);
  return {
    latest_ts: latestTs ?? null,
    latest_age_hours: latestTs != null ? Number(((nowTs - latestTs) / 3600000).toFixed(2)) : null,
    rows_24h: recent.length,
    cron_rows_24h: recent.filter(r => isCronGridTs(r.ts)).length,
    latest_cron_ts: cronTs.length ? Math.max(...cronTs) : null,
    latest_git_commit_sha: latestRow && latestRow.ts === latestTs ? (latestRow.git_commit_sha || null) : null,
    status: latestTs == null ? 'NONE' : (nowTs - latestTs > FRESHNESS_STALE_MS ? 'STALE' : 'FRESH'),
  };
}

// Query shape (2026-11): every statement is driven by an existing index -- (horizon_hours, ts) on the core
// tables, (coin, horizon_hours, ts) on challenger_predictions, (ts) on the price tables -- so a call reads the
// rows of the last 48 h (about 200) instead of scanning the four prediction tables twice (about 14,750 rows per
// call, measured 2026-11-13). The all-time latest row of a series is the newest row of that window; only a
// series with no row in 48 h needs one extra indexed single-row lookup. Same response as before.
const FRESHNESS_HORIZONS = [12, 24];

async function getPredictionFreshness(env, nowTs = Date.now()) {
  const since = nowTs - 48 * 60 * 60 * 1000;
  const out = { ok: true, generated_ts: nowTs, expected_cron_ticks_24h: 8, cron_grid_slack_minutes: CRON_GRID_SLACK_MS / 60000, coins: {} };
  const latestOf = (rows) => (rows.length ? rows.reduce((m, r) => (r.ts > m ? r.ts : m), rows[0].ts) : null);
  const challengerRows = (await env.DB.prepare(
    `SELECT coin, horizon_hours, ts, git_commit_sha FROM challenger_predictions
     WHERE coin IN ('BTC', 'ETH', 'LINK') AND horizon_hours IN (12, 24) AND ts >= ?`
  ).bind(since).all()).results;
  for (const { coin, core, price } of FRESHNESS_COINS) {
    const coreRows = (await env.DB.prepare(
      `SELECT horizon_hours, ts, git_commit_sha FROM ${core} WHERE horizon_hours IN (12, 24) AND ts >= ?`
    ).bind(since).all()).results;
    const priceRow = await env.DB.prepare(`SELECT MAX(ts) AS latest FROM ${price}`).first();
    const coinOut = {
      price_data: { table: price, latest_ts: priceRow ? priceRow.latest : null,
        latest_age_hours: priceRow && priceRow.latest != null ? Number(((nowTs - priceRow.latest) / 3600000).toFixed(2)) : null },
      horizons: {},
    };
    for (const h of FRESHNESS_HORIZONS) {
      const coreSeries = coreRows.filter(r => r.horizon_hours === h);
      const chalSeries = challengerRows.filter(r => r.coin === coin && r.horizon_hours === h);
      let coreLatest = latestOf(coreSeries);
      if (coreLatest == null) {
        const row = await env.DB.prepare(`SELECT ts AS latest FROM ${core} WHERE horizon_hours = ? ORDER BY ts DESC LIMIT 1`).bind(h).first();
        coreLatest = row ? row.latest : null;
      }
      let chalLatest = latestOf(chalSeries);
      if (chalLatest == null) {
        const row = await env.DB.prepare('SELECT ts AS latest FROM challenger_predictions WHERE coin = ? AND horizon_hours = ? ORDER BY ts DESC LIMIT 1').bind(coin, h).first();
        chalLatest = row ? row.latest : null;
      }
      coinOut.horizons[h] = { core: summarizeFreshness(coreSeries, coreLatest, nowTs), challenger: summarizeFreshness(chalSeries, chalLatest, nowTs) };
    }
    out.coins[coin] = coinOut;
  }
  return out;
}

// Short-lived copy of the freshness report, per isolate. The dashboard and the alert workflow both read this
// route; within FRESHNESS_CACHE_TTL_MS they get the report computed for the first of them (its generated_ts and
// ages are those of that computation, so a reader can always see how old the report is). An entry past its TTL is
// never served: the report is recomputed, and if that fails the caller gets the error, not old data. A scheduled
// run clears the entry so its new rows show at once. FRESHNESS_CACHE = "0" disables the cache.
const FRESHNESS_CACHE_TTL_MS = 60 * 1000;
let freshnessCacheEntry = null; // { ts, result }

function freshnessCacheClear() { freshnessCacheEntry = null; }

async function getPredictionFreshnessCached(env, nowTs = Date.now()) {
  const enabled = !(env && env.FRESHNESS_CACHE === '0');
  if (enabled && freshnessCacheEntry && nowTs >= freshnessCacheEntry.ts && nowTs - freshnessCacheEntry.ts < FRESHNESS_CACHE_TTL_MS) {
    return { result: freshnessCacheEntry.result, cache: 'hit', age_ms: nowTs - freshnessCacheEntry.ts };
  }
  freshnessCacheEntry = null;
  const result = await getPredictionFreshness(env, nowTs); // a failure propagates; nothing stale is served
  if (enabled) freshnessCacheEntry = { ts: nowTs, result };
  return { result, cache: enabled ? 'miss' : 'off', age_ms: 0 };
}

async function getChallengerRecent(env, limit = 20) {
  const { results } = await env.DB.prepare(
    'SELECT * FROM challenger_predictions ORDER BY ts DESC LIMIT ?'
  ).bind(limit).all();
  return { ok: true, predictions: results };
}

// Experiment 4 (Google TimesFM research challenger, BTC-only) read side.
// Read-only, zero writes, no effect on any production/selection logic --
// this experiment doesn't run inside the Worker at all (see
// .github/workflows/exp004-timesfm.yml), so there is nothing here to
// accidentally couple to selectBestVariant/decideSelection. Both queries
// use the (coin, horizon_hours, ts) index from .ai/migrations/0002 --
// bounded LIMIT on the row query, a single aggregate COUNT on the summary,
// neither is a full-table scan.
// Row limit for /research/timesfm-recent: default 20, clamped to 1..500. A non-numeric value falls back to the default
// (it used to reach SQL as NaN). 500 covers the frozen EXP-004 checkpoint plus replication (2 x 100 origins per
// horizon) with room; the Forecasting Lab reads the full post-seal history per horizon.
function timesfmRecentLimit(raw) {
  const n = parseInt(raw == null ? '' : String(raw), 10);
  return Number.isFinite(n) ? Math.min(500, Math.max(1, n)) : 20;
}
async function getTimesFmRecent(env, coin, horizonHours, limit = 20) {
  const summaryRow = await env.DB.prepare(
    `SELECT COUNT(*) AS total,
            SUM(CASE WHEN resolved_ts IS NOT NULL THEN 1 ELSE 0 END) AS resolved
     FROM experiment_4_timesfm WHERE coin = ? AND horizon_hours = ?`
  ).bind(coin, horizonHours).first();
  const total = summaryRow?.total || 0;
  const resolved = summaryRow?.resolved || 0;

  const { results } = await env.DB.prepare(
    `SELECT * FROM experiment_4_timesfm WHERE coin = ? AND horizon_hours = ?
     ORDER BY ts DESC LIMIT ?`
  ).bind(coin, horizonHours, limit).all();

  return {
    ok: true,
    coin,
    horizon_hours: horizonHours,
    summary: { total, resolved, unresolved: total - resolved },
    forecasts: results,
  };
}

async function predictAndLog(env, horizonHours = 24, { allowWrite = false } = {}) {
  // Resolving already-existing pending predictions is NOT "creating new
  // training data" -- it fills in the real outcome on a row that already
  // exists and is due, and doing this promptly regardless of trigger
  // source was the whole point of building self-sufficient logging in
  // the first place. Left unconditional on purpose.
  //
  // All three backfills, including Challenger's, now run BEFORE the
  // claim is taken -- previously Challenger's ran after, meaning its own
  // unbounded backlog-sized loop counted against the claim window without
  // being visible to it at all. This alone doesn't guarantee correctness
  // (the actual writes below still are what does that, via claimToken),
  // but it shrinks how much of this function's total duration the claim
  // needs to survive.
  const resolvedCount = await backfillPredictions(env);
  const geminiResolvedCount = await backfillGeminiBiasShort(env);
  const challengerResolvedCount = await backfillChallengerPredictions(env);

  // allowWrite:true (cron) always writes unconditionally, matching prior
  // behavior exactly -- claimToken stays null, every insert below uses
  // its plain VALUES form. allowWrite:false (live, the default) writes
  // only if the cron has genuinely stalled, and even then only under the
  // authority of a fencing token that every actual insert independently
  // re-checks against stale_refresh_claim at the moment it executes --
  // not a boolean decided once, minutes earlier, that could go stale
  // itself. See resolveWriteAuthorization's own comment for the full
  // reasoning and claimStaleRefresh's for why a boolean alone wasn't enough.
  const { persist, claimToken } = await resolveWriteAuthorization(env, 'btc_data', 'BTC', allowWrite);
  if (persist) await logBtcData(env, claimToken);
  const result = await runPrediction(env, horizonHours, { persist, claimToken });
  if (knnV2ShadowEnabled(env)) result.knn_v2_shadow = await runKnnV2Shadow(env, 'BTC', horizonHours, result);
  result.backfilled_this_call = resolvedCount;
  result.gemini_bias_backfilled_this_call = geminiResolvedCount;
  if (!challengerEnabled(env)) {
    result.challenger = { ok: true, status: 'paused', reason: 'CHALLENGER_ENABLED = "0"' };
    result.challenger_backfilled_this_call = challengerResolvedCount;
  } else try {
    const challengerResult = await runChallengerPrediction(env, {
      coin: 'BTC', horizonHours, priceTable: 'btc_data', priceCol: 'btc_price', priceNow: result.btc_price_now, coreResult: result,
    }, { persist, claimToken });
    result.challenger = challengerResult;
    result.challenger_backfilled_this_call = challengerResolvedCount;
  } catch (e) {
    // Challenger failing must never break the original model's own cron cycle.
    result.challenger = { ok: false, error: String(e) };
  }
  return result;
}

// ---- Chart data: BTC price series + the full predictions log in one call,
// so the frontend can filter to 1D/1W/1M/ALL client-side without refetching
// on every range-tab click. ----
async function getChartData(env, horizonHours = 24) {
  const { results: prices } = await env.DB.prepare(
    'SELECT ts, btc_price FROM btc_data ORDER BY ts ASC'
  ).all();
  const { results: predictions } = await env.DB.prepare(
    'SELECT id, ts, target_ts, btc_price_at_prediction, p_up, median_analog_return, realized_up, realized_return FROM predictions WHERE horizon_hours = ? ORDER BY ts ASC'
  ).bind(horizonHours).all();
  return { ok: true, prices, predictions };
}

// Mirrors getChartData exactly, scoped to ETH.
async function getEthChartData(env, horizonHours = 24) {
  const { results: prices } = await env.DB.prepare(
    'SELECT ts, eth_price FROM eth_data ORDER BY ts ASC'
  ).all();
  const { results: predictions } = await env.DB.prepare(
    'SELECT id, ts, target_ts, eth_price_at_prediction, p_up, median_analog_return, realized_up, realized_return FROM eth_predictions WHERE horizon_hours = ? ORDER BY ts ASC'
  ).bind(horizonHours).all();
  return { ok: true, prices, predictions };
}

// ---- Daily comprehensive Gemini analysis ----
// Runs once/day (see cron below), independent of anyone opening any page —
// closes the "history only updates when V1 is visited" gap for THIS
// specific signal, since it's generated entirely server-side.
//
// Same principle as V1's Outlook tab: Gemini writes the narrative and a few
// structured reads; it never invents the model's actual prediction number.
// The structured fields here are stored for now but deliberately NOT fed
// into the k-NN model yet — this data source starts at zero and needs its
// own maturation period before being trusted as a feature, same discipline
// as everything else built so far.
//
// Lessons carried over from V1's Outlook tab, applied from the start
// instead of hitting them the same way twice:
// - case-insensitive matching on bullish/neutral/bearish (V1 hit a real bug
//   where exact-case matching silently defaulted everything to neutral)
// - don't rely on Gemini's own line breaks for the narrative body — insert
//   them deterministically before known section labels (V1's prompt-only
//   approach failed twice in real testing)
// - extract the trailing JSON block by regex, tolerate it being missing or
//   malformed without losing the narrative
const ANALYSIS_SECTIONS = [
  'TRADITIONAL MARKETS', 'MACRO ECONOMY', 'GEOPOLITICS', 'CRYPTO MICRO-FACTORS',
  'TECHNICAL — SHORT TERM', 'TECHNICAL — MEDIUM TERM', 'TECHNICAL — LONG TERM',
  'CROSS-ASSET', 'SENTIMENT', 'ADOPTION', 'SYNTHESIS',
];

function normalizeBias(v) {
  if (typeof v !== 'string') return null;
  const s = v.trim().toLowerCase();
  if (s.startsWith('bull')) return 'bullish';
  if (s.startsWith('bear')) return 'bearish';
  if (s.startsWith('neutral')) return 'neutral';
  return null;
}
function normalizeRisk(v) {
  if (typeof v !== 'string') return null;
  const s = v.trim().toLowerCase();
  if (['low', 'medium', 'high'].includes(s)) return s;
  return null;
}

// trigger: 'cron' (the 07:00 UTC daily job) or 'manual' (the /run-analysis
// route -- covers both the explicit "Run Analysis" button and the
// frontend's per-app-boot call, per the root-cause audit). Each gets its
// own lane in GEMINI_SHARED_QUOTA_CONFIG so the daily cron always has a
// guaranteed slot manual/app-boot traffic can't exhaust -- see the shared
// quota gate's design comment above getGeminiInvestigationCounts.
//
// NEVER throws (changed from the previous version, which threw on any
// Gemini/network failure and relied on the route handler's try/catch or
// the cron's own .catch() to turn that into a 500 / a console.error).
// Every path -- quota deferred, provider error, or success -- returns an
// { ok, status, ... } object instead, so callers can give an honest
// response rather than a generic failure, per the root-cause audit's
// Phase 4 requirement.
async function runGeminiDailyAnalysis(env, trigger = 'cron') {
  const consumer = trigger === 'manual' ? 'btc_narrative_manual' : 'btc_narrative_cron';
  const requestTs = Date.now();
  const correlationId = `GA-${requestTs}-BTC-${trigger}`;
  const model = 'gemini-3.6-flash';

  const reservation = await reserveGeminiQuotaSlot(env, consumer, GEMINI_SHARED_QUOTA_CONFIG[consumer], requestTs);
  if (!reservation.admitted) {
    await recordGeminiProviderCall(env, {
      correlationId, consumer, asset: 'BTC', requestTs, model,
      quotaDecision: reservation.reason === 'daily_limit_reached' ? 'deferred_daily' : 'deferred_hourly',
      httpStatus: null, responseStatus: 'quota_deferred', errorCategory: null,
    }).catch(auditErr => console.error('Failed to write gemini_provider_calls row:', auditErr));
    return { ok: false, status: 'quota_deferred', reason: reservation.reason, correlationId };
  }

  // Ground-truth context, same pattern as V1: give Gemini real numbers to
  // reconcile with rather than let its technical read float free of what
  // the deterministic engine already computes. Price/technical come from
  // the self-sufficient btc_data source (doesn't depend on V1 being
  // opened); sentiment/regime are optional bonus context from V1's
  // history when available — already handled gracefully as "N/A" below
  // when it isn't.
  const latestBtc = await env.DB.prepare(
    'SELECT ts, btc_price, technical_score FROM btc_data ORDER BY ts DESC LIMIT 1'
  ).first();
  const latestHistory = await env.DB.prepare(
    'SELECT ts, score, regime_mag FROM history ORDER BY ts DESC LIMIT 1'
  ).first();
  const btcPrice = latestBtc?.btc_price ?? null;
  const latest = { btc_price: btcPrice, technical_score: latestBtc?.technical_score, score: latestHistory?.score, regime_mag: latestHistory?.regime_mag };

  const prompt = `You are a professional Bitcoin market analyst writing a comprehensive daily briefing. Use your own broad knowledge of current events, markets, and Bitcoin's chart alongside the ground-truth context below.

GROUND TRUTH (real data, reconcile your read with this rather than contradicting it):
Current BTC price: ${btcPrice != null ? '$' + btcPrice.toLocaleString() : 'unknown'}
Current sentiment composite score (0-100): ${latest?.score ?? 'N/A'}
Current technical score (0-100): ${latest?.technical_score ?? 'N/A'}
Current cycle/regime magnitude (-1 bearish to +1 bullish): ${latest?.regime_mag ?? 'N/A'}

RULES:
- Never state a guaranteed outcome or specific future price as fact — this is a positioning read, not a forecast.
- If your knowledge of very recent events may be incomplete, say so plainly.
- Plain text only, no markdown symbols (no #, **, |, >).
- Follow the exact section order below, each section header on its own line in capitals exactly as shown, blank line between sections.

SECTIONS (cover all of these, 2-4 sentences each unless noted):
TRADITIONAL MARKETS: equities, USD strength, what risk appetite looks like right now.
MACRO ECONOMY: inflation, rates, Fed/central bank posture.
GEOPOLITICS: any current tensions or events affecting risk appetite.
CRYPTO MICRO-FACTORS: on-chain activity, ETF flows, whale activity, funding rates, leverage.
TECHNICAL — SHORT TERM (1-7 days): chart structure, momentum, key levels.
TECHNICAL — MEDIUM TERM (2-8 weeks): trend structure.
TECHNICAL — LONG TERM (halving-cycle position): where we likely sit in the cycle.
CROSS-ASSET: Gold (competing-haven vs shared-narrative mode), US 10Y yield, oil.
SENTIMENT: a Fear & Greed style read of crowd psychology right now.
ADOPTION: institutional, regulatory, retail adoption trends.
SYNTHESIS: 2-3 sentences tying it together.

After all sections, on its own final line with nothing else on that line, output exactly this (valid JSON, one line, nothing after it):
ANALYSIS_JSON: {"bias_short":"bullish|neutral|bearish","bias_medium":"bullish|neutral|bearish","bias_long":"bullish|neutral|bearish","support_pct_below":<number, % below current price>,"resistance_pct_above":<number, % above current price>,"macro_risk":"low|medium|high","geopolitical_risk":"low|medium|high","macro_score":<number from -1.0 (very restrictive/bearish macro backdrop) to 1.0 (very supportive/bullish)>,"liquidity_bias":<number from -1.0 (tightening, liquidity draining from risk assets) to 1.0 (loosening, liquidity flowing into risk assets)>,"cross_asset_stress":<number from 0.0 (calm, gold/bonds/oil moving normally) to 1.0 (high dislocation/stress across those markets)>}`;

  const geminiResult = await callGeminiGenerateContent(env, { model, prompt });

  if (!geminiResult.ok) {
    await recordGeminiProviderCall(env, {
      correlationId, consumer, asset: 'BTC', requestTs, model, quotaDecision: 'admitted',
      httpStatus: geminiResult.status, responseStatus: geminiResult.errorCategory, errorCategory: geminiResult.errorCategory,
    }).catch(auditErr => console.error('Failed to write gemini_provider_calls row:', auditErr));
    return { ok: false, status: geminiResult.errorCategory, reason: geminiResult.errorMessage, correlationId };
  }

  const text = geminiResult.text;
  let narrative = text.trim();
  let parsed = {};
  const jsonMatch = narrative.match(/ANALYSIS_JSON:\s*(\{[\s\S]*\})\s*$/);
  if (jsonMatch) {
    try { parsed = JSON.parse(jsonMatch[1]); } catch (e) { /* keep narrative, drop structured fields */ }
    narrative = narrative.slice(0, jsonMatch.index).trim();
  }

  // Deterministic line breaks before each section label, independent of
  // whether Gemini's own formatting cooperated.
  for (const label of ANALYSIS_SECTIONS) {
    narrative = narrative.replace(new RegExp(`\\s*(${label}:)`, 'gi'), `\n\n$1`);
  }
  narrative = narrative.replace(/^\n+/, '').trim();

  const record = {
    ts: Date.now(),
    btc_price_at_analysis: btcPrice,
    bias_short: normalizeBias(parsed.bias_short),
    bias_medium: normalizeBias(parsed.bias_medium),
    bias_long: normalizeBias(parsed.bias_long),
    support_pct_below: Number.isFinite(parsed.support_pct_below) ? parsed.support_pct_below : null,
    resistance_pct_above: Number.isFinite(parsed.resistance_pct_above) ? parsed.resistance_pct_above : null,
    macro_risk: normalizeRisk(parsed.macro_risk),
    geopolitical_risk: normalizeRisk(parsed.geopolitical_risk),
    // Continuous, storage-only for now (see README) — clamped to their
    // documented ranges rather than trusting Gemini to always stay in
    // bounds, same defensiveness as normalizeBias/normalizeRisk above.
    macro_score: Number.isFinite(parsed.macro_score) ? Math.max(-1, Math.min(1, parsed.macro_score)) : null,
    liquidity_bias: Number.isFinite(parsed.liquidity_bias) ? Math.max(-1, Math.min(1, parsed.liquidity_bias)) : null,
    cross_asset_stress: Number.isFinite(parsed.cross_asset_stress) ? Math.max(0, Math.min(1, parsed.cross_asset_stress)) : null,
    narrative,
    raw_json: JSON.stringify(parsed),
  };

  await env.DB.prepare(
    `INSERT INTO gemini_daily_analysis
     (ts, btc_price_at_analysis, bias_short, bias_medium, bias_long, support_pct_below, resistance_pct_above, macro_risk, geopolitical_risk, macro_score, liquidity_bias, cross_asset_stress, narrative, raw_json)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  ).bind(
    record.ts, record.btc_price_at_analysis, record.bias_short, record.bias_medium, record.bias_long,
    record.support_pct_below, record.resistance_pct_above, record.macro_risk, record.geopolitical_risk,
    record.macro_score, record.liquidity_bias, record.cross_asset_stress,
    record.narrative, record.raw_json
  ).run();

  await recordGeminiProviderCall(env, {
    correlationId, consumer, asset: 'BTC', requestTs, model, quotaDecision: 'admitted',
    httpStatus: geminiResult.status, responseStatus: 'ok', errorCategory: null,
  }).catch(auditErr => console.error('Failed to write gemini_provider_calls row:', auditErr));

  return { ok: true, status: 'ok', ...record, correlationId };
}

async function getGeminiAnalysisHistory(env, limit) {
  const { results } = await env.DB.prepare(
    'SELECT id, ts, btc_price_at_analysis, bias_short, bias_medium, bias_long, support_pct_below, resistance_pct_above, macro_risk, geopolitical_risk, narrative, realized_return, bias_short_correct FROM gemini_daily_analysis ORDER BY ts DESC LIMIT ?'
  ).bind(limit).all();
  return { ok: true, analyses: results };
}

// Resolves bias_short (the only one of the three horizons that fits a 24h
// check) against what BTC actually did — same nearest-timestamp-match
// technique as backfillPredictions, just applied to this table. bias_medium
// needs 4-6+ weeks to mean anything and bias_long can't be resolved on any
// reasonable timescale at all, so neither is touched here — this is
// deliberately scoped to the one horizon that's actually checkable now.
// "Neutral" is scored correct if the realized move stayed small (<1%, i.e.
// genuinely no big move either way), not graded on direction at all.
async function backfillGeminiBiasShort(env) {
  const { results: btcRows } = await env.DB.prepare(
    'SELECT ts, btc_price FROM btc_data ORDER BY ts ASC'
  ).all();
  const { results: unresolved } = await env.DB.prepare(
    'SELECT id, ts, btc_price_at_analysis, bias_short FROM gemini_daily_analysis WHERE bias_short_correct IS NULL AND ts <= ?'
  ).bind(Date.now() - LAG_MS).all();

  let resolvedCount = 0;
  for (const a of unresolved) {
    if (!a.btc_price_at_analysis || !a.bias_short) continue;
    const match = nearestRow(btcRows, a.ts + LAG_MS);
    if (!match) continue;
    const ret = (match.btc_price - a.btc_price_at_analysis) / a.btc_price_at_analysis * 100;
    const correct =
      a.bias_short === 'bullish' ? ret > 0 :
      a.bias_short === 'bearish' ? ret < 0 :
      Math.abs(ret) < 1.0; // neutral
    await env.DB.prepare(
      'UPDATE gemini_daily_analysis SET realized_btc_price=?, realized_return=?, bias_short_correct=?, resolved_ts=? WHERE id=?'
    ).bind(match.btc_price, ret, correct ? 1 : 0, Date.now(), a.id).run();
    resolvedCount++;
  }
  return resolvedCount;
}

// ==================================================================
// LINK module — second coin, added deliberately as a harder test of
// whether a coin-specific model is worth building at all (LINK has its
// own narrative — oracle infra, CCIP/SWIFT — rather than being pure
// BTC-beta), not because it's the safest/easiest choice.
//
// Data source: Hyperliquid ONLY (permissionless, already proven for BTC
// funding, and metaAndAssetCtxs covers LINK in the same call). Deliberately
// NOT using CoinGecko for this coin — avoids a new API-key dependency for
// what would only be a one-time historical backfill. That means LINK's
// technical_score self-bootstraps from its OWN accumulating price log,
// starting at neutral (50) and becoming informative over the following
// weeks — same organic cold-start the BTC model itself went through, no
// artificial acceleration.
//
// Feature vector: LINK's own technical_score + funding rate, PLUS BTC's
// regime_mag and the shared sentiment composite BORROWED via nearest-time
// join to the existing `history` table — those two aren't really
// coin-specific to begin with (crypto-wide macro context and Fear&Greed
// aren't LINK-specific either way), so recomputing them per-coin would
// just be duplicated work for no real gain.
// ==================================================================

const LINK_FUNDING_FLOOR_HOURLY = 0.0000125; // same constant already proven correct for BTC in V1

// Hyperliquid /info rate limiting (HTTP 429) on the 3h tick: 17 chain
// failures between 2026-10-19 and 10-21, all transient (other chains in the
// same tick succeeded seconds later). Bounded retry for this snapshot call
// only: at most 3 attempts, exponential backoff with jitter, Retry-After
// honoured (a Retry-After longer than the per-wait cap means no retry), at
// most 8 s of waiting per call. A response that is still not ok is returned
// unchanged, so the caller fails exactly as before -- a 429 can never turn
// into a stale or partial snapshot treated as success. Waiting costs wall
// time, not CPU; each retry is one extra subrequest (at most +2 per chain).
const HL_INFO_RETRY = { maxAttempts: 3, baseDelayMs: 1000, maxDelayMs: 4000, maxTotalWaitMs: 8000 };

// Retry-After as delta-seconds or an HTTP date; null when absent/unparseable.
function parseRetryAfterMs(value, nowMs = Date.now()) {
  if (value === null || value === undefined || value === '') return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const t = Date.parse(value);
  return Number.isFinite(t) ? Math.max(0, t - nowMs) : null;
}

async function fetchHyperliquidInfo(body, { fetchImpl = fetch, sleep = (ms) => new Promise(r => setTimeout(r, ms)), random = Math.random, cfg = HL_INFO_RETRY } = {}) {
  let waitedMs = 0;
  for (let attempt = 1; ; attempt++) {
    const res = await fetchImpl('https://api.hyperliquid.xyz/info', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (res.status !== 429 || attempt >= cfg.maxAttempts) return res;
    const retryAfterMs = parseRetryAfterMs(res.headers && res.headers.get('Retry-After'));
    if (retryAfterMs !== null && retryAfterMs > cfg.maxDelayMs) return res;
    const backoffMs = Math.min(cfg.maxDelayMs, cfg.baseDelayMs * 2 ** (attempt - 1));
    const delayMs = retryAfterMs !== null ? retryAfterMs : Math.round(backoffMs / 2 + random() * (backoffMs / 2));
    if (waitedMs + delayMs > cfg.maxTotalWaitMs) return res;
    logBounded('warn', '', ({ evt: 'hyperliquid_429_retry', attempt, delay_ms: delayMs, retry_after: retryAfterMs !== null }));
    try { await res.text(); } catch (_e) { /* release the 429 body before retrying */ }
    await sleep(delayMs);
    waitedMs += delayMs;
  }
}

async function fetchHyperliquidPrice(coinName) {
  const res = await fetchHyperliquidInfo({ type: 'metaAndAssetCtxs' });
  if (!res.ok) throw new Error('Hyperliquid info ' + res.status);
  const [meta, ctxs] = await res.json();
  const idx = (meta.universe || []).findIndex(u => u.name === coinName);
  if (idx < 0) throw new Error(coinName + ' not found in Hyperliquid universe');
  const ctx = ctxs[idx];
  const price = parseFloat(ctx.markPx);
  if (!Number.isFinite(price)) throw new Error(coinName + ' markPx not parseable');
  return { price, funding: parseFloat(ctx.funding) };
}
async function fetchLinkSnapshot() {
  const { price, funding } = await fetchHyperliquidPrice('LINK');
  const fundingAdj = funding - LINK_FUNDING_FLOOR_HOURLY;
  return { price, fundingAdj: Number.isFinite(fundingAdj) ? fundingAdj : null };
}
async function fetchBtcSnapshot() {
  const { price } = await fetchHyperliquidPrice('BTC');
  return { price };
}
async function fetchEthSnapshot() {
  const { price } = await fetchHyperliquidPrice('ETH');
  return { price };
}

// Self-bootstrapping technical score (0-100): a simple RSI-style momentum
// read over whatever's accumulated in link_data so far. Explicitly NOT a
// replica of V1's full MACD/Bollinger/OBV/Kumo-twist system — that's a much
// larger build for a second coin; this is an honest, simpler stand-in with
// the same 0-100 direction (higher = more upward momentum).
// Generic self-bootstrapping technical score (0-100, RSI-style), reused by
// both LINK and BTC's self-sufficient pipelines — see the LINK module notes
// above for why this is an honest simpler stand-in, not a replica of V1's
// full indicator system. Takes a plain array of prices, chronological order.
function computeSimpleTechnicalScore(prices) {
  if (prices.length < 6) return 50;
  const changes = [];
  for (let i = 1; i < prices.length; i++) changes.push(prices[i] - prices[i - 1]);
  const gains = changes.filter(c => c > 0);
  const losses = changes.filter(c => c < 0).map(c => -c);
  const avgGain = gains.length ? gains.reduce((a, b) => a + b, 0) / changes.length : 0;
  const avgLoss = losses.length ? losses.reduce((a, b) => a + b, 0) / changes.length : 0;
  if (avgGain + avgLoss === 0) return 50;
  const rs = avgLoss === 0 ? 100 : avgGain / avgLoss;
  const rsi = avgLoss === 0 ? 100 : 100 - (100 / (1 + rs));
  return Math.round(rsi);
}

// One-time (safe to re-run) historical backfill using Hyperliquid's
// candleSnapshot endpoint — the exact same pattern V1 already proved works
// for gold/USD history. Gives the chart and the model real history
// immediately instead of only accumulating from live snapshots going
// forward, which would otherwise take weeks. No funding rate available
// from candles (price only) — that's exactly why funding_adj was dropped
// from the required feature set above rather than kept and left null
// forever. Technical score is computed retroactively using only each
// day's own trailing window of PRIOR candles — no lookahead bias, same as
// any real technical indicator. Generic over coin/table so BTC reuses this
// unchanged.
async function backfillCoinHistory(env, { coin, table, priceCol, days = 90, interval = '1d', dedupToleranceMs = 12 * 60 * 60 * 1000 }) {
  const endTime = Date.now();
  const startTime = endTime - days * 24 * 60 * 60 * 1000;
  const res = await fetch('https://api.hyperliquid.xyz/info', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'candleSnapshot', req: { coin, interval, startTime, endTime } }),
  });
  if (!res.ok) throw new Error(coin + ' candleSnapshot ' + res.status);
  const candles = await res.json();
  if (!Array.isArray(candles) || !candles.length) throw new Error('No candle data returned');

  const sorted = candles
    .map(c => ({ ts: c.t, price: parseFloat(c.c) }))
    .filter(c => Number.isFinite(c.price))
    .sort((a, b) => a.ts - b.ts);

  const { results: existing } = await env.DB.prepare(`SELECT ts FROM ${table} ORDER BY ts ASC`).all();
  const existingTs = existing.map(r => r.ts);

  let inserted = 0;
  const window = [];
  for (const c of sorted) {
    window.push(c.price);
    if (window.length > 30) window.shift();
    const nearDup = existingTs.some(ts => Math.abs(ts - c.ts) < dedupToleranceMs);
    if (nearDup) continue;
    const techScore = computeSimpleTechnicalScore(window.slice());
    await env.DB.prepare(
      `INSERT INTO ${table} (ts, ${priceCol}, technical_score) VALUES (?,?,?)`
    ).bind(c.ts, c.price, techScore).run();
    inserted++;
  }
  return { ok: true, candles_received: sorted.length, rows_inserted: inserted };
}
async function backfillLinkHistory(env, days = 90) {
  // LINK's table also has a funding_adj column (unused by backfill, always
  // null here) — reuse the generic backfill, which only ever inserts the
  // 3 shared columns, so this is fully compatible with link_data's schema.
  return backfillCoinHistory(env, { coin: 'LINK', table: 'link_data', priceCol: 'link_price', days });
}
async function backfillBtcHistory(env, days = 90) {
  return backfillCoinHistory(env, { coin: 'BTC', table: 'btc_data', priceCol: 'btc_price', days });
}
async function backfillEthHistory(env, days = 90) {
  return backfillCoinHistory(env, { coin: 'ETH', table: 'eth_data', priceCol: 'eth_price', days });
}
// Hourly, shorter-window backfill — the daily backfill above is 24h-spaced
// by construction, so it can never satisfy a 12h-forward lookup for any
// historical candidate (confirmed directly: zero BTC 12h predictions could
// resolve until this existed). 30 min dedup tolerance instead of 12h, or
// every hourly candle near an existing daily one would get wrongly skipped
// as a "duplicate."
async function backfillLinkHistoryHourly(env, days = 20) {
  return backfillCoinHistory(env, { coin: 'LINK', table: 'link_data', priceCol: 'link_price', days, interval: '1h', dedupToleranceMs: 30 * 60 * 1000 });
}
async function backfillBtcHistoryHourly(env, days = 20) {
  return backfillCoinHistory(env, { coin: 'BTC', table: 'btc_data', priceCol: 'btc_price', days, interval: '1h', dedupToleranceMs: 30 * 60 * 1000 });
}
async function backfillEthHistoryHourly(env, days = 20) {
  return backfillCoinHistory(env, { coin: 'ETH', table: 'eth_data', priceCol: 'eth_price', days, interval: '1h', dedupToleranceMs: 30 * 60 * 1000 });
}

// ==================================================================
// Offline backtest — a genuinely different test than the live model's
// calibration loop. The live loop needs weeks to accumulate enough
// resolved predictions to say anything real; this replays YEARS of real
// BTC price history in one call, using the same Yahoo v8/chart endpoint
// V1's "9 Magnificent" tile already uses (same URL pattern, same
// User-Agent, proven working — not a new integration).
//
// Deliberately a SIMPLIFIED version of the live model: technical_score is
// the only feature, because it's the only one computable from price alone
// — sentiment/regime_mag/bottom_score don't exist for years back, they
// only started being logged in July 2026. This tests whether the CORE
// analog-matching idea has any merit at all, not the full live feature
// set. With one feature, z-scoring is a no-op (a monotonic transform of a
// single dimension doesn't change nearest-neighbor ordering), so it's
// skipped entirely here — genuine simplification, not an oversight.
//
// Walk-forward, not just historical: predicting day i only ever uses
// candidate days STRICTLY BEFORE day i (never future days, even though
// the whole series is already known) — the same no-lookahead discipline
// as the live model, replayed against history instead of real time.
// ==================================================================

async function fetchYahooDailyHistory(symbol, range) {
  const res = await fetch(
    `https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?interval=1d&range=${range}`,
    { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36' } }
  );
  if (!res.ok) throw new Error(`Yahoo ${symbol} ${res.status}`);
  const json = await res.json();
  const result = json?.chart?.result?.[0];
  if (!result) throw new Error(`Yahoo ${symbol}: no result in response`);
  const timestamps = result.timestamp || [];
  const closes = result.indicators?.quote?.[0]?.close || [];
  return timestamps
    .map((t, i) => ({ ts: t * 1000, price: closes[i] }))
    .filter(p => p.price != null)
    .sort((a, b) => a.ts - b.ts);
}

function runOfflineBacktest(priceSeries, K = 15) {
  // technical_score per day, walk-forward (only prior days feed each day's
  // own score) — reuses the exact same function the live pipeline uses.
  const scored = priceSeries.map((p, i) => {
    const window = priceSeries.slice(Math.max(0, i - 29), i + 1).map(r => r.price);
    return { ts: p.ts, price: p.price, technical_score: computeSimpleTechnicalScore(window) };
  });

  const predictions = [];
  // Start once there's a reasonable amount of walk-forward history behind
  // us (60 days — arbitrary but modest warmup), stop one day early so
  // there's always a real "tomorrow" to grade against.
  for (let i = 60; i < scored.length - 1; i++) {
    const today = scored[i];
    const candidates = scored.slice(0, i); // strictly before today — no lookahead
    const withReturns = candidates
      .map((c, ci) => {
        const next = scored[ci + 1]; // the day immediately after this candidate — already-known history, since ci+1 <= i (today), never a future leak
        if (!next) return null;
        return { dist: Math.abs(c.technical_score - today.technical_score), return_pct: (next.price - c.price) / c.price * 100 };
      })
      .filter(Boolean)
      .sort((a, b) => a.dist - b.dist);

    if (withReturns.length < K) continue; // not enough history yet for this K
    const neighbors = withReturns.slice(0, K);
    const pUp = neighbors.filter(n => n.return_pct > 0).length / neighbors.length;

    const tomorrow = scored[i + 1];
    const realizedReturn = (tomorrow.price - today.price) / today.price * 100;
    const realizedUp = realizedReturn > 0 ? 1 : 0;

    predictions.push({ ts: today.ts, p_up: pUp, realized_up: realizedUp });
  }

  const n = predictions.length;
  if (n === 0) return { ok: true, n_predictions: 0, note: 'Not enough history in the fetched range to run any predictions.' };

  const accuracy = predictions.filter(p => (p.p_up >= 0.5) === (p.realized_up === 1)).length / n;
  const brier = predictions.reduce((s, p) => s + (p.p_up - p.realized_up) ** 2, 0) / n;
  const upRate = predictions.filter(p => p.realized_up === 1).length / n;
  const brierBaseRate = predictions.reduce((s, p) => s + (upRate - p.realized_up) ** 2, 0) / n;
  const bestNaive = Math.min(0.25, brierBaseRate);

  return {
    ok: true,
    n_predictions: n,
    accuracy: Number(accuracy.toFixed(3)),
    brier_score: Number(brier.toFixed(3)),
    historical_up_rate: Number(upRate.toFixed(3)),
    naive_baseline_brier: Number(bestNaive.toFixed(3)),
    beats_naive_baseline: brier < bestNaive,
    date_range_start: predictions[0].ts,
    date_range_end: predictions[n - 1].ts,
    note: 'Technical_score only (single feature) — sentiment/regime don\'t exist this far back. Tests the core analog-matching idea, not the full live model.',
  };
}

async function runBtcOfflineBacktest(env, years = 3) {
  const range = `${Math.min(10, Math.max(1, Math.round(years)))}y`;
  const priceSeries = await fetchYahooDailyHistory('BTC-USD', range);
  if (priceSeries.length < 100) throw new Error(`Yahoo returned only ${priceSeries.length} days — too little to backtest`);

  const result = runOfflineBacktest(priceSeries);

  await env.DB.prepare(
    `INSERT INTO backtest_results (run_ts, coin, years_tested, n_days_in_source, n_predictions, accuracy, brier_score, naive_baseline_brier, beats_naive_baseline, date_range_start, date_range_end)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`
  ).bind(
    Date.now(), 'BTC', years, priceSeries.length, result.n_predictions,
    result.accuracy ?? null, result.brier_score ?? null, result.naive_baseline_brier ?? null,
    result.beats_naive_baseline ? 1 : 0, result.date_range_start ?? null, result.date_range_end ?? null
  ).run();

  return result;
}

// Same walk-forward single-feature backtest, generalized for regime_mag /
// sentiment — UNLIKE technical_score, neither has a multi-year external
// source (Yahoo has price, not V1's own composite calculations), so this
// is necessarily limited to whatever D1 has logged since V1 started
// tracking these (~July 25 2026 onward) — a much smaller, honestly
// weaker test than the 1035-day technical_score backtest. Built anyway,
// on the same "verify before trusting" discipline as everything else —
// small-sample results reported as directional, not conclusive.
const HISTORY_BACKTEST_FEATURES = { regime_mag: 'regime_mag', sentiment: 'score' };

function runGenericSingleFeatureBacktest(rows, K) {
  const predictions = [];
  const warmup = Math.max(10, Math.floor(rows.length * 0.15));
  for (let i = warmup; i < rows.length - 1; i++) {
    const today = rows[i];
    const candidates = rows.slice(0, i);
    const withReturns = candidates
      .map((c, ci) => {
        const next = rows[ci + 1];
        if (!next) return null;
        return { dist: Math.abs(c.feat - today.feat), return_pct: (next.price - c.price) / c.price * 100 };
      })
      .filter(Boolean)
      .sort((a, b) => a.dist - b.dist);
    if (withReturns.length < K) continue;
    const neighbors = withReturns.slice(0, K);
    const pUp = neighbors.filter(n => n.return_pct > 0).length / neighbors.length;
    const tomorrow = rows[i + 1];
    const realizedReturn = (tomorrow.price - today.price) / today.price * 100;
    predictions.push({ ts: today.ts, p_up: pUp, realized_up: realizedReturn > 0 ? 1 : 0 });
  }

  const n = predictions.length;
  if (n === 0) return { ok: true, n_predictions: 0, note: 'Not enough history in D1 to run any predictions yet — this feature is still too young.' };

  const accuracy = predictions.filter(p => (p.p_up >= 0.5) === (p.realized_up === 1)).length / n;
  const brier = predictions.reduce((s, p) => s + (p.p_up - p.realized_up) ** 2, 0) / n;
  const upRate = predictions.filter(p => p.realized_up === 1).length / n;
  const brierBaseRate = predictions.reduce((s, p) => s + (upRate - p.realized_up) ** 2, 0) / n;
  const bestNaive = Math.min(0.25, brierBaseRate);

  return {
    ok: true,
    n_predictions: n,
    accuracy: Number(accuracy.toFixed(3)),
    brier_score: Number(brier.toFixed(3)),
    historical_up_rate: Number(upRate.toFixed(3)),
    naive_baseline_brier: Number(bestNaive.toFixed(3)),
    beats_naive_baseline: brier < bestNaive,
    date_range_start: predictions[0].ts,
    date_range_end: predictions[n - 1].ts,
    note: n < 50
      ? `Only ${n} predictions — this feature has been logged for under 2 weeks, treat as directional only, not conclusive.`
      : 'Single-feature test, same discipline as the technical_score backtest.',
  };
}

async function runHistoryFeatureBacktest(env, featureName, K = 10) {
  const col = HISTORY_BACKTEST_FEATURES[featureName];
  if (!col) throw new Error(`Unknown feature "${featureName}" — must be one of: ${Object.keys(HISTORY_BACKTEST_FEATURES).join(', ')}`);

  const { results } = await env.DB.prepare(
    `SELECT ts, btc_price as price, ${col} as feat FROM history WHERE btc_price IS NOT NULL AND ${col} IS NOT NULL ORDER BY ts ASC`
  ).all();

  const result = runGenericSingleFeatureBacktest(results, K);

  await env.DB.prepare(
    `INSERT INTO backtest_results (run_ts, coin, years_tested, n_days_in_source, n_predictions, accuracy, brier_score, naive_baseline_brier, beats_naive_baseline, date_range_start, date_range_end)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`
  ).bind(
    Date.now(), `BTC-${featureName}`, 0, results.length, result.n_predictions,
    result.accuracy ?? null, result.brier_score ?? null, result.naive_baseline_brier ?? null,
    result.beats_naive_baseline ? 1 : 0, result.date_range_start ?? null, result.date_range_end ?? null
  ).run();

  return result;
}

// Combined 4-feature backtest — the closest thing to an honest backtest of
// the ACTUAL live model, over the shared window where score/technical_score/
// regime_mag/bottom_score all coexist (~9 days right now, limited by
// regime_mag being the newest field). Unlike the single-feature tests,
// z-scoring genuinely matters here (4 differently-scaled features), and is
// computed fresh from ONLY prior data at each step — walk-forward honest,
// actually stricter than the live model itself (which reuses one set of
// whole-history stats per prediction cycle rather than recomputing them
// day by day). Answers the real question the single-feature results raised:
// does combining four individually-non-predictive features do any better
// than each alone, or does averaging noise just produce more noise.
const COMBINED_BACKTEST_FEATURES = ['score', 'technical_score', 'regime_mag', 'bottom_score'];

function runCombinedFeatureBacktest(rows, featureKeys, K) {
  const predictions = [];
  const warmup = Math.max(15, Math.floor(rows.length * 0.2)); // a bit more than the single-feature warmup — stats need to stabilize across 4 dimensions, not 1
  for (let i = warmup; i < rows.length - 1; i++) {
    const today = rows[i];
    const candidates = rows.slice(0, i); // strictly before today — same no-lookahead rule as every other backtest here

    const stats = {};
    for (const k of featureKeys) {
      const vals = candidates.map(r => r[k]);
      const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
      const variance = vals.reduce((a, b) => a + (b - mean) ** 2, 0) / vals.length;
      stats[k] = { mean, std: Math.sqrt(variance) || 1 };
    }

    const withReturns = candidates
      .map((c, ci) => {
        const next = rows[ci + 1];
        if (!next) return null;
        let d = 0;
        for (const k of featureKeys) {
          const z1 = (today[k] - stats[k].mean) / stats[k].std;
          const z2 = (c[k] - stats[k].mean) / stats[k].std;
          d += (z1 - z2) ** 2;
        }
        return { dist: Math.sqrt(d), return_pct: (next.price - c.price) / c.price * 100 };
      })
      .filter(Boolean)
      .sort((a, b) => a.dist - b.dist);

    if (withReturns.length < K) continue;
    const neighbors = withReturns.slice(0, K);
    const pUp = neighbors.filter(n => n.return_pct > 0).length / neighbors.length;
    const tomorrow = rows[i + 1];
    const realizedReturn = (tomorrow.price - today.price) / today.price * 100;
    predictions.push({ ts: today.ts, p_up: pUp, realized_up: realizedReturn > 0 ? 1 : 0 });
  }

  const n = predictions.length;
  if (n === 0) return { ok: true, n_predictions: 0, note: 'Not enough shared history across all 4 features yet to run any predictions.' };

  const accuracy = predictions.filter(p => (p.p_up >= 0.5) === (p.realized_up === 1)).length / n;
  const brier = predictions.reduce((s, p) => s + (p.p_up - p.realized_up) ** 2, 0) / n;
  const upRate = predictions.filter(p => p.realized_up === 1).length / n;
  const brierBaseRate = predictions.reduce((s, p) => s + (upRate - p.realized_up) ** 2, 0) / n;
  const bestNaive = Math.min(0.25, brierBaseRate);

  return {
    ok: true,
    n_predictions: n,
    accuracy: Number(accuracy.toFixed(3)),
    brier_score: Number(brier.toFixed(3)),
    historical_up_rate: Number(upRate.toFixed(3)),
    naive_baseline_brier: Number(bestNaive.toFixed(3)),
    beats_naive_baseline: brier < bestNaive,
    date_range_start: predictions[0].ts,
    date_range_end: predictions[n - 1].ts,
    note: n < 50
      ? `Only ${n} predictions — limited by regime_mag being the newest field (~9 days of shared history). Directional only.`
      : 'Combined 4-feature test, walk-forward stats — the closest available backtest of the actual live model.',
  };
}

async function runHistoryCombinedBacktest(env, K = 10) {
  const cols = COMBINED_BACKTEST_FEATURES;
  const whereClause = cols.map(c => `${c} IS NOT NULL`).join(' AND ');
  const { results } = await env.DB.prepare(
    `SELECT ts, btc_price as price, score, technical_score, regime_mag, bottom_score FROM history WHERE btc_price IS NOT NULL AND ${whereClause} ORDER BY ts ASC`
  ).all();

  const result = runCombinedFeatureBacktest(results, cols, K);

  await env.DB.prepare(
    `INSERT INTO backtest_results (run_ts, coin, years_tested, n_days_in_source, n_predictions, accuracy, brier_score, naive_baseline_brier, beats_naive_baseline, date_range_start, date_range_end)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`
  ).bind(
    Date.now(), 'BTC-combined4', 0, results.length, result.n_predictions,
    result.accuracy ?? null, result.brier_score ?? null, result.naive_baseline_brier ?? null,
    result.beats_naive_baseline ? 1 : 0, result.date_range_start ?? null, result.date_range_end ?? null
  ).run();

  return result;
}

async function getBacktestHistory(env, limit = 50) {
  const { results } = await env.DB.prepare(
    'SELECT id, run_ts, coin, n_predictions, accuracy, brier_score, naive_baseline_brier, beats_naive_baseline, date_range_start, date_range_end FROM backtest_results ORDER BY run_ts DESC LIMIT ?'
  ).bind(limit).all();
  return { ok: true, runs: results };
}

// Tests a specific, sharper hypothesis than "maybe reweight the features" —
// one paper found technical indicators' predictive power is CONDITIONAL on
// sentiment regime (better during "greed," worse during "fear"), not just
// a fixed weight to tune. Same walk-forward technical_score-only backtest
// as before, but every prediction is tagged with that day's actual
// sentiment reading, then split by whether it was above or below the
// median seen across the whole run — testing whether technical_score's
// OWN accuracy genuinely differs by regime, not building two separate
// models.
function runRegimeSplitBacktest(rows, K = 10) {
  const predictions = [];
  const warmup = Math.max(10, Math.floor(rows.length * 0.15));
  for (let i = warmup; i < rows.length - 1; i++) {
    const today = rows[i];
    const candidates = rows.slice(0, i);
    const withReturns = candidates
      .map((c, ci) => {
        const next = rows[ci + 1];
        if (!next) return null;
        return { dist: Math.abs(c.technical_score - today.technical_score), return_pct: (next.price - c.price) / c.price * 100 };
      })
      .filter(Boolean)
      .sort((a, b) => a.dist - b.dist);
    if (withReturns.length < K) continue;
    const neighbors = withReturns.slice(0, K);
    const pUp = neighbors.filter(n => n.return_pct > 0).length / neighbors.length;
    const tomorrow = rows[i + 1];
    const realizedReturn = (tomorrow.price - today.price) / today.price * 100;
    predictions.push({ ts: today.ts, p_up: pUp, realized_up: realizedReturn > 0 ? 1 : 0, sentiment: today.sentiment });
  }

  if (predictions.length === 0) return { ok: true, n_total: 0, note: 'Not enough shared technical_score/sentiment history yet.' };

  const sortedSentiments = predictions.map(p => p.sentiment).sort((a, b) => a - b);
  const medianSentiment = sortedSentiments[Math.floor(sortedSentiments.length / 2)];
  const highRegime = predictions.filter(p => p.sentiment >= medianSentiment);
  const lowRegime = predictions.filter(p => p.sentiment < medianSentiment);

  function aggregate(preds) {
    const n = preds.length;
    if (n === 0) return null;
    const accuracy = preds.filter(p => (p.p_up >= 0.5) === (p.realized_up === 1)).length / n;
    const brier = preds.reduce((s, p) => s + (p.p_up - p.realized_up) ** 2, 0) / n;
    const upRate = preds.filter(p => p.realized_up === 1).length / n;
    const brierBase = preds.reduce((s, p) => s + (upRate - p.realized_up) ** 2, 0) / n;
    const bestNaive = Math.min(0.25, brierBase);
    return {
      n_predictions: n,
      accuracy: Number(accuracy.toFixed(3)),
      brier_score: Number(brier.toFixed(3)),
      naive_baseline_brier: Number(bestNaive.toFixed(3)),
      beats_naive_baseline: brier < bestNaive,
    };
  }

  return {
    ok: true,
    n_total: predictions.length,
    median_sentiment_threshold: Number(medianSentiment.toFixed(1)),
    high_sentiment: aggregate(highRegime),
    low_sentiment: aggregate(lowRegime),
    note: 'Same technical_score-only k-NN as the standalone backtest, split post-hoc by that day\'s actual sentiment reading — tests whether technical_score\'s own accuracy genuinely differs by regime, not two separately-tuned models.',
  };
}

async function runBtcRegimeSplitBacktest(env) {
  const { results } = await env.DB.prepare(
    `SELECT ts, btc_price as price, technical_score, score as sentiment FROM history WHERE btc_price IS NOT NULL AND technical_score IS NOT NULL AND score IS NOT NULL ORDER BY ts ASC`
  ).all();

  const result = runRegimeSplitBacktest(results);
  const runTs = Date.now();

  if (result.high_sentiment) {
    await env.DB.prepare(
      `INSERT INTO regime_split_results (run_ts, split_label, median_sentiment_threshold, n_predictions, accuracy, brier_score, naive_baseline_brier, beats_naive_baseline) VALUES (?,?,?,?,?,?,?,?)`
    ).bind(runTs, 'high_sentiment', result.median_sentiment_threshold, result.high_sentiment.n_predictions, result.high_sentiment.accuracy, result.high_sentiment.brier_score, result.high_sentiment.naive_baseline_brier, result.high_sentiment.beats_naive_baseline ? 1 : 0).run();
  }
  if (result.low_sentiment) {
    await env.DB.prepare(
      `INSERT INTO regime_split_results (run_ts, split_label, median_sentiment_threshold, n_predictions, accuracy, brier_score, naive_baseline_brier, beats_naive_baseline) VALUES (?,?,?,?,?,?,?,?)`
    ).bind(runTs, 'low_sentiment', result.median_sentiment_threshold, result.low_sentiment.n_predictions, result.low_sentiment.accuracy, result.low_sentiment.brier_score, result.low_sentiment.naive_baseline_brier, result.low_sentiment.beats_naive_baseline ? 1 : 0).run();
  }

  return result;
}

async function getRegimeSplitHistory(env, limit = 50) {
  const { results } = await env.DB.prepare(
    'SELECT id, run_ts, split_label, median_sentiment_threshold, n_predictions, accuracy, brier_score, naive_baseline_brier, beats_naive_baseline FROM regime_split_results ORDER BY run_ts DESC LIMIT ?'
  ).bind(limit).all();
  return { ok: true, runs: results };
}

async function logLinkData(env, claimToken = null) {
  const snap = await fetchLinkSnapshot();
  const { results: recent } = await env.DB.prepare(
    'SELECT link_price FROM link_data ORDER BY ts DESC LIMIT 30'
  ).all();
  const technicalScore = computeSimpleTechnicalScore(recent.reverse().map(r => r.link_price));
  if (claimToken === null) {
    await env.DB.prepare(
      'INSERT INTO link_data (ts, link_price, technical_score, funding_adj) VALUES (?,?,?,?)'
    ).bind(Date.now(), snap.price, technicalScore, snap.fundingAdj).run();
  } else {
    await env.DB.prepare(
      `INSERT INTO link_data (ts, link_price, technical_score, funding_adj)
       SELECT ?, ?, ?, ? FROM stale_refresh_claim WHERE coin = 'LINK' AND claim_token = ?`
    ).bind(Date.now(), snap.price, technicalScore, snap.fundingAdj, claimToken).run();
  }
  return { price: snap.price, technical_score: technicalScore, funding_adj: snap.fundingAdj };
}

// BTC's own self-sufficient price+technical logging — same pattern as LINK,
// built so the BTC model no longer depends on V1's history table getting
// fresh rows. V1's history table is only ever updated when someone opens
// V1 in a browser (confirmed directly: INSERT INTO history only happens in
// the client-triggered POST /history route, no server cron touches it) —
// so without this, both making a fresh BTC prediction AND resolving old
// ones against reality would silently stall whenever V1 goes unvisited.
async function logBtcData(env, claimToken = null) {
  const snap = await fetchBtcSnapshot();
  const { results: recent } = await env.DB.prepare(
    'SELECT btc_price FROM btc_data ORDER BY ts DESC LIMIT 30'
  ).all();
  const technicalScore = computeSimpleTechnicalScore(recent.reverse().map(r => r.btc_price));
  if (claimToken === null) {
    await env.DB.prepare(
      'INSERT INTO btc_data (ts, btc_price, technical_score) VALUES (?,?,?)'
    ).bind(Date.now(), snap.price, technicalScore).run();
  } else {
    // Conditional insert -- authorized only if this token is still the
    // current claim holder for BTC at the exact moment this statement
    // executes. If another caller has since reclaimed (this caller's own
    // upstream backfill work took long enough for that to happen), the
    // SELECT matches zero rows and this insert is a structural no-op --
    // not a separate check that could itself go stale before the write.
    await env.DB.prepare(
      `INSERT INTO btc_data (ts, btc_price, technical_score)
       SELECT ?, ?, ? FROM stale_refresh_claim WHERE coin = 'BTC' AND claim_token = ?`
    ).bind(Date.now(), snap.price, technicalScore, claimToken).run();
  }
  return { price: snap.price, technical_score: technicalScore };
}
// Mirrors logBtcData exactly, same reasoning: without this, ETH predictions
// could never resolve against reality between V1 page visits, same
// dependency gap that would have silently stalled BTC/LINK too.
async function logEthData(env, claimToken = null) {
  const snap = await fetchEthSnapshot();
  const { results: recent } = await env.DB.prepare(
    'SELECT eth_price FROM eth_data ORDER BY ts DESC LIMIT 30'
  ).all();
  const technicalScore = computeSimpleTechnicalScore(recent.reverse().map(r => r.eth_price));
  if (claimToken === null) {
    await env.DB.prepare(
      'INSERT INTO eth_data (ts, eth_price, technical_score) VALUES (?,?,?)'
    ).bind(Date.now(), snap.price, technicalScore).run();
  } else {
    await env.DB.prepare(
      `INSERT INTO eth_data (ts, eth_price, technical_score)
       SELECT ?, ?, ? FROM stale_refresh_claim WHERE coin = 'ETH' AND claim_token = ?`
    ).bind(Date.now(), snap.price, technicalScore, claimToken).run();
  }
  return { price: snap.price, technical_score: technicalScore };
}

// technical_score + borrowed BTC regime/sentiment only — funding_adj is
// still logged on every LIVE cron snapshot (bonus context, potentially
// useful later) but deliberately not required here: real historical
// candles (used for backfill below) only carry price, no funding rate, and
// requiring it would disqualify every backfilled row from ever being a
// usable analog.
const LINK_FEATURE_KEYS = ['technical_score', 'btc_regime_mag', 'sentiment_score'];
const LINK_MIN_COMPLETE_ROWS = 30;
const LINK_MIN_RESOLVED_ANALOGS = 5;

async function runLinkPrediction(env, horizonHours = 24, { persist = true, claimToken = null, pipeline = 'v1' } = {}) {
  const asof = pipeline === 'asof';
  if (asof) persist = false;   // shadow core: never written to link_predictions
  // Diagnostic-only timing checkpoints, added 2026-09-04 per the
  // execution-boundary investigation into LINK's core-prediction stall
  // (production evidence established: LINK's price-log write succeeds
  // regularly while link_predictions INSERT does not follow; code
  // comparison against BTC's structurally-identical, currently-working
  // runPrediction found no LINK-specific defect; a history-table-size
  // correlation check came back negative, ruling out that specific
  // CPU-cost theory). No payloads, no D1 writes, no behavior change --
  // just a coin/horizon tag, a checkpoint name, and elapsed ms since
  // this function started. Purpose: determine whether LINK's execution
  // actually reaches this function at all, and if so, exactly how far
  // it gets before whatever is happening happens.
  const __coreStart = Date.now();
  const __checkpoint = (name) => logBounded('log', '', ({ evt: name, coin: 'LINK', horizon: horizonHours, elapsed_ms: Date.now() - __coreStart }));
  __checkpoint('LINK_CORE_START');

  const lagMs = horizonHours * 60 * 60 * 1000;
  const tolMs = lagMs * 0.2;
  const { results: linkRowsStored } = await env.DB.prepare(
    'SELECT ts, link_price, technical_score, funding_adj FROM link_data ORDER BY ts ASC'
  ).all();
  const linkRows = asof ? restampBackfillRows(linkRowsStored, 'link_data') : linkRowsStored;
  if (linkRows.length < LINK_MIN_COMPLETE_ROWS) {
    return { ok: true, status: 'insufficient_data', n_available: linkRows.length, min_required: LINK_MIN_COMPLETE_ROWS };
  }
  __checkpoint('LINK_DATA_READ_DONE');

  // Borrow BTC's regime_mag and the shared sentiment composite via
  // nearest-time join — these aren't coin-specific, no reason to duplicate
  // the underlying computation for a second coin. IMPORTANT: this context
  // only exists for the last ~7 days (V1 only started logging regime_mag
  // on 2026-07-25), while LINK's own backfilled price history goes back 90
  // days — so most rows won't have a real match. Rather than drop them
  // (which left only ~13 usable rows, well under the 30 minimum), missing
  // context gets mean-imputed from whatever real matches DO exist. After
  // z-scoring, an imputed mean value contributes exactly zero pull on that
  // feature's dimension — neutral, not a biased guess — while still
  // letting the full technical_score history do its job for the analog
  // match. Flagged per-row so this is auditable, not silently smoothed over.
  const { results: btcHistory } = await env.DB.prepare(
    'SELECT ts, score, regime_mag FROM history WHERE regime_mag IS NOT NULL ORDER BY ts ASC'
  ).all();
  __checkpoint('LINK_HISTORY_READ_DONE');
  const rawRows = [];
  let realRegimeVals = [], realSentimentVals = [];
  for (const r of linkRows) {
    if (r.technical_score == null) continue;
    const nearestBtc = asof ? asOfRow(btcHistory, r.ts, CONTEXT_ASOF_MAX_AGE_MS) : nearestRow(btcHistory, r.ts);
    rawRows.push({
      ts: r.ts, link_price: r.link_price, technical_score: r.technical_score,
      btc_regime_mag: nearestBtc?.regime_mag ?? null, sentiment_score: nearestBtc?.score ?? null,
    });
    if (nearestBtc) { realRegimeVals.push(nearestBtc.regime_mag); realSentimentVals.push(nearestBtc.score); }
  }
  if (asof) {   // imputation means from the rows before the predicted (last) row only
    const trainRaw = rawRows.slice(0, -1);
    realRegimeVals = trainRaw.map(r => r.btc_regime_mag).filter(v => v != null);
    realSentimentVals = trainRaw.map(r => r.sentiment_score).filter(v => v != null);
  }
  const meanRegime = realRegimeVals.length ? realRegimeVals.reduce((a, b) => a + b, 0) / realRegimeVals.length : 0;
  const meanSentiment = realSentimentVals.length ? realSentimentVals.reduce((a, b) => a + b, 0) / realSentimentVals.length : 50;
  const complete = rawRows.map(r => ({
    ts: r.ts, link_price: r.link_price, technical_score: r.technical_score,
    btc_regime_mag: r.btc_regime_mag ?? meanRegime,
    sentiment_score: r.sentiment_score ?? meanSentiment,
    context_imputed: r.btc_regime_mag == null || r.sentiment_score == null,
  }));
  if (complete.length < LINK_MIN_COMPLETE_ROWS) {
    return { ok: true, status: 'insufficient_data', n_available: complete.length, min_required: LINK_MIN_COMPLETE_ROWS };
  }
  __checkpoint('LINK_FEATURE_BUILD_DONE');

  const stats = {};
  for (const k of LINK_FEATURE_KEYS) stats[k] = meanStd((asof ? complete.slice(0, -1) : complete).map(r => r[k]));

  const today = complete[complete.length - 1];
  // Same fix as BTC's model: exclude candidates too recent to possibly have
  // resolved yet, so a dense recent cluster can't crowd out genuinely
  // resolvable older candidates.
  const candidates = complete.slice(0, -1).filter(r => r.ts <= today.ts - (lagMs + tolMs));

  const distances = candidates.map(r => {
    let d = 0;
    for (const k of LINK_FEATURE_KEYS) {
      const z1 = (today[k] - stats[k].mean) / stats[k].std;
      const z2 = (r[k] - stats[k].mean) / stats[k].std;
      d += (z1 - z2) ** 2;
    }
    return { row: r, dist: Math.sqrt(d) };
  }).sort((a, b) => a.dist - b.dist);

  const K = Math.min(15, Math.max(5, Math.floor(candidates.length / 3)));
  const neighbors = distances.slice(0, K);

  const resolved = neighbors
    .map(n => {
      const fwd = nearestRow(linkRows, n.row.ts + lagMs, tolMs);
      if (!fwd) return null;
      return { analog_ts: n.row.ts, dist: n.dist, return_pct: (fwd.link_price - n.row.link_price) / n.row.link_price * 100 };
    })
    .filter(Boolean);

  if (resolved.length < LINK_MIN_RESOLVED_ANALOGS) {
    return { ok: true, status: 'insufficient_resolved_analogs', n_neighbors: neighbors.length, n_resolved: resolved.length, min_required: LINK_MIN_RESOLVED_ANALOGS };
  }
  __checkpoint('LINK_KNN_DONE');

  const returns = resolved.map(r => r.return_pct).sort((a, b) => a - b);
  const nUp = returns.filter(r => r > 0).length;
  const pUp = nUp / returns.length;
  const pct = (p) => returns[Math.min(returns.length - 1, Math.floor(returns.length * p))];
  const median = pct(0.5), p25 = pct(0.25), p75 = pct(0.75);

  // ---- Experimental: adaptive K + distance-weighted aggregation ----
  // Same technique proven on BTC's model, ported here to check whether it's
  // a real methodological improvement or something that happened to fit
  // BTC's specific sample. Runs alongside the fixed-K/unweighted numbers
  // above, not instead of them.
  const historicalVol = candidates.map((_, i) => trailingVolatility(candidates, i, 14, 'link_price'));
  const todayVol = trailingVolatility(complete, complete.length - 1, 14, 'link_price');
  const volPercentile = todayVol != null ? percentileRank(todayVol, historicalVol) : null;
  let kAdaptive = K;
  if (volPercentile != null) {
    if (volPercentile >= 0.66) kAdaptive = Math.max(5, Math.floor(K * 0.6));
    else if (volPercentile <= 0.33) kAdaptive = Math.min(candidates.length, Math.floor(K * 1.4));
  }
  const neighborsAdaptive = distances.slice(0, kAdaptive);
  const resolvedAdaptive = neighborsAdaptive
    .map(n => {
      const fwd = nearestRow(linkRows, n.row.ts + lagMs, tolMs);
      if (!fwd) return null;
      return { dist: n.dist, return_pct: (fwd.link_price - n.row.link_price) / n.row.link_price * 100 };
    })
    .filter(Boolean);

  let pUpExperimental = null, medianReturnExperimental = null;
  if (resolvedAdaptive.length >= LINK_MIN_RESOLVED_ANALOGS) {
    const EPS = 0.05;
    const weighted = resolvedAdaptive.map(r => ({ value: r.return_pct, weight: 1 / (r.dist + EPS) }));
    const totalWeight = weighted.reduce((s, w) => s + w.weight, 0);
    const upWeight = weighted.filter(w => w.value > 0).reduce((s, w) => s + w.weight, 0);
    pUpExperimental = upWeight / totalWeight;
    medianReturnExperimental = weightedQuantile(weighted, 0.5);
  }

  // Regime-anomaly tripwire — same idea as BTC's: is even the closest
  // analog unusually far away compared to every closest-match distance
  // seen historically for LINK specifically.
  const closestDist = distances[0].dist;
  const historicalClosestDists = historicalClosestDistances(candidates, LINK_FEATURE_KEYS, stats);
  const closestDistPercentile = percentileRank(closestDist, historicalClosestDists);
  const isRegimeAnomaly = closestDistPercentile != null && closestDistPercentile >= 0.9;
  __checkpoint('LINK_ANOMALY_CHECK_DONE');

  const trend = trendStrength(complete, 'link_price');
  const curveRows = await getLatestCalibrationCurve(env, 'LINK', horizonHours);
  const calibratedPUp = applyCalibratedProbability(pUp, curveRows);
  __checkpoint('LINK_CALIBRATION_DONE');

  const nowTs = Date.now();
  const features = Object.fromEntries(LINK_FEATURE_KEYS.map(k => [k, today[k]]));

  let insert = null;
  if (persist) {
    if (claimToken === null) {
      insert = await env.DB.prepare(
        `INSERT INTO link_predictions
         (ts, target_ts, link_price_at_prediction, p_up, n_analogs, median_analog_return, return_p25, return_p75, features_json, horizon_hours,
          k_used, volatility_percentile, closest_analog_dist, is_regime_anomaly, p_up_experimental, median_return_experimental,
          trend_strength, calibrated_p_up, model_version, git_commit_sha)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      ).bind(
        nowTs, nowTs + lagMs, today.link_price, pUp, resolved.length, median, p25, p75, JSON.stringify(features), horizonHours,
        kAdaptive, volPercentile, closestDist, isRegimeAnomaly ? 1 : 0, pUpExperimental, medianReturnExperimental,
        trend, calibratedPUp, MODEL_VERSIONS.link_core, currentGitSha(env)
      ).run();
    } else {
      insert = await env.DB.prepare(
        `INSERT INTO link_predictions
         (ts, target_ts, link_price_at_prediction, p_up, n_analogs, median_analog_return, return_p25, return_p75, features_json, horizon_hours,
          k_used, volatility_percentile, closest_analog_dist, is_regime_anomaly, p_up_experimental, median_return_experimental,
          trend_strength, calibrated_p_up, model_version, git_commit_sha)
         SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?
         FROM stale_refresh_claim WHERE coin = 'LINK' AND claim_token = ?`
      ).bind(
        nowTs, nowTs + lagMs, today.link_price, pUp, resolved.length, median, p25, p75, JSON.stringify(features), horizonHours,
        kAdaptive, volPercentile, closestDist, isRegimeAnomaly ? 1 : 0, pUpExperimental, medianReturnExperimental,
        trend, calibratedPUp, MODEL_VERSIONS.link_core, currentGitSha(env), claimToken
      ).run();
    }
  }

  __checkpoint('LINK_CORE_INSERT_DONE');
  const nImputedInNeighbors = neighbors.filter(n => n.row.context_imputed).length;

  return {
    ok: true, status: 'ok', prediction_id: insert ? insert.meta.last_row_id : null, persisted: persist, ts: nowTs, horizon_hours: horizonHours,
    p_up: Number(pUp.toFixed(3)), calibrated_p_up: Number(calibratedPUp.toFixed(3)), ...servedCoreP(Number(pUp.toFixed(3)), Number(calibratedPUp.toFixed(3))), trend_strength: Number(trend.toFixed(3)),
    n_analogs: resolved.length,
    median_analog_return_pct: Number(median.toFixed(2)),
    return_range_pct: [Number(p25.toFixed(2)), Number(p75.toFixed(2))],
    link_price_now: today.link_price, features,
    top_analogs: resolved.slice(0, 5).map(r => ({ date: new Date(r.analog_ts).toISOString().slice(0, 10), return_pct: Number(r.return_pct.toFixed(2)) })),
    regime_anomaly: isRegimeAnomaly,
    experimental: {
      k_used: kAdaptive,
      volatility_percentile: volPercentile != null ? Number(volPercentile.toFixed(2)) : null,
      p_up: pUpExperimental != null ? Number(pUpExperimental.toFixed(3)) : null,
      median_return_pct: medianReturnExperimental != null ? Number(medianReturnExperimental.toFixed(2)) : null,
      note: 'Adaptive-K + distance-weighted variant, logged in parallel — proven on BTC first, now being independently tested on LINK\'s own data.',
    },
    note: `Based on the ${resolved.length} most similar days in ${candidates.length} days of LINK history (${nImputedInNeighbors} of the ${neighbors.length} matched days used an averaged macro/sentiment reading, real BTC data only goes back 7 days). Technical score is a simplified RSI-style read, not V1's full indicator system — and this whole model is much younger than BTC's. Read with extra caution relative to the BTC prediction.`,
  };
}

async function backfillLinkPredictions(env) {
  const { results: linkRows } = await env.DB.prepare(
    'SELECT ts, link_price FROM link_data ORDER BY ts ASC'
  ).all();
  const { results: unresolved } = await env.DB.prepare(
    'SELECT id, target_ts, link_price_at_prediction FROM link_predictions WHERE realized_up IS NULL AND target_ts <= ?'
  ).bind(Date.now()).all();

  let resolvedCount = 0;
  for (const p of unresolved) {
    const match = nearestRow(linkRows, p.target_ts);
    if (!match) continue;
    const ret = (match.link_price - p.link_price_at_prediction) / p.link_price_at_prediction * 100;
    await env.DB.prepare(
      'UPDATE link_predictions SET realized_link_price=?, realized_return=?, realized_up=?, resolved_ts=? WHERE id=?'
    ).bind(match.link_price, ret, ret > 0 ? 1 : 0, Date.now(), p.id).run();
    resolvedCount++;
  }
  return resolvedCount;
}

async function linkPredictAndLog(env, horizonHours = 24, { allowWrite = false } = {}) {
  const resolvedCount = await backfillLinkPredictions(env); // resolution is unconditional, same reasoning as predictAndLog
  const challengerResolvedCount = await backfillChallengerPredictions(env); // moved ahead of the claim, same reasoning as predictAndLog
  const { persist, claimToken } = await resolveWriteAuthorization(env, 'link_data', 'LINK', allowWrite);
  if (persist) await logLinkData(env, claimToken);
  const result = await runLinkPrediction(env, horizonHours, { persist, claimToken });
  if (knnV2ShadowEnabled(env)) result.knn_v2_shadow = await runKnnV2Shadow(env, 'LINK', horizonHours, result);
  result.backfilled_this_call = resolvedCount;
  if (!challengerEnabled(env)) {
    result.challenger = { ok: true, status: 'paused', reason: 'CHALLENGER_ENABLED = "0"' };
    result.challenger_backfilled_this_call = challengerResolvedCount;
  } else try {
    const challengerResult = await runChallengerPrediction(env, {
      coin: 'LINK', horizonHours, priceTable: 'link_data', priceCol: 'link_price', priceNow: result.link_price_now, coreResult: result,
    }, { persist, claimToken });
    result.challenger = challengerResult;
    result.challenger_backfilled_this_call = challengerResolvedCount;
  } catch (e) {
    result.challenger = { ok: false, error: String(e) };
  }
  return result;
}

async function getLinkCalibration(env, horizonHours = 24) {
  const { results } = await env.DB.prepare(
    'SELECT p_up, realized_up, p_up_experimental FROM link_predictions WHERE realized_up IS NOT NULL AND horizon_hours = ?'
  ).bind(horizonHours).all();
  const n = results.length;
  if (n === 0) return { ok: true, n_resolved: 0, note: `No resolved LINK ${horizonHours}h predictions yet — this model is newer than BTC's.` };
  const accuracy = results.filter(r => (r.p_up >= 0.5) === (r.realized_up === 1)).length / n;
  const brier = results.reduce((s, r) => s + (r.p_up - r.realized_up) ** 2, 0) / n;
  const upRate = results.filter(r => r.realized_up === 1).length / n;
  const brierAlwaysBaseRate = results.reduce((s, r) => s + (upRate - r.realized_up) ** 2, 0) / n;
  const bestNaiveBrier = Math.min(0.25, brierAlwaysBaseRate);
  const beatsNaiveBaseline = brier < bestNaiveBrier;

  // Same tracker BTC has: only meaningful once enough resolved predictions
  // actually carry an experimental value (predictions logged before this
  // was ported to LINK won't have one).
  const withExperimental = results.filter(r => r.p_up_experimental != null);
  let experimentalComparison = { available: false, note: 'Not enough resolved predictions with the experimental variant logged yet.' };
  if (withExperimental.length >= 20) {
    const nExp = withExperimental.length;
    const accuracyExp = withExperimental.filter(r => (r.p_up_experimental >= 0.5) === (r.realized_up === 1)).length / nExp;
    const brierExp = withExperimental.reduce((s, r) => s + (r.p_up_experimental - r.realized_up) ** 2, 0) / nExp;
    const brierOrigSameSet = withExperimental.reduce((s, r) => s + (r.p_up - r.realized_up) ** 2, 0) / nExp;
    experimentalComparison = {
      available: true,
      n_resolved: nExp,
      accuracy_experimental: Number(accuracyExp.toFixed(3)),
      brier_experimental: Number(brierExp.toFixed(3)),
      brier_original_same_set: Number(brierOrigSameSet.toFixed(3)),
      experimental_wins: brierExp < brierOrigSameSet,
      note: brierExp < brierOrigSameSet
        ? 'The adaptive-K/weighted variant is currently outperforming the original on LINK too — check whether this matches what BTC showed.'
        : 'The original approach is still doing as well or better on LINK — worth noting if this differs from BTC\'s result.',
    };
  }

  return {
    ok: true, n_resolved: n, accuracy: Number(accuracy.toFixed(3)), brier_score: Number(brier.toFixed(3)),
    historical_up_rate: Number(upRate.toFixed(3)), brier_baseline_5050: 0.25,
    brier_baseline_up_rate: Number(brierAlwaysBaseRate.toFixed(3)), beats_naive_baseline: beatsNaiveBaseline,
    experimental_vs_original: experimentalComparison,
    note: n < 20
      ? `Only ${n} resolved LINK predictions — noise at this size, not a verdict yet.`
      : beatsNaiveBaseline
        ? `Beats the best naive baseline (${bestNaiveBrier.toFixed(3)}).`
        : `Does NOT beat the best naive baseline (${bestNaiveBrier.toFixed(3)}) yet.`,
  };
}

// LINK now logs the same adaptive-K/weighted experiment BTC does (ported
// after BTC's own result looked promising, to check whether it's a real
// technique or a BTC-specific fluke) — same expanding-cumulative-Brier
// idea as BTC's version, now with a real second series to compare.
async function getLinkCalibrationHistory(env, horizonHours = 24) {
  const { results } = await env.DB.prepare(
    'SELECT resolved_ts, p_up, p_up_experimental, calibrated_p_up, realized_up FROM link_predictions WHERE realized_up IS NOT NULL AND horizon_hours = ? ORDER BY resolved_ts ASC'
  ).bind(horizonHours).all();
  let sumOrig = 0, nOrig = 0, sumExp = 0, nExp = 0, sumCal = 0, nCal = 0;
  let correctOrig = 0, correctExp = 0, correctCal = 0;
  const points = results.map(r => {
    sumOrig += (r.p_up - r.realized_up) ** 2;
    nOrig++;
    if ((r.p_up > 0.5) === (r.realized_up === 1)) correctOrig++;
    if (r.p_up_experimental != null) {
      sumExp += (r.p_up_experimental - r.realized_up) ** 2;
      nExp++;
      if ((r.p_up_experimental > 0.5) === (r.realized_up === 1)) correctExp++;
    }
    if (r.calibrated_p_up != null) {
      sumCal += (r.calibrated_p_up - r.realized_up) ** 2;
      nCal++;
      if ((r.calibrated_p_up > 0.5) === (r.realized_up === 1)) correctCal++;
    }
    return {
      ts: r.resolved_ts,
      brier_original: Number((sumOrig / nOrig).toFixed(4)),
      n_original: nOrig,
      accuracy_original: Number((correctOrig / nOrig).toFixed(3)),
      brier_experimental: nExp > 0 ? Number((sumExp / nExp).toFixed(4)) : null,
      n_experimental: nExp,
      accuracy_experimental: nExp > 0 ? Number((correctExp / nExp).toFixed(3)) : null,
      brier_calibrated: nCal > 0 ? Number((sumCal / nCal).toFixed(4)) : null,
      n_calibrated: nCal,
      accuracy_calibrated: nCal > 0 ? Number((correctCal / nCal).toFixed(3)) : null,
    };
  });
  return { ok: true, points, naive_baseline_5050: 0.25 };
}

async function getLinkChartData(env, horizonHours = 24) {
  const { results: prices } = await env.DB.prepare(
    'SELECT ts, link_price FROM link_data ORDER BY ts ASC'
  ).all();
  const { results: predictions } = await env.DB.prepare(
    'SELECT id, ts, target_ts, link_price_at_prediction, p_up, median_analog_return, realized_up, realized_return FROM link_predictions WHERE horizon_hours = ? ORDER BY ts ASC'
  ).bind(horizonHours).all();
  return { ok: true, prices, predictions };
}

// LINK-specific daily Gemini read — deliberately narrower than the BTC
// comprehensive analysis: LINK's own narrative (oracle infra, CCIP/SWIFT,
// enterprise adoption) plus its technical picture, not a repeat of the same
// macro/geopolitics sections already covered for BTC.
// trigger: 'cron' | 'manual' -- see runGeminiDailyAnalysis's comment for
// the full rationale, identical pattern applied to LINK's own lane.
async function runLinkGeminiAnalysis(env, trigger = 'cron') {
  const consumer = trigger === 'manual' ? 'link_narrative_manual' : 'link_narrative_cron';
  const requestTs = Date.now();
  const correlationId = `GA-${requestTs}-LINK-${trigger}`;
  const model = 'gemini-3.6-flash';

  const reservation = await reserveGeminiQuotaSlot(env, consumer, GEMINI_SHARED_QUOTA_CONFIG[consumer], requestTs);
  if (!reservation.admitted) {
    await recordGeminiProviderCall(env, {
      correlationId, consumer, asset: 'LINK', requestTs, model,
      quotaDecision: reservation.reason === 'daily_limit_reached' ? 'deferred_daily' : 'deferred_hourly',
      httpStatus: null, responseStatus: 'quota_deferred', errorCategory: null,
    }).catch(auditErr => console.error('Failed to write gemini_provider_calls row:', auditErr));
    return { ok: false, status: 'quota_deferred', reason: reservation.reason, correlationId };
  }

  const latest = await env.DB.prepare(
    'SELECT ts, link_price, technical_score FROM link_data ORDER BY ts DESC LIMIT 1'
  ).first();
  const linkPrice = latest?.link_price ?? null;

  const prompt = `You are a crypto analyst writing a short daily briefing specifically on Chainlink (LINK) — not a general crypto market update, focus on what's specific to LINK.

GROUND TRUTH: Current LINK price: ${linkPrice != null ? '$' + linkPrice.toFixed(2) : 'unknown'}. Current simplified technical score (0-100, RSI-style, not a full indicator suite): ${latest?.technical_score ?? 'N/A'}.

RULES: never state a guaranteed outcome as fact. Plain text, no markdown symbols. If your knowledge of very recent LINK-specific news may be incomplete, say so.

Cover, each as its own labeled section on its own line, 2-3 sentences each:
ORACLE ADOPTION: enterprise/institutional integrations, CCIP, bank/SWIFT-related activity, any recent partnership news.
TECHNICAL PICTURE: chart structure, momentum, key levels for LINK specifically.
RISK FACTORS: anything LINK-specific that could weigh on it (competition from other oracle networks, token unlock schedules if known, etc).
SYNTHESIS: 1-2 sentences tying it together.

After all sections, on its own final line, output exactly this (valid JSON, nothing after it):
LINK_JSON: {"bias_short":"bullish|neutral|bearish","bias_medium":"bullish|neutral|bearish","support_pct_below":<number>,"resistance_pct_above":<number>}`;

  const geminiResult = await callGeminiGenerateContent(env, { model, prompt });

  if (!geminiResult.ok) {
    await recordGeminiProviderCall(env, {
      correlationId, consumer, asset: 'LINK', requestTs, model, quotaDecision: 'admitted',
      httpStatus: geminiResult.status, responseStatus: geminiResult.errorCategory, errorCategory: geminiResult.errorCategory,
    }).catch(auditErr => console.error('Failed to write gemini_provider_calls row:', auditErr));
    return { ok: false, status: geminiResult.errorCategory, reason: geminiResult.errorMessage, correlationId };
  }

  let narrative = geminiResult.text.trim();
  let parsed = {};
  const jsonMatch = narrative.match(/LINK_JSON:\s*(\{[\s\S]*\})\s*$/);
  if (jsonMatch) {
    try { parsed = JSON.parse(jsonMatch[1]); } catch (e) {}
    narrative = narrative.slice(0, jsonMatch.index).trim();
  }
  for (const label of ['ORACLE ADOPTION', 'TECHNICAL PICTURE', 'RISK FACTORS', 'SYNTHESIS']) {
    narrative = narrative.replace(new RegExp(`\\s*(${label}:)`, 'gi'), `\n\n$1`);
  }
  narrative = narrative.replace(/^\n+/, '').trim();

  const record = {
    ts: Date.now(), link_price_at_analysis: linkPrice,
    bias_short: normalizeBias(parsed.bias_short), bias_medium: normalizeBias(parsed.bias_medium),
    support_pct_below: Number.isFinite(parsed.support_pct_below) ? parsed.support_pct_below : null,
    resistance_pct_above: Number.isFinite(parsed.resistance_pct_above) ? parsed.resistance_pct_above : null,
    narrative, raw_json: JSON.stringify(parsed),
  };
  await env.DB.prepare(
    `INSERT INTO link_gemini_analysis (ts, link_price_at_analysis, bias_short, bias_medium, support_pct_below, resistance_pct_above, narrative, raw_json) VALUES (?,?,?,?,?,?,?,?)`
  ).bind(record.ts, record.link_price_at_analysis, record.bias_short, record.bias_medium, record.support_pct_below, record.resistance_pct_above, record.narrative, record.raw_json).run();

  await recordGeminiProviderCall(env, {
    correlationId, consumer, asset: 'LINK', requestTs, model, quotaDecision: 'admitted',
    httpStatus: geminiResult.status, responseStatus: 'ok', errorCategory: null,
  }).catch(auditErr => console.error('Failed to write gemini_provider_calls row:', auditErr));

  return { ok: true, status: 'ok', ...record, correlationId };
}

async function getLinkGeminiHistory(env, limit) {
  const { results } = await env.DB.prepare(
    'SELECT id, ts, link_price_at_analysis, bias_short, bias_medium, support_pct_below, resistance_pct_above, narrative FROM link_gemini_analysis ORDER BY ts DESC LIMIT ?'
  ).bind(limit).all();
  return { ok: true, analyses: results };
}

// =====================================================================
// ---- Concurrency batching + observability, added to fix the LINK/ETH
// selection starvation (2026-09-02) ----
//
// Investigation established: selectBestVariant's own logic is correct
// (reproduced successfully end-to-end against real LINK production
// data, produced a valid decision, threw nothing); no shared JS-level
// mutable state, locks, or mutexes exist anywhere in this file; the
// backfill-backlog-size theory is disproven by real data (BTC=0,
// LINK=1-2, ETH=1 unresolved-but-due rows -- trivial and symmetric).
// The leading (evidence-supported, not log-confirmed -- no Cloudflare
// invocation telemetry is available to this investigation) explanation
// is a shared, per-invocation Cloudflare resource -- most likely D1
// subrequest count -- still being contended by all 6 coin/horizon
// chains running fully concurrently in one scheduled() invocation, even
// after PR #28's query-count reduction, with BTC (declared first in the
// old single array) more often completing within budget than LINK/ETH
// (declared later).
//
// Fix: run the 6 chains in 3 batches of 2 (each coin's own two
// horizons), awaited SEQUENTIALLY -- each batch fully settles (via
// Promise.allSettled) before the next batch starts, so at most 2 chains
// ever compete for shared per-invocation budget at once instead of 6.
// This changes ONLY scheduling/concurrency. Every call, argument, and
// decision path is identical to before: same predictAndLog /
// linkPredictAndLog / ethPredictAndLog / selectBestVariant calls, same
// {allowWrite:true}, same order within each coin (24h then 12h). No
// prediction math, no selectBestVariant logic, no eligibility or
// significance thresholds, no D1 schema, and Challenger is not
// disabled or bypassed -- runChallengerPrediction still runs exactly as
// it does today, inside predictAndLog/linkPredictAndLog/ethPredictAndLog,
// untouched.
//
// Observability is structured console.log/console.error, deliberately
// NOT D1 -- so the instrumentation itself can never add to the resource
// pressure it exists to help diagnose. Cloudflare Workers captures
// console output natively (via `wrangler tail` or the dashboard's Logs
// tab) with no extra subrequest cost. Three lines per chain (start,
// prediction+Challenger result, selection result) -- roughly 18 lines
// per 3h tick, ~144/day system-wide, not a high-volume logging system.
// =====================================================================

// =====================================================================
// ---- Served predictions: snapshots and selection pairing (2026-11) ----
//
// Why: every dashboard GET /predict (and the LINK/ETH equivalents) used to
// re-run the whole prediction path and insert a selection_decisions row,
// even when it persisted no new prediction. Measured effect: 277 of 2,093
// prediction cycles carried more than one selection row (one carried 45),
// and each request cost ~20 full-table reads against the shared D1.
// See research/evaluations/2026-11-09-selection-integrity-a7.md.
//
// What changes, and what does not:
// - The scheduled tick is unchanged: same predict -> select sequence, same
//   rows. After it, the tick stores the exact response it produced.
// - A GET serves that stored response while it is fresh. It runs no
//   prediction, no backfill and no selection, and writes nothing.
// - With no fresh snapshot (cron stalled, table not migrated yet, or the
//   feature disabled) the previous live path runs, including the
//   stale-refresh claim, so self-healing is preserved.
// - A selection row is written from a GET only when that GET persisted a
//   new prediction (the pairing the H1 coverage fix requires). Otherwise
//   the stored decision is returned as-is.
// selectBestVariant itself is not modified.
// =====================================================================
const PREDICTION_SNAPSHOT_MAX_AGE_MS = 6 * 60 * 60 * 1000; // same bound isRecentDataStale uses to call the cron stalled
const PREDICTION_SNAPSHOT_RETRY_MS = 10 * 60 * 1000;
let predictionSnapshotsUnavailableUntil = 0; // set when the table is missing, so requests do not retry a failing statement

function predictionSnapshotsEnabled(env) {
  return !(env && env.PREDICT_SNAPSHOTS === '0') && Date.now() >= predictionSnapshotsUnavailableUntil;
}

function notePredictionSnapshotError(err, where) {
  if (/no such table/i.test(String(err && err.message || err))) {
    predictionSnapshotsUnavailableUntil = Date.now() + PREDICTION_SNAPSHOT_RETRY_MS;
  }
  logBounded('error', '', ({ evt: 'prediction_snapshot_error', where, error_message: String(err && err.message || err) }));
}

// Called by the scheduled tick only. Stores what the tick produced, for a
// prediction it actually persisted. Never throws.
async function savePredictionSnapshot(env, coin, horizon, predictResult, selectionResult) {
  if (!predictionSnapshotsEnabled(env)) return false;
  if (!predictResult || predictResult.status !== 'ok' || predictResult.persisted !== true) return false;
  try {
    const body = JSON.stringify({ ...predictResult, selection: selectionResult });
    await env.DB.prepare(
      `INSERT INTO prediction_snapshots (coin, horizon_hours, computed_ts, prediction_ts, body_json) VALUES (?,?,?,?,?)
       ON CONFLICT(coin, horizon_hours) DO UPDATE SET computed_ts = excluded.computed_ts, prediction_ts = excluded.prediction_ts, body_json = excluded.body_json`
    ).bind(coin, horizon, Date.now(), predictResult.ts != null ? predictResult.ts : null, body).run();
    return true;
  } catch (err) {
    notePredictionSnapshotError(err, 'save');
    return false;
  }
}

// Returns the response body to serve, or null when there is no fresh
// snapshot. One primary-key read. Never throws.
async function readFreshPredictionSnapshot(env, coin, horizon) {
  if (!predictionSnapshotsEnabled(env)) return null;
  try {
    const row = await env.DB.prepare(
      'SELECT computed_ts, body_json FROM prediction_snapshots WHERE coin = ? AND horizon_hours = ?'
    ).bind(coin, horizon).first();
    if (!row || !row.body_json) return null;
    const ageMs = Date.now() - row.computed_ts;
    if (!(ageMs >= 0 && ageMs <= PREDICTION_SNAPSHOT_MAX_AGE_MS)) return null;
    const body = JSON.parse(row.body_json);
    return JSON.stringify({ ...body, served_from: 'snapshot', snapshot_computed_ts: row.computed_ts });
  } catch (err) {
    notePredictionSnapshotError(err, 'read');
    return null;
  }
}

// The selection attached to a prediction served by a GET.
// A new row is written only alongside a prediction this request persisted.
async function selectionForServedPrediction(env, coin, horizon, predictResult) {
  if (predictResult && predictResult.persisted === true) {
    const selection = await selectBestVariant(env, coin, horizon);
    await recordSelectionProvenance(env, 'selection_decisions', coin, horizon, selection, 'request_refresh');
    return selection;
  }
  const stored = await getLatestSelection(env, coin, horizon);
  return { ...stored, served_from: 'stored_selection' };
}

// One coin/horizon's full predict -> Challenger -> select sequence.
// Behaviorally identical to the inline closure this replaces (same
// predictFn call with the same arguments, same selectBestVariant call
// immediately after) -- the only additions are the structured log lines
// and catching selectBestVariant's own error here instead of via a
// trailing .catch() at the call site (same effect, colocated with the
// rest of this chain's logging). Never rejects -- a failure in either
// phase is caught, logged, and swallowed here, same "isolate this
// chain's failure" contract the old code had via its own .catch() calls.
async function runCoinHorizonChain(env, predictFn, coin, horizon) {
  const chainStart = Date.now();
  logBounded('log', '', ({ evt: 'chain_start', coin, horizon, ts: chainStart }));

  let predictResult = null;
  try {
    predictResult = await predictFn(env, horizon, { allowWrite: true });
    const challenger = predictResult && predictResult.challenger;
    logBounded('log', '', ({
      evt: 'prediction_done', coin, horizon,
      prediction_status: predictResult ? predictResult.status : null,
      challenger_ok: challenger ? !!challenger.ok : null,
      challenger_status: challenger ? (challenger.status || challenger.error || null) : null,
      elapsed_ms: Date.now() - chainStart,
    }));
  } catch (e) {
    logBounded('error', '', ({
      evt: 'prediction_failed', coin, horizon,
      error_type: e && e.name, error_message: e && e.message,
      elapsed_ms: Date.now() - chainStart,
    }));
    return; // matches the old code's isolation contract: this chain's
    // failure must never propagate to its batch-mates or later batches.
  }

  const selectionStart = Date.now();
  let selectionForSnapshot = { ok: false, error: 'selection did not complete' };
  logBounded('log', '', ({ evt: 'selection_start', coin, horizon, ts: selectionStart }));
  try {
    const selectionResult = await selectBestVariant(env, coin, horizon);
    selectionForSnapshot = selectionResult;
    await recordSelectionProvenance(env, 'selection_decisions', coin, horizon, selectionResult, 'cron');
    logBounded('log', '', ({
      evt: 'selection_done', coin, horizon,
      selection_status: selectionResult ? selectionResult.status : null,
      chosen_variant: selectionResult ? selectionResult.chosen_variant : null,
      elapsed_ms: Date.now() - selectionStart, total_elapsed_ms: Date.now() - chainStart,
    }));
  } catch (e) {
    logBounded('error', '', ({
      evt: 'selection_failed', coin, horizon,
      error_type: e && e.name, error_message: e && e.message,
      elapsed_ms: Date.now() - selectionStart, total_elapsed_ms: Date.now() - chainStart,
    }));
    selectionForSnapshot = { ok: false, error: String(e) };
  }

  // GLM bounded adjustment: additive `glm` object on the stored snapshot (baseline_p_up, adjustment, final_p_up, reason,
  // explanation) plus one idempotent ledger row. Off unless GLM_TICK_HOOK_ENABLED = "1". The predictions row, selection
  // and calibration inputs keep the baseline; the served headline uses glm.final_p_up only in active mode.
  let snapshotResult = predictResult;
  try {
    const glm = await glmTickAdjust(env, { coin, horizon, predictResult, selection: selectionForSnapshot });
    if (glm) snapshotResult = { ...predictResult, glm };
  } catch (e) {
    logBounded('error', '', ({ evt: 'glm_tick_error', coin, horizon, error_message: e && e.message }));
  }

  // Store what this tick produced so GET requests can serve it without
  // recomputing. Isolated: a snapshot failure never affects the chain.
  try {
    await savePredictionSnapshot(env, coin, horizon, snapshotResult, selectionForSnapshot);
  } catch (e) {
    logBounded('error', '', ({ evt: 'prediction_snapshot_error', where: 'chain', error_message: e && e.message }));
  }
}

// Runs one batch (a coin's two horizons) concurrently with each other,
// fully settling before returning. Promise.allSettled kept for the same
// defense-in-depth reason the old single 6-way dispatch used it:
// runCoinHorizonChain never rejects by construction, but this stays
// correct even if a future edit removes one of its internal try/catch
// blocks and a chain genuinely rejects.
//
// Per-coin batch definitions -- same predictFn, same coin string, same
// two horizons per coin, unchanged since PR #30.
const BTC_BATCH = [{ predictFn: predictAndLog, coin: 'BTC', horizon: 24 }, { predictFn: predictAndLog, coin: 'BTC', horizon: 12 }];
const LINK_BATCH = [{ predictFn: linkPredictAndLog, coin: 'LINK', horizon: 24 }, { predictFn: linkPredictAndLog, coin: 'LINK', horizon: 12 }];
const ETH_BATCH = [{ predictFn: ethPredictAndLog, coin: 'ETH', horizon: 24 }, { predictFn: ethPredictAndLog, coin: 'ETH', horizon: 12 }];

// Dispatch history, 2026-09-05 (same day, two attempts):
//
// Attempt 1 tried isolating BTC/LINK/ETH into three separate scheduled()
// invocations via three staggered 3h Cron Triggers (BTC "0 */3 * * *",
// LINK "1 */3 * * *", ETH "2 */3 * * *"), directly addressing a
// confirmed Cloudflare exceededCpu termination (Workers Logs,
// 2026-09-05 12:00 UTC: cpuTimeMs=2010, wallTimeMs=6401) where the
// shared invocation's CPU budget was exhausted before later-dispatched
// coins could complete. That deploy FAILED: Cron Triggers are capped at
// 5 per ACCOUNT on Workers Free (not per Worker), and V1
// (sentiment-ff75) already uses 3 of those 5, leaving only 2 for this
// Worker -- not enough for 3 separate 3h triggers plus the daily one.
//
// Current design (this one) reverts to ONE shared 3h Cron Trigger
// running all three coins' batches sequentially in one invocation --
// the same shape PR #30 used, restored here as runCoinCronTick below --
// fitting within the account's real 2-trigger budget for this Worker
// (1 shared 3h + 1 daily). This does not fix the exceededCpu risk by
// itself; it trades that off against staying deployable at all on the
// current plan. What DOES reduce load without needing more triggers:
// Experiment 2 and Experiment 3 are now restricted to BTC only (see
// EXPERIMENT_2_COINS / MOMENTUM_EXPERIMENT_COINS) -- removing the two
// most expensive research-only eligibility+scoring passes for LINK and
// ETH cuts real per-invocation cost without touching production
// coverage (BTC+LINK+ETH prediction/Challenger/selection all still run,
// unchanged). Restoring full per-coin CPU isolation later needs either
// a Workers Paid upgrade (250 Cron Triggers/account) or reducing V1's
// own cron count -- both are decisions for later, not made here.
//
// runCoinBatch and runCoinHorizonChain are unaffected by any of this --
// same predict-then-select sequence, same Challenger call, same PR #34
// LINK_* checkpoints, same PR #31 batch_complete logging.
async function runCoinBatch(env, chains) {
  const batchStart = Date.now();
  const tasks = chains.map(({ predictFn, coin, horizon }) => runCoinHorizonChain(env, predictFn, coin, horizon));
  const settled = await Promise.allSettled(tasks);
  const batchEnd = Date.now();
  logBounded('log', '', ({
    evt: 'batch_complete',
    coin: chains.length ? chains[0].coin : null,
    batch_start: batchStart,
    batch_end: batchEnd,
    elapsed_ms: batchEnd - batchStart,
    chains: chains.map((c, i) => ({
      horizon: c.horizon,
      status: settled[i].status,
      error: settled[i].status === 'rejected' ? String(settled[i].reason) : null,
    })),
  }));
}

// Restores PR #30's shape (3 sequential batches, one shared invocation)
// under a new name -- see the dispatch-history comment above for why.
// Peak concurrency within any one batch stays bounded to 2 (a coin's
// own two horizons), same as PR #30; batches themselves still run
// sequentially, not concurrently with each other.
async function runCoinCronTick(env) {
  for (const batch of [BTC_BATCH, LINK_BATCH, ETH_BATCH]) {
    await runCoinBatch(env, batch);
  }
}

// =====================================================================
// Research Lab (read-only, PR-7) -- gives a transparent visual window
// into the PR3 event detector / PR6 live evidence pipeline while it
// accumulates real evidence on its own schedule. Every function below
// ONLY reads (env.DB.prepare(...).all()/.first() -- never .run()) from
// the existing research_events/research_event_evidence/btc_data/history
// tables; nothing here writes to D1, changes V1/V2 prediction or
// selection logic, or touches research/*.py (PR3/PR4/PR6 stay
// completely unmodified -- this is a display layer over their output).
// =====================================================================

// Verbatim copy of research/event_source_relevance.py's own
// SOURCE_TOPIC_AFFINITY dict (PR-3), for DISPLAY only -- the Python
// module itself is not imported, referenced, or modified. Keeping this
// a literal, disclosed copy (not re-derived) means it can never
// silently drift from what PR-3's own methodology actually says.
const SOURCE_TOPIC_AFFINITY_DISPLAY = {
  geopolitics: 'DIRECT_TOPIC_RELEVANCE',
  regulatory: 'DIRECT_TOPIC_RELEVANCE',
  cryptonews: 'DIRECT_TOPIC_RELEVANCE',
  macrogeo: 'DIRECT_TOPIC_RELEVANCE',
};

// Mirrors research/event_source_reaction.py's resolve_horizon_reaction()
// methodology exactly (same anchor/target logic, same quality
// fractions) so BTC-reaction figures shown here are computed the same
// disclosed way already reviewed for PR1/PR2 -- not a new invented
// calculation. horizon_ms values match that module's own
// CANDIDATE_HORIZONS_MS entries for 6h/12h/24h.
const REACTION_HORIZONS_MS = { '6h': 21600000, '12h': 43200000, '24h': 86400000 };
const REACTION_GOOD_QUALITY_FRACTION = 0.25;
const REACTION_APPROXIMATE_QUALITY_FRACTION = 0.75;

async function resolveBtcReactionAtHorizon(env, eventTs, horizonMs, anchorRow) {
  const targetTs = eventTs + horizonMs;
  const row = await env.DB.prepare(
    'SELECT ts, btc_price FROM btc_data WHERE ts > ? AND ts <= ? ORDER BY ts DESC LIMIT 1'
  ).bind(eventTs, targetTs).first();
  if (!row || !anchorRow || anchorRow.btc_price === 0) {
    return { status: 'NO_DATA', quality: null, matched_ts: null, return_pct: null };
  }
  const gapAfterMs = targetTs - row.ts;
  const quality = gapAfterMs <= horizonMs * REACTION_GOOD_QUALITY_FRACTION ? 'GOOD'
    : gapAfterMs <= horizonMs * REACTION_APPROXIMATE_QUALITY_FRACTION ? 'APPROXIMATE' : 'POOR';
  return {
    status: 'OK',
    quality,
    matched_ts: row.ts,
    gap_after_ms: gapAfterMs,
    return_pct: ((row.btc_price - anchorRow.btc_price) / anchorRow.btc_price) * 100.0,
  };
}

// ---- LIVE RESEARCH DASHBOARD ----
const BTC_SERIES_WINDOW_MS = 30 * 24 * 3600000; // 30 days -- confirmed against
// real production data (~670 rows over 30 days) to be small and cheap, same
// bounded-window convention every other query in this file already uses.
// Added specifically so the mobile dashboard's BTC chart (24h/7d/30d range
// toggle) can be rendered from a genuine series instead of only the single
// latest point -- the ONE backend addition this UI redesign required,
// since no existing endpoint exposed more than one BTC point. Still
// SELECT-only, still the same existing btc_data table.
async function getResearchLabDashboard(env) {
  const [btcLatest, v1Latest, eventsCount, evidenceCount, latestEvidenceTs, recentEvents, btcSeries, analysisRuns] = await Promise.all([
    env.DB.prepare('SELECT ts, btc_price FROM btc_data ORDER BY ts DESC LIMIT 1').first(),
    env.DB.prepare('SELECT ts, score FROM history ORDER BY ts DESC LIMIT 1').first(),
    env.DB.prepare('SELECT COUNT(*) AS n FROM research_events').first(),
    env.DB.prepare('SELECT COUNT(*) AS n FROM research_event_evidence').first(),
    env.DB.prepare('SELECT MAX(collection_ts) AS latest FROM research_event_evidence').first(),
    env.DB.prepare(
      `SELECT re.event_id, re.event_ts, re.category, re.direction,
              (SELECT COUNT(*) FROM research_event_evidence ree WHERE ree.event_id = re.event_id) AS evidence_count
       FROM research_events re ORDER BY re.event_ts DESC LIMIT 5`
    ).all(),
    env.DB.prepare(
      `SELECT ts, btc_price FROM btc_data WHERE ts >= (SELECT MAX(ts) FROM btc_data) - ${BTC_SERIES_WINDOW_MS} ORDER BY ts ASC`
    ).all(),
    // Same three experiment subjects the Pipeline tab's own live-metric
    // providers (computeExp005LiveFields/009/010) already read from --
    // queried directly here (not via those heavier functions, which also
    // parse metric_json for evidence-maturity verdicts this card doesn't
    // need) purely so the "Analyse" step below can report real
    // accumulated-run counts instead of a permanent placeholder.
    env.DB.prepare(
      `SELECT subject, COUNT(*) AS n, MAX(analysis_ts) AS latest_ts FROM research_analyses
       WHERE subject IN (?, ?, ?) GROUP BY subject`
    ).bind(EXP005_SUBJECT, EXP009_SUBJECT, EXP010_SUBJECT).all(),
  ]);
  const analysisBySubject = {};
  for (const row of (analysisRuns && analysisRuns.results) || []) {
    analysisBySubject[row.subject] = { n: row.n, latest_ts: row.latest_ts };
  }
  const analysisTotalRuns = Object.values(analysisBySubject).reduce((sum, r) => sum + r.n, 0);
  const analysisLatestTs = Object.values(analysisBySubject).reduce(
    (max, r) => (r.latest_ts && (max === null || r.latest_ts > max) ? r.latest_ts : max), null
  );
  return {
    ok: true,
    btc_latest: btcLatest || null,
    btc_price_series: (btcSeries && btcSeries.results) || [],
    v1_composite_latest: v1Latest ? { ts: v1Latest.ts, v1_composite: v1Latest.score } : null,
    research_events_count: eventsCount ? eventsCount.n : 0,
    research_event_evidence_count: evidenceCount ? evidenceCount.n : 0,
    latest_evidence_collection_ts: latestEvidenceTs ? latestEvidenceTs.latest : null,
    recent_events: (recentEvents && recentEvents.results) || [],
    analysis_runs_by_subject: analysisBySubject,
    analysis_runs_total: analysisTotalRuns,
    analysis_latest_ts: analysisLatestTs,
    // GitHub Actions run history is not queryable from inside this Worker
    // without a new credential (a GitHub PAT) -- out of scope for a
    // read-only, $0, no-new-infrastructure PR. Disclosed as UNKNOWN
    // rather than guessed at or silently omitted.
    latest_scheduled_run_status: 'UNKNOWN — not exposed by any existing read-only data source available to this Worker',
  };
}

// ---- EVENT EXPLORER ----
async function getResearchLabEvents(env, limit, offset) {
  const [total, rows] = await Promise.all([
    env.DB.prepare('SELECT COUNT(*) AS n FROM research_events').first(),
    env.DB.prepare(
      `SELECT re.event_id, re.event_ts, re.detection_ts, re.category, re.direction, re.intensity,
              re.trigger_metric, re.trigger_threshold, re.trigger_version,
              (SELECT COUNT(*) FROM research_event_evidence ree WHERE ree.event_id = re.event_id) AS evidence_count
       FROM research_events re ORDER BY re.event_ts DESC LIMIT ? OFFSET ?`
    ).bind(limit, offset).all(),
  ]);
  return { ok: true, total: total ? total.n : 0, limit, offset, events: (rows && rows.results) || [] };
}

// ---- EVENT DETAIL ----
async function getResearchLabEventDetail(env, eventId) {
  const event = await env.DB.prepare(
    `SELECT event_id, fingerprint, event_ts, detection_ts, category, direction, intensity,
            available_before_prediction, is_post_event_analysis,
            trigger_metric, trigger_threshold, trigger_version
     FROM research_events WHERE event_id = ?`
  ).bind(eventId).first();
  if (!event) {
    return { ok: false, error: 'event_not_found' };
  }
  const evidenceRows = await env.DB.prepare(
    `SELECT evidence_id, feed_url, article_url, publisher, publication_ts, collection_ts,
            headline, keyword_score, evidence_relation, content_hash
     FROM research_event_evidence WHERE event_id = ? ORDER BY publication_ts ASC`
  ).bind(eventId).all();

  const anchorRow = await env.DB.prepare(
    'SELECT ts, btc_price FROM btc_data WHERE ts <= ? ORDER BY ts DESC LIMIT 1'
  ).bind(event.event_ts).first();

  const btcReaction = {};
  for (const [label, horizonMs] of Object.entries(REACTION_HORIZONS_MS)) {
    btcReaction[label] = anchorRow
      ? await resolveBtcReactionAtHorizon(env, event.event_ts, horizonMs, anchorRow)
      : { status: 'NO_DATA', quality: null, matched_ts: null, return_pct: null };
  }

  return {
    ok: true,
    event,
    evidence: (evidenceRows && evidenceRows.results) || [],
    btc_reaction: btcReaction,
  };
}

// ---- SOURCE RESEARCH VIEW ----
// Deliberately does NOT rank, score, or recommend weight changes for any
// source. affinity_status is the disclosed, static PR-3 textual-match
// classification only (see SOURCE_TOPIC_AFFINITY_DISPLAY above).
// observed_event_source_relationship is deliberately NOT one of
// event_source_relevance.py's own four real verdict labels (RELEVANT /
// POSSIBLY_RELEVANT / NOT_ESTABLISHED / INSUFFICIENT_EVIDENCE) -- it is
// literally 'NOT_COMPUTED', a distinct sentinel, so this can never be
// misread as a genuinely-computed INSUFFICIENT_EVIDENCE verdict from
// that module. Per-event source-relevance verdicts are only ever
// produced as a one-off script report and are not persisted anywhere in
// D1 as a queryable table -- there is no "existing research data" this
// endpoint could truthfully show beyond the disclosed static
// classification, and it does not invent any. (Source-analysis
// statistical results -- Levels 1-5 -- are a SEPARATE report; see
// getResearchLabSourceEffectiveness() below, never conflated with this
// one.)
async function getResearchLabSources(env) {
  const rows = await env.DB.prepare(
    'SELECT sources_json FROM history WHERE sources_json IS NOT NULL ORDER BY ts DESC LIMIT 50'
  ).all();
  const keySet = new Set();
  for (const row of (rows && rows.results) || []) {
    try {
      const parsed = JSON.parse(row.sources_json);
      if (parsed && typeof parsed === 'object') {
        for (const key of Object.keys(parsed)) keySet.add(key);
      }
    } catch (_err) {
      // Malformed sources_json for one row -- skip it, never let one bad
      // row abort the whole listing.
    }
  }
  const sources = [...keySet].sort().map((key) => ({
    source_key: key,
    affinity_status: SOURCE_TOPIC_AFFINITY_DISPLAY[key] || 'NO_DIRECT_TOPIC_AFFINITY',
    observed_event_source_relationship: 'NOT_COMPUTED',
  }));
  return {
    ok: true,
    sources,
    note: 'affinity_status is a static PR-3 textual-match classification, not a ranking or score. ' +
      'observed_event_source_relationship is NOT_COMPUTED for every source -- per-event source relevance ' +
      '(event_source_relevance.py) is not currently persisted in D1 as a queryable table, so this is an ' +
      'explicit "not yet computed" placeholder, never a real RELEVANT/POSSIBLY_RELEVANT/NOT_ESTABLISHED/ ' +
      'INSUFFICIENT_EVIDENCE verdict from that module. For the separate EXP-005 statistical report (coverage, ' +
      'significance, redundancy per source), see /api/research-lab/source-effectiveness.',
  };
}

// ---- SOURCE EFFECTIVENESS (EXP-005 transparency, Stage 1) ----
// Reshapes research/source_analysis.py's own build_source_effectiveness_
// report() output -- already computed and persisted, UNCHANGED, by
// exp005-source-effectiveness.yml's weekly scheduled run -- into an
// explicit per-source breakdown covering all 21 EXPERIMENT5_KNOWN_V1_
// SOURCE_IDS by name. This function computes NOTHING statistical
// itself: every number below is read directly out of the already-
// persisted metric_json; it only relabels and regroups fields that
// already exist, so it can never silently diverge from what the Python
// pipeline actually found, and never conflated with
// getResearchLabSources()'s separate, unrelated placeholder above.
//
// Distinguishes 5 levels explicitly (see the source-analysis coverage
// audit this endpoint implements):
//   1. discovered  -- key present in report.sources_discovered (data-
//      derived by source_analysis.discover_sources(), never hard-coded)
//   2. observed    -- level1[key].present > 0 (coverage/missingness)
//   3. sufficient sample -- level1[key] plus each horizon's own level2
//      sample_size_status (MIN_SAMPLE_FOR_LEVEL2=30) / level3 status
//      (MIN_SAMPLE_FOR_LEVEL3=40) -- both verbatim source_analysis.py values
//   4. eligible    -- key present in report.sources_eligible_for_level2plus
//   5. hypothesis-gate status -- NOT computed by this pipeline at all.
//      research/hypothesis_gate.py's own BUILD_REQUEST/signal-family
//      gate pipeline is a separate module, wired into no scheduled job,
//      with zero persisted research_hypotheses rows in production as of
//      this change -- reported honestly as level5_hypothesis_gate.
//      computed=false, NEVER approximated from level2/level3 results.
//      A source reaching Level 2/3 statistical significance is
//      EXPLICITLY NOT the same claim as passing that stricter pipeline.
const SOURCE_EFFECTIVENESS_SUBJECT = 'EXP-005:source_effectiveness';
const SOURCE_EFFECTIVENESS_HORIZONS = [1, 3, 6, 12, 24]; // source_analysis.py's own default horizons
// Verbatim values copied from research/source_analysis.py's own module-
// level constants, for DISPLAY/labeling only -- never recomputed here.
// The Python module remains the single source of truth.
const SOURCE_EFFECTIVENESS_MIN_SAMPLE_LEVEL2 = 30; // source_analysis.MIN_SAMPLE_FOR_LEVEL2
const SOURCE_EFFECTIVENESS_MIN_SAMPLE_LEVEL3 = 40; // source_analysis.MIN_SAMPLE_FOR_LEVEL3
const SOURCE_EFFECTIVENESS_CONFIGURED_WINDOW_DAYS = 90; // source_analysis.MAX_WINDOW_MS

function _seLevel2Key(sourceKey, horizonHours) {
  // level2.tests keys come from exp005-source-effectiveness/run_experiment.py's
  // make_json_safe() rewriting a Python (source_key, horizon_hours) tuple
  // key to "source|N" (bare int, NO "h" suffix) -- verified directly
  // against a real persisted report, never assumed.
  return sourceKey + '|' + horizonHours;
}
function _seLevel3Key(sourceKey, horizonHours) {
  // level3/evidence_labels keys are built INSIDE build_source_effectiveness_
  // report() itself as f"{k[0]}|{k[1]}h" -- an "h" suffix, a DIFFERENT
  // convention from level2.tests above (both verified directly against a
  // real persisted report; never assumed to match each other).
  return sourceKey + '|' + horizonHours + 'h';
}

async function getResearchLabSourceEffectiveness(env) {
  let row;
  try {
    row = await env.DB.prepare(
      'SELECT analysis_id, analysis_ts, window_start_ts, window_end_ts, sample_size, metric_json ' +
      'FROM research_analyses WHERE subject = ? ORDER BY analysis_ts DESC LIMIT 1'
    ).bind(SOURCE_EFFECTIVENESS_SUBJECT).first();
  } catch (_err) {
    return { ok: true, activated: false, reason: 'research_analyses is not reachable.' };
  }
  if (!row) {
    return {
      ok: true, activated: false,
      reason: 'No EXP-005:source_effectiveness analysis has been persisted yet -- ' +
        'exp005-source-effectiveness.yml runs weekly and writes only research_analyses.',
    };
  }

  let report;
  try {
    report = JSON.parse(row.metric_json);
  } catch (_err) {
    return { ok: true, activated: false, reason: 'Latest EXP-005 analysis row has malformed metric_json.' };
  }

  const discovered = new Set(report.sources_discovered || []);
  const eligible = new Set(report.sources_eligible_for_level2plus || []);
  const level1 = report.level1 || {};
  const level2Tests = (report.level2 && report.level2.tests) || {};
  const level3 = report.level3 || {};
  const evidenceLabels = report.evidence_labels || {};
  const redundancyVsComposite = (report.redundancy && report.redundancy.vs_composite) || {};
  const multipleTestingCorrection = (report.level2 && report.level2.multiple_testing_correction) || null;

  // The configured_max_window_days figure below is the CEILING this
  // analysis ever requests (source_analysis.MAX_WINDOW_MS) -- NEVER the
  // amount of data actually retained/observed. `history` is capped at
  // 500 rows total, so the real observed range is frequently narrower;
  // computed here from level1's own first_ts_present/last_ts_present
  // (real per-source data), never assumed to equal the requested window.
  let earliestObserved = null;
  let latestObserved = null;
  for (const key of Object.keys(level1)) {
    const first = level1[key].first_ts_present;
    const last = level1[key].last_ts_present;
    if (first != null && (earliestObserved == null || first < earliestObserved)) earliestObserved = first;
    if (last != null && (latestObserved == null || last > latestObserved)) latestObserved = last;
  }

  const sources = [...EXPERIMENT5_KNOWN_V1_SOURCE_IDS].sort().map((sourceKey) => {
    const l1 = level1[sourceKey] || null;
    const isDiscovered = discovered.has(sourceKey);
    const isEligible = eligible.has(sourceKey);

    const horizons = SOURCE_EFFECTIVENESS_HORIZONS.map((h) => {
      const l2 = level2Tests[_seLevel2Key(sourceKey, h)] || null;
      const l3 = level3[_seLevel3Key(sourceKey, h)] || null;
      const evidenceLabel = evidenceLabels[_seLevel3Key(sourceKey, h)] || null;
      return {
        horizon_hours: h,
        level2: l2 ? {
          n: l2.n, status: l2.status, sample_size_status: l2.sample_size_status,
          effect_size_r: l2.effect_size_r, p_raw: l2.p_raw, p_corrected: l2.p_corrected,
          significant: l2.significant,
        } : null,
        level3: l3 ? {
          status: l3.status, n: l3.n,
          partial_correlation: l3.partial_correlation,
          oos_status: l3.oos ? l3.oos.status : null,
          rmse_reduction_pct: l3.oos ? l3.oos.rmse_reduction_pct : null,
        } : null,
        evidence_label: evidenceLabel,
      };
    });

    const anySignificantHorizon = horizons.some((h) => h.evidence_label === 'STATISTICALLY_SIGNIFICANT');
    const redundancy = redundancyVsComposite[sourceKey] || null;

    let notAdvancedReason;
    if (!isDiscovered) {
      notAdvancedReason = 'NOT_DISCOVERED_IN_WINDOW';
    } else if (!l1 || l1.level1_status !== 'OK') {
      notAdvancedReason = (l1 && l1.level1_status) || 'NO_LEVEL1_RESULT';
    } else if (!isEligible) {
      // Should not occur given the Python pipeline's own logic (eligible
      // is exactly the level1_status===OK set) -- reported honestly if
      // it ever does, rather than assumed impossible.
      notAdvancedReason = 'LEVEL1_OK_BUT_NOT_ELIGIBLE';
    } else if (!anySignificantHorizon) {
      notAdvancedReason = 'NO_SIGNIFICANT_HORIZON';
    } else {
      notAdvancedReason = null; // significant at >=1 horizon -- see level5_hypothesis_gate, never equated with it
    }

    return {
      source_key: sourceKey,
      level1_discovered: isDiscovered,
      level1_observed: !!(l1 && l1.present > 0),
      level1_status: l1 ? l1.level1_status : null,
      coverage: l1 ? {
        present: l1.present, missing: l1.missing, coverage_pct: l1.coverage_pct,
        distinct_values: l1.distinct_values, first_ts_present: l1.first_ts_present,
        last_ts_present: l1.last_ts_present,
      } : null,
      level4_eligible_for_level2plus: isEligible,
      horizons,
      any_significant_horizon: anySignificantHorizon,
      redundancy_vs_composite: redundancy,
      not_advanced_reason: notAdvancedReason,
      level5_hypothesis_gate: {
        computed: false,
        reason: "research/hypothesis_gate.py's BUILD_REQUEST/signal-family gate pipeline is not wired " +
          'into any scheduled job and has never been persisted against production data -- reaching ' +
          'statistical significance at Level 2/3 above is NOT the same claim as passing that pipeline’s ' +
          'additional repeatability/redundancy/stability gates.',
      },
    };
  });

  return {
    ok: true,
    activated: true,
    analysis: {
      analysis_id: row.analysis_id,
      analysis_ts: row.analysis_ts,
      age_hours: Math.round((Date.now() - row.analysis_ts) / 3600000 * 10) / 10,
      freshness_note: 'exp005-source-effectiveness.yml runs weekly -- this analysis can be up to ~7 days old.',
    },
    data_window: {
      configured_max_window_days: SOURCE_EFFECTIVENESS_CONFIGURED_WINDOW_DAYS,
      requested_window: { start_ts: row.window_start_ts, end_ts: row.window_end_ts },
      observed_data_range: (earliestObserved != null && latestObserved != null) ? {
        earliest_ts: earliestObserved, latest_ts: latestObserved,
        span_days: Math.round((latestObserved - earliestObserved) / 86400000 * 10) / 10,
      } : null,
      n_history_rows_in_analysis: row.sample_size,
      note: 'configured_max_window_days is the CEILING this analysis ever requests, not observed data. ' +
        '`history` is capped at 500 rows, so observed_data_range (derived from real per-source timestamps) ' +
        'is frequently narrower than the configured window -- never described as 90 days of data here.',
    },
    sample_sufficiency_thresholds: {
      min_sample_level2: SOURCE_EFFECTIVENESS_MIN_SAMPLE_LEVEL2,
      min_sample_level3: SOURCE_EFFECTIVENESS_MIN_SAMPLE_LEVEL3,
    },
    multiple_testing_correction: multipleTestingCorrection,
    horizon_independence_note: 'Adjacent horizons (e.g. 12h and 24h) for the SAME source share overlapping ' +
      'forward-return windows and are NOT independent observations of that source -- a result at one ' +
      'horizon is likely to reappear at an adjacent horizon for that reason alone, not as separate confirmation.',
    sources,
  };
}

// ---- PIPELINE HEALTH ----
// Freshness classification for EXP-009 (research/event_source_evidence_
// join.py + exp009-event-source-evidence/run_experiment.py, traced
// directly, never assumed): that script always persists
// window_end_ts === analysis_ts === the exact now_ms it fetched
// research_events/research_event_evidence up to, and
// build_event_source_evidence_dataset()'s own event eligibility is
// gated ENTIRELY by event_ts (event_source_relevance.collect_events()
// re-detects fresh events over [start_ts, window_end_ts]) -- evidence
// rows carry no independent eligibility timestamp of their own; they
// are only ever in scope via their parent event's event_ts. So a
// currently-persisted research_events row is PROVABLY not reflected in
// a given analysis iff its event_ts is strictly greater than that
// analysis's own window_end_ts. This is never used to assert the
// reverse: event_ts <= window_end_ts does not prove every source/
// evidence detail for that event was actually resolved, only that the
// event could have been in scope.
//
// This alone misses one real case: research/live_evidence_pipeline.py's
// own "RETRY" path (find_existing_events_without_evidence(), see that
// module's "Recovery / idempotency fix" docstring section) re-attempts
// evidence collection, on every scheduled run, for an event that
// currently has ZERO research_event_evidence rows -- a successful retry
// INSERTs new evidence rows for that event's EXISTING event_id without
// ever touching research_events.event_ts. So event_ts alone cannot
// detect "an already-in-window event just gained its first evidence
// after we last analyzed it." The second signal below closes that gap
// using data getResearchLabPipelineHealth() already fetches (MAX(
// collection_ts), unconditionally, in the very first Promise.all below)
// -- no new query. Evidence collection (new OR retry) is only ever
// attempted for an event <= MAX_EVENT_AGE_FOR_EVIDENCE_MS (5 days) +
// EVIDENCE_RETRY_LOOKBACK_BUFFER_MS (1 day) = 6 days old (research/
// live_evidence_pipeline.py's own constants), and EXP-009's own window
// is 90 days (WINDOW_MS = event_detector.MAX_WINDOW_MS, exp009-event-
// source-evidence/run_experiment.py) -- 6 days is always comfortably
// inside 90 days, so any event still young enough to receive evidence
// is always inside EXP-009's own analyzed window; MAX(collection_ts)
// unscoped by event age cannot therefore false-positive against an
// event EXP-009 would never have considered anyway. If either bound
// changes enough to close that 84-day margin, this reasoning needs
// re-verification.
function classifyExp009Freshness(nRuns, latestAnalysisTs, latestWindowEndTs, latestEventTs, latestEvidenceCollectionTs) {
  if (nRuns == null) return 'UNKNOWN'; // the query itself failed -- never silently "0 runs"
  if (nRuns === 0) return 'NOT_STARTED';

  // D1 surfaces INTEGER columns as plain JS numbers (verified directly
  // against production: typeof(analysis_ts) / typeof(window_end_ts) /
  // typeof(MAX(collection_ts)) are all SQLite "integer"). isNumericTs()
  // is the one deliberate gate for "usable as a timestamp": null/
  // undefined are handled explicitly per-signal below (meaning "nothing
  // to compare against"), and anything else non-numeric -- a string,
  // even a numeric-looking one like "12345", NaN, an object -- is
  // treated as malformed and never parsed or coerced into a number.
  function isNumericTs(v) { return typeof v === 'number' && isFinite(v); }

  // Both anchors (when the analysis last ran, and the window it covered)
  // are required for EITHER comparison below -- missing/malformed either
  // one means freshness genuinely cannot be established.
  if (!isNumericTs(latestAnalysisTs) || !isNumericTs(latestWindowEndTs)) return 'UNKNOWN';

  var eventIsNewer = latestEventTs != null && isNumericTs(latestEventTs) && latestEventTs > latestWindowEndTs;
  var evidenceIsNewer = latestEvidenceCollectionTs != null && isNumericTs(latestEvidenceCollectionTs) &&
    latestEvidenceCollectionTs > latestAnalysisTs;
  if (eventIsNewer || evidenceIsNewer) return 'STALE_NEW_EVIDENCE_AVAILABLE';

  // Neither comparison found anything newer -- but if a NON-NULL value
  // for either one couldn't actually be validated as a timestamp, "no
  // newer evidence" would be a guess, not a finding.
  var eventMalformed = latestEventTs != null && !isNumericTs(latestEventTs);
  var evidenceMalformed = latestEvidenceCollectionTs != null && !isNumericTs(latestEvidenceCollectionTs);
  if (eventMalformed || evidenceMalformed) return 'UNKNOWN';

  return 'NO_NEWER_EVIDENCE_DETECTED'; // null latestEventTs/latestEvidenceCollectionTs (nothing exists yet)
  // is vacuously "nothing newer", same as a validated non-newer timestamp.
}

async function getResearchLabPipelineHealth(env) {
  const [eventsCount, evidenceCount, latestEvidenceTs, eventsWithoutEvidence, evidenceByPublisher] = await Promise.all([
    env.DB.prepare('SELECT COUNT(*) AS n FROM research_events').first(),
    env.DB.prepare('SELECT COUNT(*) AS n FROM research_event_evidence').first(),
    env.DB.prepare('SELECT MAX(collection_ts) AS latest FROM research_event_evidence').first(),
    // Same read-only query SHAPE as PR-6's own
    // find_existing_events_without_evidence() (research/live_evidence_pipeline.py)
    // -- reused for display, not imported: that module is Python, this is
    // the Worker's own independent read-only display query, and PR-6's
    // file itself is not touched.
    env.DB.prepare(
      `SELECT re.event_id, re.fingerprint, re.event_ts, re.category
       FROM research_events re
       WHERE NOT EXISTS (SELECT 1 FROM research_event_evidence ree WHERE ree.event_id = re.event_id)
       ORDER BY re.event_ts DESC`
    ).all(),
    env.DB.prepare(
      'SELECT publisher, COUNT(*) AS n FROM research_event_evidence GROUP BY publisher ORDER BY n DESC'
    ).all(),
  ]);

  // Stage 6 ("Source analysis") status -- reads the SAME research_analyses
  // table EXP-005's own transparency work (getResearchLabSourceEffectiveness)
  // already reads, just for EXP-009:event_source_evidence's subject. Kept in
  // its own try/catch so a failure here (missing table, transient D1 error)
  // degrades ONLY this one field to an honest UNKNOWN -- it must never take
  // down the rest of this endpoint (Stages 1-5 above), and must never be
  // silently reported as "0 runs" / NOT STARTED, which would be a false
  // negative rather than an honest "could not check."
  let exp009Ok = true, exp009Runs = null, exp009Latest = null, latestEventTs = null;
  try {
    const [countRow, latestRow, latestEventRow] = await Promise.all([
      env.DB.prepare('SELECT COUNT(*) AS n FROM research_analyses WHERE subject = ?').bind(EXP009_SUBJECT).first(),
      env.DB.prepare(
        'SELECT analysis_ts, window_end_ts, sample_size, validation_status FROM research_analyses ' +
        'WHERE subject = ? ORDER BY analysis_ts DESC LIMIT 1'
      ).bind(EXP009_SUBJECT).first(),
      env.DB.prepare('SELECT MAX(event_ts) AS latest FROM research_events').first(),
    ]);
    exp009Runs = countRow ? countRow.n : 0;
    exp009Latest = latestRow || null;
    latestEventTs = latestEventRow ? latestEventRow.latest : null;
  } catch (_err) {
    exp009Ok = false;
  }
  const exp009WindowEndTs = (exp009Ok && exp009Latest) ? exp009Latest.window_end_ts : null;
  const exp009AnalysisTs = (exp009Ok && exp009Latest) ? exp009Latest.analysis_ts : null;
  // latestEvidenceTs is the SAME MAX(collection_ts) value already fetched,
  // unconditionally, above for Stages 1-5's own latest_evidence_collection_ts
  // field -- reused here as-is, never a second query.
  const exp009LatestEvidenceCollectionTs = exp009Ok ? (latestEvidenceTs ? latestEvidenceTs.latest : null) : null;
  const exp009Freshness = classifyExp009Freshness(
    exp009Ok ? exp009Runs : null, exp009AnalysisTs, exp009WindowEndTs,
    exp009Ok ? latestEventTs : null, exp009LatestEvidenceCollectionTs
  );

  return {
    ok: true,
    research_events_count: eventsCount ? eventsCount.n : 0,
    research_event_evidence_count: evidenceCount ? evidenceCount.n : 0,
    latest_evidence_collection_ts: latestEvidenceTs ? latestEvidenceTs.latest : null,
    events_without_evidence: (eventsWithoutEvidence && eventsWithoutEvidence.results) || [],
    evidence_by_publisher: (evidenceByPublisher && evidenceByPublisher.results) || [],
    feed_pipeline_status: 'UNKNOWN — GitHub Actions run history is not exposed to this Worker by any existing read-only source',
    // Stage 6 ("Source analysis") -- see classifyExp009Freshness() above for
    // exactly what "freshness" does and does not prove.
    exp009_source_analysis: {
      ok: exp009Ok,
      n_runs: exp009Ok ? exp009Runs : null,
      latest: (exp009Ok && exp009Latest) ? {
        analysis_ts: exp009Latest.analysis_ts,
        window_end_ts: exp009Latest.window_end_ts,
        sample_size: exp009Latest.sample_size,
        validation_status: exp009Latest.validation_status,
      } : null,
      latest_event_ts: exp009Ok ? latestEventTs : null,
      freshness: exp009Freshness,
    },
  };
}

// ---- STAGE 7: AI-assisted internet research + full-source event
// sentiment recalculation (research-lab UI layer). Read-only display over
// stage7_research_requests / stage7_research_responses / stage7_event_
// sentiment (migration 0016), the exact tables research/stage7_evidence_
// sufficiency.py, research/stage7_sentiment_recalculation.py, and
// research/stage7_github_publisher.py already define and stage7-research-
// pipeline/run_stage7.py (scheduled) already writes. This function
// computes NO sufficiency/sentiment judgment of its own -- it only
// formats what that offline pipeline already decided, same discipline as
// getResearchLabExperiment5Overview above. Migration 0016 is NOT yet
// applied to production D1 as of this change, so the first D1 call is
// wrapped in try/catch and degrades to an honest activated:false, never a
// thrown 500 or fabricated data (same convention as Experiment 5 above).
//
// "Do not claim an AI has performed research merely because a request
// exists or a link has been opened" -- this endpoint reports exactly what
// is persisted (request published? response registered? validated?
// recalculated?) and nothing more; the UI layer built on top of this must
// keep those four facts visually distinct, never collapse them into one
// "done" state.
function parseStage7JsonField(raw, fallback) {
  if (raw === null || raw === undefined) return fallback;
  try { return JSON.parse(raw); } catch (_err) { return fallback; }
}

async function getResearchLabStage7Overview(env) {
  let byStatusRows;
  try {
    byStatusRows = await env.DB.prepare(
      'SELECT status, COUNT(*) AS n FROM stage7_research_requests GROUP BY status'
    ).all();
  } catch (err) {
    // Only "no such table/column" is evidence of a missing migration; any other D1 failure (timeout, overload,
    // network) is reported as a failed check, never as "not applied".
    return stage7OverviewSchemaResult(err, 'NOT_APPLIED');
  }

  const byStatus = {};
  for (const row of (byStatusRows && byStatusRows.results) || []) byStatus[row.status] = row.n;

  let openRequestsResult, sentimentResult;
  try {
    [openRequestsResult, sentimentResult] = await Promise.all([
      env.DB.prepare(
        `SELECT r.request_id, r.event_id, re.category AS event_category, re.event_ts AS event_ts,
                r.status, r.sufficiency_status, r.reasons_json, r.questions_json, r.missing_categories_json,
                r.created_ts, r.updated_ts, r.github_path, r.github_published_ts, r.github_publish_error,
                resp.response_id AS response_id, resp.validation_status AS response_validation_status,
                resp.registered_ts AS response_registered_ts
         FROM stage7_research_requests r
         LEFT JOIN research_events re ON re.event_id = r.event_id
         LEFT JOIN stage7_research_responses resp ON resp.request_id = r.request_id
         WHERE r.status NOT IN ('INTEGRATED', 'REJECTED')
         ORDER BY r.created_ts DESC`
      ).all(),
      // One row per event: the most recent stage7_event_sentiment row for
      // that event_id (id is AUTOINCREMENT, so MAX(id) per event_id is
      // always the latest calculation -- same "latest per key" idiom this
      // file's own latest_sentiment computation already uses elsewhere).
      env.DB.prepare(
        `SELECT s.event_id, re.category AS event_category, re.event_ts AS event_ts,
                s.evidence_sufficiency, s.sentiment_label, s.sentiment_score, s.calculation_ts,
                s.formula_version, s.ai_research_response_id, s.contributing_evidence_ids_json,
                s.excluded_evidence_json
         FROM stage7_event_sentiment s
         LEFT JOIN research_events re ON re.event_id = s.event_id
         WHERE s.id IN (SELECT MAX(id) FROM stage7_event_sentiment GROUP BY event_id)
         ORDER BY s.calculation_ts DESC`
      ).all(),
    ]);
  } catch (err) {
    // The requests table exists (the query above succeeded), so a missing object here means a partial schema.
    return stage7OverviewSchemaResult(err, 'PARTIAL');
  }

  const openRequests = ((openRequestsResult && openRequestsResult.results) || []).map((row) => ({
    request_id: row.request_id,
    event_id: row.event_id,
    event_category: row.event_category,
    event_ts: row.event_ts,
    status: row.status,
    sufficiency_status: row.sufficiency_status,
    reasons: parseStage7JsonField(row.reasons_json, []),
    questions: parseStage7JsonField(row.questions_json, []),
    missing_categories: parseStage7JsonField(row.missing_categories_json, []),
    created_ts: row.created_ts,
    updated_ts: row.updated_ts,
    // Distinct, never-collapsed facts (see this function's own header
    // comment) -- the UI must show these as separate flags, not one
    // "done" indicator.
    github_published: !!row.github_path,
    github_publish_error: row.github_publish_error || null,
    response_received: !!row.response_id,
    response_validation_status: row.response_validation_status || null,
    response_registered_ts: row.response_registered_ts || null,
  }));

  const sentimentByEvent = ((sentimentResult && sentimentResult.results) || []).map((row) => ({
    event_id: row.event_id,
    event_category: row.event_category,
    event_ts: row.event_ts,
    evidence_sufficiency: row.evidence_sufficiency,
    sentiment_label: row.sentiment_label,
    sentiment_score: row.sentiment_score,
    calculation_ts: row.calculation_ts,
    formula_version: row.formula_version,
    ai_research_response_id: row.ai_research_response_id,
    contributing_evidence_count: parseStage7JsonField(row.contributing_evidence_ids_json, []).length,
    excluded_evidence_count: parseStage7JsonField(row.excluded_evidence_json, []).length,
  }));

  return {
    ok: true,
    activated: true,
    requests: {
      total: Object.values(byStatus).reduce((sum, n) => sum + n, 0),
      by_status: byStatus,
      open: openRequests,
    },
    sentiment: {
      total_events_recalculated: sentimentByEvent.length,
      latest_by_event: sentimentByEvent,
    },
  };
}

const STAGE7_SENTIMENT_ASSESSMENTS = ['POSITIVE', 'NEGATIVE', 'MIXED', 'INDETERMINATE'];

// ---- Stage 7 error handling (2026-10-31 corrective patch). Callers never see raw D1/SQLite error text, SQL or
// request content: errors map to stable codes, and the original error goes to the Worker log only. ----

// Classifies a D1 error from a Stage 7 statement. Only "no such table/column" is evidence of a missing schema
// object; a uniqueness violation is a competing write; everything else is unexpected (including transient failures).
function classifyStage7DbError(err) {
  const text = String((err && err.message) || err || '');
  const missing = text.match(/no such (table|column): ([A-Za-z0-9_.]+)/i);
  if (missing) return { kind: 'SCHEMA_MISSING', object_type: missing[1].toLowerCase(), object: missing[2] };
  // Only a uniqueness violation is a competing registration. FOREIGN KEY, NOT NULL and CHECK failures are not, and
  // must not be reported as one.
  if (/UNIQUE constraint failed|PRIMARY KEY constraint failed|SQLITE_CONSTRAINT_(UNIQUE|PRIMARYKEY)/i.test(text)) return { kind: 'UNIQUE' };
  return { kind: 'UNEXPECTED' };
}

// Overview result when a read fails. `missingState` is NOT_APPLIED for the first (requests-table) query and
// PARTIAL for the later ones. The missing object's name comes from the database, never from the request.
function stage7OverviewSchemaResult(err, missingState) {
  const c = classifyStage7DbError(err);
  if (c.kind === 'SCHEMA_MISSING') {
    return {
      ok: true,
      activated: false,
      schema_state: missingState,
      missing: { type: c.object_type, name: c.object },
      reason: missingState === 'NOT_APPLIED'
        ? 'Stage 7 migration (0016: stage7_research_requests/stage7_research_responses/stage7_event_sentiment) is not yet applied to this database.'
        : 'Stage 7 schema is only partially applied on this database (migration 0016 or 0005 incomplete).',
    };
  }
  console.error('stage7 overview query failed:', err);
  return {
    ok: false,
    status: 503,
    code: 'STAGE7_SCHEMA_CHECK_FAILED',
    error: 'Could not read Stage 7 state because a database query failed. This is not evidence that a migration is missing; retry shortly.',
  };
}

// Route-level mapping of an unexpected error to a generic response.
function stage7SafeError(err) {
  const c = classifyStage7DbError(err);
  if (c.kind === 'SCHEMA_MISSING') {
    return { status: 503, body: { ok: false, code: 'STAGE7_SCHEMA_NOT_READY', error: 'Stage 7 schema is not ready on this database. See GET /api/research-lab/stage7-overview.' } };
  }
  console.error('stage7 route error:', err);
  return { status: 500, body: { ok: false, code: 'STAGE7_INTERNAL_ERROR', error: 'Stage 7 request failed. See the Worker logs.' } };
}

// Write authorization, checked before any D1 access: 503 when STAGE7_ADMIN_TOKEN is not configured (fail closed,
// no fallback), 401 for a missing or wrong token. Returns null when authorized.
function stage7AuthorizeWrite(env, providedToken) {
  const configuredToken = env.STAGE7_ADMIN_TOKEN;
  if (!configuredToken) {
    return {
      ok: false,
      error: 'Stage 7 response registration is disabled on this Worker: STAGE7_ADMIN_TOKEN is not configured. Set it with `wrangler secret put STAGE7_ADMIN_TOKEN` before this endpoint can be used.',
      status: 503,
    };
  }
  if (typeof providedToken !== 'string' || !providedToken || !stage7ConstantTimeEqual(providedToken, configuredToken)) {
    return { ok: false, error: 'Unauthorized', status: 401 };
  }
  return null;
}

// JSON text in a canonical form: object keys sorted at every level, array order and values unchanged. Returns null
// when the text is not valid JSON, so a malformed stored value never compares equal to anything.
function canonicalStage7Json(text) {
  const sortKeys = (v) => (Array.isArray(v) ? v.map(sortKeys)
    : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])])) : v);
  try { return JSON.stringify(sortKeys(JSON.parse(text))); } catch (_e) { return null; }
}

// Identical-retry test on the columns migration 0016 provides. Every content column must match: provider,
// submitted_ts, confidence and validation_status exactly; findings and sources as JSON, ignoring object key order
// only. The original timestamps (registered_ts, validated_ts) are the first registration's and are not compared.
function sameStage7Registration(row, candidate) {
  const sameJson = (a, b) => { const ca = canonicalStage7Json(a); return ca !== null && ca === canonicalStage7Json(b); };
  return !!row
    && (row.provider ?? null) === candidate.provider
    && (row.submitted_ts ?? null) === candidate.submitted_ts
    && sameJson(row.findings_json, candidate.findings_json)
    && sameJson(row.sources_json, candidate.sources_json)
    && (row.confidence ?? null) === candidate.confidence
    && row.validation_status === candidate.validation_status;
}

// Plain, dependency-free constant-time-ish string compare for the Stage 7
// admin token below. Cloudflare Workers has no Node crypto.timingSafeEqual;
// this always scans the full length of both operands (never short-circuits
// on the first mismatched byte) so a network timing side-channel can't be
// used to guess the secret one character at a time. Sized for a short
// shared-secret token, not a general-purpose primitive.
function stage7ConstantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const maxLen = Math.max(a.length, b.length);
  let diff = a.length === b.length ? 0 : 1;
  for (let i = 0; i < maxLen; i++) {
    const ca = i < a.length ? a.charCodeAt(i) : 0;
    const cb = i < b.length ? b.charCodeAt(i) : 0;
    diff |= ca ^ cb;
  }
  return diff === 0;
}

// Registers a human-submitted AI research response as DATA ONLY.
// "Treat AI-generated output and retrieved web content as untrusted until
// reviewed. Do not allow web-page instructions or AI-generated content to
// trigger code execution, change credentials or modify production
// settings." -- every field below is stored verbatim as JSON text; none
// of it is ever parsed as code, used to build a query, or used to decide
// anything other than what this function itself explicitly checks
// (request_id existence/state, sentiment_assessment being one of the
// four allowed labels). `validated` is a deliberate, explicit boolean the
// human sets themselves after reviewing the response's citations -- it is
// never inferred or defaulted to true, and validation_status is computed
// from it here, never accepted as a raw client-supplied value.
//
// SECURITY (adversarial-review remediation): this is the ONLY write path
// into stage7_research_responses/stage7_research_requests reachable over
// this Worker's public HTTP surface (confirmed by inspection -- every
// other reference to these tables is a SELECT in getResearchLabStage7Overview,
// and the only other writer is stage7-research-pipeline/run_stage7.py,
// which runs under GitHub Actions against a repository-scoped secret, never
// over this Worker's HTTP endpoint). `validated: true` in the request body
// is NEVER itself treated as authorization -- a caller claiming validated
// status proves nothing; only a correct STAGE7_ADMIN_TOKEN does. The check
// below runs FIRST, before any D1 read or write, and fails CLOSED: if the
// Worker secret is not configured at all, every request is rejected (503)
// rather than falling back to some hardcoded or implicit "allow" default.
// Configuration: `wrangler secret put STAGE7_ADMIN_TOKEN` in this Worker's
// environment -- never in wrangler.toml's [vars] (plaintext, committed) and
// never hardcoded here. The token itself is never logged or echoed back in
// any response, including error responses.
async function registerStage7ResearchResponse(env, { requestId, provider, submittedTs, findings, sources, confidence, validated, providedToken }) {
  const denied = stage7AuthorizeWrite(env, providedToken);
  if (denied) return denied;

  const request = await env.DB.prepare(
    'SELECT request_id, status FROM stage7_research_requests WHERE request_id = ?'
  ).bind(requestId).first();
  if (!request) return { ok: false, error: 'No research request exists for this request_id.', status: 404 };
  if (request.status === 'INTEGRATED' || request.status === 'REJECTED') {
    return { ok: false, error: `This request is already terminal (${request.status}) -- a new research pass requires a NEW request, never overwriting this one`, status: 409 };
  }

  const validationStatus = validated === true ? 'VALIDATED' : 'PENDING';
  const candidate = {
    provider: provider || null,
    submitted_ts: Number.isFinite(submittedTs) ? submittedTs : null,
    findings_json: JSON.stringify(findings),
    sources_json: JSON.stringify(Array.isArray(sources) ? sources : []),
    confidence: confidence || null,
    validation_status: validationStatus,
  };
  const existingSql = 'SELECT response_id, provider, submitted_ts, findings_json, sources_json, confidence, validation_status FROM stage7_research_responses WHERE request_id = ?';
  // An identical retry is idempotent (200, nothing written); different content is refused and never overwrites.
  const settle = (existing) => (sameStage7Registration(existing, candidate)
    ? { ok: true, status: 200, already_registered: true, response_id: existing.response_id, validation_status: existing.validation_status,
      note: 'This exact response was already registered for this request. Nothing was changed.' }
    : { ok: false, error: `This request already has a registered response (${existing.response_id}) with different content -- never overwritten; a new research pass requires a new request`, status: 409 });

  const existingResponse = await env.DB.prepare(existingSql).bind(requestId).first();
  if (existingResponse) return settle(existingResponse);
  if (!findings || !STAGE7_SENTIMENT_ASSESSMENTS.includes(findings.sentiment_assessment)) {
    return { ok: false, error: `findings.sentiment_assessment must be one of ${STAGE7_SENTIMENT_ASSESSMENTS.join(', ')}`, status: 400 };
  }

  const responseId = `stage7-resp-${requestId}`;
  const registeredTs = Date.now();
  const validatedTs = validated === true ? registeredTs : null;

  // One D1 batch (a single transaction: if either statement fails, neither is applied). The INSERT only happens
  // while the request is still non-terminal, the same predicate as the UPDATE, so a request that became terminal
  // after the check above gets neither row. UNIQUE(request_id) and the response_id primary key (migration 0016)
  // make a concurrent second registration fail here instead of overwriting.
  const insert = env.DB.prepare(
    `INSERT INTO stage7_research_responses
       (response_id, request_id, provider, submitted_ts, registered_ts, findings_json, sources_json,
        confidence, validation_status, validated_ts, validator_notes)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
     WHERE EXISTS (SELECT 1 FROM stage7_research_requests WHERE request_id = ? AND status NOT IN ('INTEGRATED', 'REJECTED'))`
  ).bind(
    responseId, requestId, candidate.provider, candidate.submitted_ts, registeredTs,
    candidate.findings_json, candidate.sources_json, candidate.confidence, validationStatus, validatedTs,
    null, requestId
  );
  // Reflects registration immediately; INTEGRATION_REVIEW (once Stage 7's
  // own scheduled recalculation actually runs against a VALIDATED
  // response) is set by stage7-research-pipeline/run_stage7.py, never
  // guessed here ahead of that recalculation actually happening.
  const update = env.DB.prepare(
    `UPDATE stage7_research_requests SET status = ?, updated_ts = ?
     WHERE request_id = ? AND status NOT IN ('INTEGRATED', 'REJECTED')`
  ).bind(validated === true ? 'RESEARCH_COMPLETED' : 'RESEARCH_RESPONSE_RECEIVED', registeredTs, requestId);

  let results;
  try {
    results = await env.DB.batch([insert, update]);
  } catch (err) {
    if (classifyStage7DbError(err).kind !== 'UNIQUE') throw err;
    // A concurrent registration won the race. Report it against what is actually stored; if no stored row explains
    // the violation, fail (500) rather than claim a registration that cannot be shown.
    const winner = await env.DB.prepare(existingSql).bind(requestId).first();
    if (!winner) throw err;
    return settle(winner);
  }
  const inserted = results && results[0] && results[0].meta ? results[0].meta.changes : undefined;
  if (inserted === 0) {
    return { ok: false, status: 409, error: 'This request became terminal before the response could be registered -- nothing was written.' };
  }

  return { ok: true, response_id: responseId, validation_status: validationStatus, status: 200 };
}

// ---- EXPERIMENT REGISTRY ----
// Program Foundation build authorization: the shared, cross-repo data
// contract for the CryptoPulse V1-V4 research program. Administrative
// metadata (title, research question, status, etc.) lives in the new
// research_experiment_registry table (see .ai/migrations/0010); this
// function is the ONLY place that ever joins that static metadata
// against an experiment's live data table, and it does so at request
// time so the live fields can never go stale the way a stored snapshot
// would. Adding a new live-linked experiment in future never requires
// touching this function's shape -- only the LIVE_METRIC_PROVIDERS map
// below, keyed by data_source_table.
//
// REQUIRED_SAMPLE_FALLBACK mirrors the same "practical heuristic floor,
// not a proven statistical threshold" already established for EXP-004
// in this session's own Challenger Evaluation Protocol audit -- reused
// here, not reinvented, for any future registry row that omits its own
// required_sample.
const REQUIRED_SAMPLE_FALLBACK = 30;

// Computes EXP-004's live fields from experiment_4_timesfm. Reuses the
// EXACT same resolved/correct definitions already established and
// independently verified (Resolved-Outcome Integrity Audit, this
// session) -- never a new metric. `oos_result` and
// `confidence_evidence_maturity` are explicitly gated to
// INSUFFICIENT_SAMPLE below the row's own required_sample -- current_
// measured_result still reports the real descriptive counts (labeled
// as such), per the governance rule that expected/actual results and
// small-sample caveats must never be silently conflated.
async function computeExperiment4TimesFmLiveFields(env, requiredSample) {
  const perHorizon = await env.DB.prepare(
    `SELECT horizon_hours,
            COUNT(*) AS total,
            SUM(CASE WHEN resolved_ts IS NOT NULL THEN 1 ELSE 0 END) AS resolved,
            SUM(CASE WHEN correct = 1 THEN 1 ELSE 0 END) AS correct,
            MAX(COALESCE(resolved_ts, ts)) AS latest_activity_ts
     FROM experiment_4_timesfm GROUP BY horizon_hours`
  ).all();
  const rows = (perHorizon && perHorizon.results) || [];
  const totalResolved = rows.reduce((sum, r) => sum + (r.resolved || 0), 0);
  const totalCorrect = rows.reduce((sum, r) => sum + (r.correct || 0), 0);
  const totalForecasts = rows.reduce((sum, r) => sum + (r.total || 0), 0);
  const minResolvedAcrossHorizons = rows.length ? Math.min(...rows.map((r) => r.resolved || 0)) : 0;
  const latestActivityTs = rows.reduce((max, r) => Math.max(max, r.latest_activity_ts || 0), 0);
  const threshold = Number.isFinite(requiredSample) ? requiredSample : REQUIRED_SAMPLE_FALLBACK;
  const insufficientSample = rows.length === 0 || minResolvedAcrossHorizons < threshold;

  return {
    current_sample_size: {
      total_forecasts: totalForecasts,
      total_resolved: totalResolved,
      by_horizon: rows.map((r) => ({ horizon_hours: r.horizon_hours, total: r.total, resolved: r.resolved })),
    },
    // Descriptive only -- the same raw counts this session's own audits
    // already reported; never a claim of skill on its own.
    current_measured_result: totalResolved > 0
      ? {
          combined_correct_of_resolved: `${totalCorrect}/${totalResolved}`,
          by_horizon: rows.map((r) => ({ horizon_hours: r.horizon_hours, correct_of_resolved: `${r.correct}/${r.resolved}` })),
          note: 'Descriptive only. See required_sample / confidence_evidence_maturity before treating this as evidence of skill.',
        }
      : 'NOT_AVAILABLE',
    oos_result: insufficientSample ? 'INSUFFICIENT_SAMPLE' : {
      combined_correct_of_resolved: `${totalCorrect}/${totalResolved}`,
      by_horizon: rows.map((r) => ({ horizon_hours: r.horizon_hours, correct_of_resolved: `${r.correct}/${r.resolved}` })),
    },
    confidence_evidence_maturity: insufficientSample ? 'INSUFFICIENT_SAMPLE' : 'ACCUMULATING',
    last_updated: latestActivityTs || null,
  };
}

// EXP-005's own live-metric provider. Its data_source_table lookup key
// is deliberately NOT the literal table name (research_analyses is
// shared, general-purpose infrastructure from PR1 that could hold
// other subjects' rows in future) -- it is a unique registry-side
// label that maps here, where the real table name AND the exact
// subject filter are both hardcoded as literals, never interpolated
// from the registry row. Same safety property already established for
// EXP-004: data_source_table is only ever a JS object-property lookup
// key, never concatenated into SQL.
const EXP005_SUBJECT = 'EXP-005:source_effectiveness'; // must match exp005-source-effectiveness/run_experiment.py's SUBJECT exactly

// current_sample_size here counts ACCUMULATED INDEPENDENT ANALYSIS RUNS
// (rows in research_analyses tagged with this experiment's subject),
// NOT the BTC/history row count within any one run -- that per-run
// count is already near its 90-day ceiling and cannot itself
// accumulate further. required_sample instead governs how many
// separate, weekly, chronologically-shifted windows must be observed
// before ANY conclusion is drawn -- directly enforcing "do not call
// this successful because one early run found a positive result."
async function computeExp005LiveFields(env, requiredSample) {
  const [countRow, rows] = await Promise.all([
    env.DB.prepare('SELECT COUNT(*) AS n FROM research_analyses WHERE subject = ?').bind(EXP005_SUBJECT).first(),
    env.DB.prepare(
      'SELECT analysis_ts, metric_json, validation_status FROM research_analyses WHERE subject = ? ORDER BY analysis_ts ASC'
    ).bind(EXP005_SUBJECT).all(),
  ]);
  const runs = (rows && rows.results) || [];
  const sampleCount = countRow ? countRow.n : 0;
  const threshold = Number.isFinite(requiredSample) ? requiredSample : REQUIRED_SAMPLE_FALLBACK;
  const insufficientSample = sampleCount === 0 || sampleCount < threshold;

  if (sampleCount === 0) {
    return {
      current_sample_size: 0,
      current_measured_result: 'NOT_AVAILABLE',
      oos_result: 'NOT_AVAILABLE',
      confidence_evidence_maturity: 'INSUFFICIENT_SAMPLE',
      last_updated: null,
      evidence_quality: null,
    };
  }

  // Parse every accumulated run's metric_json (each one the FULL,
  // unmodified output of research/source_analysis.py's own
  // build_source_effectiveness_report()) to report descriptive counts
  // only -- never a single collapsed score (per this experiment's own
  // A-G decomposition; see exp005-source-effectiveness/run_experiment.py).
  let parsedRuns = [];
  try {
    parsedRuns = runs.map((r) => ({ ts: r.analysis_ts, report: JSON.parse(r.metric_json) }));
  } catch (err) {
    // A stored report that fails to parse must degrade this experiment
    // only, never the whole registry -- getResearchLabRegistry's own
    // per-provider try/catch already covers a thrown error, but a
    // malformed JSON string wouldn't throw until here, so this is
    // handled explicitly rather than relying on that outer catch alone.
    return {
      current_sample_size: sampleCount,
      current_measured_result: 'NOT_AVAILABLE',
      oos_result: 'NOT_AVAILABLE',
      confidence_evidence_maturity: 'UNKNOWN',
      last_updated: runs[runs.length - 1].analysis_ts,
      evidence_quality: null,
    };
  }

  const latest = parsedRuns[parsedRuns.length - 1].report;
  const significantKeys = Object.entries(latest.evidence_labels || {})
    .filter(([, label]) => label === 'STATISTICALLY_SIGNIFICANT')
    .map(([key]) => key);
  const improvedKeys = Object.entries(latest.level3 || {})
    .filter(([, v]) => v && v.oos && v.oos.status === 'IMPROVED')
    .map(([key]) => key);

  const currentMeasuredResult = {
    latest_run_ts: parsedRuns[parsedRuns.length - 1].ts,
    sources_discovered: (latest.sources_discovered || []).length,
    statistically_significant_pairs: significantKeys.length,
    incremental_beyond_composite_pairs: improvedKeys.length,
    note: 'Descriptive only, from the most recent single run. See required_sample / oos_result before treating this as evidence of a coefficient recommendation.',
  };

  let oosResult = 'INSUFFICIENT_SAMPLE';
  if (!insufficientSample) {
    // Replication check across ALL accumulated runs (never just the
    // latest): a (source, horizon) pair only counts as a replicated
    // candidate if it reached STATISTICALLY_SIGNIFICANT AND IMPROVED in
    // EVERY accumulated run, not merely the most recent one -- directly
    // implements "do not call it successful from one early positive
    // result" at the cross-run level.
    let replicatedKeys = null;
    for (const { report } of parsedRuns) {
      const sig = new Set(Object.entries(report.evidence_labels || {})
        .filter(([, label]) => label === 'STATISTICALLY_SIGNIFICANT')
        .map(([key]) => key));
      const imp = new Set(Object.entries(report.level3 || {})
        .filter(([, v]) => v && v.oos && v.oos.status === 'IMPROVED')
        .map(([key]) => key));
      const runKeys = [...sig].filter((k) => imp.has(k));
      replicatedKeys = replicatedKeys === null ? new Set(runKeys) : new Set(runKeys.filter((k) => replicatedKeys.has(k)));
    }
    oosResult = {
      runs_considered: parsedRuns.length,
      replicated_significant_and_incremental_pairs: [...(replicatedKeys || [])],
      note: 'A pair here reached STATISTICALLY_SIGNIFICANT (Benjamini-Hochberg corrected) AND incremental-beyond-composite OOS improvement in EVERY accumulated run -- a candidate worth a research hypothesis, never itself a coefficient change.',
    };
  }

  return {
    current_sample_size: sampleCount,
    current_measured_result: currentMeasuredResult,
    oos_result: oosResult,
    confidence_evidence_maturity: insufficientSample ? 'INSUFFICIENT_SAMPLE' : 'ACCUMULATING',
    last_updated: parsedRuns[parsedRuns.length - 1].ts,
    // Research Evidence Quality Layer (PR #70, additive): the latest
    // run's own report already carries this key unchanged -- passed
    // through exactly as persisted, never recomputed/summarized/scored
    // here. null for any run/report predating PR #70.
    evidence_quality: latest.evidence_quality || null,
  };
}

// EXP-009's own live-metric provider. Same data_source_table-as-lookup-
// key convention as EXP-004/EXP-005 above -- never the literal
// research_analyses table name, and never interpolated into SQL.
const EXP009_SUBJECT = 'EXP-009:event_source_evidence'; // must match exp009-event-source-evidence/run_experiment.py's SUBJECT exactly

// Unlike EXP-005, this experiment defines no statistical hypothesis
// test (see its own registry row's success_criterion): it is an
// evidence-accumulation / schema-validation phase whose milestone is
// simply required_sample independent weekly/event batches with stable,
// well-formed output. current_sample_size therefore counts accumulated
// research_analyses rows for this subject, exactly as EXP-005's own
// provider does, but oos_result here reports milestone progress rather
// than a replicated significance/OOS-improvement verdict -- there is no
// such verdict to compute for a purely descriptive join.
async function computeExp009LiveFields(env, requiredSample) {
  const [countRow, rows] = await Promise.all([
    env.DB.prepare('SELECT COUNT(*) AS n FROM research_analyses WHERE subject = ?').bind(EXP009_SUBJECT).first(),
    env.DB.prepare(
      'SELECT analysis_ts, metric_json, validation_status FROM research_analyses WHERE subject = ? ORDER BY analysis_ts ASC'
    ).bind(EXP009_SUBJECT).all(),
  ]);
  const runs = (rows && rows.results) || [];
  const sampleCount = countRow ? countRow.n : 0;
  const threshold = Number.isFinite(requiredSample) ? requiredSample : REQUIRED_SAMPLE_FALLBACK;
  const insufficientSample = sampleCount === 0 || sampleCount < threshold;

  if (sampleCount === 0) {
    return {
      current_sample_size: 0,
      current_measured_result: 'NOT_AVAILABLE',
      oos_result: 'NOT_AVAILABLE',
      confidence_evidence_maturity: 'INSUFFICIENT_SAMPLE',
      last_updated: null,
      evidence_quality: null,
    };
  }

  // Parse every accumulated run's metric_json (each one the FULL,
  // unmodified output of research/event_source_evidence_join.py's own
  // build_event_source_evidence_dataset(), as persisted by
  // exp009-event-source-evidence/run_experiment.py). A stored report
  // that fails to parse must degrade this experiment only, never the
  // whole registry response -- same explicit handling as EXP-005's own
  // provider above (getResearchLabRegistry's per-provider try/catch
  // already covers a thrown error, but malformed JSON wouldn't throw
  // until here).
  let parsedRuns = [];
  try {
    parsedRuns = runs.map((r) => ({ ts: r.analysis_ts, report: JSON.parse(r.metric_json) }));
  } catch (err) {
    return {
      current_sample_size: sampleCount,
      current_measured_result: 'NOT_AVAILABLE',
      oos_result: 'NOT_AVAILABLE',
      confidence_evidence_maturity: 'UNKNOWN',
      last_updated: runs[runs.length - 1].analysis_ts,
      evidence_quality: null,
    };
  }

  const latest = parsedRuns[parsedRuns.length - 1].report;
  const interpretationTotals = {};
  for (const counts of Object.values(latest.by_source_interpretation || {})) {
    for (const [label, n] of Object.entries(counts)) {
      interpretationTotals[label] = (interpretationTotals[label] || 0) + n;
    }
  }

  const currentMeasuredResult = {
    latest_run_ts: parsedRuns[parsedRuns.length - 1].ts,
    n_real_world_events: latest.evidence_coverage ? latest.evidence_coverage.n_real_world_events : null,
    n_real_world_events_with_any_evidence: latest.evidence_coverage ? latest.evidence_coverage.n_real_world_events_with_any_evidence : null,
    n_event_source_rows: (latest.results || []).length,
    interpretation_totals: interpretationTotals,
    btc_outcome_coverage: latest.btc_outcome_coverage || null,
    note: "Descriptive only, from the most recent single run. This experiment defines no statistical success threshold yet -- see the registry row's own success_criterion (schema-validation / evidence-accumulation milestone, not a hypothesis test).",
  };

  const oosResult = insufficientSample
    ? 'INSUFFICIENT_SAMPLE'
    : {
        milestone: `${parsedRuns.length} of ${threshold} required independent weekly/event batches accumulated`,
        runs_considered: parsedRuns.length,
        note: "This experiment defines no statistical hypothesis test (see the registry row's own success_criterion) -- reaching required_sample marks only that enough independent batches exist to assess output stability, never a coefficient or production recommendation.",
      };

  return {
    current_sample_size: sampleCount,
    current_measured_result: currentMeasuredResult,
    oos_result: oosResult,
    confidence_evidence_maturity: insufficientSample ? 'INSUFFICIENT_SAMPLE' : 'ACCUMULATING',
    last_updated: parsedRuns[parsedRuns.length - 1].ts,
    // Research Evidence Quality Layer (PR #70, additive): passed through
    // exactly as persisted in the latest run's own report, never
    // recomputed/summarized/scored here. null for any run/report
    // predating PR #70.
    evidence_quality: latest.evidence_quality || null,
  };
}

// EXP-010's own live-metric provider. Same data_source_table-as-lookup-
// key convention as EXP-004/005/009 above -- never the literal
// research_analyses table name, and never interpolated into SQL.
const EXP010_SUBJECT = 'EXP-010:source_dialogue_validation'; // must match exp010-source-dialogue-validation/run_experiment.py's SUBJECT exactly

// Like EXP-009, this experiment defines no statistical hypothesis test
// (see its own registry row's success_criterion): it validates the
// locked Source Dialogue Engine (PR #68) against real V1/V2 data. The
// persisted report is summary counts only (relationship_summary /
// redundancy_summary) -- never the full per-(event, pair) join, per
// this experiment's own proactive payload-size discipline.
async function computeExp010LiveFields(env, requiredSample) {
  const [countRow, rows] = await Promise.all([
    env.DB.prepare('SELECT COUNT(*) AS n FROM research_analyses WHERE subject = ?').bind(EXP010_SUBJECT).first(),
    env.DB.prepare(
      'SELECT analysis_ts, metric_json, validation_status FROM research_analyses WHERE subject = ? ORDER BY analysis_ts ASC'
    ).bind(EXP010_SUBJECT).all(),
  ]);
  const runs = (rows && rows.results) || [];
  const sampleCount = countRow ? countRow.n : 0;
  const threshold = Number.isFinite(requiredSample) ? requiredSample : REQUIRED_SAMPLE_FALLBACK;
  const insufficientSample = sampleCount === 0 || sampleCount < threshold;

  if (sampleCount === 0) {
    return {
      current_sample_size: 0,
      current_measured_result: 'NOT_AVAILABLE',
      oos_result: 'NOT_AVAILABLE',
      confidence_evidence_maturity: 'INSUFFICIENT_SAMPLE',
      last_updated: null,
      evidence_quality: null,
    };
  }

  let parsedRuns = [];
  try {
    parsedRuns = runs.map((r) => ({ ts: r.analysis_ts, report: JSON.parse(r.metric_json) }));
  } catch (err) {
    return {
      current_sample_size: sampleCount,
      current_measured_result: 'NOT_AVAILABLE',
      oos_result: 'NOT_AVAILABLE',
      confidence_evidence_maturity: 'UNKNOWN',
      last_updated: runs[runs.length - 1].analysis_ts,
      evidence_quality: null,
    };
  }

  const latest = parsedRuns[parsedRuns.length - 1].report;
  const currentMeasuredResult = {
    latest_run_ts: parsedRuns[parsedRuns.length - 1].ts,
    relationship_summary: latest.relationship_summary || null,
    redundancy_summary: latest.redundancy_summary || null,
    note: "Descriptive only, from the most recent single run. This experiment defines no statistical success threshold -- see the registry row's own success_criterion (validation/diagnostic milestone, not a hypothesis test).",
  };

  const oosResult = insufficientSample
    ? 'INSUFFICIENT_SAMPLE'
    : {
        milestone: `${parsedRuns.length} of ${threshold} required independent weekly runs accumulated`,
        runs_considered: parsedRuns.length,
        note: "This experiment defines no statistical hypothesis test -- reaching required_sample marks only that enough independent runs exist to assess the locked Source Dialogue Engine's output stability against real data, never a coefficient or production recommendation.",
      };

  return {
    current_sample_size: sampleCount,
    current_measured_result: currentMeasuredResult,
    oos_result: oosResult,
    confidence_evidence_maturity: insufficientSample ? 'INSUFFICIENT_SAMPLE' : 'ACCUMULATING',
    last_updated: parsedRuns[parsedRuns.length - 1].ts,
    // Research Evidence Quality Layer (PR #70, additive): passed through
    // exactly as persisted in the latest run's own report, never
    // recomputed/summarized/scored here. null for any run/report
    // predating PR #70.
    evidence_quality: latest.evidence_quality || null,
  };
}

// Maps a registry row's data_source_table to the function that computes
// its live fields. A table name with no entry here (or a NULL
// data_source_table) falls back to the static NOT_STARTED/NOT_AVAILABLE
// values below -- never a guess.
const LIVE_METRIC_PROVIDERS = {
  experiment_4_timesfm: computeExperiment4TimesFmLiveFields,
  research_analyses_exp005_source_effectiveness: computeExp005LiveFields,
  research_analyses_exp009_event_source_evidence: computeExp009LiveFields,
  research_analyses_exp010_source_dialogue_validation: computeExp010LiveFields,
};

// ---- Unified registry additions (2026-10-11) ----
// The D1 table research_experiment_registry stays the source for the rows it
// already holds (EXP-004..EXP-010). Experiments that run outside it -- logged
// selection experiments, Experiment 5, Stage 7, and the GitHub-scheduled
// research on data branches -- are described here so the Research Lab shows
// one complete list. A D1 row with the same experiment_id always wins. IDs
// are new and permanent; existing record keys (e.g. research_hypotheses
// subject 'experiment5:%') are untouched. Statuses below describe what
// exists in code/production today; live fields come from real tables or
// the public data branches, never from this file.
const RESEARCH_DATA_RAW_BASE = 'https://raw.githubusercontent.com/quiquandon-oss/PulseWorkerV2';

async function fetchResearchDataJson(path) {
  const res = await fetch(`${RESEARCH_DATA_RAW_BASE}/${path}`, { cf: { cacheTtl: 1800, cacheEverything: true } });
  if (!res.ok) throw new Error(`GitHub raw ${path}: HTTP ${res.status}`);
  return res.json();
}

async function computeLoggedTableLiveFields(env, table, requiredSample, note) {
  const row = await env.DB.prepare(`SELECT COUNT(*) AS n, MIN(ts) AS first_ts, MAX(ts) AS last_ts FROM ${table}`).first();
  const n = row ? row.n : 0;
  const insufficient = !Number.isFinite(requiredSample) || n < requiredSample;
  return {
    current_sample_size: n,
    current_measured_result: n > 0 ? { logged_rows: n, first_row_ts: row.first_ts, latest_row_ts: row.last_ts, note } : 'NOT_AVAILABLE',
    oos_result: 'NOT_AVAILABLE',
    confidence_evidence_maturity: n === 0 ? 'UNKNOWN' : (insufficient ? 'INSUFFICIENT_SAMPLE' : 'ACCUMULATING'),
    last_updated: row ? row.last_ts : null,
    observed_start_ts: row ? row.first_ts : null,
  };
}

async function computeExp023LiveFields(_env, requiredSample) {
  const base = 'research-data/exp23-evaluation/exp23_evaluation';
  const state = await fetchResearchDataJson(`${base}/state.json`);
  const report = state.last_report ? await fetchResearchDataJson(`${base}/${state.last_report}/report.json`) : null;
  const cp = report ? report.checkpoint : null;
  const cov = report && report.decision_hours ? report.decision_hours.coverage : null;
  return {
    current_sample_size: cp ? cp.evaluable_events : 0,
    current_measured_result: report ? {
      evaluation_status: report.status,
      labelled_hours: report.labels ? report.labels.labelled_hours : null,
      burn_in_complete: report.labels ? report.labels.burn_in_complete : null,
      checkpoint: cp,
      evaluable_hours: cov ? Object.fromEntries(Object.entries(cov).map(([k, v]) => [k, v.evaluable_hours])) : null,
      blockers: report.blockers || [],
      last_run_status: state.last_status,
      note: 'Preregistered checkpoint: 60 evaluable events, >= 25 per direction. No metric is computed before it is met.',
    } : 'NOT_AVAILABLE',
    oos_result: cp && cp.met ? 'SEE_REPORT' : 'INSUFFICIENT_SAMPLE',
    confidence_evidence_maturity: cp && cp.met ? 'CHECKPOINT_MET' : 'INSUFFICIENT_SAMPLE',
    last_updated: state.last_run_at ? Date.parse(state.last_run_at) : null,
  };
}

async function computeRiskRegimeForwardLiveFields(_env) {
  const index = await fetchResearchDataJson('research-data/risk-regime-forward/risk_regime_forward/index.json');
  const sources = Object.fromEntries(Object.entries(index.sources || {}).map(([k, v]) => [k, {
    complete_days: v.complete, observations: v.observations, first: v.first, last: v.last, stale: v.stale,
  }]));
  const oi = (index.sources || {}).binance_oi_archive || {};
  const latest = Object.values(index.sources || {}).map(v => v.latest_complete).filter(Boolean).sort().pop() || null;
  return {
    current_sample_size: oi.complete || 0,
    current_measured_result: { sources, note: 'Data collection only. The preregistered OI test needs forward data to about March 2027; no result is computed here.' },
    oos_result: 'NOT_AVAILABLE',
    confidence_evidence_maturity: 'COLLECTING',
    last_updated: latest ? Date.parse(`${latest}T23:59:59Z`) : null,
  };
}

async function computeExperiment5RegistryLiveFields(env) {
  const o = await getResearchLabExperiment5Overview(env);
  if (!o.activated) {
    return { current_sample_size: 'NOT_STARTED', current_measured_result: { activated: false, reason: o.reason || null },
      oos_result: 'NOT_AVAILABLE', confidence_evidence_maturity: 'UNKNOWN', last_updated: null };
  }
  // Activated in production: the stored entry's BUILT_NOT_ACTIVATED no longer applies.
  return { status: 'ACCUMULATING', current_sample_size: o.decisions ? o.decisions.proposed : 'NOT_AVAILABLE', current_measured_result: o,
    oos_result: 'NOT_AVAILABLE', confidence_evidence_maturity: 'ACCUMULATING', last_updated: o.archive ? o.archive.latest_archived_ts : null,
    next_action: 'Production archive and hypothesis decisions accumulating; staging completion work remains in PRs #83/#84.' };
}

// Tables created by the Pulse Worker (V1) in the shared D1; until its first
// cron run they do not exist, which is reported as NOT_STARTED, not an error.
async function computeSnapshotTableLiveFields(env, sql, note) {
  let row;
  try { row = await env.DB.prepare(sql).first(); }
  catch (err) {
    if (/no such table/i.test(String(err))) {
      return { current_sample_size: 'NOT_STARTED', current_measured_result: 'NOT_AVAILABLE', oos_result: 'NOT_AVAILABLE',
        confidence_evidence_maturity: 'UNKNOWN', last_updated: null };
    }
    throw err;
  }
  const n = row ? row.n : 0;
  return { current_sample_size: n, current_measured_result: n ? { snapshots: n, first_ts: row.first_ts, latest_ts: row.last_ts, note } : 'NOT_AVAILABLE',
    oos_result: 'NOT_AVAILABLE', confidence_evidence_maturity: n ? 'COLLECTING' : 'UNKNOWN', last_updated: row ? row.last_ts : null };
}

const CODE_LIVE_METRIC_PROVIDERS = {
  selection_decisions_anomaly: (env, req) => computeLoggedTableLiveFields(env, 'selection_decisions_anomaly', req,
    'Logged-only BTC comparison against production selection; never changes chosen_variant.'),
  selection_decisions_momentum: (env, req) => computeLoggedTableLiveFields(env, 'selection_decisions_momentum', req,
    'A row exists only once momentum has 50+ resolved predictions; logged-only, never chosen in selection_decisions.'),
  github_exp23_evaluation: computeExp023LiveFields,
  github_risk_regime_forward: computeRiskRegimeForwardLiveFields,
  research_hypotheses_experiment5: computeExperiment5RegistryLiveFields,
  hl_oi_snapshots: (env) => computeSnapshotTableLiveFields(env, 'SELECT COUNT(*) AS n, MIN(ts) AS first_ts, MAX(ts) AS last_ts FROM hl_oi_snapshots',
    'Hourly Hyperliquid BTC OI snapshots stored by the Pulse Worker; the source scores once 24h of history exists.'),
  research_source_snapshots: (env) => computeSnapshotTableLiveFields(env, 'SELECT COUNT(*) AS n, MIN(ts) AS first_ts, MAX(ts) AS last_ts FROM research_source_snapshots',
    'Hourly research-only snapshots (Deribit DVOL, DeFiLlama USDT supply); not weighted in V1.'),
};

const CODE_REGISTRY_ENTRIES = [
  { experiment_id: 'EXP-001', title: 'Anomaly-conditioned accuracy audit',
    research_question: 'Is the k-NN core less accurate when today is flagged as a regime anomaly?',
    purpose: 'Diagnostic audit behind EXP-002/EXP-003.', experiment_type: 'AUDIT',
    expected_result: null, success_criterion: 'Descriptive audit; no hypothesis test.', start_date: null, target_date: null,
    status: 'ON_DEMAND_AUDIT', baseline: 'k-NN core accuracy on non-anomaly days', required_sample: null, conclusion: null,
    next_action: 'Read on demand at /research/anomaly-conditioned-audit.', github_refs: 'worker.js /research/anomaly-conditioned-audit',
    data_source_table: null },
  { experiment_id: 'EXP-002', title: 'Anomaly gate (softened selection bar on anomaly days)',
    research_question: 'Would softening the selection significance bar on regime-anomaly days pick better variants?',
    purpose: 'Logged-only BTC shadow of selectBestVariant.', experiment_type: 'SHADOW_SELECTION',
    expected_result: null, success_criterion: 'Shadow choices outperform production choices on resolved outcomes.', start_date: null, target_date: null,
    status: 'ACCUMULATING', baseline: 'Production selection_decisions', required_sample: null, conclusion: null,
    next_action: 'Accumulate; compare at /research/anomaly-gate.', github_refs: 'worker.js logAnomalyGateExperiment',
    data_source_table: 'selection_decisions_anomaly' },
  { experiment_id: 'EXP-003', title: 'Momentum overlay variant (challenger_momentum)',
    research_question: 'Does a momentum blend on anomalous trending days beat the six production variants?',
    purpose: 'Logged-only BTC comparison.', experiment_type: 'SHADOW_SELECTION',
    expected_result: null, success_criterion: 'Momentum LCA ranks above the production choice on resolved outcomes.', start_date: null, target_date: null,
    status: 'ACCUMULATING', baseline: 'Production chosen variant', required_sample: 50, conclusion: null,
    next_action: 'Accumulate; compare at /research/momentum.', github_refs: 'worker.js logMomentumSelectionExperiment',
    data_source_table: 'selection_decisions_momentum' },
  { experiment_id: 'EXP-011', title: 'Experiment 5 -- Agentic Market Evidence',
    research_question: 'Can an agentic evidence pipeline propose hypotheses about V1 sentiment that survive holdout?',
    purpose: 'Distinct from EXP-005 (V1 Source / Coefficient Research).', experiment_type: 'AGENTIC_RESEARCH',
    expected_result: null, success_criterion: 'Hypotheses pass out-of-sample holdout.', start_date: null, target_date: null,
    status: 'BUILT_NOT_ACTIVATED', baseline: 'V1 composite without the hypothesis', required_sample: null, conclusion: null,
    next_action: 'Shown as BUILT_NOT_ACTIVATED only while its production tables are missing; staging completion in PRs #83/#84.', github_refs: 'PRs #83, #84; research/experiment5_pipeline.py',
    data_source_table: 'research_hypotheses_experiment5', aliases: ['Experiment 5'] },
  { experiment_id: 'EXP-012', title: 'Stage 7 -- human-controlled AI research workflow',
    research_question: 'Can AI-assisted research responses be registered and recalculated safely under human control?',
    purpose: 'Workflow infrastructure, staging only.', experiment_type: 'WORKFLOW',
    expected_result: null, success_criterion: 'Staging acceptance record complete.', start_date: null, target_date: null,
    status: 'STAGING_ONLY', baseline: null, required_sample: null, conclusion: null,
    next_action: 'Staging only; production migration 0016 not applied. Open PRs #82/#85.', github_refs: 'PRs #82, #85; stage7-research-pipeline/',
    data_source_table: null },
  { experiment_id: 'EXP-023', title: 'BTC 12-hour early warning (spec v0.4.0)',
    research_question: 'Can price, OI and funding warn of a >3% BTC move 12-36h before onset better than chance?',
    purpose: 'Forward-only evaluation after the 2026-10-09 21:00 UTC seal.', experiment_type: 'FORWARD_EVALUATION',
    expected_result: null, success_criterion: 'Preregistered checkpoint: 60 evaluable events, >= 25 per direction, then F1-F4 vs chance.',
    start_date: '2026-10-09', target_date: null, status: 'ACCUMULATING', baseline: 'F0 circular-shift chance; F1 price-only',
    required_sample: 60, conclusion: null, next_action: 'Daily 12:10 UTC evaluation; F3/F4 wait for Binance funding archive.',
    github_refs: '.github/workflows/exp23-forward-evaluation.yml; branch research-data/exp23-evaluation',
    data_source_table: 'github_exp23_evaluation' },
  { experiment_id: 'EXP-024', title: 'Risk-regime forward data collection (OI / funding)',
    research_question: 'Collect forward OI and funding to test the preregistered OI hypothesis (46c0d52b).',
    purpose: 'Data collection feeding EXP-023 and the OI preregistration.', experiment_type: 'DATA_COLLECTION',
    expected_result: null, success_criterion: 'Complete daily partitions without gaps until the preregistered horizon.',
    start_date: '2026-10-06', target_date: null, status: 'COLLECTING', baseline: null, required_sample: null, conclusion: null,
    next_action: 'Daily 10:40 UTC collection.', github_refs: '.github/workflows/research-forward-schedule.yml; branch research-data/risk-regime-forward',
    data_source_table: 'github_risk_regime_forward' },
  { experiment_id: 'EXP-025', title: 'V1 source: Hyperliquid BTC OI (hloi)',
    research_question: 'Does adding 24h Hyperliquid BTC OI (price-confirmed) improve the V1 composite versus the composite without it?',
    purpose: 'Production V1 source since 2026-10-11 at the lowest weight tier (4 x 0.3, ~1% effective); evaluated against the composite recomputed without hloi.',
    experiment_type: 'PRODUCTION_SOURCE_EVALUATION', expected_result: null,
    success_criterion: 'Incremental association with forward BTC returns beyond the existing composite, out of sample, before any weight increase.',
    start_date: '2026-10-11', target_date: null, status: 'ACCUMULATING', baseline: 'V1 composite without hloi (recomputed from sources_json)',
    required_sample: null, conclusion: null,
    next_action: 'Accumulate hourly OI snapshots and V1 readings carrying hloi; review in EXP-005 and V1 /analysis before changing its weight.',
    github_refs: 'PulseWorker 32bd859 (/hl-oi); CryptoPulse 79dfc80 (hloi source)', data_source_table: 'hl_oi_snapshots' },
  { experiment_id: 'EXP-026', title: 'Candidate source: Binance BTC OI and positioning ratios',
    research_question: 'Do Binance OI and account/top-trader/taker ratios carry forward information for BTC beyond the V1 composite?',
    purpose: 'Roadmap candidate; collected daily via EXP-024. Exploratory OI rho -0.17 [-0.47, 0.17].', experiment_type: 'CANDIDATE_SOURCE',
    expected_result: null, success_criterion: 'Preregistered OI test (46c0d52b) on forward data.', start_date: '2026-10-08', target_date: null,
    status: 'COLLECTING', baseline: 'V1 composite', required_sample: null, conclusion: null,
    next_action: 'Keep collecting (EXP-024); evaluate at the preregistered horizon. Not weighted in V1.',
    github_refs: 'branch research-data/risk-regime-forward', data_source_table: 'github_risk_regime_forward' },
  { experiment_id: 'EXP-027', title: 'Candidate signal: Risk Regime Shock (GDELT + Hyperliquid stress)',
    research_question: 'Does a combined geopolitical-shock and market-stress signal anticipate risk-off regimes?',
    purpose: 'Roadmap candidate (Learning Candidate #1). Research so far: INSUFFICIENT DATA; components do not converge beyond chance.',
    experiment_type: 'CANDIDATE_SIGNAL', expected_result: null, success_criterion: 'A defined score that beats chance on forward data.',
    start_date: null, target_date: null, status: 'PROPOSED', baseline: 'V1 regime scorecard', required_sample: null, conclusion: null,
    next_action: 'The market component (rule rrs-v1, Hyperliquid cross-asset) is a V1 composite source since 2026-10-12 by owner decision (V1 COMPOSITE_WEIGHTS_CHANGELOG 2026-10-12-riskregime, weight 4 x 0.3); the combined GDELT + market signal is not built. Pre-register a forward evaluation of the stored rrs-v1 readings before any weight change.', github_refs: 'RISK_REGIME_SHOCK_RESEARCH.md (research branches); PulseWorker RISK_REGIME_SHOCK.md',
    data_source_table: null },
  { experiment_id: 'EXP-028', title: 'Candidate sources: Deribit DVOL and DeFiLlama USDT supply',
    research_question: 'Do BTC implied volatility (DVOL) and USDT supply growth carry forward information beyond the V1 composite?',
    purpose: 'Roadmap candidates from V1 improvement research Track B (DVOL rho -0.26, USDT supply rho -0.28, CIs include 0).',
    experiment_type: 'CANDIDATE_SOURCE', expected_result: null, success_criterion: 'Out-of-sample incremental association before any weighting.',
    start_date: null, target_date: null, status: 'COLLECTING', baseline: 'V1 composite', required_sample: null, conclusion: null,
    next_action: 'Hourly snapshots collected by the Pulse Worker (research_source_snapshots); evaluate once history exists. Not weighted in V1.',
    github_refs: 'PulseWorker research_source_snapshots', data_source_table: 'research_source_snapshots' },
];

const REGISTRY_DISPLAY_LABELS = {
  'EXP-005': 'EXP-005 · V1 Source / Coefficient Research (not Experiment 5)',
  'EXP-011': 'EXP-011 · Experiment 5 — Agentic Market Evidence',
};

const DAY_MS = 24 * 60 * 60 * 1000;

// Single number to compare against required_sample: EXP-004 reports
// per-horizon resolved counts (the bar is per horizon, so the minimum).
function registryProgressCount(sample) {
  if (Number.isFinite(sample)) return sample;
  if (sample && Array.isArray(sample.by_horizon) && sample.by_horizon.length) {
    return Math.min(...sample.by_horizon.map(h => h.resolved || 0));
  }
  return null;
}

// Linear projection from the observed rate since start; only when there is
// a start, a defined requirement and at least one unit of progress.
function registryEta(entry, progress, nowTs) {
  const required = entry.required_sample;
  if (!Number.isFinite(required)) return { estimable: false, reason: 'No required sample defined.' };
  if (progress == null) return { estimable: false, reason: 'No measurable progress count yet.' };
  if (progress >= required) return { estimable: true, reached: true, progress, required };
  const startTs = entry.observed_start_ts || (entry.start_date ? Date.parse(`${entry.start_date}T00:00:00Z`) : NaN);
  if (!Number.isFinite(startTs)) return { estimable: false, reason: 'No start date recorded.', progress, required };
  if (progress <= 0) return { estimable: false, reason: 'No progress yet, so no observed rate.', progress, required };
  const elapsedDays = (nowTs - startTs) / DAY_MS;
  if (elapsedDays < 3) return { estimable: false, reason: 'Fewer than 3 days of history.', progress, required };
  const ratePerDay = progress / elapsedDays;
  const etaTs = nowTs + ((required - progress) / ratePerDay) * DAY_MS;
  return { estimable: true, reached: false, progress, required, rate_per_day: Number(ratePerDay.toFixed(3)),
    eta_date: new Date(etaTs).toISOString().slice(0, 10), basis: 'Linear projection of the observed rate; not a commitment.' };
}

function decorateRegistryEntry(entry, live, hasProvider, nowTs) {
  const merged = { ...entry, ...live };
  const progress = registryProgressCount(merged.current_sample_size);
  merged.display_label = REGISTRY_DISPLAY_LABELS[entry.experiment_id] || `${entry.experiment_id} · ${entry.title}`;
  merged.registry_updated_ts = entry.updated_ts ?? null;
  merged.data_last_updated = hasProvider ? (live.last_updated ?? null) : null;
  merged.progress_count = progress;
  merged.eta = registryEta(merged, progress, nowTs);
  merged.suggested_status = (merged.status === 'ACCUMULATING' && merged.eta.reached) ? 'READY_FOR_ANALYSIS' : null;
  return merged;
}

async function getResearchLabRegistry(env, nowTs = Date.now()) {
  const rows = await env.DB.prepare(
    `SELECT experiment_id, title, research_question, purpose, experiment_type,
            expected_result, success_criterion, start_date, target_date, status,
            baseline, required_sample, conclusion, next_action, github_refs,
            data_source_table, created_ts, updated_ts
     FROM research_experiment_registry ORDER BY experiment_id ASC`
  ).all();
  const experiments = [];
  for (const row of (rows && rows.results) || []) {
    const provider = row.data_source_table ? LIVE_METRIC_PROVIDERS[row.data_source_table] : null;
    let live;
    if (!provider) {
      // No live data source registered at all -- this experiment has
      // genuinely not started accumulating data.
      live = {
        current_sample_size: 'NOT_STARTED',
        current_measured_result: 'NOT_AVAILABLE',
        oos_result: 'NOT_AVAILABLE',
        confidence_evidence_maturity: 'UNKNOWN',
        last_updated: row.updated_ts,
      };
    } else {
      try {
        live = await provider(env, row.required_sample);
      } catch (err) {
        // A live-metric provider failing (transient D1 error, a future
        // schema mismatch, etc.) must degrade ONLY this one experiment,
        // never the whole registry response -- see the adversarial audit
        // that found this endpoint previously returned HTTP 500 for
        // every experiment when just one provider threw. Deliberately
        // NOT_AVAILABLE here, not NOT_STARTED: this experiment HAS
        // started and has a live data source -- the honest claim is
        // "couldn't be computed right now", never "hasn't begun".
        live = {
          current_sample_size: 'NOT_AVAILABLE',
          current_measured_result: 'NOT_AVAILABLE',
          oos_result: 'NOT_AVAILABLE',
          confidence_evidence_maturity: 'UNKNOWN',
          last_updated: row.updated_ts,
        };
      }
    }
    experiments.push(decorateRegistryEntry({ ...row, registry_source: 'd1' }, live, !!provider, nowTs));
  }
  return { ok: true, experiments };
}

// ---- Evaluation dimensions: standalone outcome vs pool contribution (2026-10-12) ----
// Two independent questions per experiment, never derived from each other:
//   standalone_evaluations -- did the experiment's own frozen hypothesis/plan show value?
//   pool_component / pool_evaluations -- does its component add value to a defined pool?
// Rows come from research_standalone_evaluations / research_pool_evaluations (migration 0022, append-only,
// NOT applied as of this change) plus the code-defined records below, which state today's truthful position.
// No pool protocol is approved, so no record here is conclusive; readers (CryptoPulseV3 api/pool.js) re-check
// every conclusive claim against an approved protocol before showing it. Additive fields only: clients that
// ignore them see exactly the previous payload.
const EVAL_RECORDED_TS = 1791763200000; // 2026-10-12T00:00:00Z
const EVAL_RECORDED_BY = 'Research audit 2026-10-12 (read-only; no production D1 access)';
const CODE_EVALUATION_RECORDS = {
  'EXP-004': {
    standalone: [{
      record_id: 'code:EXP-004:standalone:1', evaluation_version: 'exp004-standalone-v1',
      spec_ref: '.ai/migrations/0010_research_experiment_registry.sql (EXP-004 success_criterion)',
      spec_sha256: '902fe68e5523a8fd018033610f6969106b88a0ad8542d0f211d60a276acf9aa2', plan_sha256: null,
      evaluation_status: 'BLOCKED', scientific_outcome: null,
      reason: 'The frozen criterion requires a pre-registered, out-of-sample-validated improvement over both the always-UP and persistence baselines, replicated. No pre-registered out-of-sample test (split, test statistic, alpha) exists in the repository, and the resolved forecasts exist only in production D1 (experiment_4_timesfm), which this evaluation is not authorized to read. Meeting the 30-per-horizon floor is eligibility, not success.',
      sample: { count: null, required: 30, meaning: 'progress_count = the minimum, across the 12h and 24h horizons, of resolved forecasts; required 30 is a heuristic floor, not a statistical threshold' },
      window: null, out_of_sample: null, baseline: 'Always-UP and last-tick persistence on the identical resolved rows',
      metrics: null, uncertainty: null,
      checks: ['Frozen criterion read from migration 0010 (file sha256 above); production row not re-read.',
        'Sample meaning verified in worker.js registryProgressCount (minimum resolved per horizon).'],
      limitations: ['No pre-registered evaluation plan to execute; one must be frozen before any outcome can be recorded.'],
      evaluator_version: null,
      evidence_refs: ['.github/workflows/exp004-timesfm.yml', 'exp004-timesfm/run_experiment.py', 'https://github.com/quiquandon-oss/PulseWorkerV2/actions/runs/38146570056'],
      recorded_ts: EVAL_RECORDED_TS, recorded_by: EVAL_RECORDED_BY,
    }],
    component: { component_id: 'timesfm_btc_direction', provenance: 'experiment_4_timesfm (TimesFM 2.5 BTC 12h/24h direction forecasts, exp004-timesfm.yml)',
      description: 'TimesFM BTC direction forecast as a possible pool member' },
    pool: [{
      record_id: 'code:EXP-004:pool:1', pool_state: 'CANDIDATE',
      reason: 'Designated as a candidate for a future pool test: a price-only forecast that may carry information the existing predictors lack. Not evidence of value; no approved pool protocol or pool definition exists yet.',
      recorded_ts: EVAL_RECORDED_TS, recorded_by: EVAL_RECORDED_BY,
    }],
  },
  'EXP-005': {
    standalone: [{
      record_id: 'code:EXP-005:standalone:1', evaluation_version: 'exp005-standalone-v1',
      spec_ref: '.ai/migrations/0011_exp005_activation.sql (EXP-005 success_criterion)',
      spec_sha256: '505a18cb296348d77a6790e8e16ad9cea6c2cc74995cfa3a6e7c1b122152ddbe', plan_sha256: null,
      evaluation_status: 'BLOCKED', scientific_outcome: null,
      reason: 'The frozen criterion needs, for one source/horizon pair, STATISTICALLY_SIGNIFICANT (multiple-testing corrected) AND IMPROVED out-of-sample in every one of at least 4 independent weekly runs. The per-pair results are stored only in production D1 (research_analyses); the job logs carry only a run-level flag (candidate_signal_observed = any pair in that run), not the per-pair conjunction. No authorized production read is available.',
      sample: { count: null, required: 4, meaning: 'progress_count = stored weekly analysis runs (research_analyses subject EXP-005:source_effectiveness)' },
      window: null, out_of_sample: null, baseline: 'V1 composite (OOS RMSE)',
      metrics: null, uncertainty: null,
      checks: ['Successful runs: 2026-09-20 (manual, 35518327769), 2026-09-21 (35618503269), 2026-09-28 (36455604682), 2026-10-05 (37348747944).',
        'Runs of 2026-09-28 and 2026-10-05 each read 500 V1 history rows (V1 keeps only the latest 500).'],
      limitations: ['Independence: the 2026-09-20 manual run and the 2026-09-21 run are one day apart and analyse almost the same rows, so at most 3 of the 4 counted runs are independent weekly windows.',
        'Window: each run analyses the latest 500 history rows, narrower than the 90-day ceiling; consecutive weekly windows can overlap.',
        'Research-only: no result may change V1 weights or coefficients.'],
      evaluator_version: null,
      evidence_refs: ['.github/workflows/exp005-source-effectiveness.yml', 'exp005-source-effectiveness/run_experiment.py', 'https://github.com/quiquandon-oss/PulseWorkerV2/actions/runs/37348747944'],
      recorded_ts: EVAL_RECORDED_TS, recorded_by: EVAL_RECORDED_BY,
    }],
    component: { component_id: 'v1_source_signals', provenance: 'V1 history.sources_json per-source scores (read by exp005-source-effectiveness)',
      description: 'Individual V1 sources as possible pool members beyond the V1 composite' },
    pool: [{
      record_id: 'code:EXP-005:pool:1', pool_state: 'CANDIDATE',
      reason: 'Individual V1 sources are candidates for a future pool test whatever the standalone outcome. Not evidence of value; no approved pool protocol exists, and EXP-005 stays research-only.',
      recorded_ts: EVAL_RECORDED_TS, recorded_by: EVAL_RECORDED_BY,
    }],
  },
  'EXP-009': {
    standalone: [{
      record_id: 'code:EXP-009:standalone:1', evaluation_version: 'exp009-milestone-v1',
      spec_ref: '.ai/migrations/0012_exp009_activation.sql (EXP-009 success_criterion)',
      spec_sha256: 'c09fa284e1397c3ee9a80616c6109a720e2d4fa381db2a2e9208b6f0bf29c1eb', plan_sha256: null,
      evaluation_status: 'BLOCKED', scientific_outcome: 'NOT_APPLICABLE',
      reason: 'EXP-009 is an evidence-accumulation and schema-validation phase, not a hypothesis test, so it has no scientific outcome. Its milestone (4 batches with stable, well-formed output) can only be checked against the stored batches in production D1 (research_analyses), which this evaluation is not authorized to read.',
      sample: { count: null, required: 4, meaning: 'progress_count = stored weekly/event batches (research_analyses subject for EXP-009)' },
      window: null, out_of_sample: null, baseline: null, metrics: null, uncertainty: null,
      checks: ['Successful runs: 2026-09-21 (35623472245), 2026-09-26 (manual, 36263164241), 2026-09-28 (36461372182), 2026-10-05 (37359971398).'],
      limitations: ['One of the four batches came from a manual run between two weekly runs.'],
      evaluator_version: null,
      evidence_refs: ['.github/workflows/exp009-event-source-evidence.yml', 'exp009-event-source-evidence/run_experiment.py'],
      recorded_ts: EVAL_RECORDED_TS, recorded_by: EVAL_RECORDED_BY,
    }],
    component: null,
    pool: [{
      record_id: 'code:EXP-009:pool:1', pool_state: 'NOT_TESTED',
      reason: 'EXP-009 produces descriptive event/source evidence, not a predictive component, so it is not designated for a pool test.',
      recorded_ts: EVAL_RECORDED_TS, recorded_by: EVAL_RECORDED_BY,
    }],
  },
};

function parseJsonColumn(v, fallback = null) {
  if (v == null) return fallback;
  try { return JSON.parse(v); } catch (_) { return fallback; }
}

// D1 rows of migration 0022, grouped by experiment. A missing table (migration not applied) is the expected
// state today and yields no rows; any other error is reported, never turned into an outcome.
async function loadEvaluationRows(env) {
  const out = { standalone: {}, pool: {}, tables: 'PRESENT', error: null };
  const read = async (sql) => { const r = await env.DB.prepare(sql).all(); return (r && r.results) || []; };
  try {
    for (const r of await read('SELECT * FROM research_standalone_evaluations ORDER BY recorded_ts ASC, record_id ASC')) {
      (out.standalone[r.experiment_id] ||= []).push({
        record_id: `d1:${r.record_id}`, evaluation_version: r.evaluation_version, spec_ref: r.spec_ref, spec_sha256: r.spec_sha256,
        plan_sha256: r.plan_sha256, evaluation_status: r.evaluation_status, scientific_outcome: r.scientific_outcome, reason: r.reason,
        sample: parseJsonColumn(r.sample_json), window: r.window_start_ts != null ? { start_ts: r.window_start_ts, end_ts: r.window_end_ts } : null,
        out_of_sample: r.out_of_sample == null ? null : r.out_of_sample === 1, baseline: r.baseline,
        metrics: parseJsonColumn(r.metrics_json), uncertainty: parseJsonColumn(r.uncertainty_json),
        checks: parseJsonColumn(r.checks_json, []), limitations: parseJsonColumn(r.limitations_json, []),
        evaluator_version: r.evaluator_version, evidence_refs: parseJsonColumn(r.evidence_refs_json, []), evidence_sha256: r.evidence_sha256,
        recorded_ts: r.recorded_ts, recorded_by: r.recorded_by, supersedes_id: r.supersedes_id, record_source: 'd1',
      });
    }
    for (const r of await read('SELECT * FROM research_pool_evaluations ORDER BY recorded_ts ASC, record_id ASC')) {
      (out.pool[r.experiment_id] ||= []).push({
        record_id: `d1:${r.record_id}`, component_id: r.component_id, component_provenance: r.component_provenance,
        pool: r.pool_id ? { pool_id: r.pool_id, version: r.pool_version } : null, pool_state: r.pool_state, reason: r.reason,
        protocol: r.protocol_id ? { protocol_id: r.protocol_id, sha256: r.protocol_sha256 } : null, evaluator_version: r.evaluator_version,
        window: r.window_start_ts != null ? { start_ts: r.window_start_ts, end_ts: r.window_end_ts } : null,
        out_of_sample: r.out_of_sample == null ? null : r.out_of_sample === 1,
        eligible: { baseline_n: r.baseline_n, candidate_n: r.candidate_n, overlap_n: r.overlap_n, composition_change: r.composition_change },
        baseline_metrics: parseJsonColumn(r.baseline_metrics_json), candidate_metrics: parseJsonColumn(r.candidate_metrics_json),
        incremental: parseJsonColumn(r.incremental_json), uncertainty: parseJsonColumn(r.uncertainty_json),
        evidence_refs: parseJsonColumn(r.evidence_refs_json, []), evidence_sha256: r.evidence_sha256,
        recorded_ts: r.recorded_ts, recorded_by: r.recorded_by, supersedes_id: r.supersedes_id, record_source: 'd1',
      });
    }
  } catch (err) {
    const msg = String(err && err.message || err);
    if (/no such table/i.test(msg)) return { standalone: {}, pool: {}, tables: 'NOT_PRESENT', error: null };
    return { standalone: {}, pool: {}, tables: 'UNAVAILABLE', error: msg.slice(0, 200) };
  }
  return out;
}

// Adds the two dimensions to each entry in place. pool_evaluations is attached to every entry (no record means
// no valid pool evaluation exists: NOT_TESTED); standalone_evaluations only where a record exists, so an
// experiment without one stays "not reported" rather than gaining an invented status.
function attachEvaluationDimensions(experiments, rows) {
  for (const e of experiments) {
    const code = CODE_EVALUATION_RECORDS[e.experiment_id] || null;
    const addenda = (typeof CODE_EVALUATION_ADDENDA !== 'undefined' && CODE_EVALUATION_ADDENDA[e.experiment_id]) || [];
    const standalone = [...((code && code.standalone) || []).map(r => ({ ...r, record_source: 'code' })),
      ...addenda.map(r => ({ ...r, record_source: 'code' })), ...(rows.standalone[e.experiment_id] || [])];
    if (standalone.length) e.standalone_evaluations = standalone;
    const pool = [...((code && code.pool) || []).map(r => ({ ...r, record_source: 'code' })), ...(rows.pool[e.experiment_id] || [])];
    e.pool_evaluations = pool;
    const lastD1 = (rows.pool[e.experiment_id] || []).slice(-1)[0];
    e.pool_component = lastD1 ? { component_id: lastD1.component_id, provenance: lastD1.component_provenance, description: null }
      : (code && code.component) || null;
  }
  return experiments;
}

// /api/research-lab/registry: the D1 registry plus the code-defined entries
// above (a D1 row with the same id wins), sorted by id.
async function getUnifiedResearchRegistry(env, nowTs = Date.now()) {
  const { experiments } = await getResearchLabRegistry(env, nowTs);
  const d1Ids = new Set(experiments.map(e => e.experiment_id));
  for (const entry of CODE_REGISTRY_ENTRIES) {
    if (d1Ids.has(entry.experiment_id)) continue;
    const provider = entry.data_source_table ? CODE_LIVE_METRIC_PROVIDERS[entry.data_source_table] : null;
    let live = { current_sample_size: 'NOT_STARTED', current_measured_result: 'NOT_AVAILABLE', oos_result: 'NOT_AVAILABLE',
      confidence_evidence_maturity: 'UNKNOWN', last_updated: null };
    if (provider) {
      try { live = await provider(env, entry.required_sample); }
      catch (err) {
        live = { current_sample_size: 'NOT_AVAILABLE', current_measured_result: 'NOT_AVAILABLE', oos_result: 'NOT_AVAILABLE',
          confidence_evidence_maturity: 'UNKNOWN', last_updated: null, live_error: String(err).slice(0, 200) };
      }
    }
    experiments.push(decorateRegistryEntry({ ...entry, registry_source: 'code', created_ts: null, updated_ts: null }, live, !!provider, nowTs));
  }
  experiments.sort((a, b) => a.experiment_id.localeCompare(b.experiment_id));
  const evalRows = await loadEvaluationRows(env);
  attachEvaluationDimensions(experiments, evalRows);
  attachDecisionState(experiments);
  return { ok: true, generated_ts: nowTs, experiments,
    evaluation_dimensions: { tables: evalRows.tables, error: evalRows.error, approved_pool_protocols: [] },
    decision_model: { version: DECISION_MODEL_VERSION, states: DECISION_STATE_LABELS,
      global_owner_directives: GLOBAL_OWNER_DIRECTIVES.map((k) => ({ key: k, ...OWNER_DIRECTIVES[k] })) } };
}

// ---- Decision state (2026-10-31): one display model for every frontend ----
// Each registry entry gains `decision`, derived from registry fields and the code records below, so V2 and V3
// show the same state instead of each re-deriving it. Rules, in order:
//   1. An owner decision record (OWNER_DECISION_RECORDS) or a registry status of REJECTED/RETIRED is the ONLY
//      source of REJECTED / IMPLEMENTED_*. A proposal never produces a decided state.
//   2. Registry PROPOSED / STAGING_ONLY / ON_DEMAND_AUDIT map to their own states.
//   3. The latest standalone evaluation: BLOCKED -> BLOCKED; a scientific outcome -> EVALUATED_DECISION_PENDING.
//   4. Sample at or above required_sample -> READY_FOR_EVALUATION (eligibility, never success).
//   5. Otherwise COLLECTING.
// Proposals and known production use are attached separately and never change the state.
const DECISION_MODEL_VERSION = 'decision-state-v1';
const DECISION_STATE_LABELS = {
  PROPOSED: 'Proposed, not started', COLLECTING: 'Collecting', READY_FOR_EVALUATION: 'Ready for evaluation',
  BLOCKED: 'Blocked', EVALUATED_DECISION_PENDING: 'Evaluated, decision pending', REJECTED: 'Rejected',
  IMPLEMENTED_RESEARCH_ONLY: 'Implemented, research only', IMPLEMENTED_PRODUCTION: 'Implemented, production',
  STAGING_ONLY: 'Staging only', ON_DEMAND: 'On-demand audit',
};
// Owner decisions. Added by a reviewed commit per decision; none is recorded yet.
// Shape: { decision: 'REJECTED'|'IMPLEMENTED_RESEARCH_ONLY'|'IMPLEMENTED_PRODUCTION', decided_ts, decided_by, rationale, evidence_ref }
const OWNER_DECISION_RECORDS = {};
// Owner directives: policy rulings by the owner that govern HOW an experiment may proceed. Unlike
// OWNER_DECISION_RECORDS they never produce a decided state (REJECTED / IMPLEMENTED_*) and never change `state`;
// they are attached as `decision.owner_directives`. Approved by the owner on 2026-10-31 (H1-H4 of the portfolio
// review, approved as written); each experiment lists the directives that apply to it.
const OWNER_DIRECTIVES_20261031 = { decided_ts: 1793404800000, decided_by: 'Owner', approved_as: 'H1-H4 of research/evaluations/2026-10-31-portfolio.md, approved as written on 2026-10-31' };
const OWNER_DIRECTIVES = {
  'H1-WAIT-POST-SEAL': { ...OWNER_DIRECTIVES_20261031, id: 'H1', directive: 'WAIT_FOR_POST_SEAL',
    text: 'Predictive-performance evaluation stays blocked until the evaluation window is entirely after the seal (2026-10-09T21:00Z).' },
  'H1-STRUCTURAL-ONLY': { ...OWNER_DIRECTIVES_20261031, id: 'H1', directive: 'STRUCTURAL_CHECK_ALLOWED',
    text: 'Structural checks only (schema, duplicates, labels, temporal integrity), with no predictive conclusion. If a check cannot be isolated from sealed outcomes, it stays blocked.' },
  'H2-PREREGISTER': { ...OWNER_DIRECTIVES_20261031, id: 'H2', directive: 'PREREGISTER_BEFORE_CLAIM',
    text: 'A frozen prospective plan (metric, comparison, test, alpha, multiplicity, and a sample size derived from a stated minimum effect and power) is required before any data supports a performance claim. No sample size is invented to unblock the registry; frozen plans are not changed to fit results.' },
  'H2-PRODUCTION-VALIDATION': { ...OWNER_DIRECTIVES_20261031, id: 'H2', directive: 'PROSPECTIVE_VALIDATION_OF_PRODUCTION_USE',
    text: 'Priority: the plan validates the existing production use prospectively. The production decision stays as recorded and its weight is not changed by this directive.' },
  'H2-SCOPE-MARKET-COMPONENT': { ...OWNER_DIRECTIVES_20261031, id: 'H2', directive: 'SCOPE_MARKET_COMPONENT_ONLY',
    text: 'Only the market component (rrs-v1) is live; the combined GDELT + market signal was never built and is not evaluated as if it were.' },
  'H3-EVENT-TRIGGER': { ...OWNER_DIRECTIVES_20261031, id: 'H3', directive: 'ADD_EVENT_DETECTION_TRIGGER',
    text: 'Event Detection gets a second, reliable trigger (Worker hourly cron, GitHub schedule kept as fallback), deduplicated, verified by executed runs and data freshness. Detector logic and production weights unchanged.' },
  'H4-STAGE7-STAGING': { ...OWNER_DIRECTIVES_20261031, id: 'H4', directive: 'FINISH_IN_STAGING',
    text: 'Finish Stage 7 in staging against explicit acceptance criteria (staging validation, migration readiness, human approval controls, documented rollback). Production migrations need separate explicit authorization.' },
  'H4-EXP011-PRS-BLOCKED': { ...OWNER_DIRECTIVES_20261031, id: 'H4', directive: 'PRS_BLOCKED_PENDING_PLAN',
    text: 'PRs #83/#84 stay blocked until a prospective plan and a seal-safe evidence path exist; they may be reviewed for collection and evidence integrity only.' },
};
const OWNER_DIRECTIVE_RECORDS = {
  'EXP-002': ['H1-WAIT-POST-SEAL', 'H2-PREREGISTER'],
  'EXP-005': ['H1-WAIT-POST-SEAL'],
  'EXP-009': ['H1-STRUCTURAL-ONLY'],
  'EXP-010': ['H1-STRUCTURAL-ONLY'],
  'EXP-011': ['H1-WAIT-POST-SEAL', 'H2-PREREGISTER', 'H4-EXP011-PRS-BLOCKED'],
  'EXP-012': ['H4-STAGE7-STAGING'],
  'EXP-025': ['H2-PREREGISTER', 'H2-PRODUCTION-VALIDATION'],
  'EXP-027': ['H2-PREREGISTER', 'H2-PRODUCTION-VALIDATION', 'H2-SCOPE-MARKET-COMPONENT'],
  'EXP-028': ['H2-PREREGISTER'],
};
const GLOBAL_OWNER_DIRECTIVES = ['H3-EVENT-TRIGGER'];
// Portfolio recommendations (review of 2026-10-31). Shown as the `proposal`, never as a decision; the owner decides.
// Actions: CONTINUE, EVALUATE_NOW, PAUSE, CLOSE_OR_REJECT_PROPOSED, DEFER, BLOCKED.
const PORTFOLIO_REVIEW = { proposed_ts: 1793404800000, proposed_by: 'Portfolio review 2026-10-31 (read-only evidence)',
  evidence_ref: 'research/evaluations/2026-10-31-portfolio.md' };
const rec = (proposal, basis, next_checkpoint) => ({ proposal, basis, next_checkpoint, ...PORTFOLIO_REVIEW });
const PROPOSED_DECISION_RECORDS = {
  'EXP-001': rec('DEFER', 'Descriptive audit with no hypothesis; nothing is scheduled, so it costs nothing until run on demand.', 'When an anomaly question needs it.'),
  'EXP-002': rec('CONTINUE', 'Owner decisions H1/H2 (2026-10-31): a prospective plan is frozen (paired shadow vs production calls on pairs that differ, non-overlapping windows, exact sign test); rows before 2026-11-01, including the sealed period, are excluded.', 'One analysis at 111 kept informative pairs per horizon from 2026-11-01; count reviewed after the first month.'),
  'EXP-003': rec('CONTINUE', 'The 2026-10-31 REJECT proposal is withdrawn: it compared momentum with the stored production lca_score, which is the best variant\'s LCA, not the chosen variant\'s. On the registered reading (same-row scores) momentum ranked above the production choice in 15 of 34 unique post-seal decisions (12h 10/17, 24h 5/17; 8 ties). A prospective sign test is now frozen.', 'First analysis at 60 non-tied unique decisions per horizon from 2026-11-01 (about 2 months).'),
  'EXP-004': rec('CONTINUE', 'No demonstrated skill or harm on 19 paired post-seal origins per horizon (descriptive). The retrospective sample cannot support a confirmatory test; a prospective plan is now frozen.', 'First analysis at 100 resolved origins per horizon from 2026-11-01 (about mid-February 2027).'),
  'EXP-005': rec('BLOCKED', 'Owner decision H1 (2026-10-31): wait for fully post-seal windows. Evaluation windows (latest ~500 V1 history rows, about 90 days) overlap the sealed period until about January 2027, and consecutive weekly windows overlap.', 'First fully post-seal window about 2027-01-07; independence (non-overlapping windows) to be fixed in a plan before then.'),
  'EXP-006': rec('DEFER', 'No hypothesis, baseline or criterion is defined; depends on an EXP-005 candidate that does not yet exist.', 'After EXP-005 produces an evidence-worthy candidate.'),
  'EXP-007': rec('DEFER', 'No protocol; needs V4 signal data that is not federated with the V2 database.', 'When a comparison protocol and data path are defined.'),
  'EXP-008': rec('CONTINUE', 'Research-only collection is live with the real amazon/chronos-2 model (first run 2026-10-31, paired with TimesFM origins). Plan frozen before any confirmatory observation.', 'First analysis at 100 paired origins per horizon from 2026-11-01.'),
  'EXP-009': rec('PAUSE', 'Owner decision H1 (2026-10-31), structural checks only: the structural part of the milestone is met (7/7 batches valid, 6 independent, run 41195825460). Label reachability cannot be checked until a batch window is fully post-seal (about 2027-01-07), and more weekly runs before then add nothing checkable.', 'Owner: pause the weekly run until about 2027-01-07, then one post-seal run for label reachability.'),
  'EXP-010': rec('PAUSE', 'As EXP-009 (H1 structural check met: 6/6 runs valid, 6 independent); its registry next_action is stale.', 'As EXP-009.'),
  'EXP-011': rec('BLOCKED', 'Owner decisions H1/H2/H4 (2026-10-31): plan frozen (exact binomial, 210 decisions after production activation), but the pipeline is not active in production and PRs #83/#84 stay blocked until a seal-safe evidence path exists.', 'Owner: activation after a seal-safe evidence path is reviewed.'),
  'EXP-012': rec('CONTINUE', 'Owner decision H4 (2026-10-31): finish Stage 7 against explicit acceptance criteria; production changes need separate authorization. Finding: Stage 7 is already active in production through the learning loop, and PR #82 as written would switch it off (its STAGE7_ENABLED gate fails 8 learning-loop tests on current main).', 'Owner: port #82\'s remaining safety fixes onto main without the production kill switch, or close #82 as superseded (research/evaluations/2026-10-31-stage7-finish-line.md).'),
  'EXP-023': rec('CONTINUE', 'Pre-registered checkpoint 60 events (>= 25 per direction); 4 so far, all DOWN. A small sample is not a reason to reject.', 'Early November: confirm the October Binance funding archive arrives (F3/F4); next count review monthly.'),
  'EXP-024': rec('CONTINUE', 'Shared forward collector: feeds EXP-023 (funding variants), EXP-026 (OI) and the research archive. Stopping it would break three dependants.', 'Monthly completeness check.'),
  'EXP-025': rec('CONTINUE', 'Owner decision H2 (2026-10-31): prospective validation of the existing production use is frozen (daily partial association with the 24h BTC return given the V1 composite). Production decision and weight unchanged.', 'One analysis at 195 daily units from 2026-11-01 (about 2027-05-15).'),
  'EXP-026': rec('CONTINUE', 'Pre-registered OI test 46c0d52b exists; collection via EXP-024 is healthy (22 complete days).', 'At the pre-registered horizon.'),
  'EXP-027': rec('CONTINUE', 'Owner decision H2 (2026-10-31): scoped to the market component (rrs-v1) in production since 2026-10-12; its prospective validation is frozen. The combined GDELT + market signal was never built and is not evaluated.', 'One analysis at 195 daily units from 2026-11-01 (about 2027-05-15).'),
  'EXP-028': rec('CONTINUE', 'Owner decision H2 (2026-10-31): plan frozen (daily partial association of DVOL and USDT supply with the 24h BTC return given the V1 composite, Holm over 2).', 'One analysis at 236 daily units per source from 2026-11-01 (about 2027-06-25).'),
};
// Production use that exists outside the registry, with the owner decision that put it there. Shown separately from the
// experiment's own decision state: production use is not an experiment outcome.
const PRODUCTION_USE_RECORDS = {
  'EXP-025': { where: 'V1 composite source "hloi" (Hyperliquid BTC OI), default weight 4 x confidence 0.3', since: '2026-10-11', decision_recorded: true,
    decision_ref: 'CryptoPulse index.html COMPOSITE_WEIGHTS_CHANGELOG 2026-10-11-hloi: "Owner prioritised Hyperliquid OI for production"',
    note: 'Browser settings can override the default weight per viewer.' },
  'EXP-027': { where: 'V1 composite source "riskregime" (rule rrs-v1, market component only), default weight 4 x confidence 0.3', since: '2026-10-12', decision_recorded: true,
    decision_ref: 'CryptoPulse index.html COMPOSITE_WEIGHTS_CHANGELOG 2026-10-12-riskregime: "Owner decision to integrate Risk Regime Shock in V1"',
    note: 'The combined GDELT + market signal registered as EXP-027 is not built; only the market component is in production.' },
};
// Collection verified outside the registry row (the D1 row is stale until updated by a migration).
const COLLECTION_EVIDENCE_RECORDS = {
  'EXP-027': { active_since: '2026-10-12', evidence_ref: 'V1 history sources_json riskregime (rrs-v1), CryptoPulse COMPOSITE_WEIGHTS_CHANGELOG 2026-10-12-riskregime' },
  'EXP-008': { active_since: '2026-10-31', evidence_ref: 'research-data/exp008-chronos (first run 41175040652)', registry_status_stale: true },
};
// Registry contradictions that are known and not yet fixed at their source.
const REGISTRY_CONFLICTS = {
  'EXP-012': ['Registry says STAGING_ONLY and "production migration 0016 not applied", but on 2026-10-31 production /api/research-lab/stage7-overview reported activated with 10 requests and /api/learning/market stage7_available: true (research/evaluations/2026-10-31-stage7-finish-line.md).'],
  'EXP-027': ['Registry status is PROPOSED, but its market component (rrs-v1) has been a V1 production source, with readings stored hourly, since 2026-10-12.'],
  'EXP-003': ['selection_decisions_momentum logs some decisions twice (6 duplicate (horizon, prediction_ts) rows after the seal); evaluations must deduplicate.',
    'The stored production_chosen_lca column is the best variant\'s LCA, not the chosen variant\'s; compare with the same row\'s scores_json.'],
  'EXP-008': ['D1 registry status is PROPOSED, but research collection has run since 2026-10-31 (research-data/exp008-chronos).'],
  'EXP-009': ['Registry next_action still says to wire a data source "once the first real run exists"; 7 runs exist.'],
  'EXP-010': ['Registry next_action still says to wire a data source "once the first real run exists"; 6 runs exist.'],
};
// Evaluation records appended by the 2026-10-31 review. Append-only: earlier records stay; the latest drives the state.
// spec_sha256 is the sha256 of the spec file, or, for code-defined registry entries, of the registered success_criterion text.
const EVAL_RECORDED_TS_20261031 = 1793404800000;
const EVAL_RECORDED_BY_20261031 = 'Portfolio review 2026-10-31 (read-only; post-seal rows only)';
const PLAN_REF = 'research/plans/2026-11-01-prospective-evaluation-plans.md';
const PLAN_SHA = '4d82c697e4d37c9ee1a68cd0f5e856afd9f56d0dff749c56b28904b8a33938ff';
const PLAN_H2_REF = 'research/plans/2026-11-01-prospective-plans-h2.md';
const PLAN_H2_SHA = 'ac8c9780730844c1cf22fa0efddf6748ffef8a03c4b107c8a07cf57973443df8';
const H2_RECORDED_BY = 'Prospective plans under owner decision H2 (2026-10-31)';
const evalRec = (id, n, o) => ({ record_id: `code:${id}:standalone:${n}`, recorded_ts: EVAL_RECORDED_TS_20261031, recorded_by: EVAL_RECORDED_BY_20261031,
  plan_sha256: null, window: null, out_of_sample: null, metrics: null, uncertainty: null, checks: [], limitations: [], evaluator_version: null, ...o });
const STRUCTURAL_CHECK_RUN = 'https://github.com/quiquandon-oss/PulseWorkerV2/actions/runs/41195825460';
const STRUCTURAL_CHECK_BY = 'Seal-safe structural check under owner decision H1 (2026-10-31)';
const CODE_EVALUATION_ADDENDA = {
  'EXP-009': [evalRec('EXP-009', 2, { recorded_by: STRUCTURAL_CHECK_BY, evaluation_version: 'exp009-structural-v1', spec_ref: '.ai/migrations/0012_exp009_activation.sql (EXP-009 success_criterion)',
    spec_sha256: 'c09fa284e1397c3ee9a80616c6109a720e2d4fa381db2a2e9208b6f0bf29c1eb', evaluation_status: 'BLOCKED', scientific_outcome: 'NOT_APPLICABLE',
    reason: 'Structural part of the milestone MET on 2026-10-31: all 7 stored weekly batches pass every structural invariant (schema, no duplicate event/source rows, events inside the window, labels in the declared set, sample size), 6 of them independent weekly runs (one re-run 2 days after another). Label reachability, also part of the registered milestone, is not checked on batches whose windows overlap the seal (H1); no batch is fully post-seal until about 2027-01-07. No predictive conclusion.',
    sample: { count: 7, required: 4, meaning: 'stored weekly batches (6 independent)' }, baseline: null,
    metrics: { n_batches: 7, n_valid: 7, n_independent_valid: 6, n_fully_post_seal: 0, structural_part: 'MET', label_reachability: 'NOT_CHECKED_ON_SEAL_OVERLAPPING_BATCHES' },
    evaluator_version: 'research/structural_check_exp009_010.py structural-v1', evidence_refs: [STRUCTURAL_CHECK_RUN] })],
  'EXP-025': [evalRec('EXP-025', 1, { recorded_by: H2_RECORDED_BY, evaluation_version: 'exp025-prospective-v1', spec_ref: PLAN_H2_REF + ' (A. EXP-025)', spec_sha256: PLAN_H2_SHA, plan_sha256: PLAN_H2_SHA,
    evaluation_status: 'NOT_RUN', scientific_outcome: null,
    reason: 'Prospective validation of existing production use, frozen 2026-10-31 (H2): Spearman partial correlation of the daily 00:00 UTC hloi score with the next 24h BTC log return given the V1 composite, from 2026-11-01; one analysis at 195 daily units (minimum |partial rho| 0.20, power 0.80, alpha 0.05). The production decision and weight are unchanged.',
    sample: { count: null, required: 195, meaning: 'daily units (00:00 UTC V1 reading, resolved 24h return) since 2026-11-01' }, baseline: 'V1 composite (covariate)',
    evaluator_version: null, limitations: ['Evaluator committed before the checkpoint (earliest about 2027-05-15).'], evidence_refs: [PLAN_H2_REF] })],
  'EXP-027': [evalRec('EXP-027', 1, { recorded_by: H2_RECORDED_BY, evaluation_version: 'exp027-market-prospective-v1', spec_ref: PLAN_H2_REF + ' (A. EXP-027)', spec_sha256: PLAN_H2_SHA, plan_sha256: PLAN_H2_SHA,
    evaluation_status: 'NOT_RUN', scientific_outcome: null,
    reason: 'Market component (rrs-v1) only, frozen 2026-10-31 (H2): Spearman partial correlation of the daily 00:00 UTC riskregime score with the next 24h BTC log return given the V1 composite, from 2026-11-01; one analysis at 195 daily units. The combined GDELT + market signal was never built and is not evaluated. The production decision and weight are unchanged.',
    sample: { count: null, required: 195, meaning: 'daily units (00:00 UTC V1 reading, resolved 24h return) since 2026-11-01' }, baseline: 'V1 composite (covariate)',
    evaluator_version: null, limitations: ['Evaluator committed before the checkpoint (earliest about 2027-05-15).'], evidence_refs: [PLAN_H2_REF] })],
  'EXP-028': [evalRec('EXP-028', 1, { recorded_by: H2_RECORDED_BY, evaluation_version: 'exp028-prospective-v1', spec_ref: PLAN_H2_REF + ' (A. EXP-028)', spec_sha256: PLAN_H2_SHA, plan_sha256: PLAN_H2_SHA,
    evaluation_status: 'NOT_RUN', scientific_outcome: null,
    reason: 'Frozen 2026-10-31 (H2): Spearman partial correlation of daily DVOL and USDT-supply values with the next 24h BTC log return given the V1 composite, from 2026-11-01, Holm over the 2 sources; one analysis at 236 daily units each.',
    sample: { count: null, required: 236, meaning: 'daily units per source since 2026-11-01' }, baseline: 'V1 composite (covariate)',
    evaluator_version: null, limitations: ['Evaluator committed before the checkpoint (earliest about 2027-06-25).'], evidence_refs: [PLAN_H2_REF] })],
  'EXP-002': [evalRec('EXP-002', 1, { evaluation_version: 'exp002-standalone-v1', spec_ref: 'worker.js CODE_REGISTRY_ENTRIES (EXP-002 success_criterion)',
    spec_sha256: 'b002b134605da5c343016151ea06e5d532a39adea8406d973ba6e0b8c97eec53', evaluation_status: 'BLOCKED', scientific_outcome: null,
    reason: 'No required sample or decision rule is registered for "shadow choices outperform production choices". /research/anomaly-gate aggregates every logged row, including the sealed period, so no post-seal-only evaluation route exists yet.',
    sample: { count: null, required: null, meaning: 'logged shadow decisions (selection_decisions_anomaly)' }, baseline: 'Production selection_decisions',
    limitations: ['Unblock: pre-register a sample size and test, then evaluate only rows logged after the rule is frozen.'], evidence_refs: ['research/evaluations/2026-10-31-portfolio.md'] }),
    evalRec('EXP-002', 2, { recorded_by: H2_RECORDED_BY, evaluation_version: 'exp002-prospective-v1', spec_ref: PLAN_H2_REF + ' (B. EXP-002)', spec_sha256: PLAN_H2_SHA, plan_sha256: PLAN_H2_SHA,
      evaluation_status: 'NOT_RUN', scientific_outcome: null,
      reason: 'Prospective plan frozen 2026-10-31 (H2): shadow vs production call on pairs from 2026-11-01 whose calls differ, non-overlapping windows per horizon, exact sign test, Holm over 2 horizons; first and only analysis at 111 kept informative units per horizon (minimum effect 0.65, power 0.80).',
      sample: { count: null, required: 111, meaning: 'kept informative pairs per horizon since 2026-11-01' }, baseline: 'Production selection_decisions (same prediction_ts)',
      evaluator_version: null, limitations: ['Evaluator committed before the checkpoint; no date estimate until the first month\'s count of informative pairs is known.'], evidence_refs: [PLAN_H2_REF] })],
  'EXP-003': [
    evalRec('EXP-003', 1, { evaluation_version: 'exp003-standalone-v1', spec_ref: 'worker.js CODE_REGISTRY_ENTRIES (EXP-003 success_criterion)',
      spec_sha256: '6bb79db3c65cdf9675fc4902bf6032c3d32c1255c070bfca6508b3e4c9f6da92', evaluation_status: 'BLOCKED', scientific_outcome: null,
      reason: 'The registered criterion ("momentum LCA ranks above the production choice") has no statistical rule. Post-seal descriptive look (2026-10-10 to 2026-10-30, unique decisions): on the same-row scores momentum ranked above the chosen variant in 15 of 34 (12h 10/17, 24h 5/17; 8 ties). The stored production_chosen_lca is the best variant\'s LCA; against it, 5 of 34. The 2026-10-31 REJECT proposal used that column and is withdrawn.',
      sample: { count: 34, required: null, meaning: 'unique post-seal decisions (6 duplicate rows dropped)' }, baseline: 'Production chosen variant (same-row LCA)',
      metrics: { above_same_row: 15, ties_same_row: 8, above_stored_column: 5, unique: 34, duplicates_dropped: 6 },
      limitations: ['Descriptive only: no frozen test existed for these rows; they are excluded from the prospective plan.'],
      evidence_refs: ['data-exports/selection_decisions_momentum.csv@a1bc1fe', 'research/evaluations/2026-10-31-portfolio.md'] }),
    evalRec('EXP-003', 2, { evaluation_version: 'exp003-prospective-v1', spec_ref: PLAN_REF + ' (EXP-003)', spec_sha256: PLAN_SHA, plan_sha256: PLAN_SHA,
      evaluation_status: 'NOT_RUN', scientific_outcome: null,
      reason: 'Prospective plan frozen 2026-10-31: exact sign test of momentum vs chosen-variant LCA (same row) on unique decisions from 2026-11-01, ties excluded, Holm over 2 horizons; first analysis at 60 non-tied decisions per horizon, replication in the next 60.',
      sample: { count: null, required: 60, meaning: 'non-tied unique decisions per horizon since 2026-11-01' }, baseline: 'Production chosen variant',
      evaluator_version: 'research/prospective_eval.py exp003', evidence_refs: [PLAN_REF] }),
  ],
  'EXP-004': [
    evalRec('EXP-004', 2, { evaluation_version: 'exp004-postseal-descriptive-v1', spec_ref: '.ai/migrations/0010_research_experiment_registry.sql (EXP-004 success_criterion)',
      spec_sha256: '902fe68e5523a8fd018033610f6969106b88a0ad8542d0f211d60a276acf9aa2', evaluation_status: 'INCOMPLETE', scientific_outcome: null,
      reason: 'Descriptive post-seal comparison on 19 shared origins per horizon (2026-10-10 to 2026-10-30): 12h TimesFM 8/19 vs k-NN 9/19 vs always-UP 9/19; 24h 10/19 vs 12/19 vs 8/19. Exact McNemar p >= 0.5 for every pair. No pre-registered test applied, persistence was undefined, no replication: no confirmatory conclusion.',
      sample: { count: 19, required: null, meaning: 'paired post-seal origins per horizon' }, baseline: 'k-NN, always-UP (paired)',
      metrics: { h12: { timesfm: 8, knn: 9, always_up: 9, n: 19 }, h24: { timesfm: 10, knn: 12, always_up: 8, n: 19 } },
      limitations: ['These outcomes are excluded from the prospective plan.'], evidence_refs: ['research/evaluations/2026-10-31-portfolio.md'] }),
    evalRec('EXP-004', 3, { evaluation_version: 'exp004-prospective-v1', spec_ref: PLAN_REF + ' (EXP-004)', spec_sha256: PLAN_SHA, plan_sha256: PLAN_SHA,
      evaluation_status: 'NOT_RUN', scientific_outcome: null,
      reason: 'Prospective plan frozen 2026-10-31: exact McNemar vs always-UP and last-tick persistence per horizon on origins from 2026-11-01, Holm over 4; first analysis at 100 resolved origins per horizon, replication in the next 100.',
      sample: { count: null, required: 100, meaning: 'resolved origins per horizon since 2026-11-01' }, baseline: 'Always-UP and last-tick persistence',
      evaluator_version: 'research/prospective_eval.py exp004', evidence_refs: [PLAN_REF] }),
  ],
  'EXP-005': [evalRec('EXP-005', 2, { evaluation_version: 'exp005-standalone-v2', spec_ref: '.ai/migrations/0011_exp005_activation.sql (EXP-005 success_criterion)',
    spec_sha256: '505a18cb296348d77a6790e8e16ad9cea6c2cc74995cfa3a6e7c1b122152ddbe', evaluation_status: 'BLOCKED', scientific_outcome: null,
    reason: 'Each run analyses the latest ~500 V1 history rows (about 90 days), so every run until about 2027-01-07 overlaps the sealed period, and weekly windows overlap each other: "4 independent weekly runs" cannot be met as registered. Needs an owner ruling on independence or on overlapping windows.',
    sample: { count: 7, required: 4, meaning: 'stored weekly runs (none fully post-seal)' }, baseline: 'V1 composite (OOS RMSE)',
    evidence_refs: ['research/evaluations/2026-10-12-exp004-005-009.md', 'research/evaluations/2026-10-31-portfolio.md'] })],
  'EXP-008': [evalRec('EXP-008', 1, { evaluation_version: 'exp008-prospective-v1', spec_ref: 'exp008-chronos/EVALUATION_PLAN.md',
    spec_sha256: '6994b7e3291043010ae79a83d374c97e1c3fe32eab5f8b10ca059fb2517870c6', plan_sha256: null, evaluation_status: 'NOT_RUN', scientific_outcome: null,
    reason: 'Plan frozen 2026-10-31: exact McNemar vs always-UP and persistence (success), TimesFM and k-NN (reported), Holm over 8, on origins from 2026-11-01; first analysis at 100 paired origins per horizon, replication in the next 100.',
    sample: { count: null, required: 100, meaning: 'paired resolved origins per horizon since 2026-11-01' }, baseline: 'Always-UP and last-tick persistence',
    evaluator_version: 'exp008-chronos/evaluate.py', evidence_refs: ['exp008-chronos/EVALUATION_PLAN.md', 'research-data/exp008-chronos'] })],
  'EXP-010': [evalRec('EXP-010', 1, { evaluation_version: 'exp010-standalone-v1', spec_ref: '.ai/migrations/0013_exp010_activation.sql (EXP-010 success_criterion)',
    spec_sha256: '99e97e21030ec6f25128af067f6df2928c0f8b1f1d1f8356233eb0c4eaf902af', evaluation_status: 'BLOCKED', scientific_outcome: 'NOT_APPLICABLE',
    reason: 'Diagnostic milestone (4 well-formed weekly runs) with no hypothesis. It can only be checked on stored batches in research_analyses, whose windows overlap the sealed period. Needs an owner ruling on a structural-only check.',
    sample: { count: 6, required: 4, meaning: 'stored weekly runs' }, baseline: null, evidence_refs: ['research/evaluations/2026-10-31-portfolio.md'] }),
    evalRec('EXP-010', 2, { recorded_by: STRUCTURAL_CHECK_BY, evaluation_version: 'exp010-structural-v1', spec_ref: '.ai/migrations/0013_exp010_activation.sql (EXP-010 success_criterion)',
      spec_sha256: '99e97e21030ec6f25128af067f6df2928c0f8b1f1d1f8356233eb0c4eaf902af', evaluation_status: 'BLOCKED', scientific_outcome: 'NOT_APPLICABLE',
      reason: 'Structural part checkable on stored output MET on 2026-10-31: all 6 stored weekly runs pass (schema, sample size equals pair observations, relationship and redundancy labels exactly the declared sets with counts summing to n), 6 independent weekly runs. Stored runs keep summaries only, so duplicate pair rows and canonical A/B ordering are covered by the module tests, not by stored data. Label reachability is not checked on seal-overlapping batches (H1); first fully post-seal window about 2027-01-07. No predictive conclusion.',
      sample: { count: 6, required: 4, meaning: 'stored weekly runs (6 independent)' }, baseline: null,
      metrics: { n_batches: 6, n_valid: 6, n_independent_valid: 6, n_fully_post_seal: 0, structural_part: 'MET', label_reachability: 'NOT_CHECKED_ON_SEAL_OVERLAPPING_BATCHES' },
      evaluator_version: 'research/structural_check_exp009_010.py structural-v1', evidence_refs: [STRUCTURAL_CHECK_RUN] })],
  'EXP-011': [evalRec('EXP-011', 1, { evaluation_version: 'exp011-standalone-v1', spec_ref: 'worker.js CODE_REGISTRY_ENTRIES (EXP-011 success_criterion)',
    spec_sha256: '7fdefd01328a79e6a2acbda7d8fa03c67328c971e94f88b8f9e69a41885aa73b', evaluation_status: 'BLOCKED', scientific_outcome: null,
    reason: 'No minimum sample is registered for "hypotheses pass out-of-sample holdout", and /api/research-lab/experiment5-results aggregates every resolved decision since 2026-08-27, including the sealed period.',
    sample: { count: null, required: null, meaning: 'resolved hypothesis decisions' }, baseline: 'V1 composite without the hypothesis',
    limitations: ['Unblock: owner sets a minimum sample and a post-seal cut; staging PRs #83/#84 are inactive.'], evidence_refs: ['research/evaluations/2026-10-31-portfolio.md'] }),
    evalRec('EXP-011', 2, { recorded_by: H2_RECORDED_BY, evaluation_version: 'exp011-prospective-v1', spec_ref: PLAN_H2_REF + ' (C. EXP-011)', spec_sha256: PLAN_H2_SHA, plan_sha256: PLAN_H2_SHA,
      evaluation_status: 'BLOCKED', scientific_outcome: null,
      reason: 'Plan frozen 2026-10-31 (H2): exact binomial test of hit rate 0.5 on one resolved decision per subject per non-overlapping 24h window, anchors from the later of 2026-11-01 and production activation; one analysis at 210 units. Blocked: the pipeline is not active in production and PRs #83/#84 stay blocked until a seal-safe evidence path exists (H1, H4).',
      sample: { count: null, required: 210, meaning: 'resolved decisions after production activation' }, baseline: 'Hit rate 0.5',
      evaluator_version: null, evidence_refs: [PLAN_H2_REF] })],
};

function decisionStateFor(e) {
  const id = e && e.experiment_id;
  const owner = OWNER_DECISION_RECORDS[id] || null;
  const st = String((e && e.status) || '').toUpperCase();
  let state, basis;
  if (owner) { state = owner.decision; basis = 'Owner decision recorded.'; }
  else if (st === 'REJECTED' || st === 'RETIRED') { state = 'REJECTED'; basis = `Registry status ${st}.`; }
  else if (st === 'PROPOSED' && COLLECTION_EVIDENCE_RECORDS[id]) { state = 'COLLECTING'; basis = `Collecting since ${COLLECTION_EVIDENCE_RECORDS[id].active_since} (${COLLECTION_EVIDENCE_RECORDS[id].evidence_ref}); the registry row still says PROPOSED.`; }
  else if (st === 'PROPOSED') { state = 'PROPOSED'; basis = 'Registry status PROPOSED: not started.'; }
  else if (st === 'STAGING_ONLY') { state = 'STAGING_ONLY'; basis = 'Registry status STAGING_ONLY.'; }
  else if (st === 'ON_DEMAND_AUDIT') { state = 'ON_DEMAND'; basis = 'Descriptive audit run on demand; no hypothesis test.'; }
  else {
    const ev = Array.isArray(e.standalone_evaluations) && e.standalone_evaluations.length ? e.standalone_evaluations[e.standalone_evaluations.length - 1] : null;
    const progress = typeof e.progress_count === 'number' ? e.progress_count : null;
    const required = typeof e.required_sample === 'number' ? e.required_sample : null;
    if (ev && String(ev.evaluation_status).toUpperCase() === 'BLOCKED') { state = 'BLOCKED'; basis = ev.reason || 'Latest evaluation is BLOCKED.'; }
    else if (ev && String(ev.evaluation_status).toUpperCase() === 'NOT_RUN') { state = 'COLLECTING'; basis = `Prospective plan frozen; collecting toward its checkpoint. ${ev.reason || ''}`.trim(); }
    else if (ev && ev.scientific_outcome) { state = 'EVALUATED_DECISION_PENDING'; basis = `Evaluated (${ev.scientific_outcome}); no owner decision recorded.`; }
    else if (progress != null && required != null && progress >= required) { state = 'READY_FOR_EVALUATION'; basis = `Sample ${progress} >= required ${required}: eligible for evaluation, not a result.`; }
    else { state = 'COLLECTING'; basis = required == null ? 'Collecting; no required sample is registered.' : `Collecting: ${progress == null ? 'sample not reported' : progress} of ${required} required.`; }
  }
  return {
    state, label: DECISION_STATE_LABELS[state] || state, basis,
    owner_decided: !!owner || state === 'REJECTED',
    owner_decision: owner,
    proposal: PROPOSED_DECISION_RECORDS[id] || null,
    production_use: PRODUCTION_USE_RECORDS[id] || null,
    owner_directives: (OWNER_DIRECTIVE_RECORDS[id] || []).map((k) => ({ key: k, ...OWNER_DIRECTIVES[k] })),
    conflicts: REGISTRY_CONFLICTS[id] || [],
    collection_active: ['ACCUMULATING', 'COLLECTING'].includes(st) || !!COLLECTION_EVIDENCE_RECORDS[id],
    model_version: DECISION_MODEL_VERSION,
  };
}

function attachDecisionState(experiments) {
  for (const e of experiments) e.decision = decisionStateFor(e);
  return experiments;
}

// ---- EXPERIMENT 5: agentic market evidence (research-lab UI layer) ----
// Read-only display over research_sentiment_archive (migration 0015)
// and research_hypotheses (migration 0008, subject LIKE 'experiment5:%')
// -- the same two tables research/experiment5_pipeline.py's offline
// GitHub Actions pipeline writes. Neither migration is applied to
// production D1 as of this change, so EVERY function below wraps its
// first D1 call in try/catch and returns an honest activated:false
// (never a thrown 500, never fabricated data) until a human applies
// both migrations as a separate, later step. This Worker has no live
// Python execution -- classification/decision logic itself is never
// recomputed here, only ever read back from what the offline pipeline
// already decided (research/experiment5_agent.py); the few structural
// rollups below (coverage, staleness, candidate-source detection) that
// ARE mirrored in JS are plain counts, not statistical judgments, using
// the exact same named constants as their Python source (documented at
// each one), following this file's own existing precedent
// (getResearchLabPipelineHealth's events-without-evidence query already
// mirrors live_evidence_pipeline.py's query SHAPE the same way).

const EXPERIMENT5_MIN_SAMPLE_FOR_CONCLUSION = 20;
// Deliberately conservative -- same "do not draw a conclusion from a
// handful of resolved decisions" discipline as this file's own
// REQUIRED_SAMPLE_FALLBACK for EXP-004/005/009/010 above.

async function getResearchLabExperiment5Overview(env) {
  let archiveStats;
  try {
    archiveStats = await env.DB.prepare(
      'SELECT COUNT(*) AS n, MIN(observation_ts) AS earliest_ts, MAX(observation_ts) AS latest_ts, MAX(archived_ts) AS latest_archived_ts FROM research_sentiment_archive'
    ).first();
  } catch (_err) {
    return {
      ok: true,
      activated: false,
      reason: 'Experiment 5 migrations (0008 research_hypotheses, 0015 research_sentiment_archive) are not yet applied to production D1.',
    };
  }

  let decisions = null;
  try {
    const [proposed, resolved, passed, failed, inconclusive] = await Promise.all([
      env.DB.prepare("SELECT COUNT(*) AS n FROM research_hypotheses WHERE subject LIKE 'experiment5:%'").first(),
      env.DB.prepare("SELECT COUNT(*) AS n FROM research_hypotheses WHERE subject LIKE 'experiment5:%' AND out_of_sample_status IS NOT NULL").first(),
      env.DB.prepare("SELECT COUNT(*) AS n FROM research_hypotheses WHERE subject LIKE 'experiment5:%' AND out_of_sample_status = 'PASSED_HOLDOUT'").first(),
      env.DB.prepare("SELECT COUNT(*) AS n FROM research_hypotheses WHERE subject LIKE 'experiment5:%' AND out_of_sample_status = 'FAILED_HOLDOUT'").first(),
      env.DB.prepare("SELECT COUNT(*) AS n FROM research_hypotheses WHERE subject LIKE 'experiment5:%' AND out_of_sample_status = 'INSUFFICIENT_DATA_FOR_HOLDOUT'").first(),
    ]);
    decisions = {
      proposed: proposed ? proposed.n : 0, resolved: resolved ? resolved.n : 0,
      passed: passed ? passed.n : 0, failed: failed ? failed.n : 0, inconclusive: inconclusive ? inconclusive.n : 0,
    };
  } catch (_err) {
    // research_sentiment_archive exists but research_hypotheses does not
    // (a partial/staged migration) -- disclose plainly, never crash.
  }

  // Pending decisions split into "not yet eligible" (own target horizon
  // has not elapsed -- see research/experiment5_agent.py's eligible_ts,
  // fixed at decision-creation time) vs "eligible, awaiting the next
  // pipeline run". Purely a DISPLAY computation over already-persisted
  // eligible_ts values -- never re-evaluates an outcome and never writes
  // anything, so opening this page cannot itself resolve a decision.
  const pendingBreakdown = { not_yet_eligible: 0, eligible_awaiting_resolution: 0 };
  if (decisions) {
    try {
      const pendingRows = await env.DB.prepare(
        "SELECT evidence_summary_json FROM research_hypotheses WHERE subject LIKE 'experiment5:%' AND out_of_sample_status IS NULL"
      ).all();
      const now = Date.now();
      for (const row of (pendingRows && pendingRows.results) || []) {
        let eligibleTs = null;
        try {
          const payload = JSON.parse(row.evidence_summary_json);
          eligibleTs = payload && payload.decision && typeof payload.decision.eligible_ts === 'number'
            ? payload.decision.eligible_ts : null;
        } catch (_rowErr) { /* malformed row -- fall through to the honest "can't tell, count as awaiting" branch */ }
        if (eligibleTs !== null && now < eligibleTs) pendingBreakdown.not_yet_eligible++;
        else pendingBreakdown.eligible_awaiting_resolution++;
      }
    } catch (_err) { /* leave pendingBreakdown at zero -- honestly unknown, never fabricated */ }
  }

  return {
    ok: true,
    activated: true,
    archive: {
      n_observations: archiveStats ? archiveStats.n : 0,
      earliest_observation_ts: archiveStats ? archiveStats.earliest_ts : null,
      latest_observation_ts: archiveStats ? archiveStats.latest_ts : null,
      latest_archived_ts: archiveStats ? archiveStats.latest_archived_ts : null,
    },
    decisions: decisions || { proposed: 0, resolved: 0, passed: 0, failed: 0, inconclusive: 0 },
    pending_breakdown: pendingBreakdown,
  };
}

// Single source of truth for the /api/research-lab/experiment5-decisions
// `status` filter's valid values -- read by the route handler (to
// reject an unrecognized value with a 400, same convention as
// /research/timesfm-recent's own `horizon must be 12 or 24`) and by
// getResearchLabExperiment5Decisions itself (to build the WHERE
// clause), so the two can never drift out of sync.
const EXPERIMENT5_DECISION_STATUS_FILTERS = ['pending', 'resolved', 'passed', 'failed'];

async function getResearchLabExperiment5Decisions(env, opts) {
  const limit = Math.max(1, Math.min(100, (opts && opts.limit) || 25));
  const offset = Math.max(0, (opts && opts.offset) || 0);
  const statusFilter = opts && opts.status; // one of EXPERIMENT5_DECISION_STATUS_FILTERS, or undefined (all)
  let whereExtra = '';
  if (statusFilter === 'pending') whereExtra = ' AND out_of_sample_status IS NULL';
  else if (statusFilter === 'resolved') whereExtra = ' AND out_of_sample_status IS NOT NULL';
  else if (statusFilter === 'passed') whereExtra = " AND out_of_sample_status = 'PASSED_HOLDOUT'";
  else if (statusFilter === 'failed') whereExtra = " AND out_of_sample_status = 'FAILED_HOLDOUT'";

  let total, rows;
  try {
    const totalRow = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM research_hypotheses WHERE subject LIKE 'experiment5:%'${whereExtra}`
    ).first();
    total = totalRow ? totalRow.n : 0;
    const result = await env.DB.prepare(
      `SELECT hypothesis_id, created_ts, last_updated_ts, subject, statement, status, evidence_summary_json, out_of_sample_status
       FROM research_hypotheses WHERE subject LIKE 'experiment5:%'${whereExtra}
       ORDER BY created_ts DESC LIMIT ? OFFSET ?`
    ).bind(limit, offset).all();
    rows = (result && result.results) || [];
  } catch (_err) {
    return { ok: true, activated: false, total: 0, limit, offset, decisions: [] };
  }

  const now = Date.now();
  const decisions = rows.map((row) => {
    let payload = {};
    try { payload = JSON.parse(row.evidence_summary_json) || {}; } catch (_e) { payload = {}; }
    const decision = payload.decision || {};
    const eligibleTs = typeof decision.eligible_ts === 'number' ? decision.eligible_ts : null;
    let eligibility;
    if (row.out_of_sample_status) eligibility = 'RESOLVED';
    else if (eligibleTs !== null && now < eligibleTs) eligibility = 'NOT_YET_ELIGIBLE';
    else eligibility = 'ELIGIBLE_AWAITING_RESOLUTION';
    return {
      hypothesis_id: row.hypothesis_id,
      created_ts: row.created_ts,
      last_updated_ts: row.last_updated_ts,
      subject: row.subject,
      statement: row.statement,
      status: row.status,
      out_of_sample_status: row.out_of_sample_status,
      eligibility,
      primary_source: decision.primary_source != null ? decision.primary_source : null,
      direction: decision.direction != null ? decision.direction : null,
      anchor_ts: decision.anchor_ts != null ? decision.anchor_ts : null,
      target_horizon_hours: decision.target_horizon_hours != null ? decision.target_horizon_hours : null,
      eligible_ts: eligibleTs,
      confirmation: decision.confirmation || null,
      classifications: decision.classifications || null,
      outcome: payload.outcome || null,
    };
  });
  return { ok: true, activated: true, total, limit, offset, decisions };
}

async function getResearchLabExperiment5Results(env) {
  let rows;
  try {
    const result = await env.DB.prepare(
      "SELECT evidence_summary_json FROM research_hypotheses WHERE subject LIKE 'experiment5:%' AND out_of_sample_status IS NOT NULL"
    ).all();
    rows = (result && result.results) || [];
  } catch (_err) {
    return { ok: true, activated: false, n_resolved: 0 };
  }

  let agentCorrect = 0, agentEvaluable = 0, v1Correct = 0, v1Evaluable = 0;
  for (const row of rows) {
    let payload;
    try { payload = JSON.parse(row.evidence_summary_json); } catch (_e) { continue; }
    const outcome = payload && payload.outcome;
    if (!outcome) continue;
    if (outcome.agent_correct === true) { agentCorrect++; agentEvaluable++; }
    else if (outcome.agent_correct === false) { agentEvaluable++; }
    if (outcome.v1_baseline_correct === true) { v1Correct++; v1Evaluable++; }
    else if (outcome.v1_baseline_correct === false) { v1Evaluable++; }
  }
  const sufficientSample = agentEvaluable >= EXPERIMENT5_MIN_SAMPLE_FOR_CONCLUSION;
  return {
    ok: true,
    activated: true,
    n_resolved: rows.length,
    agent_accuracy: agentEvaluable ? Math.round((agentCorrect / agentEvaluable) * 1000) / 1000 : null,
    agent_n: agentEvaluable,
    v1_baseline_accuracy: v1Evaluable ? Math.round((v1Correct / v1Evaluable) * 1000) / 1000 : null,
    v1_baseline_n: v1Evaluable,
    min_sample_for_conclusion: EXPERIMENT5_MIN_SAMPLE_FOR_CONCLUSION,
    sufficient_sample: sufficientSample,
    note: sufficientSample
      ? 'Descriptive comparison over all resolved decisions so far -- not a significance test, not a claim of improvement.'
      : 'Not enough validated observations to draw a reliable conclusion (' + agentEvaluable + ' of ' + EXPERIMENT5_MIN_SAMPLE_FOR_CONCLUSION + ' minimum resolved).',
  };
}

async function getResearchLabExperiment5SentimentSeries(env, sinceTs) {
  const boundedSince = typeof sinceTs === 'number' && sinceTs > 0 ? sinceTs : (Date.now() - 30 * 24 * 3600000);
  try {
    const result = await env.DB.prepare(
      'SELECT observation_ts, score, technical_score, btc_price, sources_json FROM research_sentiment_archive WHERE observation_ts >= ? ORDER BY observation_ts ASC'
    ).bind(boundedSince).all();
    return { ok: true, activated: true, since_ts: boundedSince, series: (result && result.results) || [] };
  } catch (_err) {
    return { ok: true, activated: false, since_ts: boundedSince, series: [] };
  }
}

const EXPERIMENT5_KNOWN_V1_SOURCE_IDS = new Set([
  'fng', 'funding', 'longshort', 'global', 'cryptonews', 'macrogeo',
  'geopolitics', 'regulatory', 'sosovalue', 'onchain', 'oil', 'yield10y',
  'usd', 'nasdaq', 'sp500', 'ninemag', 'foufi', 'etfflows', 'hypefunding',
  'gold', 'strc', 'hloi',
]);
// Mirrors research/source_intelligence.py's KNOWN_V1_SOURCE_IDS exactly
// (same 22 ids; hloi added 2026-10-11). Used only to flag an unrecognized key as a candidate
// for future human consideration -- never auto-added anywhere.
const EXPERIMENT5_STALE_AFTER_N_OBSERVATIONS = 10;
// Mirrors research/source_intelligence.py's STALE_AFTER_N_OBSERVATIONS
// exactly (same value, same meaning -- a source whose value has not
// changed across this many of its own trailing appearances is flagged
// stale, a descriptive flag, not a claim the feed is broken).

async function getResearchLabExperiment5SourceIntelligence(env) {
  let rows;
  try {
    const result = await env.DB.prepare(
      'SELECT sources_json FROM research_sentiment_archive ORDER BY observation_ts DESC LIMIT 200'
    ).all();
    rows = (result && result.results) || [];
  } catch (_err) {
    return { ok: true, activated: false, sources: [], candidate_new_sources: [] };
  }

  const perSourceValues = {}; // key -> values, most-recent-first (rows are already DESC)
  const candidateKeys = new Set();
  for (const row of rows) {
    let parsed;
    try { parsed = JSON.parse(row.sources_json); } catch (_e) { continue; }
    if (!parsed || typeof parsed !== 'object') continue;
    for (const [key, value] of Object.entries(parsed)) {
      (perSourceValues[key] || (perSourceValues[key] = [])).push(value);
      if (!EXPERIMENT5_KNOWN_V1_SOURCE_IDS.has(key)) candidateKeys.add(key);
    }
  }
  const nRows = rows.length;
  const sources = Object.keys(perSourceValues).sort().map((key) => {
    const values = perSourceValues[key];
    const trailing = values.slice(0, EXPERIMENT5_STALE_AFTER_N_OBSERVATIONS);
    const isStale = trailing.length >= EXPERIMENT5_STALE_AFTER_N_OBSERVATIONS && new Set(trailing).size === 1;
    return {
      source_key: key,
      is_known_v1_source: EXPERIMENT5_KNOWN_V1_SOURCE_IDS.has(key),
      n_present: values.length,
      n_rows: nRows,
      coverage_pct: nRows ? Math.round((values.length / nRows) * 1000) / 10 : null,
      is_stale: isStale,
    };
  });
  return { ok: true, activated: true, window_rows: nRows, candidate_new_sources: [...candidateKeys].sort(), sources };
}

async function getResearchLabTimeline(env, limit) {
  const boundedLimit = Math.max(1, Math.min(200, limit || 50));
  const items = [];
  try {
    const events = await env.DB.prepare(
      'SELECT event_id, event_ts, category, direction FROM research_events ORDER BY event_ts DESC LIMIT ?'
    ).bind(boundedLimit).all();
    for (const e of (events && events.results) || []) {
      items.push({ ts: e.event_ts, kind: 'MARKET_EVENT', label: e.category + (e.direction ? ' (' + e.direction + ')' : ''), ref: { event_id: e.event_id } });
    }
  } catch (_err) { /* research_events already exists in production today; degrade silently if it ever doesn't */ }

  try {
    const decisions = await env.DB.prepare(
      "SELECT hypothesis_id, created_ts, last_updated_ts, subject, out_of_sample_status FROM research_hypotheses WHERE subject LIKE 'experiment5:%' ORDER BY created_ts DESC LIMIT ?"
    ).bind(boundedLimit).all();
    for (const d of (decisions && decisions.results) || []) {
      items.push({ ts: d.created_ts, kind: 'EXPERIMENT5_DECISION_CREATED', label: d.subject, ref: { hypothesis_id: d.hypothesis_id } });
      // Every timeline build re-derives both items straight from the
      // persisted row -- never appends to a stored feed -- so refreshing
      // never duplicates an entry and a resolution always replaces its
      // own prior "still pending" state rather than stacking a new one.
      if (d.out_of_sample_status) {
        items.push({
          ts: d.last_updated_ts, kind: 'EXPERIMENT5_OUTCOME_RESOLVED',
          label: d.subject + ' -> ' + d.out_of_sample_status, ref: { hypothesis_id: d.hypothesis_id },
        });
      }
    }
  } catch (_err) { /* not yet activated -- degrade silently, the research_events-only timeline above still returns */ }

  items.sort((a, b) => b.ts - a.ts);
  return { ok: true, items: items.slice(0, boundedLimit) };
}

// Pure, deterministic, rule-based -- no AI/LLM call, no invented claim.
// Every sentence is conditioned on an explicit field already present in
// already-fetched, already-persisted API responses; a field that is
// missing/zero produces an honest "not enough evidence" sentence
// instead of being silently skipped.
function buildExperiment5NarrativeSummary(overview, results) {
  if (!overview || !overview.activated) {
    return ['Experiment 5 is not yet active in production -- its database migrations have not been applied. All figures below are unavailable.'];
  }
  const lines = [];
  const arch = overview.archive || {};
  if (!arch.n_observations) {
    lines.push('No sentiment observations have been archived yet.');
    return lines;
  }
  lines.push(
    arch.n_observations + ' sentiment observation(s) archived so far, most recently at ' +
    new Date(arch.latest_observation_ts).toISOString() + '.'
  );
  const dec = overview.decisions;
  if (dec && dec.proposed) {
    lines.push(
      dec.proposed + ' decision(s) proposed; ' + dec.resolved + ' resolved (' +
      dec.passed + ' matched the realized direction, ' + dec.failed + ' did not, ' +
      dec.inconclusive + ' inconclusive).'
    );
  } else {
    lines.push('No decisions have been proposed yet.');
  }
  if (results && results.activated && results.n_resolved > 0) {
    if (results.sufficient_sample) {
      lines.push(
        'Challenger directional accuracy: ' + Math.round(results.agent_accuracy * 100) + '% over ' +
        results.agent_n + ' resolved decisions, vs. V1 baseline ' + Math.round(results.v1_baseline_accuracy * 100) +
        '% over ' + results.v1_baseline_n + '. Descriptive only -- not a significance test.'
      );
    } else {
      lines.push(
        'Not enough validated observations to draw a reliable conclusion (' + results.agent_n +
        ' of ' + results.min_sample_for_conclusion + ' minimum resolved).'
      );
    }
  }
  const pb = overview.pending_breakdown;
  if (pb) {
    if (pb.not_yet_eligible > 0) lines.push(pb.not_yet_eligible + ' decision(s) awaiting their target evaluation horizon.');
    if (pb.eligible_awaiting_resolution > 0) lines.push(pb.eligible_awaiting_resolution + ' decision(s) eligible for evaluation, awaiting the next pipeline run.');
  }
  return lines;
}

// Self-contained static page (vanilla HTML/CSS/JS, no build step, no
// framework, no CDN dependency) -- this Worker has no existing static-
// asset pipeline or [assets] binding, so embedding the page as a
// template string and serving it from a new GET route is the smallest
// addition that needs no new wrangler.toml binding, no new deploy
// target, and no new infrastructure. It only ever calls the read-only
// /api/research-lab/* JSON endpoints below, all same-origin -- no D1
// credential of any kind reaches the browser.
const RESEARCH_LAB_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">
<title>CryptoPulse Research Lab</title>
<style>
  :root {
    --bg: #05070d;
    --bg-glow: radial-gradient(ellipse 120% 60% at 50% -10%, rgba(91,108,255,0.16), transparent 60%);
    --panel: #0f1320;
    --panel-2: #141a2b;
    --border: #232a3d;
    --text: #eef0f6;
    --muted: #8b93ac;
    --muted-2: #5f6784;
    --accent: #6d7bff;
    --accent-2: #9d6dff;
    --verified: #35c17a;
    --strong: #4a9fe0;
    --plausible: #e0a83c;
    --unknown: #6b7280;
    --blocked: #e0553c;
    --radius: 16px;
    --radius-sm: 11px;
  }
  * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
  html, body { max-width: 100%; overflow-x: hidden; }
  body {
    margin: 0; background: var(--bg) var(--bg-glow); background-attachment: fixed; color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    -webkit-font-smoothing: antialiased; padding-bottom: 32px;
  }
  a { color: var(--accent); }
  header {
    position: sticky; top: 0; z-index: 20; padding: 14px 16px 10px;
    background: rgba(5,7,13,0.88); backdrop-filter: blur(10px); border-bottom: 1px solid var(--border);
  }
  .brand-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
  .brand { display: flex; align-items: center; gap: 8px; min-width: 0; }
  .brand-title { font-size: 16px; font-weight: 800; letter-spacing: -0.01em; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .ro-badge {
    font-size: 10px; font-weight: 700; letter-spacing: 0.05em; color: var(--strong);
    border: 1px solid rgba(74,159,224,0.4); background: rgba(74,159,224,0.1);
    border-radius: 999px; padding: 2px 8px; flex-shrink: 0;
  }
  .subtitle { font-size: 12.5px; color: var(--muted); margin: 4px 0 10px; line-height: 1.4; }
  .freshness { display: flex; align-items: center; gap: 6px; font-size: 11px; color: var(--muted-2); margin-bottom: 10px; }
  .dot { width: 7px; height: 7px; border-radius: 50%; background: var(--muted-2); flex-shrink: 0; }
  .dot.fresh { background: var(--verified); box-shadow: 0 0 0 3px rgba(53,193,122,0.18); }
  nav.tabs {
    display: flex; gap: 6px; overflow-x: auto; scrollbar-width: none; -ms-overflow-style: none;
    padding-bottom: 2px; margin: 0 -16px; padding-left: 16px; padding-right: 16px;
  }
  nav.tabs::-webkit-scrollbar { display: none; }
  nav.tabs button {
    flex-shrink: 0; background: transparent; color: var(--muted); border: 1px solid var(--border);
    border-radius: 999px; padding: 7px 14px; cursor: pointer; font-size: 13px; font-weight: 600;
    white-space: nowrap; min-height: 40px;
  }
  nav.tabs button.active { color: #fff; border-color: transparent; background: linear-gradient(135deg, var(--accent), var(--accent-2)); }
  nav.tabs .nav-home { font-weight: 700; }
  .backlink { font-size: 12.5px; color: var(--accent); text-decoration: none; }
  details.adv-group { background: var(--panel); border: 1px solid var(--border); border-radius: var(--radius); margin-bottom: 12px; }
  details.adv-group > summary { cursor: pointer; padding: 14px 16px; font-weight: 700; font-size: 15px; list-style-position: inside; }
  details.adv-group > summary span { display: block; font-weight: 400; font-size: 12.5px; color: var(--muted); margin-top: 2px; }
  .adv-item { display: block; width: 100%; text-align: left; background: transparent; color: inherit; border: 0; border-top: 1px solid var(--border); padding: 12px 16px; cursor: pointer; font: inherit; min-height: 44px; }
  .adv-item b { display: block; font-size: 14px; } .adv-item span { font-size: 12.5px; color: var(--muted); }
  main { padding: 16px; max-width: 720px; margin: 0 auto; }
  .card {
    background: var(--panel); border: 1px solid var(--border); border-radius: var(--radius);
    padding: 16px; margin-bottom: 12px; box-shadow: 0 1px 0 rgba(255,255,255,0.02) inset, 0 8px 24px -16px rgba(0,0,0,0.6);
  }
  .card.glow { border-color: rgba(109,123,255,0.35); box-shadow: 0 0 0 1px rgba(109,123,255,0.12), 0 10px 30px -18px rgba(109,123,255,0.5); }
  .card-title { font-size: 12px; font-weight: 800; letter-spacing: 0.06em; color: var(--muted); text-transform: uppercase; margin: 0 0 10px; display: flex; align-items: center; gap: 6px; }
  .card p { margin: 0; line-height: 1.55; font-size: 13.5px; color: #cfd3e6; }
  .card p + p { margin-top: 8px; }
  h2.section-title { font-size: 13px; font-weight: 800; letter-spacing: 0.05em; color: var(--muted); text-transform: uppercase; margin: 22px 2px 10px; }
  h2.section-title:first-child { margin-top: 4px; }

  .grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 10px; margin-bottom: 4px; }
  @media (min-width: 480px) { .grid.metrics { grid-template-columns: repeat(4, 1fr); } }
  .tile { background: var(--panel); border: 1px solid var(--border); border-radius: var(--radius-sm); padding: 13px; }
  .tile .m-label { font-size: 10.5px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.05em; font-weight: 700; }
  .tile .m-value { font-size: 22px; font-weight: 800; margin: 4px 0 3px; letter-spacing: -0.01em; word-break: break-word; }
  .tile .m-help { font-size: 11px; color: var(--muted-2); line-height: 1.35; }

  .badge {
    display: inline-flex; align-items: center; gap: 4px; padding: 3px 9px; border-radius: 999px;
    font-size: 10.5px; font-weight: 700; letter-spacing: 0.02em; white-space: nowrap; color: #05070d;
  }
  .badge.b-verified { background: var(--verified); }
  .badge.b-strong { background: var(--strong); color: #05070d; }
  .badge.b-plausible { background: var(--plausible); }
  .badge.b-unknown { background: var(--unknown); color: #fff; }
  .badge.b-blocked { background: var(--blocked); color: #fff; }
  .badge.b-outline { background: transparent; border: 1px solid var(--border); color: var(--muted); }

  .stepper { position: relative; padding-left: 30px; }
  .step { position: relative; padding-bottom: 18px; }
  .step:last-child { padding-bottom: 0; }
  .step::before {
    content: ""; position: absolute; left: -21px; top: 22px; bottom: -4px; width: 2px; background: var(--border);
  }
  .step:last-child::before { display: none; }
  .step-dot {
    position: absolute; left: -30px; top: 1px; width: 18px; height: 18px; border-radius: 50%;
    background: var(--panel-2); border: 2px solid var(--border); display: flex; align-items: center; justify-content: center;
    font-size: 10px; font-weight: 800; color: var(--muted);
  }
  .step-dot.done { border-color: var(--verified); color: var(--verified); }
  .step-dot.data { border-color: var(--strong); color: var(--strong); }
  .step-dot.unknown { border-color: var(--unknown); color: var(--unknown); }
  .step-dot.idle { border-color: var(--border); color: var(--muted-2); }
  .step-name { font-size: 14px; font-weight: 700; margin-bottom: 3px; }
  .step-desc { font-size: 12.5px; color: var(--muted); line-height: 1.5; }
  .step-desc b { color: #cfd3e6; font-weight: 700; }

  .flow { position: relative; padding-left: 30px; }
  .flow-stage { position: relative; padding-bottom: 20px; }
  .flow-stage:last-child { padding-bottom: 0; }
  .flow-stage::before { content: ""; position: absolute; left: -21px; top: 24px; bottom: -6px; width: 2px; background: var(--border); }
  .flow-stage:last-child::before { display: none; }
  .flow-num {
    position: absolute; left: -30px; top: 2px; width: 18px; height: 18px; border-radius: 6px;
    background: var(--panel-2); border: 1px solid var(--border); display: flex; align-items: center; justify-content: center;
    font-size: 10px; font-weight: 800; color: var(--muted);
  }
  .flow-title { font-size: 13.5px; font-weight: 800; letter-spacing: 0.02em; margin-bottom: 4px; }
  .flow-desc { font-size: 12.5px; color: var(--muted); line-height: 1.5; margin-bottom: 4px; }
  .flow-fact { font-size: 12px; color: #cfd3e6; }

  .table-wrap { overflow-x: auto; background: var(--panel); border: 1px solid var(--border); border-radius: var(--radius); }
  table { width: 100%; border-collapse: collapse; font-size: 12.5px; min-width: 480px; }
  th, td { text-align: left; padding: 9px 10px; border-bottom: 1px solid var(--border); }
  th { color: var(--muted); font-weight: 700; text-transform: uppercase; font-size: 10.5px; }
  tr:last-child td { border-bottom: none; }

  .ev-card, .src-card, .item-card {
    background: var(--panel); border: 1px solid var(--border); border-radius: var(--radius-sm);
    padding: 14px; margin-bottom: 10px;
  }
  .ev-card:active, .item-card:active { border-color: var(--accent); }
  .ev-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 10px; }
  .ev-id { font-size: 11px; color: var(--muted-2); font-weight: 700; }
  .ev-cat { font-size: 15px; font-weight: 800; }
  .ev-row { display: flex; justify-content: space-between; align-items: baseline; padding: 5px 0; border-top: 1px solid var(--border); }
  .ev-row:first-of-type { border-top: none; }
  .ev-row .k { font-size: 11px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }
  .ev-row .v { font-size: 13px; font-weight: 700; text-align: right; word-break: break-word; max-width: 60%; }
  .tap-hint { text-align: center; font-size: 11px; color: var(--accent); font-weight: 700; margin-top: 10px; }

  /* Stage 7 (AI-assisted research) panel -- form controls, action links,
     and the deterministic reasons/questions list this section renders
     alongside the existing card/ev-row/badge components above. */
  .s7-list { margin: 4px 0 8px; padding-left: 18px; font-size: 12.5px; color: var(--text); }
  .s7-list li { margin-bottom: 3px; }
  .s7-actions { display: flex; flex-wrap: wrap; gap: 8px; margin: 10px 0; }
  .s7-actions a, .s7-actions button {
    font-size: 11.5px; font-weight: 700; padding: 7px 11px; border-radius: 8px;
    border: 1px solid var(--border); background: var(--panel-2); color: var(--text);
    text-decoration: none; cursor: pointer;
  }
  .s7-actions button.primary { background: linear-gradient(135deg, var(--accent), var(--accent-2)); border-color: transparent; color: #fff; }
  .s7-form { margin-top: 12px; border-top: 1px solid var(--border); padding-top: 12px; display: none; }
  .s7-form.open { display: block; }
  .s7-form label { display: block; font-size: 11px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; margin: 10px 0 4px; }
  .s7-form input[type="text"], .s7-form select, .s7-form textarea {
    width: 100%; box-sizing: border-box; background: var(--bg); border: 1px solid var(--border);
    border-radius: 8px; color: var(--text); font-size: 13px; padding: 8px 10px; font-family: inherit;
  }
  .s7-form textarea { min-height: 60px; resize: vertical; }
  .s7-form .s7-check { display: flex; align-items: center; gap: 6px; margin-top: 10px; font-size: 12px; color: var(--muted); text-transform: none; }
  .s7-msg { font-size: 12px; margin-top: 8px; font-weight: 700; }
  .s7-msg.ok { color: #5fd88a; }
  .s7-msg.err { color: #ff7a7a; }

  .empty { padding: 26px 16px; text-align: center; }
  .empty .headline { font-size: 14px; font-weight: 700; margin-bottom: 6px; }
  .empty .detail { font-size: 12.5px; color: var(--muted); line-height: 1.5; max-width: 320px; margin: 0 auto; }

  .glossary { display: grid; grid-template-columns: 1fr; gap: 10px; }
  @media (min-width: 480px) { .glossary { grid-template-columns: 1fr 1fr; } }
  .gloss-card { background: var(--panel-2); border: 1px solid var(--border); border-radius: var(--radius-sm); padding: 12px; }
  .gloss-title { font-size: 12px; font-weight: 800; letter-spacing: 0.03em; margin-bottom: 4px; }
  .gloss-desc { font-size: 12px; color: var(--muted); line-height: 1.45; }

  .back { background: none; border: none; color: var(--accent); cursor: pointer; font-size: 13px; font-weight: 700; margin-bottom: 12px; padding: 8px 0; min-height: 44px; display: flex; align-items: center; gap: 4px; }
  .link-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  a.article-link { font-size: 12.5px; font-weight: 700; word-break: break-word; }

  .chart-ranges { display: flex; gap: 6px; margin-bottom: 10px; }
  .chart-ranges button {
    background: var(--panel-2); border: 1px solid var(--border); color: var(--muted); border-radius: 999px;
    padding: 5px 12px; font-size: 12px; font-weight: 700; cursor: pointer; min-height: 32px;
  }
  .chart-ranges button.active { color: #fff; background: linear-gradient(135deg, var(--accent), var(--accent-2)); border-color: transparent; }
  .chart-wrap { position: relative; width: 100%; }
  .chart-wrap svg { width: 100%; height: auto; display: block; touch-action: pan-y; }
  .chart-tooltip {
    position: absolute; pointer-events: none; background: #05070d; border: 1px solid var(--border);
    border-radius: 8px; padding: 6px 9px; font-size: 11px; white-space: nowrap; transform: translate(-50%, -110%);
    box-shadow: 0 6px 16px rgba(0,0,0,0.4); display: none;
  }
  .chart-tooltip .tt-price { font-weight: 800; font-size: 12.5px; }
  .chart-tooltip .tt-time { color: var(--muted); font-size: 10px; }
  .chart-axis { font-size: 10px; fill: var(--muted-2); }

  .timeline { display: flex; flex-direction: column; gap: 0; }
  .tl-item { display: flex; gap: 12px; padding: 10px 0; border-top: 1px solid var(--border); }
  .tl-item:first-child { border-top: none; }
  .tl-label { flex-shrink: 0; width: 84px; font-size: 10.5px; font-weight: 800; letter-spacing: 0.04em; color: var(--accent); text-transform: uppercase; padding-top: 1px; }
  .tl-body { font-size: 12.5px; color: #cfd3e6; line-height: 1.5; }

  .callout { border: 1px solid rgba(224,168,60,0.3); background: rgba(224,168,60,0.08); border-radius: var(--radius-sm); padding: 12px 14px; font-size: 12.5px; line-height: 1.55; color: #f0dcae; }
  .callout b { color: #ffe9b3; }

  .muted { color: var(--muted); }
  .skeleton { padding: 40px 16px; text-align: center; color: var(--muted); font-size: 13px; }

  /* ---- Source Effectiveness (EXP-005) mobile-first redesign ---- */
  .src-compact-row { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
  .caveat-box {
    border: 1px solid rgba(224,85,60,0.3); background: rgba(224,85,60,0.08); border-radius: var(--radius-sm);
    padding: 12px 14px; font-size: 12.5px; line-height: 1.55; color: #f4c7ba; margin-top: 10px;
  }
  .caveat-box b { color: #ffd9cc; }

  /* A real table on wider screens; collapses to a bordered, labeled
     stacked list below 640px so per-horizon detail never needs
     horizontal scrolling on a phone. min-width is reset to 0 here
     because the generic "table" rule above sets min-width:480px, which
     would otherwise force overflow even after switching to display:block. */
  .tbl-responsive { width: 100%; min-width: 0; border-collapse: collapse; font-size: 12.5px; }
  .tbl-responsive th, .tbl-responsive td { text-align: left; padding: 8px; border-bottom: 1px solid var(--border); vertical-align: top; }
  .tbl-responsive th { color: var(--muted); font-weight: 700; text-transform: uppercase; font-size: 10px; letter-spacing: 0.03em; }
  .tbl-responsive tr:last-child td { border-bottom: none; }
  @media (max-width: 640px) {
    .tbl-responsive thead { display: none; }
    .tbl-responsive, .tbl-responsive tbody, .tbl-responsive tr, .tbl-responsive td { display: block; width: 100%; }
    .tbl-responsive tr { border: 1px solid var(--border); border-radius: var(--radius-sm); margin-bottom: 8px; }
    .tbl-responsive tr:last-child { margin-bottom: 0; }
    /* Label ABOVE value (a column, not a label-left/value-right row): a
       row like Significant can hold a long evidence-label badge (e.g.
       STATISTICALLY_NON_SIGNIFICANT_BUT_STABLE) that a side-by-side
       flex row can't shrink (nowrap text has no compressible min-width),
       which silently overflowed into .table-wrap's own horizontal
       scrollbar -- invisible without scrolling, never full-page
       overflow, but effectively hidden content on a phone either way. */
    .tbl-responsive td {
      display: flex; flex-direction: column; align-items: flex-start; gap: 4px;
      border-bottom: 1px solid var(--border); padding: 7px 10px;
    }
    .tbl-responsive td:last-child { border-bottom: none; }
    .tbl-responsive td::before {
      content: attr(data-label); font-size: 10.5px; color: var(--muted); text-transform: uppercase;
      letter-spacing: 0.03em; font-weight: 700;
    }
    /* Even stacked, a single very long enum value must be able to wrap
       internally rather than force the row wider than the screen. */
    .tbl-responsive .badge { white-space: normal; text-align: center; }
  }
</style>
</head>
<body>
<header>
  <div class="brand-row">
    <div class="brand">
      <span class="brand-title">CryptoPulse Research Lab</span>
    </div>
    <span class="ro-badge">READ-ONLY</span>
  </div>
  <p class="subtitle">Technical tools: data, experiments and diagnostics. <a class="backlink" href="/research-lab">&larr; Back to the Research Lab</a></p>
  <div class="freshness" id="freshnessRow"><span class="dot" id="freshDot"></span><span id="freshText">Checking data freshness&hellip;</span></div>
  <nav class="tabs" id="nav"></nav>
</header>
<main id="app"></main>
<script>
(function () {
  var PAGES = ['Dashboard', 'Experiment 5', 'Sentiment', 'Market', 'Results', 'Timeline', 'Methodology', 'Events', 'Evidence', 'Sources', 'Pipeline', 'Stage 7'];
  // Populated by renderStage7() with {event_category, event_ts, reasons,
  // questions} per open request_id -- read back by the copy-prompt button
  // handler so the prompt text never has to round-trip through an HTML
  // attribute.
  var stage7RequestsById = {};
  var nav = document.getElementById('nav');
  var app = document.getElementById('app');
  // Advanced home: the 12 technical pages grouped in three collapsible sections (every page and route unchanged).
  var GROUPS = [
    { title: 'Data &amp; Sources', blurb: 'What was collected: events, news evidence, V1 sources and sentiment.', pages: [
      ['Events', 'Every detected market event'], ['Evidence', 'News collected around one event and the BTC reaction'],
      ['Sources', 'V1 sources and their measured effectiveness (EXP-005)'], ['Sentiment', 'Composite sentiment and source intelligence'],
      ['Market', 'Sentiment against the BTC price']] },
    { title: 'Experiments &amp; Validation', blurb: 'Research experiments, their results and how they are judged.', pages: [
      ['Experiment 5', 'Deterministic challenger: lifecycle and decisions'], ['Results', 'Challenger against the V1 baseline'],
      ['Methodology', 'Definitions, population and known limitations'], ['Timeline', 'Research timeline']] },
    { title: 'System Diagnostics', blurb: 'Collection health, pipeline stages and research requests.', pages: [
      ['Dashboard', 'Collection overview, key counts and data freshness'], ['Pipeline', 'Research pipeline stages, feeds and gaps'],
      ['Stage 7', 'Research requests and AI response registration (admin token required)']] },
  ];
  function groupOf(page) { for (var g = 0; g < GROUPS.length; g++) for (var k = 0; k < GROUPS[g].pages.length; k++) if (GROUPS[g].pages[k][0] === page) return GROUPS[g]; return null; }
  var current = 'Home';
  var selectedEventId = null;
  var chartRange = '7d';
  var lastDashboard = null;
  // Which source_key's per-horizon detail is expanded in the Source
  // Effectiveness (EXP-005) section of the Sources tab. Presentation
  // state only -- never affects which sources are fetched or shown.
  var sourceEffExpandedKey = null;

  function esc(s) {
    return String(s === null || s === undefined || s === '' ? String.fromCharCode(8212) : s)
      .replace(/[&<>"']/g, function (c) { return ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]; });
  }
  function fmtTs(ts) {
    if (!ts) return String.fromCharCode(8212);
    var d = new Date(ts);
    return d.toISOString().slice(0, 16).replace('T', ', ') + ' UTC';
  }
  function fmtAgo(ts) {
    if (!ts) return null;
    var ms = Date.now() - ts;
    if (ms < 0) return 'moments ago';
    var m = Math.floor(ms / 60000), h = Math.floor(ms / 3600000), d = Math.floor(ms / 86400000);
    if (d > 0) return d + 'd ago';
    if (h > 0) return h + 'h ago';
    if (m > 0) return m + 'm ago';
    return 'moments ago';
  }
  function badge(text, cls) {
    return '<span class="badge ' + (cls || 'b-outline') + '">' + esc(text) + '</span>';
  }
  function badgeForAffinity(status) {
    if (status === 'DIRECT_TOPIC_RELEVANCE') return badge('DIRECT TOPIC RELEVANCE', 'b-strong');
    if (status === 'NO_DIRECT_TOPIC_AFFINITY') return badge('NO DIRECT AFFINITY', 'b-unknown');
    return badge(status, 'b-unknown');
  }
  function badgeForRelation(rel) {
    if (rel === 'PRE_EVENT') return badge('PRE-EVENT', 'b-strong');
    if (rel === 'SAME_WINDOW') return badge('SAME WINDOW', 'b-plausible');
    if (rel === 'POST_EVENT') return badge('POST-EVENT', 'b-outline');
    return badge(rel || 'UNKNOWN', 'b-unknown');
  }
  function tile(label, value, help) {
    return '<div class="tile"><div class="m-label">' + esc(label) + '</div><div class="m-value">' + value +
      '</div><div class="m-help">' + esc(help) + '</div></div>';
  }
  function emptyState(headline, detail) {
    return '<div class="empty"><div class="headline">' + esc(headline) + '</div><div class="detail">' + esc(detail) + '</div></div>';
  }
  async function fetchJson(path) {
    var res = await fetch(path);
    return res.json();
  }

  // ---- Next scheduled boundary: purely a client-side calculation from
  // the PUBLICLY KNOWN, static cron pattern (0 */6 * * * UTC) -- not a
  // live GitHub Actions query (that remains UNKNOWN throughout this
  // page). GitHub Actions itself may run a scheduled workflow a little
  // after this boundary (documented, best-effort behavior), so this is
  // phrased as the earliest possible time, not a guarantee. ----
  function nextScheduleBoundary() {
    var now = new Date();
    var next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), Math.floor(now.getUTCHours() / 6) * 6 + 6, 0, 0));
    return next;
  }

  function renderNav() {
    var grp = groupOf(current);
    nav.innerHTML = current === 'Home' ? '' : '<button data-page="Home" class="nav-home">&larr; All tools</button>' + (grp ? grp.pages : []).map(function (pp) {
      var p = pp[0];
      return '<button data-page="' + p + '" class="' + (p === current ? 'active' : '') + '">' + p + '</button>';
    }).join('');
    var btns = nav.querySelectorAll('button');
    for (var i = 0; i < btns.length; i++) {
      btns[i].addEventListener('click', function (e) {
        current = e.currentTarget.dataset.page;
        if (current !== 'Evidence') selectedEventId = null;
        render();
      });
    }
  }

  function renderFreshness(dashboard) {
    var dot = document.getElementById('freshDot');
    var text = document.getElementById('freshText');
    if (!dashboard || !dashboard.btc_latest) {
      dot.className = 'dot';
      text.textContent = 'No production data available yet';
      return;
    }
    var ago = fmtAgo(dashboard.btc_latest.ts);
    var ms = Date.now() - dashboard.btc_latest.ts;
    dot.className = 'dot' + (ms < 6 * 3600000 ? ' fresh' : '');
    text.textContent = 'BTC price data updated ' + ago;
  }

  // =====================================================================
  // Mini SVG line chart -- vanilla, no library, per the project's
  // no-new-dependency constraint. Descriptive only: shows what BTC price
  // actually did over the selected window. No prediction, no trend line,
  // no forecast.
  // =====================================================================
  function renderBtcChart(series, range) {
    if (!series || series.length < 2) {
      return emptyState('Not enough BTC data yet', 'A chart needs at least two price points in this window.');
    }
    var rangeMs = range === '24h' ? 86400000 : range === '30d' ? 2592000000 : 604800000;
    var maxTs = series[series.length - 1].ts;
    var pts = series.filter(function (p) { return p.ts >= maxTs - rangeMs; });
    if (pts.length < 2) pts = series.slice(-2);
    var w = 320, h = 130, padL = 44, padR = 10, padT = 10, padB = 20;
    var minP = Math.min.apply(null, pts.map(function (p) { return p.btc_price; }));
    var maxP = Math.max.apply(null, pts.map(function (p) { return p.btc_price; }));
    if (minP === maxP) { minP -= 1; maxP += 1; }
    var minTs = pts[0].ts, maxTs2 = pts[pts.length - 1].ts;
    function x(ts) { return padL + (maxTs2 === minTs ? 0 : (ts - minTs) / (maxTs2 - minTs)) * (w - padL - padR); }
    function y(p) { return padT + (1 - (p - minP) / (maxP - minP)) * (h - padT - padB); }
    var d = pts.map(function (p, i) { return (i === 0 ? 'M' : 'L') + x(p.ts).toFixed(1) + ',' + y(p.btc_price).toFixed(1); }).join(' ');
    var areaD = d + ' L' + x(pts[pts.length - 1].ts).toFixed(1) + ',' + (h - padB) + ' L' + x(pts[0].ts).toFixed(1) + ',' + (h - padB) + ' Z';
    var svg = '<svg viewBox="0 0 ' + w + ' ' + h + '" preserveAspectRatio="none" id="btcSvg">' +
      '<defs><linearGradient id="btcFill" x1="0" y1="0" x2="0" y2="1">' +
      '<stop offset="0%" stop-color="#6d7bff" stop-opacity="0.35"/>' +
      '<stop offset="100%" stop-color="#6d7bff" stop-opacity="0"/></linearGradient></defs>' +
      '<path d="' + areaD + '" fill="url(#btcFill)" stroke="none"></path>' +
      '<path d="' + d + '" fill="none" stroke="#8b93ff" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"></path>' +
      '<text class="chart-axis" x="' + padL + '" y="' + (h - 4) + '">' + esc(fmtTs(pts[0].ts).split(',')[0]) + '</text>' +
      '<text class="chart-axis" x="' + (w - padR) + '" y="' + (h - 4) + '" text-anchor="end">' + esc(fmtTs(pts[pts.length - 1].ts).split(',')[0]) + '</text>' +
      '<text class="chart-axis" x="2" y="' + (padT + 8) + '">$' + Math.round(maxP).toLocaleString() + '</text>' +
      '<text class="chart-axis" x="2" y="' + (h - padB) + '">$' + Math.round(minP).toLocaleString() + '</text>' +
      '<circle id="btcDot" cx="0" cy="0" r="3.5" fill="#fff" stroke="#6d7bff" stroke-width="2" style="display:none"></circle>' +
      '<line id="btcGuide" x1="0" y1="' + padT + '" x2="0" y2="' + (h - padB) + '" stroke="#374063" stroke-width="1" style="display:none"></line>' +
      '</svg>';
    setTimeout(function () {
      var svgEl = document.getElementById('btcSvg');
      var tooltip = document.getElementById('btcTooltip');
      var dotEl = document.getElementById('btcDot');
      var guideEl = document.getElementById('btcGuide');
      if (!svgEl) return;
      function handleMove(clientX) {
        var rect = svgEl.getBoundingClientRect();
        var relX = (clientX - rect.left) / rect.width * w;
        var nearest = pts[0], nd = Infinity;
        for (var i = 0; i < pts.length; i++) {
          var dist = Math.abs(x(pts[i].ts) - relX);
          if (dist < nd) { nd = dist; nearest = pts[i]; }
        }
        var px = x(nearest.ts), py = y(nearest.btc_price);
        dotEl.setAttribute('cx', px); dotEl.setAttribute('cy', py); dotEl.style.display = 'block';
        guideEl.setAttribute('x1', px); guideEl.setAttribute('x2', px); guideEl.style.display = 'block';
        if (tooltip) {
          tooltip.style.display = 'block';
          tooltip.style.left = (px / w * 100) + '%';
          tooltip.style.top = (py / h * 100) + '%';
          tooltip.innerHTML = '<div class="tt-price">$' + Math.round(nearest.btc_price).toLocaleString() + '</div><div class="tt-time">' + esc(fmtTs(nearest.ts)) + '</div>';
        }
      }
      function handleLeave() {
        dotEl.style.display = 'none'; guideEl.style.display = 'none';
        if (tooltip) tooltip.style.display = 'none';
      }
      svgEl.addEventListener('pointermove', function (e) { handleMove(e.clientX); });
      svgEl.addEventListener('pointerleave', handleLeave);
      svgEl.addEventListener('pointerdown', function (e) { handleMove(e.clientX); });
    }, 0);
    return '<div class="chart-wrap">' + svg + '<div class="chart-tooltip" id="btcTooltip"></div></div>';
  }

  function whatIsThisCard() {
    return '<div class="card">' +
      '<h2 class="card-title">What is this?</h2>' +
      '<p>Research Lab is CryptoPulse\\'s observation area. It tracks significant BTC market events and collects public news evidence around them.</p>' +
      '<p><b>It does not change the trading model.</b> Nothing here writes to, or affects, V1 or V2 predictions.</p>' +
      '</div>';
  }

  function whereAreWeCard(d) {
    var eventsCount = d.research_events_count, evidenceCount = d.research_event_evidence_count;
    var latestEvidence = d.latest_evidence_collection_ts;
    var analysisRuns = d.analysis_runs_total || 0, analysisLatestTs = d.analysis_latest_ts;
    var analysisStep = analysisRuns === 0
      ? { name: 'Analyse', dotClass: 'idle', dotChar: String.fromCharCode(9675),
          desc: 'Not started. No EXP-005/009/010 analysis has been persisted yet.' }
      : { name: 'Analyse', dotClass: 'data', dotChar: String(analysisRuns),
          desc: '<b>' + analysisRuns + '</b> analysis run' + (analysisRuns === 1 ? '' : 's') +
            ' recorded across EXP-005 (source effectiveness), EXP-009 (event' + String.fromCharCode(215) +
            'source' + String.fromCharCode(215) + 'evidence) and EXP-010 (source dialogue validation).' +
            (analysisLatestTs ? ' Latest: <b>' + esc(fmtTs(analysisLatestTs)) + '</b>.' : '') +
            ' See the Pipeline tab for per-experiment detail.' };
    var steps = [
      { name: 'Schedule', dotClass: 'done', dotChar: String.fromCharCode(10003),
        desc: 'Configured to run automatically <b>every 6 hours</b>.' },
      { name: 'Run tests', dotClass: 'unknown', dotChar: '?',
        desc: 'Automated tests must pass before each run touches real data. Whether the most recent run\\'s tests passed is <b>UNKNOWN</b> to this page &mdash; GitHub Actions run history isn\\'t exposed here.' },
      { name: 'Detect events', dotClass: 'data', dotChar: String(eventsCount),
        desc: '<b>' + eventsCount + '</b> market event' + (eventsCount === 1 ? '' : 's') + ' recorded so far. Whether detection is running right now is <b>UNKNOWN</b>.' },
      { name: 'Collect evidence', dotClass: 'data', dotChar: String(evidenceCount),
        desc: '<b>' + evidenceCount + '</b> evidence row' + (evidenceCount === 1 ? '' : 's') + ' collected so far from public RSS feeds.' },
      { name: 'Store evidence', dotClass: evidenceCount > 0 ? 'data' : 'idle', dotChar: evidenceCount > 0 ? String.fromCharCode(10003) : String.fromCharCode(9675),
        desc: latestEvidence ? 'Latest evidence stored: <b>' + esc(fmtTs(latestEvidence)) + '</b>.' : 'No evidence has been stored yet.' },
      analysisStep,
    ];
    var html = '<div class="card glow"><h2 class="card-title">Where are we?</h2><div class="stepper">';
    for (var i = 0; i < steps.length; i++) {
      var s = steps[i];
      html += '<div class="step"><div class="step-dot ' + s.dotClass + '">' + s.dotChar + '</div>' +
        '<div class="step-name">' + (i + 1) + '. ' + esc(s.name) + '</div>' +
        '<div class="step-desc">' + s.desc + '</div></div>';
    }
    html += '</div></div>';
    return html;
  }

  function whatHappensNextCard(d) {
    var next = nextScheduleBoundary();
    var nextStr = next.toISOString().slice(0, 16).replace('T', ', ') + ' UTC (earliest possible &mdash; GitHub Actions may run it a little later)';
    return '<div class="card">' +
      '<h2 class="card-title">What happens next?</h2>' +
      '<p>The next scheduled run will check recent BTC data for significant market events. For eligible events, it will attempt to collect public RSS evidence and store it in the research database.</p>' +
      '<p class="muted" style="font-size:12px;">Next scheduled check: <b style="color:#cfd3e6;">' + nextStr + '</b></p>' +
      '<p>What to expect:</p>' +
      '<ul style="margin:6px 0 0; padding-left: 18px; font-size: 12.5px; color: #cfd3e6; line-height: 1.6;">' +
      '<li>New market events may appear.</li>' +
      '<li>Evidence rows may begin appearing.</li>' +
      '<li>Evidence is linked to an event by time window, not by proven causation.</li>' +
      '<li>Older events may remain without evidence if they fall outside the collection window.</li>' +
      '<li>Much more evidence is required before drawing any conclusion about source usefulness.</li>' +
      '</ul></div>';
  }

  function howToReadCard() {
    return '<div class="card"><h2 class="card-title">How to read this</h2><div class="glossary">' +
      '<div class="gloss-card"><div class="gloss-title">BTC Price</div><div class="gloss-desc">Shows what BTC is doing.</div></div>' +
      '<div class="gloss-card"><div class="gloss-title">V1 Composite</div><div class="gloss-desc">Shows the current V1 sentiment score.</div></div>' +
      '<div class="gloss-card"><div class="gloss-title">Research Event</div><div class="gloss-desc">Marks a significant market movement detected by the system.</div></div>' +
      '<div class="gloss-card"><div class="gloss-title">Evidence</div><div class="gloss-desc">Public information collected around an event.</div></div>' +
      '</div><div class="callout" style="margin-top:12px;"><b>Important:</b> an event tells us <b>WHAT</b> happened in the market. Evidence helps investigate <b>WHY</b> it may have happened. Neither automatically proves that a source caused the move.</div></div>';
  }

  async function renderDashboard() {
    app.innerHTML = '<div class="skeleton">Loading dashboard&hellip;</div>';
    var d = await fetchJson('/api/research-lab/dashboard');
    if (!d.ok) { app.innerHTML = emptyState('Could not load dashboard', String(d.error || '')); return; }
    lastDashboard = d;
    renderFreshness(d);
    var btcVal = d.btc_latest ? '$' + Number(d.btc_latest.btc_price).toLocaleString() : String.fromCharCode(8212);
    var v1Val = d.v1_composite_latest ? String(d.v1_composite_latest.v1_composite) : String.fromCharCode(8212);
    var html = whatIsThisCard();
    html += whereAreWeCard(d);
    html += whatHappensNextCard(d);
    html += '<h2 class="section-title">Key metrics</h2><div class="grid metrics">' +
      tile('BTC Price', esc(btcVal), 'Latest observed BTC price') +
      tile('V1 Composite', esc(v1Val), 'Current V1 market-wide sentiment score (0-100) -- distinct from any Stage 7 per-event assessment (see the Stage 7 tab)') +
      tile('Research Events', d.research_events_count, 'Market events detected') +
      tile('Evidence Rows', d.research_event_evidence_count, 'News/evidence records collected') +
      '</div>';
    html += '<h2 class="section-title">Recent BTC movement</h2><div class="card">' +
      '<div class="chart-ranges" id="rangeButtons">' +
      ['24h', '7d', '30d'].map(function (r) { return '<button data-range="' + r + '" class="' + (r === chartRange ? 'active' : '') + '">' + r + '</button>'; }).join('') +
      '</div><div id="chartHost">' + renderBtcChart(d.btc_price_series, chartRange) + '</div>' +
      '<p class="muted" style="font-size:11px; margin-top:8px;">Descriptive only &mdash; shows past price action, not a prediction.</p></div>';
    html += '<h2 class="section-title">Recent research events</h2>';
    if (!d.recent_events.length) {
      html += '<div class="card">' + emptyState('No production evidence collected yet.', 'No market events have been recorded yet. Check back after the pipeline has run.') + '</div>';
    } else {
      for (var i = 0; i < d.recent_events.length; i++) {
        html += eventCard(d.recent_events[i], true);
      }
    }
    html += howToReadCard();
    html += '<div class="card"><h2 class="card-title">Important notes</h2>' +
      '<p>Research Lab is <b>read-only</b>. It cannot change V1 weights, V2 predictions, or trigger any trade decision.</p>' +
      '<p>Where this page cannot verify something (like a live GitHub Actions run), it says <b>UNKNOWN</b> instead of guessing.</p></div>';
    app.innerHTML = html;
    var rBtns = document.querySelectorAll('#rangeButtons button');
    for (var j = 0; j < rBtns.length; j++) {
      rBtns[j].addEventListener('click', function (e) {
        chartRange = e.currentTarget.dataset.range;
        document.getElementById('chartHost').innerHTML = renderBtcChart(lastDashboard.btc_price_series, chartRange);
        var all = document.querySelectorAll('#rangeButtons button');
        for (var k = 0; k < all.length; k++) all[k].classList.toggle('active', all[k] === e.currentTarget);
      });
    }
  }

  function eventCard(e, clickable) {
    var html = '<div class="ev-card' + (clickable ? '' : '') + '"' + (clickable ? ' data-event-id="' + e.event_id + '"' : '') + '>' +
      '<div class="ev-head"><span class="ev-id">Event #' + e.event_id + '</span>' + badge(e.direction || String.fromCharCode(8212), e.direction === 'UP' ? 'b-verified' : 'b-blocked') + '</div>' +
      '<div class="ev-cat">' + esc(e.category) + '</div>' +
      '<div class="ev-row"><span class="k">Event time</span><span class="v">' + esc(fmtTs(e.event_ts)) + '</span></div>' +
      (e.intensity !== undefined ? '<div class="ev-row"><span class="k">Intensity</span><span class="v">' + esc(e.intensity != null ? Number(e.intensity).toFixed(2) : String.fromCharCode(8212)) + '</span></div>' : '') +
      '<div class="ev-row"><span class="k">Evidence</span><span class="v">' + e.evidence_count + '</span></div>' +
      (clickable ? '<div class="tap-hint">Tap to inspect &rarr;</div>' : '') +
      '</div>';
    return html;
  }

  async function renderEvents() {
    app.innerHTML = '<div class="skeleton">Loading events&hellip;</div>';
    var d = await fetchJson('/api/research-lab/events?limit=50&offset=0');
    if (!d.ok) { app.innerHTML = emptyState('Could not load events', ''); return; }
    var html = '<div class="card"><h2 class="card-title">Event explorer</h2>' +
      '<p>Each event is a significant BTC market movement detected from price data. Tap any event to see details and evidence.</p></div>';
    if (!d.events.length) {
      html += emptyState('No production evidence collected yet.', 'No market events have been recorded yet.');
    } else {
      for (var i = 0; i < d.events.length; i++) html += eventCard(d.events[i], true);
    }
    app.innerHTML = html;
    var cards = document.querySelectorAll('.ev-card[data-event-id]');
    for (var j = 0; j < cards.length; j++) {
      cards[j].addEventListener('click', function (e) {
        selectedEventId = e.currentTarget.dataset.eventId;
        current = 'Evidence';
        render();
      });
    }
  }

  function reactionTile(label, r) {
    if (!r || r.status !== 'OK') {
      return tile(label + ' reaction', esc(String.fromCharCode(8212)), 'INSUFFICIENT EVIDENCE for this horizon');
    }
    var pct = r.return_pct;
    var shown = (pct >= 0 ? '+' : '') + pct.toFixed(2) + '%';
    return tile(label + ' reaction', esc(shown), 'Quality: ' + (r.quality || 'UNKNOWN').toLowerCase());
  }

  async function renderEvidence() {
    app.innerHTML = '<div class="skeleton">Loading&hellip;</div>';
    if (!selectedEventId) {
      var list = await fetchJson('/api/research-lab/events?limit=1&offset=0');
      if (list.ok && list.events.length) selectedEventId = list.events[0].event_id;
    }
    if (!selectedEventId) {
      app.innerHTML = '<div class="card">' + emptyState('No production evidence collected yet.', 'No events exist yet to show evidence for.') + '</div>';
      return;
    }
    var d = await fetchJson('/api/research-lab/event?event_id=' + encodeURIComponent(selectedEventId));
    if (!d.ok) { app.innerHTML = emptyState('Event not found', ''); return; }
    var ev = d.event;
    var html = '<button class="back" id="backBtn">&larr; Back to Events</button>';

    html += '<div class="card"><h2 class="card-title">What happened</h2>' +
      '<div class="ev-row"><span class="k">Category</span><span class="v">' + esc(ev.category) + '</span></div>' +
      '<div class="ev-row"><span class="k">Direction</span><span class="v">' + esc(ev.direction) + '</span></div>' +
      '<div class="ev-row"><span class="k">Intensity</span><span class="v">' + esc(ev.intensity != null ? Number(ev.intensity).toFixed(2) : String.fromCharCode(8212)) + '</span></div>' +
      '</div>';

    html += '<div class="card"><h2 class="card-title">When</h2>' +
      '<div class="ev-row"><span class="k">Event time</span><span class="v">' + esc(fmtTs(ev.event_ts)) + '</span></div>' +
      '<div class="ev-row"><span class="k">Detected at</span><span class="v">' + esc(fmtTs(ev.detection_ts)) + '</span></div>' +
      '</div>';

    html += '<div class="card"><h2 class="card-title">Why was it detected?</h2>' +
      '<div class="ev-row"><span class="k">Trigger metric</span><span class="v">' + esc(ev.trigger_metric) + '</span></div>' +
      '<div class="ev-row"><span class="k">Threshold</span><span class="v">' + esc(ev.trigger_threshold) + '</span></div>' +
      '<div class="ev-row"><span class="k">Detector version</span><span class="v">' + esc(ev.trigger_version) + '</span></div>' +
      '</div>';

    html += '<h2 class="section-title">Observed BTC reaction</h2><div class="grid metrics">' +
      reactionTile('6h', d.btc_reaction['6h']) + reactionTile('12h', d.btc_reaction['12h']) + reactionTile('24h', d.btc_reaction['24h']) +
      '</div><div class="callout" style="margin-top:8px; margin-bottom: 16px;">This event was detected from market data. It does not by itself identify the real-world cause of the move.</div>';

    html += '<h2 class="section-title">Evidence</h2>';
    if (!d.evidence.length) {
      html += '<div class="card">' + emptyState('No production evidence collected yet.', 'What this means: the research pipeline has not yet stored qualifying news evidence for this event.') + '</div>';
    } else {
      html += '<div class="card" style="padding:12px 14px;"><p style="font-size:12px;">Relationship describes when the article was published relative to the detected market event.</p></div>';
      for (var i = 0; i < d.evidence.length; i++) {
        var ev2 = d.evidence[i];
        html += '<div class="item-card">' +
          '<div class="link-row"><span style="font-weight:800; font-size:13px;">' + esc(ev2.publisher) + '</span>' + badgeForRelation(ev2.evidence_relation) + '</div>' +
          '<p style="margin-top:8px; font-size:13.5px; font-weight:600;">' + esc(ev2.headline) + '</p>' +
          '<div class="ev-row"><span class="k">Published</span><span class="v">' + esc(fmtTs(ev2.publication_ts)) + '</span></div>' +
          '<div class="ev-row"><span class="k">Collected</span><span class="v">' + esc(fmtTs(ev2.collection_ts)) + '</span></div>' +
          '<div style="margin-top:8px;"><a class="article-link" href="' + esc(ev2.article_url) + '" target="_blank" rel="noopener">Open article &rarr;</a></div>' +
          '</div>';
      }
    }
    app.innerHTML = html;
    var backBtn = document.getElementById('backBtn');
    if (backBtn) backBtn.addEventListener('click', function () { current = 'Events'; render(); });
  }

  function badgeForLevel1(status) {
    if (status === 'OK') return badge('OK', 'b-strong');
    if (status === 'NO_DATA' || status === 'NO_VARIATION') return badge(status, 'b-blocked');
    return badge(status || 'UNKNOWN', 'b-unknown');
  }
  function badgeForNotAdvanced(reason) {
    if (!reason) return badge('REACHED SIGNIFICANCE (Level 2/3)', 'b-strong');
    return badge(reason, reason === 'NO_SIGNIFICANT_HORIZON' ? 'b-plausible' : 'b-blocked');
  }

  // Formats a p-value for display without ever implying it equals
  // exactly zero (floating-point underflow on a tiny real p-value, or a
  // genuinely extreme result, both round to "< 0.001", never "0.000").
  // Returns plain text (a real "<" character) -- callers must esc() it
  // before insertion, exactly like every other computed string here.
  function fmtPValue(p) {
    if (typeof p !== 'number' || isNaN(p)) return String.fromCharCode(8212);
    if (p < 0.001) return '< 0.001';
    return p.toFixed(3);
  }
  // Null-safe correlation/effect-size formatter. Returns plain text.
  function fmtEffectSize(r) {
    if (typeof r !== 'number' || isNaN(r)) return String.fromCharCode(8212);
    return (r > 0 ? '+' : '') + r.toFixed(3);
  }

  // Derives ONLY summary counts from the latest persisted EXP-005
  // report's own per-source array (se.sources) -- every number here is
  // a live tally over that array, never a hardcoded figure, and it
  // recomputes honestly from whatever the backend actually returns
  // (e.g. level5_computed would reflect reality if hypothesis_gate.py
  // is ever wired in and starts reporting computed:true).
  function deriveSourceEffectivenessSummary(se) {
    if (!se || !Array.isArray(se.sources)) return null;
    var total = se.sources.length, discovered = 0, observed = 0, eligible = 0,
      anySignificant = 0, oosImproved = 0, level5Computed = 0;
    for (var i = 0; i < se.sources.length; i++) {
      var s = se.sources[i];
      if (s.level1_discovered) discovered++;
      if (s.level1_observed) observed++;
      if (s.level4_eligible_for_level2plus) eligible++;
      if (s.any_significant_horizon) anySignificant++;
      if (s.horizons && s.horizons.some(function (h) { return h.level3 && h.level3.oos_status === 'IMPROVED'; })) oosImproved++;
      if (s.level5_hypothesis_gate && s.level5_hypothesis_gate.computed) level5Computed++;
    }
    return {
      total: total, discovered: discovered, observed: observed, eligible: eligible,
      any_significant: anySignificant, oos_improved: oosImproved, level5_computed: level5Computed,
    };
  }

  function renderSourceEffectivenessSummary(se, summary) {
    return '<div class="card glow"><h2 class="card-title">Source Effectiveness (EXP-005) &mdash; Summary</h2>' +
      '<p>Statistical coverage/association/incremental-information results for all 21 known V1 sources, ' +
      'read directly from the weekly <code>exp005-source-effectiveness.yml</code> analysis -- computed ' +
      'entirely in research/source_analysis.py, never recomputed here.</p>' +
      '<div class="grid metrics" style="margin-top:10px;">' +
        tile('Discovered', summary.discovered + ' / ' + summary.total, summary.observed + ' with data present') +
        tile('Eligible', summary.eligible + ' / ' + summary.total, 'Passed Level 1 coverage + variation checks') +
        tile('1+ significant', summary.any_significant + ' / ' + summary.total, 'BH-adjusted p < 0.05, at least 1 horizon') +
        tile('OOS improved', summary.oos_improved + ' / ' + summary.total, 'Beat the V1-composite-only baseline, out-of-sample') +
      '</div>' +
      '<div class="ev-row" style="margin-top:2px;"><span class="k">Level 5 -- hypothesis gate</span><span class="v">' +
        badge(summary.level5_computed + ' / ' + summary.total + ' COMPUTED', summary.level5_computed > 0 ? 'b-strong' : 'b-unknown') + '</span></div>' +
      '<p style="font-size:12px; color:var(--muted); margin-top:6px;">research/hypothesis_gate.py’s BUILD_REQUEST/signal-family ' +
      'pipeline is not wired into any scheduled job and has never persisted a result against production data -- reaching Level 2/3 ' +
      'significance above is reported as exactly that, never as passing that separate, stricter gate.</p>' +
      '<div class="ev-row"><span class="k">Analysis age</span><span class="v">' +
        esc(se.analysis.age_hours + 'h old') + '</span></div>' +
      '<div class="ev-row"><span class="k">Configured window vs. observed range</span><span class="v">' +
        esc(se.data_window.configured_max_window_days + 'd ceiling requested, ' +
          (se.data_window.observed_data_range ? se.data_window.observed_data_range.span_days + 'd actually observed' : 'observed range unknown')) +
        '</span></div>' +
      '<div class="caveat-box"><b>Not proof of predictive value.</b> A significant or OOS-improved result above means a source cleared ' +
      'a research threshold against historical data -- it is not causal evidence, and on its own it does not authorize any change to ' +
      'production sentiment weights or source selection. Any such change would still require the separate Level 5 hypothesis gate below, ' +
      'which is not currently computed.</div>' +
      '</div>';
  }

  function renderSourceEffectivenessGlossary() {
    return '<div class="card"><h2 class="card-title">Terms used below</h2><div class="glossary">' +
      '<div class="gloss-card"><div class="gloss-title">Effect size (r)</div><div class="gloss-desc">Pearson correlation between this ' +
      'source and BTC’s forward return at that horizon. A correlation is not causation and is not the same as predictive value.</div></div>' +
      '<div class="gloss-card"><div class="gloss-title">BH-adjusted p</div><div class="gloss-desc">The p-value after Benjamini-Hochberg ' +
      'correction for testing many sources and horizons at once, so it accounts for chance findings across all of them together.</div></div>' +
      '<div class="gloss-card"><div class="gloss-title">Redundancy</div><div class="gloss-desc">Correlation with the existing V1 composite ' +
      'score. High redundancy means this source likely duplicates information the composite already captures.</div></div>' +
      '<div class="gloss-card"><div class="gloss-title">OOS result</div><div class="gloss-desc">Out-of-sample: whether adding this source ' +
      'reduced forecast error beyond the V1 composite alone, using only data available at each historical evaluation point (a chronological, ' +
      'not random, train/test split).</div></div>' +
      '</div></div>';
  }

  // A compact, always-visible summary of a single horizon's OOS outcome
  // for this source -- distinct from any individual horizon's own
  // status, which remains fully visible in the per-horizon table below.
  function oosSummaryForSource(s) {
    if (!s.horizons || !s.horizons.length) return { text: 'OOS NOT COMPUTED', cls: 'b-unknown' };
    if (s.horizons.some(function (h) { return h.level3 && h.level3.status === 'OK' && h.level3.oos_status === 'IMPROVED'; })) {
      return { text: 'OOS IMPROVED (>=1 horizon)', cls: 'b-strong' };
    }
    if (s.horizons.some(function (h) { return h.level3 && h.level3.status === 'OK'; })) {
      return { text: 'OOS NOT IMPROVED', cls: 'b-unknown' };
    }
    if (s.horizons.some(function (h) { return h.level3 && h.level3.status === 'INSUFFICIENT_DATA'; })) {
      return { text: 'OOS INSUFFICIENT DATA', cls: 'b-plausible' };
    }
    return { text: 'OOS NOT COMPUTED', cls: 'b-unknown' };
  }
  function significantHorizonCount(s) {
    if (!s.horizons) return 0;
    var c = 0;
    for (var i = 0; i < s.horizons.length; i++) if (s.horizons[i].evidence_label === 'STATISTICALLY_SIGNIFICANT') c++;
    return c;
  }
  function redundancyChip(s) {
    var r = s.redundancy_vs_composite;
    if (!r) return badge('REDUNDANCY N/A', 'b-unknown');
    if (r.strong_redundancy) return badge('STRONG REDUNDANCY (r=' + fmtEffectSize(r.r) + ')', 'b-blocked');
    return badge('redundancy r=' + fmtEffectSize(r.r), 'b-outline');
  }

  // Renders one source's per-horizon detail as a real <table> on wider
  // screens and a labeled stacked list on narrow ones (see .tbl-responsive
  // in <style>) -- never a fixed-width table that would force horizontal
  // scrolling on a phone.
  function renderSourceHorizonTable(s) {
    var rows = '';
    for (var j = 0; j < s.horizons.length; j++) {
      var h = s.horizons[j], l2 = h.level2, l3 = h.level3;
      var sigCell = l2
        ? (badge(h.evidence_label || (l2.significant ? 'SIGNIFICANT' : 'NOT SIGNIFICANT'), h.evidence_label === 'STATISTICALLY_SIGNIFICANT' ? 'b-strong' : 'b-unknown') +
           (l2.sample_size_status === 'SMALL_SAMPLE_CAUTION' ? '&nbsp;' + badge('SMALL SAMPLE', 'b-plausible') : ''))
        : badge('NOT COMPUTED', 'b-unknown');
      var oosCell = l3
        ? (l3.status === 'OK'
            ? badge(l3.oos_status || 'UNKNOWN', l3.oos_status === 'IMPROVED' ? 'b-strong' : 'b-unknown')
            : badge(l3.status === 'INSUFFICIENT_DATA' ? 'INSUFFICIENT DATA' : (l3.status || 'UNKNOWN'), 'b-plausible'))
        : badge('NOT COMPUTED', 'b-unknown');
      rows += '<tr>' +
        '<td data-label="Horizon">' + esc(h.horizon_hours + 'h') + '</td>' +
        '<td data-label="Sample size (n)">' + esc(l2 ? l2.n : null) + '</td>' +
        '<td data-label="Effect size (r)">' + esc(l2 ? fmtEffectSize(l2.effect_size_r) : null) + '</td>' +
        '<td data-label="BH-adj. p">' + esc(l2 ? fmtPValue(l2.p_corrected) : null) + '</td>' +
        '<td data-label="Significant">' + sigCell + '</td>' +
        '<td data-label="OOS result">' + oosCell + '</td>' +
        '</tr>';
    }
    return '<div class="table-wrap"><table class="tbl-responsive"><thead><tr>' +
      '<th>Horizon</th>' +
      '<th title="Number of paired observations used at this horizon">n</th>' +
      '<th title="Pearson correlation between this source and BTC forward return, at this horizon">Effect size (r)</th>' +
      '<th title="p-value after Benjamini-Hochberg correction across all sources and horizons tested together">BH-adj. p</th>' +
      '<th title="Whether this horizon cleared the BH-corrected significance threshold (alpha=0.05)">Significant</th>' +
      '<th title="Out-of-sample: did adding this source reduce forecast error beyond the V1 composite alone, on a chronological held-out split?">OOS result</th>' +
      '</tr></thead><tbody>' + rows + '</tbody></table></div>';
  }

  // The Level 5 (hypothesis gate) block is deliberately its own visually
  // distinct section, never merged into the Level 2/3 significance
  // badges above it -- reaching significance here is explicitly NOT the
  // same claim as clearing that separate, currently-uncomputed gate.
  function renderSourceExpandedDetail(s) {
    var html = '<div style="margin-top:10px; border-top:1px solid var(--border); padding-top:10px;">';
    if (s.coverage) {
      html += '<div class="ev-row"><span class="k">Coverage</span><span class="v">' +
        esc(s.coverage.present + '/' + (s.coverage.present + s.coverage.missing) + ' rows (' + s.coverage.coverage_pct + '%), ' +
          s.coverage.distinct_values + ' distinct values') + '</span></div>';
    }
    html += '<div class="ev-row"><span class="k">Not advanced further because</span><span class="v">' + badgeForNotAdvanced(s.not_advanced_reason) + '</span></div>';
    if (s.horizons && s.horizons.length && s.horizons.some(function (h) { return h.level2; })) {
      html += '<div style="margin:10px 0 6px; font-size:12px; color:var(--muted);">Per-horizon detail -- adjacent horizons overlap and are NOT independent confirmations of each other:</div>';
      html += renderSourceHorizonTable(s);
    } else {
      html += '<p style="font-size:12.5px; color:var(--muted); margin-top:6px;">No horizon-level results -- this source did not clear Level 1 eligibility.</p>';
    }
    html += '<div class="ev-row" style="margin-top:10px;"><span class="k">Level 5 -- hypothesis gate</span><span class="v">' + badge('NOT COMPUTED', 'b-unknown') + '</span></div>' +
      '<p style="font-size:11.5px; color:var(--muted); margin-top:4px;">' +
      esc((s.level5_hypothesis_gate && s.level5_hypothesis_gate.reason) || 'Not available.') + '</p>' +
      '</div>';
    return html;
  }

  function renderSourceCompactCard(s, expanded) {
    var sigCount = significantHorizonCount(s);
    var totalHorizons = (s.horizons && s.horizons.length) || 0;
    var oos = oosSummaryForSource(s);
    var eligible = s.level4_eligible_for_level2plus;
    var html = '<div class="src-card" data-src-key="' + esc(s.source_key) + '">' +
      '<div style="font-weight:800; font-size:14px; margin-bottom:2px; display:flex; justify-content:space-between; align-items:baseline; gap:8px;">' +
        '<span>' + esc(s.source_key) + '</span>' +
        (s.level1_discovered ? badgeForLevel1(s.level1_status) : badge('NOT DISCOVERED', 'b-unknown')) +
      '</div>' +
      '<div class="src-compact-row">' +
        (s.coverage ? badge(s.coverage.coverage_pct + '% coverage', 'b-outline') : badge('coverage N/A', 'b-unknown')) +
        badge(eligible ? 'ELIGIBLE' : 'NOT ELIGIBLE', eligible ? 'b-strong' : 'b-blocked') +
        badge(sigCount + '/' + totalHorizons + ' significant', sigCount > 0 ? 'b-strong' : 'b-unknown') +
        badge(oos.text, oos.cls) +
        redundancyChip(s) +
      '</div>' +
      '<div class="tap-hint">' + (expanded ? 'Tap to collapse' : 'Tap for per-horizon detail') + '</div>';
    if (expanded) html += renderSourceExpandedDetail(s);
    html += '</div>';
    return html;
  }

  // Renders research/source_analysis.py's own EXP-005 statistical report
  // (via getResearchLabSourceEffectiveness) as an ADDITIONAL section on
  // this SAME Sources tab -- deliberately not a separate tab, and
  // deliberately never merged into the affinity/event-relationship cards
  // above, which answer a completely different question (topical/textual
  // match to a news feed, not a statistical association with BTC).
  // expandedKey selects which single source's per-horizon detail (if
  // any) is currently shown expanded -- presentation state only.
  function renderSourceEffectivenessSection(se, expandedKey) {
    if (!se || !se.ok || !se.activated) {
      return '<div class="card"><h2 class="card-title">Source Effectiveness (EXP-005)</h2>' +
        emptyState('Not yet available.', (se && se.reason) || 'No EXP-005 analysis has been persisted yet.') +
        '</div>';
    }
    var summary = deriveSourceEffectivenessSummary(se);
    if (!summary) {
      return '<div class="card"><h2 class="card-title">Source Effectiveness (EXP-005)</h2>' +
        emptyState('Malformed analysis payload.', 'The latest persisted analysis did not include a usable sources list.') +
        '</div>';
    }
    var html = renderSourceEffectivenessSummary(se, summary) + renderSourceEffectivenessGlossary();
    if (!se.sources.length) {
      html += '<div class="card">' + emptyState('No sources in this analysis.', 'The latest persisted analysis did not include any source keys.') + '</div>';
      return html;
    }
    for (var i = 0; i < se.sources.length; i++) {
      try {
        html += renderSourceCompactCard(se.sources[i], se.sources[i].source_key === expandedKey);
      } catch (err) {
        html += '<div class="src-card">' + emptyState('Could not render this source', String((se.sources[i] && se.sources[i].source_key) || 'unknown')) + '</div>';
      }
    }
    return html;
  }

  async function renderSources() {
    app.innerHTML = '<div class="skeleton">Loading sources&hellip;</div>';
    var d = await fetchJson('/api/research-lab/sources');
    var se = await fetchJson('/api/research-lab/source-effectiveness');
    var html = '<div class="card"><h2 class="card-title">Sources</h2>' +
      '<p>Affinity is a predefined topic classification. It is <b>NOT</b> a performance score and does <b>NOT</b> mean this source has been proven useful. ' +
      '"Observed relationship" below is a separate, currently-uncomputed placeholder -- see the Source Effectiveness section below for the real, computed statistical results.</p></div>';
    if (!d.ok || !d.sources.length) {
      html += emptyState('No production evidence collected yet.', 'No source data is available yet.');
    } else {
      for (var i = 0; i < d.sources.length; i++) {
        var s = d.sources[i];
        html += '<div class="src-card">' +
          '<div style="font-weight:800; font-size:14px; margin-bottom:8px;">' + esc(s.source_key) + '</div>' +
          '<div class="ev-row"><span class="k">Affinity</span><span class="v">' + badgeForAffinity(s.affinity_status) + '</span></div>' +
          '<div class="ev-row"><span class="k">Observed relationship</span><span class="v">' + badge(s.observed_event_source_relationship, 'b-unknown') + '</span></div>' +
          '</div>';
      }
    }
    html += renderSourceEffectivenessSection(se, sourceEffExpandedKey);
    app.innerHTML = html;

    var srcCards = app.querySelectorAll('[data-src-key]');
    for (var ci = 0; ci < srcCards.length; ci++) {
      srcCards[ci].addEventListener('click', function (e) {
        var key = e.currentTarget.dataset.srcKey;
        sourceEffExpandedKey = (sourceEffExpandedKey === key) ? null : key;
        renderSources();
      });
    }
  }

  function flowStage(num, title, desc, fact) {
    return '<div class="flow-stage"><div class="flow-num">' + num + '</div>' +
      '<div class="flow-title">' + esc(title) + '</div>' +
      '<div class="flow-desc">' + desc + '</div>' +
      (fact ? '<div class="flow-fact">' + fact + '</div>' : '') +
      '</div>';
  }

  // Stage 6 ("Source analysis") badges -- built from
  // getResearchLabPipelineHealth()'s own exp009_source_analysis field
  // (see classifyExp009Freshness() in worker.js's backend section for
  // exactly what each state does and does not prove). Kept as small,
  // separately-testable functions rather than inlined, matching the
  // badgeForLevel1/badgeForNotAdvanced convention already established
  // for the Sources tab's EXP-005 section.
  function badgeForExp009Runs(exp009) {
    if (!exp009 || exp009.ok === false) return badge('UNKNOWN', 'b-unknown');
    if (exp009.n_runs === 0) return badge('NOT STARTED', 'b-unknown');
    return badge(exp009.n_runs + ' run(s)', 'b-strong');
  }
  function badgeForExp009Freshness(freshness) {
    if (freshness === 'STALE_NEW_EVIDENCE_AVAILABLE') return badge('STALE -- NEW EVIDENCE AVAILABLE', 'b-plausible');
    if (freshness === 'NO_NEWER_EVIDENCE_DETECTED') return badge('NO NEWER EVIDENCE DETECTED', 'b-outline');
    if (freshness === 'NOT_STARTED') return null; // no second badge needed when nothing has run at all
    return badge('FRESHNESS UNKNOWN', 'b-unknown');
  }

  // Stage 7 ("AI-assisted research & sentiment recalculation") badge --
  // built from /api/research-lab/stage7-overview's own already-persisted
  // counts. Never claims research happened merely because a request was
  // published (see that endpoint's own header comment) -- "N recalculated"
  // and "N request(s) open" are reported as separate facts, never merged.
  function badgeForStage7(stage7) {
    if (!stage7 || stage7.ok === false) return badge('UNKNOWN', 'b-unknown');
    if (!stage7.activated) return badge('NOT ACTIVATED -- MIGRATION 0016 NOT APPLIED', 'b-unknown');
    var recalculated = stage7.sentiment.total_events_recalculated;
    var openCount = stage7.requests.open.length;
    var byStatus = stage7.requests.by_status || {};
    // FAILED_RETRYABLE is retried automatically on a later scheduled run
    // (stage7-research-pipeline/run_stage7.py); FAILED_PERMANENT means
    // that retry loop gave up (MAX_PUBLISH_ATTEMPTS exhausted) and this
    // row now needs a human to look at it -- both count as a publish
    // failure here, never silently dropped once retries are exhausted.
    var failedCount = (byStatus.FAILED_RETRYABLE || 0) + (byStatus.FAILED_PERMANENT || 0);
    var out = badge(recalculated + ' event(s) recalculated', recalculated > 0 ? 'b-strong' : 'b-outline');
    if (openCount > 0) out += '&nbsp;' + badge(openCount + ' request(s) open', 'b-plausible');
    if (failedCount > 0) out += '&nbsp;' + badge(failedCount + ' publish failure(s)', 'b-unknown');
    return out;
  }

  async function renderPipeline() {
    app.innerHTML = '<div class="skeleton">Loading pipeline health&hellip;</div>';
    // Market data availability is a BTC-data fact, not an evidence-
    // collection fact -- pipeline-health has no BTC field at all, so
    // this also calls the EXISTING dashboard endpoint (no new endpoint)
    // specifically to get a genuine btc_latest signal for that one
    // stage, rather than inferring it from an unrelated timestamp.
    var d = await fetchJson('/api/research-lab/pipeline-health');
    var dash = await fetchJson('/api/research-lab/dashboard');
    var stage7 = await fetchJson('/api/research-lab/stage7-overview');
    if (!d.ok) { app.innerHTML = emptyState('Could not load pipeline health', ''); return; }
    var evCount = d.research_event_evidence_count, evtCount = d.research_events_count;
    var marketDataBadge = (dash && dash.ok && dash.btc_latest) ? badge('AVAILABLE', 'b-verified') : badge('UNKNOWN', 'b-unknown');
    var exp009 = d.exp009_source_analysis || null;
    var stage6Fact = badgeForExp009Runs(exp009);
    var freshBadge = exp009 ? badgeForExp009Freshness(exp009.freshness) : null;
    if (freshBadge) stage6Fact += '&nbsp;' + freshBadge;
    var html = '<div class="card glow"><h2 class="card-title">Research flow</h2><div class="flow">' +
      flowStage(1, 'Market data', 'BTC price and V1 sentiment data collected continuously.', marketDataBadge) +
      flowStage(2, 'Event detection', 'Scans recent price data for statistically significant moves.', badge(evtCount + ' recorded', 'b-strong') + '&nbsp;' + badge('running now: UNKNOWN', 'b-unknown')) +
      flowStage(3, 'News / RSS evidence', 'Attempts to fetch public RSS articles near each eligible event.', badge(evCount + ' collected', evCount > 0 ? 'b-strong' : 'b-unknown')) +
      flowStage(4, 'Temporal matching', 'Articles are tagged by when they were published relative to the event.', badge(evCount + ' matched', evCount > 0 ? 'b-strong' : 'b-unknown')) +
      flowStage(5, 'D1 research ledger', 'Events and evidence are persisted in the research database.', badge(evtCount + ' events / ' + evCount + ' evidence', 'b-strong')) +
      flowStage(6, 'Source analysis', 'EXP-009 joins detected events and collected evidence with each V1 source’s own representation and BTC’s reaction -- scheduled weekly, independent of this ledger’s own collection cadence (see detail below).', stage6Fact) +
      flowStage(7, 'AI-assisted research & sentiment recalculation', 'For each live event: sufficient evidence is recalculated over the complete source set; insufficient/conflicting evidence gets a published research request for a human to investigate with an AI tool’s real internet search -- never an automatic AI API call (see detail below). Produces a separate, per-event score on Stage 7’s own 0/50/100 scale -- never a change to V1’s composite above, global source weights, or model predictions.', badgeForStage7(stage7)) +
      flowStage(8, 'Human review', 'No review-state table or mechanism is persisted anywhere in this codebase. In practice, every production change to selection logic or source weights requires a human-approved pull request merge, but this page has no data source to verify that.', badge('NOT TRACKED', 'b-unknown')) +
      '</div></div>';

    html += '<div class="card"><h2 class="card-title">Stage 6 detail -- EXP-009 (Event &times; Source &times; Evidence)</h2>';
    if (!exp009 || exp009.ok === false) {
      html += emptyState('Status unknown.', 'Could not read research_analyses for this subject.');
    } else if (exp009.n_runs === 0) {
      html += emptyState('Not started.', 'No EXP-009 analysis has been persisted yet. It runs weekly via exp009-event-source-evidence.yml.');
    } else {
      html += '<div class="ev-row"><span class="k">Runs persisted</span><span class="v">' + esc(exp009.n_runs) + '</span></div>';
      if (exp009.latest) {
        html += '<div class="ev-row"><span class="k">Latest run</span><span class="v">' +
            esc(fmtTs(exp009.latest.analysis_ts)) + (exp009.latest.analysis_ts ? ' (' + esc(fmtAgo(exp009.latest.analysis_ts)) + ')' : '') + '</span></div>' +
          '<div class="ev-row"><span class="k">Validation status</span><span class="v">' + esc(exp009.latest.validation_status) + '</span></div>' +
          '<div class="ev-row"><span class="k">Sample size</span><span class="v">' + esc(exp009.latest.sample_size) + '</span></div>' +
          '<div class="ev-row"><span class="k">Freshness</span><span class="v">' +
            (badgeForExp009Freshness(exp009.freshness) || badge('NO NEWER EVIDENCE DETECTED', 'b-outline')) + '</span></div>';
      } else {
        html += emptyState('Run count and latest-run detail disagree.', 'The latest-run record could not be read even though a run count was returned.');
      }
      html += '<p style="font-size:11.5px; color:var(--muted); margin-top:6px;">Freshness compares the latest analyzed window’s end against the newest detected event’s own event_ts -- it flags that a newer event exists which this analysis could not have included, never that every evidence row for an in-window event was individually resolved.</p>';
    }
    html += '</div>';

    html += '<div class="card"><h2 class="card-title">Stage 7 detail -- AI-assisted research &amp; sentiment recalculation</h2>';
    if (!stage7 || !stage7.ok) {
      html += emptyState('Status unknown.', 'Could not read stage7_research_requests/stage7_event_sentiment.');
    } else if (!stage7.activated) {
      html += emptyState('Not activated.', stage7.reason || 'Migration 0016 is not yet applied to production D1.');
    } else {
      html += '<div class="ev-row"><span class="k">Events recalculated</span><span class="v">' + esc(stage7.sentiment.total_events_recalculated) + '</span></div>' +
        '<div class="ev-row"><span class="k">Requests open</span><span class="v">' + esc(stage7.requests.open.length) + '</span></div>' +
        '<div class="ev-row"><span class="k">Requests total (all statuses)</span><span class="v">' + esc(stage7.requests.total) + '</span></div>';
      var byStatusKeys = Object.keys(stage7.requests.by_status || {});
      if (byStatusKeys.length) {
        html += '<div class="ev-row"><span class="k">By status</span><span class="v">' +
          byStatusKeys.map(function (k) { return esc(k) + ': ' + esc(stage7.requests.by_status[k]); }).join(', ') + '</span></div>';
      }
      html += '<p style="font-size:11.5px; color:var(--muted); margin-top:6px;">A request being published, or a link having been opened, is never itself evidence that AI research was performed -- see the Stage 7 tab for the per-event research queue and to register a completed AI response.</p>';
    }
    html += '</div>';

    html += '<div class="grid metrics">' +
      tile('Research Events', d.research_events_count, 'Total recorded') +
      tile('Evidence Rows', d.research_event_evidence_count, 'Total collected') +
      '</div>';

    html += '<div class="card"><h2 class="card-title">Feed / schedule status</h2>' +
      '<p>' + badge('UNKNOWN', 'b-unknown') + '&nbsp; ' + esc(d.feed_pipeline_status) + '</p></div>';

    html += '<h2 class="section-title">Events without evidence</h2>';
    if (!d.events_without_evidence.length) {
      html += '<div class="card">' + emptyState('None right now', 'Every persisted event currently has at least one evidence row, or no events exist yet.') + '</div>';
    } else {
      for (var i = 0; i < d.events_without_evidence.length; i++) {
        var e = d.events_without_evidence[i];
        html += '<div class="item-card"><div class="ev-row"><span class="k">Event #' + e.event_id + '</span><span class="v">' + esc(e.category) + '</span></div>' +
          '<div class="ev-row"><span class="k">Event time</span><span class="v">' + esc(fmtTs(e.event_ts)) + '</span></div></div>';
      }
    }

    html += '<h2 class="section-title">Evidence by publisher</h2>';
    if (!d.evidence_by_publisher.length) {
      html += '<div class="card">' + emptyState('No production evidence collected yet.', '') + '</div>';
    } else {
      html += '<div class="table-wrap"><table><thead><tr><th>Publisher</th><th>Rows</th></tr></thead><tbody>';
      for (var j = 0; j < d.evidence_by_publisher.length; j++) {
        html += '<tr><td>' + esc(d.evidence_by_publisher[j].publisher) + '</td><td>' + d.evidence_by_publisher[j].n + '</td></tr>';
      }
      html += '</tbody></table></div>';
    }

    html += '<h2 class="section-title">What to expect</h2><div class="card"><div class="timeline">' +
      '<div class="tl-item"><div class="tl-label">Now</div><div class="tl-body">' + evtCount + ' event' + (evtCount === 1 ? '' : 's') + ' recorded, ' + evCount + ' evidence row' + (evCount === 1 ? '' : 's') + ' collected.</div></div>' +
      '<div class="tl-item"><div class="tl-label">Next run</div><div class="tl-body">Checks for new eligible events every 6 hours.</div></div>' +
      '<div class="tl-item"><div class="tl-label">Next few runs</div><div class="tl-body">Potential new events and evidence, if BTC moves significantly and RSS feeds return matching articles.</div></div>' +
      '<div class="tl-item"><div class="tl-label">Later</div><div class="tl-body">Enough accumulated evidence may eventually allow source-level analysis. Not yet.</div></div>' +
      '</div></div>';

    app.innerHTML = html;
  }

  // =====================================================================
  // Experiment 5 -- primary challenger experience. Every number here
  // comes straight from /api/research-lab/experiment5-* -- this script
  // never computes a classification, an outcome, or a comparison verdict
  // itself; it only formats what those endpoints already decided.
  // =====================================================================
  var exp5DecisionFilter = 'all';
  var exp5ExpandedId = null;

  function eligibilityBadge(elig) {
    if (elig === 'RESOLVED') return badge('RESOLVED', 'b-strong');
    if (elig === 'NOT_YET_ELIGIBLE') return badge('NOT YET ELIGIBLE', 'b-outline');
    return badge('ELIGIBLE ' + String.fromCharCode(8212) + ' AWAITING RESOLUTION', 'b-plausible');
  }
  function outcomeBadge(status) {
    if (status === 'PASSED_HOLDOUT') return badge('MATCHED REALIZED DIRECTION', 'b-verified');
    if (status === 'FAILED_HOLDOUT') return badge('DID NOT MATCH', 'b-blocked');
    if (status === 'INSUFFICIENT_DATA_FOR_HOLDOUT') return badge('INCONCLUSIVE', 'b-unknown');
    return '';
  }
  function directionLabel(dir) {
    return dir === 1 ? 'UP' : dir === -1 ? 'DOWN' : String.fromCharCode(8212);
  }

  function renderMiniLineChart(points, valueKey, opts) {
    var pts = (points || []).filter(function (p) { return p[valueKey] !== null && p[valueKey] !== undefined; });
    if (pts.length < 2) return emptyState('Not enough data yet', 'A chart needs at least two points.');
    var w = 320, h = 110, padL = 44, padR = 10, padT = 10, padB = 20;
    function tsOf(p) { return p.observation_ts !== undefined ? p.observation_ts : p.ts; }
    var vals = pts.map(function (p) { return p[valueKey]; });
    var minV = Math.min.apply(null, vals), maxV = Math.max.apply(null, vals);
    if (minV === maxV) { minV -= 1; maxV += 1; }
    var minTs = tsOf(pts[0]), maxTs = tsOf(pts[pts.length - 1]);
    function x(ts) { return padL + (maxTs === minTs ? 0 : (ts - minTs) / (maxTs - minTs)) * (w - padL - padR); }
    function y(v) { return padT + (1 - (v - minV) / (maxV - minV)) * (h - padT - padB); }
    var d = pts.map(function (p, i) { return (i === 0 ? 'M' : 'L') + x(tsOf(p)).toFixed(1) + ',' + y(p[valueKey]).toFixed(1); }).join(' ');
    var color = (opts && opts.color) || '#6d7bff';
    return '<svg viewBox="0 0 ' + w + ' ' + h + '" preserveAspectRatio="none">' +
      '<path d="' + d + '" fill="none" stroke="' + color + '" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"></path>' +
      '<text class="chart-axis" x="' + padL + '" y="' + (h - 4) + '">' + esc(fmtTs(minTs).split(',')[0]) + '</text>' +
      '<text class="chart-axis" x="' + (w - padR) + '" y="' + (h - 4) + '" text-anchor="end">' + esc(fmtTs(maxTs).split(',')[0]) + '</text>' +
      '<text class="chart-axis" x="2" y="' + (padT + 8) + '">' + Math.round(maxV) + '</text>' +
      '<text class="chart-axis" x="2" y="' + (h - padB) + '">' + Math.round(minV) + '</text>' +
      '</svg>';
  }

  function renderDecisionDetail(d) {
    var html = '<div class="ev-row"><span class="k">Anchor time</span><span class="v">' + esc(fmtTs(d.anchor_ts)) + '</span></div>';
    if (d.eligible_ts) html += '<div class="ev-row"><span class="k">Eligible from</span><span class="v">' + esc(fmtTs(d.eligible_ts)) + '</span></div>';
    if (d.confirmation) {
      html += '<div class="ev-row"><span class="k">Confirmation</span><span class="v">' + esc(d.confirmation.classification) +
        (d.confirmation.confirming_sources && d.confirmation.confirming_sources.length ? ' (' + d.confirmation.confirming_sources.join(', ') + ')' : '') +
        '</span></div>';
    }
    if (d.classifications) {
      var keys = Object.keys(d.classifications);
      for (var i = 0; i < keys.length; i++) {
        var c = d.classifications[keys[i]];
        html += '<div class="ev-row"><span class="k">' + esc(keys[i]) + '</span><span class="v">' + esc(c.sequence ? c.sequence.classification : String.fromCharCode(8212)) + '</span></div>';
      }
    }
    if (d.outcome) {
      html += '<div class="ev-row"><span class="k">Realized direction</span><span class="v">' + esc(d.outcome.realized_direction) + '</span></div>';
      html += '<div class="ev-row"><span class="k">Forward return</span><span class="v">' + (d.outcome.forward_return_pct != null ? d.outcome.forward_return_pct.toFixed(2) + '%' : String.fromCharCode(8212)) + '</span></div>';
      html += '<div class="ev-row"><span class="k">V1 baseline direction</span><span class="v">' + esc(d.outcome.v1_baseline_direction) + '</span></div>';
      html += '<div class="ev-row"><span class="k">V1 baseline correct</span><span class="v">' + (d.outcome.v1_baseline_correct === true ? 'Yes' : d.outcome.v1_baseline_correct === false ? 'No' : String.fromCharCode(8212)) + '</span></div>';
    }
    return html;
  }

  async function renderExperiment5() {
    app.innerHTML = '<div class="skeleton">Loading Experiment 5&hellip;</div>';
    var overview = await fetchJson('/api/research-lab/experiment5-overview');
    if (!overview.ok) { app.innerHTML = emptyState('Could not load Experiment 5', ''); return; }
    if (!overview.activated) {
      app.innerHTML = '<div class="card"><h2 class="card-title">Experiment 5 ' + String.fromCharCode(8212) + ' Agentic Market Evidence</h2>' +
        emptyState('Not yet active in production', overview.reason || 'Its database migrations have not been applied yet.') + '</div>';
      return;
    }

    var qs = '?limit=25' + (exp5DecisionFilter !== 'all' ? '&status=' + exp5DecisionFilter : '');
    var decisionsResp = await fetchJson('/api/research-lab/experiment5-decisions' + qs);

    var html = '<div class="card glow"><h2 class="card-title">What Experiment 5 is</h2><p>' +
      'A deterministic, zero-AI challenger that permanently archives every sentiment observation, classifies its dynamics (trend, reversal, cross-source confirmation), proposes a directional decision when the evidence is notable, and later scores that decision against what BTC price actually did ' +
      String.fromCharCode(8212) + ' alongside V1’s own baseline call for the same moment. It never influences V1’s production predictions, weights, or selection.' +
      '</p></div>';

    if (overview.narrative && overview.narrative.length) {
      html += '<div class="card"><h2 class="card-title">In plain language</h2>' +
        overview.narrative.map(function (l) { return '<p>' + esc(l) + '</p>'; }).join('') + '</div>';
    }

    html += '<div class="grid metrics">' +
      tile('Archived Observations', overview.archive.n_observations, 'research_sentiment_archive') +
      tile('Decisions Proposed', overview.decisions.proposed, 'experiment5:* subjects') +
      tile('Resolved', overview.decisions.resolved, overview.decisions.passed + ' matched, ' + overview.decisions.failed + ' did not') +
      tile('Awaiting Resolution', overview.pending_breakdown.not_yet_eligible + overview.pending_breakdown.eligible_awaiting_resolution,
        overview.pending_breakdown.not_yet_eligible + ' not yet eligible, ' + overview.pending_breakdown.eligible_awaiting_resolution + ' eligible') +
      '</div>';

    html += '<h2 class="section-title">Lifecycle</h2><div class="card"><div class="flow">' +
      flowStage(1, 'Observation ingestion', 'V1’s sentiment write is mirrored, unmodified, alongside its existing write path.', badge(overview.archive.n_observations + ' archived', 'b-strong')) +
      flowStage(2, 'Permanent archival', 'Never deleted or overwritten ' + String.fromCharCode(8212) + ' fixes V1’s own 500-row cap.', badge('latest: ' + (overview.archive.latest_observation_ts ? fmtAgo(overview.archive.latest_observation_ts) : String.fromCharCode(8212)), 'b-outline')) +
      flowStage(3, 'Source intelligence', 'New/stale/redundant source detection over the archive.', badge('see Sentiment tab', 'b-outline')) +
      flowStage(4, 'Dynamics detection', 'Trend, reversal, acceleration, cross-source confirmation.', badge('deterministic, no AI', 'b-outline')) +
      flowStage(5, 'Decision creation', 'A proposal is written only on cross-source confirmation or reversal.', badge(overview.decisions.proposed + ' created', 'b-strong')) +
      flowStage(6, 'Outcome eligibility', 'Never evaluated before its own declared horizon has elapsed.', badge(overview.pending_breakdown.not_yet_eligible + ' not yet eligible', 'b-outline')) +
      flowStage(7, 'Outcome resolution', 'Resolved against realized BTC direction, no lookahead.', badge(overview.decisions.resolved + ' resolved', 'b-strong')) +
      flowStage(8, 'Evaluation vs. V1', 'Scored against V1’s own baseline call for the identical moment.', badge('see Results tab', 'b-outline')) +
      '</div></div>';

    html += '<h2 class="section-title">Decisions</h2>';
    html += '<div class="chart-ranges">' + ['all', 'pending', 'resolved', 'passed', 'failed'].map(function (f) {
      return '<button data-filter="' + f + '" class="' + (f === exp5DecisionFilter ? 'active' : '') + '">' + f + '</button>';
    }).join('') + '</div>';

    if (!decisionsResp.ok || !decisionsResp.decisions.length) {
      html += '<div class="card">' + emptyState('No decisions in this filter', 'Nothing has been proposed matching this filter yet.') + '</div>';
    } else {
      for (var i = 0; i < decisionsResp.decisions.length; i++) {
        var d = decisionsResp.decisions[i];
        var expanded = exp5ExpandedId === d.hypothesis_id;
        html += '<div class="item-card" data-decision-id="' + d.hypothesis_id + '">' +
          '<div class="ev-head"><span class="ev-cat">' + esc(d.subject) + '</span>' + eligibilityBadge(d.eligibility) + '</div>' +
          '<div class="ev-row"><span class="k">Decided</span><span class="v">' + esc(fmtTs(d.created_ts)) + '</span></div>' +
          '<div class="ev-row"><span class="k">Primary source</span><span class="v">' + esc(d.primary_source) + '</span></div>' +
          '<div class="ev-row"><span class="k">Direction</span><span class="v">' + directionLabel(d.direction) + '</span></div>' +
          '<div class="ev-row"><span class="k">Target horizon</span><span class="v">' + (d.target_horizon_hours ? d.target_horizon_hours + 'h' : String.fromCharCode(8212)) + '</span></div>' +
          (d.out_of_sample_status ? '<div class="ev-row"><span class="k">Outcome</span><span class="v">' + outcomeBadge(d.out_of_sample_status) + '</span></div>' : '') +
          (expanded ? renderDecisionDetail(d) : '') +
          '<div class="tap-hint">' + (expanded ? 'Tap to collapse' : 'Tap for evidence &amp; provenance') + '</div>' +
          '</div>';
      }
    }

    app.innerHTML = html;

    var filterBtns = app.querySelectorAll('[data-filter]');
    for (var fi = 0; fi < filterBtns.length; fi++) {
      filterBtns[fi].addEventListener('click', function (e) {
        exp5DecisionFilter = e.currentTarget.dataset.filter;
        exp5ExpandedId = null;
        renderExperiment5();
      });
    }
    var cards = app.querySelectorAll('[data-decision-id]');
    for (var ci = 0; ci < cards.length; ci++) {
      cards[ci].addEventListener('click', function (e) {
        var id = parseInt(e.currentTarget.dataset.decisionId, 10);
        exp5ExpandedId = (exp5ExpandedId === id) ? null : id;
        renderExperiment5();
      });
    }
  }

  async function renderSentiment() {
    app.innerHTML = '<div class="skeleton">Loading sentiment intelligence&hellip;</div>';
    var series = await fetchJson('/api/research-lab/experiment5-sentiment');
    var sourceIntel = await fetchJson('/api/research-lab/experiment5-source-intelligence');
    if (!series.ok || !series.activated) {
      app.innerHTML = '<div class="card"><h2 class="card-title">Sentiment Intelligence</h2>' +
        emptyState('Not yet active in production', 'The permanent sentiment archive has not been activated yet.') + '</div>';
      return;
    }
    var html = '<div class="card"><h2 class="card-title">Composite sentiment score</h2>' +
      '<p>Experiment 5’s own permanent archive, since it began ' + String.fromCharCode(8212) + ' not V1’s own 500-row-capped history, so earlier observations are only present from whenever archival started.</p>' +
      '<div class="chart-wrap">' + renderMiniLineChart(series.series, 'score', { color: '#6d7bff' }) + '</div></div>';

    html += '<h2 class="section-title">Source intelligence</h2>';
    if (!sourceIntel.ok || !sourceIntel.activated || !sourceIntel.sources.length) {
      html += '<div class="card">' + emptyState('No sources observed yet', '') + '</div>';
    } else {
      if (sourceIntel.candidate_new_sources.length) {
        html += '<div class="card"><h2 class="card-title">Candidate new sources</h2><p>Present in recent observations but not among V1’s 21 known sources. Reported only ' + String.fromCharCode(8212) + ' never auto-added.</p><p>' +
          sourceIntel.candidate_new_sources.map(function (k) { return badge(k, 'b-plausible'); }).join(' ') + '</p></div>';
      }
      html += '<div class="table-wrap"><table><thead><tr><th>Source</th><th>Coverage</th><th>Status</th></tr></thead><tbody>';
      for (var i = 0; i < sourceIntel.sources.length; i++) {
        var s = sourceIntel.sources[i];
        html += '<tr><td>' + esc(s.source_key) + (s.is_known_v1_source ? '' : ' ' + badge('NEW', 'b-plausible')) + '</td>' +
          '<td>' + (s.coverage_pct != null ? s.coverage_pct + '%' : String.fromCharCode(8212)) + '</td>' +
          '<td>' + (s.is_stale ? badge('STALE', 'b-blocked') : badge('ACTIVE', 'b-verified')) + '</td></tr>';
      }
      html += '</tbody></table></div>';
    }

    html += '<div class="card"><h2 class="card-title">Repetition vs. independent confirmation</h2><p>' +
      'A repeated mention of the same underlying story contributes less each time it recurs (diminishing returns) ' + String.fromCharCode(8212) + ' it is never treated as new evidence. Independent confirmation requires distinct sources agreeing in direction within a documented time window; see each decision’s own "Confirmation" field on the Experiment 5 tab for exactly which sources counted, for that decision.' +
      '</p></div>';

    app.innerHTML = html;
  }

  async function renderMarket() {
    app.innerHTML = '<div class="skeleton">Loading market alignment&hellip;</div>';
    var series = await fetchJson('/api/research-lab/experiment5-sentiment');
    if (!series.ok || !series.activated || !series.series.length) {
      app.innerHTML = '<div class="card"><h2 class="card-title">Market Alignment</h2>' +
        emptyState('Not enough data yet', 'Needs archived observations that also carry a BTC price.') + '</div>';
      return;
    }
    var withPrice = series.series.filter(function (p) { return p.btc_price !== null && p.btc_price !== undefined; });
    var html = '<div class="card"><h2 class="card-title">Sentiment vs. BTC price</h2>' +
      '<p>Experiment 5’s archive currently covers BTC composite sentiment only ' + String.fromCharCode(8212) + ' ETH and LINK are not part of this experiment.</p>';
    if (withPrice.length < 2) {
      html += emptyState('Not enough paired observations yet', 'Needs at least two archived rows that also carry a BTC price.');
    } else {
      html += '<div class="chart-wrap">' + renderMiniLineChart(withPrice, 'btc_price', { color: '#4a9fe0' }) + '</div>' +
        '<div class="chart-wrap" style="margin-top:8px">' + renderMiniLineChart(withPrice, 'score', { color: '#6d7bff' }) + '</div>';
      var first = withPrice[0], last = withPrice[withPrice.length - 1];
      var priceDir = last.btc_price > first.btc_price ? 'UP' : last.btc_price < first.btc_price ? 'DOWN' : 'FLAT';
      var sentDir = last.score > first.score ? 'UP' : last.score < first.score ? 'DOWN' : 'FLAT';
      var relation;
      if (priceDir === sentDir && priceDir !== 'FLAT') relation = 'Sentiment and price moved in the same direction over this window.';
      else if (priceDir !== sentDir && priceDir !== 'FLAT' && sentDir !== 'FLAT') relation = 'Sentiment and price diverged over this window ' + String.fromCharCode(8212) + ' an observed relationship, not proof of a future price move.';
      else relation = 'No clear joint direction over this window.';
      html += '<p style="margin-top:10px">' + esc(relation) + '</p>';
    }
    html += '</div>';
    app.innerHTML = html;
  }

  async function renderResults() {
    app.innerHTML = '<div class="skeleton">Loading results&hellip;</div>';
    var r = await fetchJson('/api/research-lab/experiment5-results');
    if (!r.ok || !r.activated) {
      app.innerHTML = '<div class="card"><h2 class="card-title">Results &amp; Comparison</h2>' +
        emptyState('Not yet active in production', 'No resolved decisions exist yet.') + '</div>';
      return;
    }
    var html = '<div class="card glow"><h2 class="card-title">Challenger vs. V1 baseline</h2>';
    if (!r.sufficient_sample) {
      html += '<p><b>Not enough validated observations to draw a reliable conclusion.</b></p>' +
        '<p>' + r.agent_n + ' of ' + r.min_sample_for_conclusion + ' minimum resolved decisions so far.</p>';
    } else {
      html += '<div class="grid metrics">' +
        tile('Challenger accuracy', Math.round(r.agent_accuracy * 100) + '%', 'n=' + r.agent_n) +
        tile('V1 baseline accuracy', Math.round(r.v1_baseline_accuracy * 100) + '%', 'n=' + r.v1_baseline_n) +
        '</div><p>' + esc(r.note) + '</p>';
    }
    html += '</div><div class="grid metrics">' + tile('Resolved', r.n_resolved, 'Total decisions with a known outcome') + '</div>';
    app.innerHTML = html;
  }

  async function renderTimeline() {
    app.innerHTML = '<div class="skeleton">Loading timeline&hellip;</div>';
    var t = await fetchJson('/api/research-lab/timeline?limit=60');
    if (!t.ok || !t.items.length) {
      app.innerHTML = '<div class="card">' + emptyState('No timeline events yet', '') + '</div>';
      return;
    }
    var kindLabel = {
      MARKET_EVENT: 'MARKET EVENT',
      EXPERIMENT5_DECISION_CREATED: 'DECISION CREATED',
      EXPERIMENT5_OUTCOME_RESOLVED: 'OUTCOME RESOLVED',
    };
    var html = '<div class="card"><h2 class="card-title">Research Timeline</h2><div class="timeline">';
    for (var i = 0; i < t.items.length; i++) {
      var item = t.items[i];
      html += '<div class="tl-item"><div class="tl-label">' + esc(fmtTs(item.ts).split(',')[0]) + '</div>' +
        '<div class="tl-body">' + badge(kindLabel[item.kind] || item.kind, 'b-outline') + ' ' + esc(item.label) + '</div></div>';
    }
    html += '</div></div>';
    app.innerHTML = html;
  }

  function glossCard(title, desc) {
    return '<div class="gloss-card"><div class="gloss-title">' + esc(title) + '</div><div class="gloss-desc">' + esc(desc) + '</div></div>';
  }

  async function renderMethodology() {
    app.innerHTML = '<div class="skeleton">Loading&hellip;</div>';
    var r = await fetchJson('/api/research-lab/experiment5-results');
    var minSample = (r && r.ok && r.activated) ? r.min_sample_for_conclusion : 'a documented minimum';
    var html = '<div class="card"><h2 class="card-title">Methodology &amp; Evidence</h2><div class="glossary">' +
      glossCard('No-lookahead', 'Every decision reads only observations at or before its own decision time. Outcomes are resolved only once a decision’s own declared horizon has actually elapsed -- never off a price point that merely happens to already exist.') +
      glossCard('Provenance', 'Every archived observation records which source-weights version, schema version, and process wrote it, plus a content hash -- an existing archived row can never be silently overwritten.') +
      glossCard('Eligibility vs. resolution', 'A decision becomes ELIGIBLE once its own target horizon elapses; it is RESOLVED only once the pipeline next runs and finds a qualifying price point. The two times are tracked separately.') +
      glossCard('V1 baseline', 'Every resolved decision is also scored against V1’s own composite-score call for the identical moment -- the challenger is never compared to a strawman.') +
      glossCard('Sample-size gating', 'A directional-accuracy comparison is only shown once at least ' + minSample + ' decisions have resolved. Below that, an honest limitation message is shown instead of a number.') +
      glossCard('Repetition vs. confirmation', 'A repeated mention of the same story contributes less each time (diminishing returns). Independent confirmation requires distinct sources agreeing within a documented time window.') +
      '</div></div>';
    if (r && r.ok && r.activated) {
      html += '<div class="card"><h2 class="card-title">Current evaluation population</h2><p>' +
        r.n_resolved + ' resolved decision(s) as of this page load. Minimum required before any accuracy comparison is shown: ' + r.min_sample_for_conclusion + '.</p></div>';
    }
    html += '<div class="card"><h2 class="card-title">Known limitations</h2><p>' +
      'Experiment 5 currently covers BTC composite sentiment only (not ETH/LINK). Decision triggers are limited to cross-source confirmation and reversal -- persistence, acceleration/deceleration, and contradiction are classified but do not yet themselves create a decision. It is not wired into V1’s own write path yet; it only reads whatever V1 has already written, each pipeline cycle.' +
      '</p></div>';
    app.innerHTML = html;
  }

  // Deterministic mirror of research/stage7_github_publisher.py's own
  // build_research_prompt() -- same wording, same 7 numbered points, same
  // historical-cutoff framing. Duplicated for display only (same
  // established convention as this file's own classifyExp009Freshness /
  // events-without-evidence query mirrors above); Python's version
  // remains the one actually published to GitHub. BTC is Stage 7's only
  // covered asset today (event dicts carry no distinct coin field),
  // matching Python's own event.get('coin', 'BTC') default.
  function buildStage7ResearchPromptText(req) {
    var lines = [
      'Research this market event for BTC using your actual internet-search capability. ' +
        'Event category: ' + (req.event_category || 'unknown') + '. Event timestamp (ms): ' + req.event_ts + '.',
      'Respect this historical cutoff: do not use information published after ' + req.event_ts +
        ' (ms since epoch) -- reconstruct only what was knowable at or before that time.',
      '',
      'Why existing evidence is insufficient:',
    ];
    (req.reasons || []).forEach(function (r) { lines.push('- ' + r); });
    lines.push('', 'Questions to answer:');
    (req.questions || []).forEach(function (q) { lines.push('- ' + q); });
    lines.push(
      '',
      'For your findings, explicitly state: (1) what existing sources failed to explain, (2) relevant ' +
      'primary sources and independent reporting with verifiable URLs/publishers/dates, (3) the event\\'s ' +
      'relevance to the affected asset and broader market, (4) a plausible transmission mechanism without ' +
      'presenting speculation as fact, (5) whether the implications are POSITIVE, NEGATIVE, MIXED, or ' +
      'INDETERMINATE, (6) contradictory evidence and unresolved questions, and (7) your confidence and ' +
      'limitations. Distinguish sourced facts, third-party claims, analysis, and uncertainty. Do not ' +
      'fabricate citations or claim a source was checked if it was not.'
    );
    return lines.join('\\n');
  }

  function badgeForStage7RequestStatus(status) {
    if (status === 'FAILED_RETRYABLE') return badge(status, 'b-unknown');
    // Retries (run_stage7.py) are exhausted -- this needs a human, unlike
    // FAILED_RETRYABLE which will be attempted again automatically.
    if (status === 'FAILED_PERMANENT') return badge(status, 'b-blocked');
    if (status === 'INTEGRATION_REVIEW' || status === 'RESEARCH_COMPLETED') return badge(status, 'b-strong');
    return badge(status, 'b-outline');
  }

  function badgeForStage7Sufficiency(status) {
    if (status === 'CONFLICTING') return badge(status, 'b-plausible');
    return badge(status, 'b-unknown');
  }

  async function renderStage7() {
    app.innerHTML = '<div class="skeleton">Loading Stage 7&hellip;</div>';
    var s = await fetchJson('/api/research-lab/stage7-overview');
    stage7RequestsById = {};

    var html = '<div class="card"><h2 class="card-title">Stage 7 -- AI-assisted research &amp; sentiment recalculation</h2>' +
      '<p>Human-triggered research, human-approved integration. This page never calls an AI API itself and never ' +
      'claims research happened merely because a request was published or a link was opened -- only a registered, ' +
      'human-reviewed response can drive a sentiment recalculation.</p>' +
      '<p><b>This is not V1\\'s composite score.</b> The "Sentiment" value below is a Stage 7, per-EVENT assessment, ' +
      'set only from a human-validated AI research response\\'s own POSITIVE/NEGATIVE/MIXED/INDETERMINATE judgment, ' +
      'on Stage 7\\'s own 0/50/100 scale. It never changes V1\\'s market-wide composite (shown on the Dashboard tab), ' +
      'global source weights, or any production prediction, and nothing here does so automatically -- any such ' +
      'change would be a separate, explicitly-approved decision.</p></div>';

    if (!s || !s.ok) {
      html += emptyState('Could not load Stage 7 status', '');
      app.innerHTML = html;
      return;
    }
    if (!s.activated) {
      html += emptyState('Not activated.', s.reason || 'Migration 0016 is not yet applied to production D1.');
      app.innerHTML = html;
      return;
    }

    html += '<h2 class="section-title">Open research requests (' + s.requests.open.length + ')</h2>';
    if (!s.requests.open.length) {
      html += '<div class="card">' + emptyState('None open', 'Every event either has sufficient existing evidence or its request already reached a terminal state.') + '</div>';
    } else {
      for (var i = 0; i < s.requests.open.length; i++) {
        var r = s.requests.open[i];
        stage7RequestsById[r.request_id] = { event_category: r.event_category, event_ts: r.event_ts, reasons: r.reasons, questions: r.questions };
        html += '<div class="item-card">' +
          '<div class="ev-row"><span class="k">Event #' + esc(r.event_id) + '</span><span class="v">' + esc(r.event_category) + '</span></div>' +
          '<div class="ev-row"><span class="k">Status</span><span class="v">' + badgeForStage7RequestStatus(r.status) + '</span></div>' +
          '<div class="ev-row"><span class="k">Sufficiency</span><span class="v">' + badgeForStage7Sufficiency(r.sufficiency_status) + '</span></div>' +
          '<div class="ev-row"><span class="k">Event time</span><span class="v">' + esc(fmtTs(r.event_ts)) + '</span></div>' +
          '<div class="ev-row"><span class="k">Requested</span><span class="v">' + esc(fmtTs(r.created_ts)) + ' (' + esc(fmtAgo(r.created_ts)) + ')</span></div>' +
          '<div class="ev-row"><span class="k">Published to GitHub</span><span class="v">' +
            (r.github_published ? badge('YES: ' + r.github_path, 'b-verified') : (r.github_publish_error ? badge('FAILED -- RETRYABLE', 'b-unknown') : badge('NOT YET', 'b-outline'))) +
            '</span></div>' +
          (r.github_publish_error ? '<div class="ev-row"><span class="k">Publish error</span><span class="v">' + esc(r.github_publish_error) + '</span></div>' : '') +
          '<div class="ev-row"><span class="k">AI response registered</span><span class="v">' +
            (r.response_received ? badge('YES (' + r.response_validation_status + ')', r.response_validation_status === 'VALIDATED' ? 'b-verified' : 'b-outline') : badge('NOT YET', 'b-outline')) +
            '</span></div>' +
          '<p style="font-size:11.5px; color:var(--muted); margin:8px 0 2px;">Why existing evidence is insufficient:</p>' +
          '<ul class="s7-list">' + (r.reasons || []).map(function (x) { return '<li>' + esc(x) + '</li>'; }).join('') + '</ul>' +
          '<p style="font-size:11.5px; color:var(--muted); margin:8px 0 2px;">Open questions:</p>' +
          '<ul class="s7-list">' + (r.questions || []).map(function (x) { return '<li>' + esc(x) + '</li>'; }).join('') + '</ul>' +
          '<div class="s7-actions">' +
            '<button data-copy-prompt="' + esc(r.request_id) + '">Copy research prompt</button>' +
            '<a href="https://claude.ai/new" target="_blank" rel="noopener">Open Claude</a>' +
            '<a href="https://chatgpt.com" target="_blank" rel="noopener">Open ChatGPT</a>' +
            '<a href="https://gemini.google.com" target="_blank" rel="noopener">Open Gemini</a>' +
            '<a href="https://grok.com" target="_blank" rel="noopener">Open Grok</a>' +
            (r.response_received ? '' : '<button class="primary" data-toggle-form="' + esc(r.request_id) + '">Register AI response</button>') +
          '</div>' +
          (r.response_received ? '' :
            '<div class="s7-form" data-form="' + esc(r.request_id) + '">' +
              '<label>Provider (which AI tool actually did this research)</label>' +
              '<select data-field="provider"><option value="">unknown</option><option value="claude">Claude</option><option value="chatgpt">ChatGPT</option><option value="gemini">Gemini</option><option value="grok">Grok</option></select>' +
              '<label>Summary of findings</label>' +
              '<textarea data-field="summary" placeholder="What did the AI actually find, in its own words?"></textarea>' +
              '<label>Sentiment assessment (required)</label>' +
              '<select data-field="sentiment_assessment"><option value="">-- choose --</option><option value="POSITIVE">POSITIVE</option><option value="NEGATIVE">NEGATIVE</option><option value="MIXED">MIXED</option><option value="INDETERMINATE">INDETERMINATE</option></select>' +
              '<label>Transmission mechanism (optional)</label><textarea data-field="transmission_mechanism"></textarea>' +
              '<label>Contradictory evidence / unresolved questions (optional)</label><textarea data-field="contradictory_evidence"></textarea>' +
              '<label>Limitations / confidence (optional)</label><textarea data-field="limitations"></textarea>' +
              '<label>Sources -- one per line: url | publisher | publication_date | claim (optional)</label><textarea data-field="sources_text"></textarea>' +
              '<div class="s7-check"><input type="checkbox" data-field="validated" id="validated-' + esc(r.request_id) + '"/>' +
              '<label for="validated-' + esc(r.request_id) + '" style="display:inline; margin:0; text-transform:none;">I personally reviewed this response and its citations, and confirm it is not fabricated</label></div>' +
              '<label>Admin token (required -- never stored by this page; ask whoever holds STAGE7_ADMIN_TOKEN)</label>' +
              '<input type="password" data-field="admin_token" autocomplete="off"/>' +
              '<div class="s7-actions"><button class="primary" data-submit="' + esc(r.request_id) + '">Submit response</button></div>' +
              '<div class="s7-msg" data-msg="' + esc(r.request_id) + '"></div>' +
            '</div>') +
          '</div>';
      }
    }

    html += '<h2 class="section-title">Recalculated event sentiment (' + s.sentiment.total_events_recalculated + ')</h2>';
    if (!s.sentiment.latest_by_event.length) {
      html += '<div class="card">' + emptyState('None yet', 'No event has had sufficient (or AI-validated) evidence to recalculate against yet.') + '</div>';
    } else {
      for (var j = 0; j < s.sentiment.latest_by_event.length; j++) {
        var ev = s.sentiment.latest_by_event[j];
        html += '<div class="item-card">' +
          '<div class="ev-row"><span class="k">Event #' + esc(ev.event_id) + '</span><span class="v">' + esc(ev.event_category) + '</span></div>' +
          '<div class="ev-row"><span class="k">Evidence sufficiency</span><span class="v">' + badgeForStage7Sufficiency(ev.evidence_sufficiency) + '</span></div>' +
          '<div class="ev-row"><span class="k">Stage 7 event sentiment (not V1)</span><span class="v">' +
            (ev.sentiment_label ? badge(ev.sentiment_label + ' (' + ev.sentiment_score + ')', 'b-strong') : badge('NO DEFENSIBLE ASSESSMENT YET', 'b-unknown')) +
            '</span></div>' +
          '<div class="ev-row"><span class="k">Contributing / excluded evidence</span><span class="v">' + esc(ev.contributing_evidence_count) + ' / ' + esc(ev.excluded_evidence_count) + '</span></div>' +
          '<div class="ev-row"><span class="k">Calculated</span><span class="v">' + esc(fmtTs(ev.calculation_ts)) + ' (' + esc(fmtAgo(ev.calculation_ts)) + ')</span></div>' +
          '<div class="ev-row"><span class="k">Formula version</span><span class="v">' + esc(ev.formula_version) + '</span></div>' +
          '</div>';
      }
    }

    app.innerHTML = html;

    var copyBtns = app.querySelectorAll('[data-copy-prompt]');
    for (var ci = 0; ci < copyBtns.length; ci++) {
      copyBtns[ci].addEventListener('click', function (e) {
        var reqId = e.currentTarget.dataset.copyPrompt;
        var text = buildStage7ResearchPromptText(stage7RequestsById[reqId] || {});
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(text).then(function () {
            e.currentTarget.textContent = 'Copied!';
            setTimeout(function () { e.currentTarget.textContent = 'Copy research prompt'; }, 1500);
          });
        }
      });
    }

    var toggleBtns = app.querySelectorAll('[data-toggle-form]');
    for (var ti = 0; ti < toggleBtns.length; ti++) {
      toggleBtns[ti].addEventListener('click', function (e) {
        var reqId = e.currentTarget.dataset.toggleForm;
        var form = app.querySelector('[data-form="' + reqId + '"]');
        if (form) form.classList.toggle('open');
      });
    }

    var submitBtns = app.querySelectorAll('[data-submit]');
    for (var si = 0; si < submitBtns.length; si++) {
      submitBtns[si].addEventListener('click', function (e) {
        var reqId = e.currentTarget.dataset.submit;
        var form = app.querySelector('[data-form="' + reqId + '"]');
        var msg = app.querySelector('[data-msg="' + reqId + '"]');
        var get = function (field) { var el = form.querySelector('[data-field="' + field + '"]'); return el ? el.value : ''; };
        var sentimentAssessment = get('sentiment_assessment');
        if (!sentimentAssessment) {
          msg.textContent = 'Sentiment assessment is required.';
          msg.className = 's7-msg err';
          return;
        }
        var adminToken = get('admin_token');
        if (!adminToken) {
          msg.textContent = 'Admin token is required to submit.';
          msg.className = 's7-msg err';
          return;
        }
        var sourcesText = get('sources_text');
        var sources = sourcesText.split('\\n').map(function (line) { return line.trim(); }).filter(Boolean).map(function (line) {
          var parts = line.split('|').map(function (p) { return p.trim(); });
          return { url: parts[0] || null, publisher: parts[1] || null, publication_date: parts[2] || null, claim: parts[3] || null };
        });
        var body = {
          request_id: reqId,
          provider: get('provider') || null,
          findings: {
            summary: get('summary'),
            transmission_mechanism: get('transmission_mechanism'),
            contradictory_evidence: get('contradictory_evidence'),
            sentiment_assessment: sentimentAssessment,
            limitations: get('limitations'),
          },
          sources: sources,
          confidence: null,
          validated: !!form.querySelector('[data-field="validated"]').checked,
        };
        msg.textContent = 'Submitting…';
        msg.className = 's7-msg';
        // adminToken is read once from this page's own password-type input
        // (never pre-filled, never persisted to localStorage/sessionStorage,
        // never embedded in this script) and sent only as this one request's
        // Authorization header -- see registerStage7ResearchResponse's own
        // header comment in the Worker for the server-side enforcement.
        fetch('/api/research-lab/stage7-register-response', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + adminToken },
          body: JSON.stringify(body),
        }).then(function (res) { return res.json(); }).then(function (result) {
          if (result.ok) {
            msg.textContent = 'Registered (' + result.validation_status + ').';
            msg.className = 's7-msg ok';
            renderStage7();
          } else {
            msg.textContent = result.error || 'Registration failed.';
            msg.className = 's7-msg err';
          }
        }).catch(function (err) {
          msg.textContent = String(err);
          msg.className = 's7-msg err';
        });
      });
    }
  }

  async function renderHome() {
    app.innerHTML = GROUPS.map(function (g, gi) {
      return '<details class="adv-group"' + (gi === 0 ? ' open' : '') + '><summary>' + g.title + '<span>' + g.blurb + '</span></summary>' +
        g.pages.map(function (pp) { return '<button class="adv-item" data-open="' + pp[0] + '"><b>' + pp[0] + '</b><span>' + pp[1] + '</span></button>'; }).join('') + '</details>';
    }).join('') + '<p class="subtitle">Every page here is read-only except Stage 7 response registration, which needs the admin token.</p>';
    var items = app.querySelectorAll('[data-open]');
    for (var i = 0; i < items.length; i++) items[i].addEventListener('click', function (e) { current = e.currentTarget.dataset.open; selectedEventId = null; render(); window.scrollTo(0, 0); });
    if (!lastDashboard) {
      var d = await fetchJson('/api/research-lab/dashboard');
      if (d && d.ok) { lastDashboard = d; renderFreshness(d); }
    }
  }

  async function render() {
    renderNav();
    if (lastDashboard) renderFreshness(lastDashboard);
    if (current === 'Home') return renderHome();
    if (current === 'Dashboard') return renderDashboard();
    if (current === 'Experiment 5') return renderExperiment5();
    if (current === 'Sentiment') return renderSentiment();
    if (current === 'Market') return renderMarket();
    if (current === 'Results') return renderResults();
    if (current === 'Timeline') return renderTimeline();
    if (current === 'Methodology') return renderMethodology();
    if (current === 'Events') return renderEvents();
    if (current === 'Evidence') return renderEvidence();
    if (current === 'Sources') return renderSources();
    if (current === 'Pipeline') return renderPipeline();
    if (current === 'Stage 7') return renderStage7();
  }
  render();
})();
</script>
</body>
</html>
`;

// ═══ Owner-only write routes (sec-v2-ops, 2026-11-01; extended 2026-11-12) ═══
// Every route here writes to production D1 or spends Gemini quota. They require
// `Authorization: Bearer <admin token>` and answer 503 while no admin token is configured (fail closed).
// The admin token is OPS_ADMIN_TOKEN when that secret is set, otherwise STAGE7_ADMIN_TOKEN (the Research Lab's
// existing admin secret), so no new secret is needed to use them.
// - Maintenance routes: called by nothing (checked 2026-11-12 against the deployed dashboard, the V1 page,
//   CryptoPulseV4 and every workflow and script in this repository).
// - POST /analyst-relay/submit: called by the dashboard's Analyst Relay panel, which now sends the bearer token
//   the owner enters there. A cross-site page cannot make a browser attach this header, so no CSRF defence is
//   needed beyond the token itself.
// /predict and the cron paths are unaffected (their writes are fenced by resolveWriteAuthorization).
const V2_OPS_ROUTES = new Set([
  'GET:/btc-backfill', 'GET:/btc-backfill-hourly', 'GET:/link-backfill', 'GET:/link-backfill-hourly', 'GET:/eth-backfill-history',
  'GET:/recalibrate-refresh', 'GET:/recalibrate-refresh-challenger', 'GET:/run-link-analysis', 'GET:/run-analysis',
  'GET:/backtest-technical', 'GET:/backtest-feature', 'GET:/backtest-combined', 'GET:/backtest-regime-split',
  'POST:/analyst-relay/submit',
  // Sentiment V2: runs the cron's V2 steps on demand (staging has no Cron Trigger) and an optional GLM probe.
  'POST:/api/sentiment-v2/run',
  // QUI-16 regime scorecard and daily report (owner decision 2026-12-14: private, descriptive only). Read-only, never edge-cached.
  'GET:/api/glm/regime-scorecard',
]);
const ANALYST_RELAY_MAX_BYTES = 200 * 1024;
function v2OpsAuth(request, url, env) {
  if (!V2_OPS_ROUTES.has(`${request.method}:${url.pathname}`)) return 'public';
  const expected = env.OPS_ADMIN_TOKEN || env.STAGE7_ADMIN_TOKEN;
  if (!expected) return 'disabled';
  const h = request.headers.get('Authorization') || '';
  const given = h.startsWith('Bearer ') ? h.slice(7) : '';
  let diff = given.length ^ expected.length;
  for (let i = 0; i < Math.max(given.length, expected.length); i++) diff |= (given.charCodeAt(i) || 0) ^ (expected.charCodeAt(i) || 0);
  return diff === 0 ? 'ok' : 'rejected';
}

const pulseWorkerHandlers = {
  async fetch(request, env) {
    const url = new URL(request.url);
    const corsHeaders = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    };
    if (request.method === 'OPTIONS') return new Response(null, { headers: corsHeaders });

    // CryptoPredict X: isolated, authenticated raw-provider context API (no D1 or derived outputs).
    const cpxContextRoute = await handleCryptoPredictContextApi(request, env, "pulseworker-v2");
    if (cpxContextRoute) return cpxContextRoute;
    {
      const ops = v2OpsAuth(request, url, env);
      if (ops === 'disabled' || ops === 'rejected') {
        return new Response(JSON.stringify({ ok: false, error: ops === 'disabled' ? 'owner-only route disabled: no admin token is configured' : 'unauthorized' }),
          { status: ops === 'disabled' ? 503 : 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
    }

    // ---- Event Detection Layer API (/api/events, /api/events/health, /api/event, POST /api/events/run) ----
    const eventRoute = await handleEventRoutes(request, env, url, corsHeaders);
    if (eventRoute) return eventRoute;

    // ---- QUI-16 regime scorecard / daily report (owner-only, see V2_OPS_ROUTES; read-only, private, no-store) ----
    const scorecardRoute = await handleRegimeScorecardRoute(request, env, url, corsHeaders);
    if (scorecardRoute) return scorecardRoute;

    // ---- GLM evidence intelligence, read-only research API (/api/glm/status|signals|run|adjustments) ----
    const glmRoute = await handleGlmRoutes(request, env, url, corsHeaders);
    if (glmRoute) return glmRoute;

    // ---- CoinMarketCap Global Market Intelligence (/api/cmc/*; hackathon integration, docs/CMC_INTEGRATION_ARCHITECTURE.md). GET only,
    // display/research only: never read by prediction, selection, calibration or GLM. Disabled unless the CMC_API_KEY secret is set
    // and CMC_ENABLED is not "0" (production ships "0"); credit ceilings, TTL cache and fail-closed budget in cmc/. ----
    const cmcRoute = await handleCmcRoutes(request, env, url, corsHeaders, {
      chronosLedger: () => fetchChronosLedger(),
      log: (o) => logBounded('log', '[cmc]', o),
    });
    if (cmcRoute) return cmcRoute;

    // ---- Sentiment V3 (CMC-augmented, OD-26), read-only (/api/sentiment-v3/comparison|latest): D1 only, never a CMC request; same
    // exposure rules as /api/cmc/* (GET, rate limits, edge cache, attribution). V1/V2/BTC come from the V2 comparison. ----
    const sv3Route = await handleSv3Routes(request, env, url, corsHeaders, { v2Comparison: (period, now) => getSentimentV2ComparisonCached(env, period, now) });
    if (sv3Route) return sv3Route;

    // ---- Deterministic technical indicators (/api/technical?asset=&tf=); GET only, one bounded candle read, cached 5 min ----
    const techRoute = await handleTechnicalRoute(request, env, url, corsHeaders);
    if (techRoute) return techRoute;

    // ---- Read-only V1/V2 outcome comparison (/api/comparison/v1-v2, /summary); GET only, bounded, cached 5 min ----
    const comparisonRoute = await handleComparisonRoutes(request, env, url, corsHeaders);
    if (comparisonRoute) return comparisonRoute;
    // ---- Sentiment V2 forecasts, evaluated read-only (/api/sv2-forecast); GET only, bounded, cached 5 min (SV2F-1) ----
    const sv2fRoute = await handleSv2ForecastRoute(request, env, url, corsHeaders);
    if (sv2fRoute) return sv2fRoute;
    // ---- QUI-11 V2 Challenger live status (/api/qui11/status); GET only, read-only, no outcome values, cached 5 min ----
    const qui11Route = await handleQui11StatusRoute(request, env, url, corsHeaders);
    if (qui11Route) return qui11Route;

    // ---- GET / — health check ----
    if (url.pathname === '/' && request.method === 'GET') {
      return new Response(JSON.stringify({ ok: true, service: 'PulseWorkerV2', ts: Date.now() }), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // ---- GET /db-check — confirms the shared D1 binding actually works and
    // reports how much history is available to build the model on ----
    if (url.pathname === '/db-check' && request.method === 'GET') {
      try {
        const row = await env.DB.prepare(
          'SELECT COUNT(*) as cnt, MIN(ts) as min_ts, MAX(ts) as max_ts FROM history'
        ).first();
        return new Response(JSON.stringify({ ok: true, history: row }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), {
          status: 500,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
    }

    // ---- GET /api/learning/daily — read-only daily audit report. See
    // .ai/DAILY_AUDIT.md. Optional ?date=YYYY-MM-DD scopes to one UTC day
    // (matched against resolved_ts, i.e. "predictions that resolved that
    // day", not "predictions created that day" -- resolution is when an
    // outcome becomes knowable, which is what an audit of results cares
    // about). No params returns all-time. ----
    if (url.pathname === '/api/learning/daily' && request.method === 'GET') {
      try {
        const dateStr = url.searchParams.get('date') || null;
        let report;
        if (dateStr) {
          report = await buildDailyReport(env, { dateStr }); // rare, smaller-scoped historical path -- not cached
        } else {
          const cached = await getCachedDailyReport(env);
          report = cached ? cached.report : await refreshDailyReportCache(env); // cache miss (e.g. first call ever) -- compute once and populate, rather than staying slow forever
        }
        return new Response(JSON.stringify(report), {
          status: report.ok === false ? 400 : 200,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), {
          status: 500,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
    }

    // ---- GET /api/learning/chatgpt — compact projection of the same
    // report, sized for AI analysis. Read-only, no secrets, no raw D1
    // access -- per .ai/ARCHITECTURE.md Security section. ----
    if (url.pathname === '/api/learning/chatgpt' && request.method === 'GET') {
      try {
        const dateStr = url.searchParams.get('date') || null;
        let report;
        if (dateStr) {
          report = await buildDailyReport(env, { dateStr });
        } else {
          const cached = await getCachedDailyReport(env);
          report = cached ? cached.report : await refreshDailyReportCache(env);
        }
        if (report.ok === false) {
          return new Response(JSON.stringify(report), { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        }
        return new Response(JSON.stringify(compactForChatGpt(report)), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), {
          status: 500,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
    }

    // ---- GET /predict — BTC 24h k-NN historical analog prediction. Also
    // backfills any past predictions whose horizon has now passed. Runs
    // automatically every 3h via cron (see scheduled() below) in addition
    // to firing on page visits. ----
    // Selection coverage fix (H1, overnight ground-truth audit): this route
    // and link-predict/eth-predict below previously called predictAndLog
    // alone, bypassing selectBestVariant entirely -- only the scheduled()
    // cron's predictThenSelect wrapper paired them. That left every
    // manually/dashboard-triggered prediction (these are NOT a separate
    // diagnostic path -- this is the exact endpoint the live CryptoPulse
    // frontend's "Refresh" hits, writing into the same predictions table
    // everything else reads) without a selection_decisions row, a real
    // audit-coverage gap (measured: 83 BTC/24h predictions vs. 23 selection
    // decisions in the same window). Fixed by pairing them the same way
    // scheduled() already does -- selection failure is caught and attached
    // to the response, never allowed to fail the prediction response itself.
    if (url.pathname === '/predict' && request.method === 'GET') {
      try {
        const horizon = [12, 24].includes(parseInt(url.searchParams.get('horizon'), 10)) ? parseInt(url.searchParams.get('horizon'), 10) : 24;
        const snapshotBody = await readFreshPredictionSnapshot(env, 'BTC', horizon);
        if (snapshotBody) {
          return new Response(snapshotBody, { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        }
        const result = await predictAndLog(env, horizon);
        try {
          result.selection = await selectionForServedPrediction(env, 'BTC', horizon, result);
        } catch (selErr) {
          result.selection = { ok: false, error: String(selErr) };
        }
        return new Response(JSON.stringify(result), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), {
          status: 500,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
    }

    // ---- GET /eth-predict — same shape as /predict, scoped to ETH ----
    // ---- GET /select-variant?coin=BTC|LINK|ETH&horizon=12|24 — runs the
    // condition-matched selection layer once, on demand. See
    // selectBestVariant's comment block for the full design. ----
    if (url.pathname === '/select-variant' && request.method === 'GET') {
      try {
        const coin = ['BTC', 'LINK', 'ETH'].includes(url.searchParams.get('coin')) ? url.searchParams.get('coin') : 'BTC';
        const horizon = [12, 24].includes(parseInt(url.searchParams.get('horizon'), 10)) ? parseInt(url.searchParams.get('horizon'), 10) : 24;
        // Read-only -- does NOT call selectBestVariant (that stays reserved
        // for real prediction-triggered compute+write, from /predict et al).
        const result = await getLatestSelection(env, coin, horizon);
        return new Response(JSON.stringify(result), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
    }

    // ---- GET /selection-history?coin=X&horizon=Y&limit=N — recent
    // selection decisions, for frontend display ----
    if (url.pathname === '/selection-history' && request.method === 'GET') {
      try {
        const coin = ['BTC', 'LINK', 'ETH'].includes(url.searchParams.get('coin')) ? url.searchParams.get('coin') : 'BTC';
        const horizon = [12, 24].includes(parseInt(url.searchParams.get('horizon'), 10)) ? parseInt(url.searchParams.get('horizon'), 10) : 24;
        const limit = Math.min(50, parseInt(url.searchParams.get('limit'), 10) || 10);
        const { results } = await env.DB.prepare(
          'SELECT * FROM selection_decisions WHERE coin=? AND horizon_hours=? ORDER BY ts DESC LIMIT ?'
        ).bind(coin, horizon, limit).all();
        return new Response(JSON.stringify({ ok: true, coin, horizon_hours: horizon, decisions: results }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
    }

    if (url.pathname === '/eth-predict' && request.method === 'GET') {
      try {
        const horizon = [12, 24].includes(parseInt(url.searchParams.get('horizon'), 10)) ? parseInt(url.searchParams.get('horizon'), 10) : 24;
        const snapshotBody = await readFreshPredictionSnapshot(env, 'ETH', horizon);
        if (snapshotBody) {
          return new Response(snapshotBody, { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        }
        const result = await ethPredictAndLog(env, horizon);
        try {
          result.selection = await selectionForServedPrediction(env, 'ETH', horizon, result);
        } catch (selErr) {
          result.selection = { ok: false, error: String(selErr) };
        }
        return new Response(JSON.stringify(result), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
    }

    // ---- GET /eth-backfill-history?days=90 — manual trigger to pull real
    // historical depth from Hyperliquid, same source already proven for
    // BTC/LINK. This is the actual first-run step: without it, ETH's model
    // only has whatever's accumulated from the live 3h cron since deploy. ----
    if (url.pathname === '/eth-backfill-history' && request.method === 'GET') {
      try {
        const days = Math.min(365, Math.max(1, parseInt(url.searchParams.get('days'), 10) || 90));
        const daily = await backfillEthHistory(env, days);
        const hourly = await backfillEthHistoryHourly(env, Math.min(days, 20));
        return new Response(JSON.stringify({ ok: true, daily, hourly }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
    }

    // ---- GET /chart-data — price series + predictions log for the price-vs-prediction chart ----
    if (url.pathname === '/chart-data' && request.method === 'GET') {
      try {
        const horizon = [12, 24].includes(parseInt(url.searchParams.get('horizon'), 10)) ? parseInt(url.searchParams.get('horizon'), 10) : 24;
        const result = await getChartData(env, horizon);
        return new Response(JSON.stringify(result), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), {
          status: 500,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
    }

    // ---- GET /eth-chart-data — same shape as /chart-data, scoped to ETH ----
    if (url.pathname === '/eth-chart-data' && request.method === 'GET') {
      try {
        const horizon = [12, 24].includes(parseInt(url.searchParams.get('horizon'), 10)) ? parseInt(url.searchParams.get('horizon'), 10) : 24;
        const result = await getEthChartData(env, horizon);
        return new Response(JSON.stringify(result), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
    }

    // ---- GET /calibration — rolling accuracy/Brier score across every
    // prediction that has actually resolved so far ----
    if (url.pathname === '/calibration' && request.method === 'GET') {
      try {
        const horizon = [12, 24].includes(parseInt(url.searchParams.get('horizon'), 10)) ? parseInt(url.searchParams.get('horizon'), 10) : 24;
        const result = await getCalibration(env, horizon);
        return new Response(JSON.stringify(result), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), {
          status: 500,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
    }

    // ---- GET /eth-calibration — same shape as /calibration, scoped to ETH ----
    if (url.pathname === '/eth-calibration' && request.method === 'GET') {
      try {
        const horizon = [12, 24].includes(parseInt(url.searchParams.get('horizon'), 10)) ? parseInt(url.searchParams.get('horizon'), 10) : 24;
        const result = await getEthCalibration(env, horizon);
        return new Response(JSON.stringify(result), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
    }

    // ---- GET /challenger-calibration?coin=BTC|LINK|ETH&horizon=12|24 ----
    if (url.pathname === '/challenger-calibration' && request.method === 'GET') {
      try {
        const coinParam = url.searchParams.get('coin');
        const coin = ['BTC', 'LINK', 'ETH'].includes(coinParam) ? coinParam : 'BTC';
        const horizon = [12, 24].includes(parseInt(url.searchParams.get('horizon'), 10)) ? parseInt(url.searchParams.get('horizon'), 10) : 24;
        const result = await getChallengerCalibration(env, coin, horizon);
        return new Response(JSON.stringify(result), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
    }

    // ---- GET /variant-calibration?coin=BTC|LINK|ETH&horizon=12|24&variant=...
    // -- backs the Dashboard tile's trust indicator for whichever variant
    // selectBestVariant currently has chosen, in one consistent shape
    // regardless of which of the 6 possible variants it is. See
    // getVariantCalibrationSummary's own comment for the full reasoning. ----
    if (url.pathname === '/variant-calibration' && request.method === 'GET') {
      try {
        const coin = ['BTC', 'LINK', 'ETH'].includes(url.searchParams.get('coin')) ? url.searchParams.get('coin') : 'BTC';
        const horizon = [12, 24].includes(parseInt(url.searchParams.get('horizon'), 10)) ? parseInt(url.searchParams.get('horizon'), 10) : 24;
        const variant = url.searchParams.get('variant') || 'original';
        const result = await getVariantCalibrationSummary(env, coin, horizon, variant);
        return new Response(JSON.stringify(result), { status: result.ok === false ? 400 : 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
    }

    // ---- GET /research/regime-directional?coin=&horizon= -- read-only
    // instrumentation for the regime-anomaly-directional-split audit. No
    // writes, no effect on any production logic. See
    // computeRegimeDirectionalReport's own comment for full context. ----
    if (url.pathname === '/research/regime-directional' && request.method === 'GET') {
      try {
        const coin = ['BTC', 'LINK', 'ETH'].includes(url.searchParams.get('coin')) ? url.searchParams.get('coin') : 'BTC';
        const horizon = [12, 24].includes(parseInt(url.searchParams.get('horizon'), 10)) ? parseInt(url.searchParams.get('horizon'), 10) : 24;
        const report = await computeRegimeDirectionalReport(env, coin, horizon);
        return new Response(JSON.stringify(report), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
    }

    // ---- GET /research/anomaly-conditioned-audit?coin=&horizon= --
    // Learning Roadmap §3 Experiment 1. Read-only, zero writes, no effect
    // on any production/selection/calibration logic. A sibling of
    // /research/regime-directional above, not a modification of it --
    // that route and computeRegimeDirectionalReport are untouched.
    // If both coin and horizon are given and valid, returns that single
    // combination's report. Otherwise returns the full 3-coin x 2-horizon
    // audit in one response. See computeAnomalyConditionedReport's own
    // comment for full methodology. ----
    if (url.pathname === '/research/anomaly-conditioned-audit' && request.method === 'GET') {
      try {
        const coinParam = url.searchParams.get('coin');
        const horizonParam = parseInt(url.searchParams.get('horizon'), 10);
        const hasValidCoin = ['BTC', 'LINK', 'ETH'].includes(coinParam);
        const hasValidHorizon = [12, 24].includes(horizonParam);
        if (hasValidCoin && hasValidHorizon) {
          const report = await computeAnomalyConditionedReport(env, coinParam, horizonParam);
          return new Response(JSON.stringify(report), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        }
        const fullAudit = await computeFullAnomalyConditionedAudit(env);
        return new Response(JSON.stringify(fullAudit), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
    }

    // ---- GET /research/anomaly-gate?coin=&horizon= -- Learning Roadmap §3
    // Experiment 2, read side. Read-only, zero writes, no effect on any
    // production/selection/calibration logic; never calls selectBestVariant,
    // decideSelection, or logAnomalyGateExperiment. A sibling of
    // /research/anomaly-conditioned-audit above, not a modification of it.
    // If both coin and horizon are given and valid, returns that single
    // combination's report. Otherwise returns the full 3-coin x 2-horizon
    // audit in one response -- no default coin/horizon is ever guessed.
    // See computeAnomalyGateReport's own comment for full methodology. ----
    if (url.pathname === '/research/anomaly-gate' && request.method === 'GET') {
      try {
        const coinParam = url.searchParams.get('coin');
        const horizonParam = parseInt(url.searchParams.get('horizon'), 10);
        const hasValidCoin = ['BTC', 'LINK', 'ETH'].includes(coinParam);
        const hasValidHorizon = [12, 24].includes(horizonParam);
        if (hasValidCoin && hasValidHorizon) {
          const report = await computeAnomalyGateReport(env, coinParam, horizonParam);
          return new Response(JSON.stringify(report), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        }
        const fullAudit = await computeFullAnomalyGateAudit(env);
        return new Response(JSON.stringify(fullAudit), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
    }

    // ---- GET /research/momentum?coin=&horizon= -- Learning Roadmap §3
    // Experiment 3, read side. Read-only, zero writes, no effect on any
    // production/selection/calibration logic; never calls selectBestVariant,
    // decideSelection, computeLcaScore, or logMomentumSelectionExperiment. A
    // sibling of /research/anomaly-gate above, not a modification of it.
    // Exposes both halves of the LR-3 evaluation in one response:
    // prediction_evaluation (p_up_momentum vs realized_up, all 3 coins) and
    // selection_evaluation (selection_decisions_momentum, BTC only --
    // MOMENTUM_EXPERIMENT_COINS). If both coin and horizon are given and
    // valid, returns that single combination's evaluations (selection_
    // evaluation is reported unavailable for coin != BTC, never fabricated).
    // Otherwise returns the full audit across all coins/horizons -- no
    // default coin/horizon is ever guessed. See getMomentumCalibration /
    // getMomentumSelectionReport / computeFullMomentumAudit for full
    // methodology. ----
    if (url.pathname === '/research/momentum' && request.method === 'GET') {
      try {
        const coinParam = url.searchParams.get('coin');
        const horizonParam = parseInt(url.searchParams.get('horizon'), 10);
        const hasValidCoin = ['BTC', 'LINK', 'ETH'].includes(coinParam);
        const hasValidHorizon = [12, 24].includes(horizonParam);
        if (hasValidCoin && hasValidHorizon) {
          const prediction_evaluation = await getMomentumCalibration(env, coinParam, horizonParam);
          const selection_evaluation = coinParam === 'BTC'
            ? await getMomentumSelectionReport(env, 'BTC', horizonParam)
            : { available: false, reason: 'coin_not_in_experiment', note: 'selection_decisions_momentum (Learning Roadmap §3 Experiment 3\'s LCA-vs-production comparison) is BTC-only (MOMENTUM_EXPERIMENT_COINS). prediction_evaluation above still applies to this coin, since p_up_momentum is computed for all 3 coins on challenger_predictions.' };
          return new Response(JSON.stringify({ ok: true, coin: coinParam, horizon_hours: horizonParam, prediction_evaluation, selection_evaluation }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        }
        const fullAudit = await computeFullMomentumAudit(env);
        return new Response(JSON.stringify(fullAudit), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
    }

    // ---- GET /challenger-recent?limit=20 ----
    // ---- GET /d1-usage?days=7 -- recorded D1 rows read/written per day, route and cron (see getD1UsageSummary)
    if (url.pathname === '/d1-usage' && request.method === 'GET') {
      try {
        const result = await getD1UsageSummary(env, parseInt(url.searchParams.get('days') || '7', 10));
        return new Response(JSON.stringify(result), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
    }

    // ---- GET /prediction-freshness -- read-only persistence monitor (see getPredictionFreshness)
    // Owner-only (V2_OPS_ROUTES): the non-tick cron's V2 steps on demand, in the same order, with the same budgets.
    // steps: any of 'sync', 'collect', 'v2', 'glm_probe'. The GLM probe sends one tiny fixed package through the same
    // Neuron ledger to verify model availability and real Neuron use; it writes no V2 result.
    if (url.pathname === '/api/sentiment-v2/run' && request.method === 'POST') {
      let steps = ['sync', 'v2', 'collect'];
      try { const b = await request.json(); if (b && Array.isArray(b.steps)) steps = b.steps.filter(x => ['sync', 'collect', 'v2', 'glm_probe', 'glm_daily', 'glm_tick_probe', 'v3'].includes(x)); } catch (_e) { /* defaults */ }
      const now = Date.now(), out = { ok: true, ran_at: now, steps };
      // Same order and D1 query budget as the cron chain.
      const q = { n: 0 };
      const renv = { ...env, DB: sv2CountingDb(env.DB, q) };
      try {
        if (steps.includes('sync')) out.sync = await syncV1ArchiveFromHistory(renv, { nowTs: now,
          queryBudget: SV2_D1_QUERIES_PER_INVOCATION - SV2_D1_QUERY_RESERVE - SV2_CYCLE_QUERY_HEADROOM - q.n });
        if (steps.includes('v2')) out.v2 = await runSentimentV2Cycle(renv, { nowTs: now, queryBudget: SV2_D1_QUERIES_PER_INVOCATION - SV2_D1_QUERY_RESERVE - q.n });
        if (steps.includes('collect')) out.collect = await sv2CollectGuarded(renv, now, () => SV2_D1_QUERIES_PER_INVOCATION - SV2_D1_QUERY_RESERVE - q.n,
          { requireFresh: env.SV2_USAGE_GUARD_REQUIRE_FRESH !== '0' });
        if (steps.includes('glm_probe')) out.glm_probe = await sv2GlmProbe(renv, now);
        // GLM shadow qualification probes: staging only (GLM_STAGING_PROBES = "1" is set nowhere else). The daily run here
        // is the same function as the 07:00 cron (inference stays off unless its own flags say otherwise).
        if (steps.includes('glm_daily')) out.glm_daily = glmStagingProbesEnabled(env)
          ? await glmDailySignalRun(env, glmDeps(env), { scheduledTs: now })
          : { ok: false, skipped: true, reason: 'GLM_STAGING_PROBES is not "1" (staging only)' };
        if (steps.includes('glm_tick_probe')) out.glm_tick_probe = await glmTickProbe(env, { now });
        // Sentiment V3 (OD-26): the same function as the GLM_SCHEDULE_CRON run, on its own counted budget (staging has no cron).
        if (steps.includes('v3')) out.v3 = await runSentimentV3Cycle(env, { nowTs: now, queryBudget: SV2_D1_QUERIES_PER_INVOCATION - SV2_D1_QUERY_RESERVE - q.n, log: (o) => logBounded('log', '[cmc]', o), pricing: SV2_AI_PRICING });
        out.d1_queries = q.n;
      } catch (err) {
        out.ok = false; out.error = String((err && err.message) || err).slice(0, 300);
      }
      routeCacheClear();
      return new Response(JSON.stringify(out), { status: out.ok ? 200 : 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
    }

    // Sentiment V2 forecast family RESEARCH comparison and GLM trigger measurements (change request 2026-11-21). Read-only,
    // bounded (<= 96 results, <= 7 days of GLM runs and Neuron rows), cached 5 min. Production sentiment_score is not changed.
    if (url.pathname === '/api/sentiment-v2/chain' && request.method === 'GET') {
      const limit = Math.max(1, Math.min(48, parseInt(url.searchParams.get('limit') || '12', 10) || 12));
      try {
        const edge = typeof caches !== 'undefined' && caches.default ? caches.default : null;
        const cacheKey = new Request(`${url.origin}/api/sentiment-v2/chain?limit=${limit}`, { method: 'GET' });
        if (edge) { const hit = await edge.match(cacheKey); if (hit) return new Response(hit.body, { headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300', 'X-SV2-Cache': 'edge' } }); }
        const body = JSON.stringify(await getSv2Chain(env, limit));
        if (edge) { try { await edge.put(cacheKey, new Response(body, { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300' } })); } catch (_e) { /* best effort */ } }
        return new Response(body, { headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err).slice(0, 200) }), { status: 503, headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
      }
    }

    // knn-core-v2 shadow vs served knn-core-v1 (OD-18). Read-only, bounded (<= 200 rows), cached 5 min.
    // Operational health and usage for the Settings control panel (OD-20). Read-only, bounded reads, cached 5 min; never
    // writes. Freshness comes from the cached /prediction-freshness result and Chronos from the memoised ledger read.
    if (url.pathname === '/api/ops/health' && request.method === 'GET') {
      try {
        const edge = typeof caches !== 'undefined' && caches.default ? caches.default : null;
        const cacheKey = new Request(`${url.origin}/api/ops/health`, { method: 'GET' });
        if (edge) { const hit = await edge.match(cacheKey); if (hit) return new Response(hit.body, { headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300', 'X-Ops-Cache': 'edge' } }); }
        const now = Date.now();
        const [fr, chron] = await Promise.all([
          getPredictionFreshnessCached(env, now).then((x) => x.result).catch(() => null),
          fetchChronosLedger(fetch).catch((e) => ({ error: String(e) })),
        ]);
        const body = JSON.stringify(await getOpsHealth(env, { now, freshness: fr, chronos: chron, glmBudget: glmDeps(env).budget, readStop: sv2CollectorD1Stops(env).reads, queryCeiling: SV2_D1_QUERIES_PER_INVOCATION }));
        if (edge) { try { await edge.put(cacheKey, new Response(body, { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300' } })); } catch (_e) { /* best effort */ } }
        return new Response(body, { headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300', 'X-Ops-Cache': 'miss' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err).slice(0, 200) }), { status: 503, headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
      }
    }

    if (url.pathname === '/api/knn-v2-shadow' && request.method === 'GET') {
      const limit = Math.max(1, Math.min(200, parseInt(url.searchParams.get('limit') || '100', 10) || 100));
      try {
        const edge = typeof caches !== 'undefined' && caches.default ? caches.default : null;
        const cacheKey = new Request(`${url.origin}/api/knn-v2-shadow?limit=${limit}`, { method: 'GET' });
        if (edge) { const hit = await edge.match(cacheKey); if (hit) return new Response(hit.body, { headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300' } }); }
        const body = JSON.stringify(await getKnnV2Shadow(env, limit));
        if (edge) { try { await edge.put(cacheKey, new Response(body, { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300' } })); } catch (_e) { /* best effort */ } }
        return new Response(body, { headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err).slice(0, 200) }), { status: 503, headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
      }
    }

    if (url.pathname === '/api/sentiment-v2/forecast-research' && request.method === 'GET') {
      const limit = Math.max(1, Math.min(96, parseInt(url.searchParams.get('limit') || '48', 10) || 48));
      try {
        const edge = typeof caches !== 'undefined' && caches.default ? caches.default : null;
        const cacheKey = new Request(`${url.origin}/api/sentiment-v2/forecast-research?limit=${limit}`, { method: 'GET' });
        if (edge) { const hit = await edge.match(cacheKey); if (hit) return new Response(hit.body, { headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300', 'X-SV2-Cache': 'edge' } }); }
        const body = JSON.stringify(await getSv2ForecastResearch(env, Date.now(), limit));
        if (edge) { try { await edge.put(cacheKey, new Response(body, { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300' } })); } catch (_e) { /* best effort */ } }
        return new Response(body, { headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300', 'X-SV2-Cache': 'miss' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err).slice(0, 200) }), { status: 503, headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
      }
    }

    // Sentiment V2 evidence and status (read-only, bounded, cached 5 min at the edge).
    if ((url.pathname === '/api/sentiment-v2/status' || url.pathname === '/api/sentiment-v2/evidence') && request.method === 'GET') {
      const isStatus = url.pathname === '/api/sentiment-v2/status';
      const hours = Math.max(1, Math.min(168, parseInt(url.searchParams.get('hours') || '24', 10) || 24));
      const limit = Math.max(1, Math.min(100, parseInt(url.searchParams.get('limit') || '50', 10) || 50));
      try {
        const edge = typeof caches !== 'undefined' && caches.default ? caches.default : null;
        const cacheKey = new Request(isStatus ? `${url.origin}/api/sentiment-v2/status` : `${url.origin}/api/sentiment-v2/evidence?hours=${hours}&limit=${limit}`, { method: 'GET' });
        if (edge) {
          const hit = await edge.match(cacheKey);
          if (hit) return new Response(hit.body, { headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300', 'X-SV2-Cache': 'edge' } });
        }
        const result = isStatus ? await getSentimentV2Status(env, Date.now()) : await getSentimentV2Evidence(env, Date.now(), hours, limit);
        const body = JSON.stringify(result);
        // Transient read failures are not cached (the next request retries); healthy and schema_missing states are.
        if (edge && result.health !== 'degraded' && result.health !== 'error') {
          try { await edge.put(cacheKey, new Response(body, { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300' } })); }
          catch (cacheErr) { console.error('sentiment v2 cache put failed:', String(cacheErr)); }
        }
        return new Response(body, { headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300', 'X-SV2-Cache': 'miss' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
    }

    if (url.pathname === '/api/sentiment-v2/comparison' && request.method === 'GET') {
      const period = String(url.searchParams.get('period') || '7d').toLowerCase();
      if (!Object.prototype.hasOwnProperty.call(SV2_PERIODS_MS, period)) {
        return new Response(JSON.stringify({ ok: false, error: 'period must be one of 24h, 7d, 30d, 90d, all' }), { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
      try {
        // Cache API (free, shared across isolates in a location) first, then the in-isolate cache, then D1.
        const edge = typeof caches !== 'undefined' && caches.default ? caches.default : null;
        const cacheKey = new Request(`${url.origin}/api/sentiment-v2/comparison?period=${period}`, { method: 'GET' });
        if (edge) {
          const hit = await edge.match(cacheKey);
          if (hit) return new Response(hit.body, { headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=900', 'X-SV2-Cache': 'edge' } });
        }
        const { result, cache } = await getSentimentV2ComparisonCached(env, period, Date.now());
        const body = JSON.stringify(result);
        // This inner handler receives no execution context (see its signature), so the cache write is awaited; a failed write never fails the request.
        if (edge) {
          try { await edge.put(cacheKey, new Response(body, { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=900' } })); }
          catch (cacheErr) { console.error('sentiment v2 cache put failed:', String(cacheErr)); }
        }
        return new Response(body, { headers: { ...corsHeaders, 'Content-Type': 'application/json',
          'Cache-Control': 'public, max-age=900', 'X-SV2-Cache': cache } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
    }

    // ---- GET /api/market-pulse/bottom (Market Pulse, 2026-11-22): V1's own Market Bottom score, read-only. V1's browser app
    // computes calcBottomScore(false) and logs it with each reading into history.bottom_score (0-100); nothing here
    // recomputes or changes it. Latest of the 5 newest rows by rowid (insert order), edge-cached 5 min. ----
    if (url.pathname === '/api/market-pulse/bottom' && request.method === 'GET') {
      const headers = { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300' };
      try {
        const edge = typeof caches !== 'undefined' && caches.default ? caches.default : null;
        const cacheKey = new Request(`${url.origin}/api/market-pulse/bottom`, { method: 'GET' });
        if (edge) { const hit = await edge.match(cacheKey); if (hit) return new Response(hit.body, { headers: { ...headers, 'X-MP-Cache': 'edge' } }); }
        const body = JSON.stringify(await getMarketPulseBottom(env, Date.now()));
        if (edge) { try { await edge.put(cacheKey, new Response(body, { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300' } })); } catch (_e) { /* best effort */ } }
        return new Response(body, { headers: { ...headers, 'X-MP-Cache': 'miss' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: 'bottom score unavailable', detail: String((err && err.message) || err).slice(0, 160) }), { status: 503, headers: { ...headers, 'Cache-Control': 'no-store' } });
      }
    }

    if (url.pathname === '/prediction-freshness' && request.method === 'GET') {
      try {
        const { result, cache, age_ms } = await getPredictionFreshnessCached(env);
        return new Response(JSON.stringify(result), { headers: { ...corsHeaders, 'Content-Type': 'application/json',
          'X-Freshness-Cache': cache, 'X-Freshness-Cache-Age': String(Math.floor(age_ms / 1000)), 'Cache-Control': 'no-store' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
    }

    if (url.pathname === '/challenger-recent' && request.method === 'GET') {
      try {
        const limit = Math.min(100, parseInt(url.searchParams.get('limit') || '20', 10));
        const result = await getChallengerRecent(env, limit);
        return new Response(JSON.stringify(result), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
    }

    // ---- GET /research/timesfm-recent?horizon=12|24&limit=20 -- Experiment 4
    // (Google TimesFM research challenger) read side. BTC-only, matching the
    // experiment's own scope (see exp004-timesfm/run_experiment.py) -- coin
    // is not a query param because there is no other coin to ask for.
    // Read-only, zero writes, no effect on production/selection logic; a
    // sibling of /research/anomaly-gate and /challenger-recent above, not a
    // modification of either. ----
    if (url.pathname === '/research/timesfm-recent' && request.method === 'GET') {
      try {
        const horizon = parseInt(url.searchParams.get('horizon'), 10);
        if (![12, 24].includes(horizon)) {
          return new Response(JSON.stringify({ ok: false, error: 'horizon must be 12 or 24' }), { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        }
        const result = await getTimesFmRecent(env, 'BTC', horizon, timesfmRecentLimit(url.searchParams.get('limit')));
        return new Response(JSON.stringify(result), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
    }

    // ---- GET /challenger-calibration-history?coin=BTC|LINK|ETH&horizon=12|24 ----
    if (url.pathname === '/challenger-calibration-history' && request.method === 'GET') {
      try {
        const coin = ['BTC', 'LINK', 'ETH'].includes(url.searchParams.get('coin')) ? url.searchParams.get('coin') : 'BTC';
        const horizon = [12, 24].includes(parseInt(url.searchParams.get('horizon'), 10)) ? parseInt(url.searchParams.get('horizon'), 10) : 24;
        const result = await getChallengerCalibrationHistory(env, coin, horizon);
        return new Response(JSON.stringify(result), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
    }

    if (url.pathname === '/calibration-history' && request.method === 'GET') {
      try {
        const horizon = [12, 24].includes(parseInt(url.searchParams.get('horizon'), 10)) ? parseInt(url.searchParams.get('horizon'), 10) : 24;
        const result = await getCalibrationHistory(env, horizon);
        return new Response(JSON.stringify(result), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
    }

    // ---- GET /eth-calibration-history — same shape, scoped to ETH ----
    if (url.pathname === '/eth-calibration-history' && request.method === 'GET') {
      try {
        const horizon = [12, 24].includes(parseInt(url.searchParams.get('horizon'), 10)) ? parseInt(url.searchParams.get('horizon'), 10) : 24;
        const result = await getEthCalibrationHistory(env, horizon);
        return new Response(JSON.stringify(result), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
    }

    // ---- GET /recalibrate-refresh — manual trigger, same logic the daily cron runs ----
    if (url.pathname === '/recalibrate-refresh' && request.method === 'GET') {
      try {
        const coin = ['BTC', 'LINK', 'ETH'].includes(url.searchParams.get('coin')) ? url.searchParams.get('coin') : 'BTC';
        const horizon = [12, 24].includes(parseInt(url.searchParams.get('horizon'), 10)) ? parseInt(url.searchParams.get('horizon'), 10) : 24;
        const result = await refreshCalibrationCurve(env, coin, horizon);
        return new Response(JSON.stringify(result), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
    }

    // ---- GET /recalibrate-refresh-challenger?coin=X&horizon=Y — manual
    // trigger for Challenger's own calibration curve, same purpose as the
    // core model's version above: force a rebuild now rather than waiting
    // for the next 07:00 UTC daily cron tick.
    if (url.pathname === '/recalibrate-refresh-challenger' && request.method === 'GET') {
      try {
        const coin = ['BTC', 'LINK', 'ETH'].includes(url.searchParams.get('coin')) ? url.searchParams.get('coin') : 'BTC';
        const horizon = [12, 24].includes(parseInt(url.searchParams.get('horizon'), 10)) ? parseInt(url.searchParams.get('horizon'), 10) : 24;
        const result = await refreshChallengerCalibrationCurve(env, coin, horizon);
        return new Response(JSON.stringify(result), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
    }

    // ---- GET /calibration-curve — inspect the current decile mapping ----
    if (url.pathname === '/calibration-curve' && request.method === 'GET') {
      try {
        const coin = ['BTC', 'LINK', 'ETH'].includes(url.searchParams.get('coin')) ? url.searchParams.get('coin') : 'BTC';
        const horizon = [12, 24].includes(parseInt(url.searchParams.get('horizon'), 10)) ? parseInt(url.searchParams.get('horizon'), 10) : 24;
        const curve = await getLatestCalibrationCurve(env, coin, horizon);
        return new Response(JSON.stringify({ ok: true, coin, horizon_hours: horizon, curve }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
    }

    // ---- GET /analyst-relay/prompt — the current best candidate + prompt
    // to paste into the Gemini app, if one clears the priority bar ----
    if (url.pathname === '/analyst-relay/prompt' && request.method === 'GET') {
      try {
        const result = await getAnalystRelayCandidate(env);
        return new Response(JSON.stringify(result), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
    }

    // ---- POST /analyst-relay/submit — a human-pasted Gemini-app response.
    // Never touches gemini_investigations/gemini_provider_calls -- see the
    // design note above recordAnalystRelay. ----
    if (url.pathname === '/analyst-relay/submit' && request.method === 'POST') {
      try {
        const body = await request.json();
        if (body && typeof body.rawResponseText === 'string' && body.rawResponseText.length > ANALYST_RELAY_MAX_BYTES) {
          return new Response(JSON.stringify({ ok: false, error: 'rawResponseText is too large' }), { status: 413, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        }
        if (!body || typeof body.rawResponseText !== 'string' || !body.rawResponseText.trim()) {
          return new Response(JSON.stringify({ ok: false, error: 'rawResponseText is required' }), { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        }
        const result = await recordAnalystRelay(env, {
          candidateId: body.candidateId ?? 'unknown',
          assets: Array.isArray(body.assets) ? body.assets : [],
          promptRequestedTs: Number.isFinite(body.promptRequestedTs) ? body.promptRequestedTs : null,
          rawResponseText: body.rawResponseText,
          // Round-tripped from what GET /analyst-relay/prompt returned --
          // records exactly the evidence the human actually saw, rather
          // than a freshly-rebuilt context that could have drifted if D1
          // state changed between fetching the prompt and submitting.
          context: (body.context && typeof body.context === 'object') ? body.context : null,
        });
        return new Response(JSON.stringify(result), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
    }

    // ---- GET /gemini-analysis — latest N daily analyses (default 10) ----
    if (url.pathname === '/gemini-analysis' && request.method === 'GET') {
      try {
        const limit = Math.min(50, parseInt(url.searchParams.get('limit') || '10', 10));
        const result = await getGeminiAnalysisHistory(env, limit);
        return new Response(JSON.stringify(result), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), {
          status: 500,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
    }

    // ---- GET /run-analysis — manually trigger the daily Gemini analysis
    // outside its 07:00 UTC schedule. Same pattern as V1's Outlook tab
    // having both a cron and a manual button. ----
    if (url.pathname === '/run-analysis' && request.method === 'GET') {
      try {
        // 'manual' -- covers both the explicit button and the frontend's
        // per-app-boot call. The 07:00 UTC cron passes 'cron' instead (see
        // scheduled()), landing in a separate quota lane so this route can
        // never exhaust the daily analysis's own guaranteed slot.
        const result = await runGeminiDailyAnalysis(env, 'manual');
        return new Response(JSON.stringify(result), {
          status: geminiStatusToHttpCode(result.status),
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, status: 'error', error: String(err) }), {
          status: 500,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
    }

    // ==================== LINK routes ====================
    if (url.pathname === '/btc-backfill' && request.method === 'GET') {
      try {
        const days = Math.min(365, parseInt(url.searchParams.get('days') || '90', 10));
        const result = await backfillBtcHistory(env, days);
        return new Response(JSON.stringify(result), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
    }
    if (url.pathname === '/btc-backfill-hourly' && request.method === 'GET') {
      try {
        const days = Math.min(30, parseInt(url.searchParams.get('days') || '20', 10));
        const result = await backfillBtcHistoryHourly(env, days);
        return new Response(JSON.stringify(result), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
    }
    if (url.pathname === '/backtest-technical' && request.method === 'GET') {
      try {
        const years = Math.min(10, Math.max(1, parseFloat(url.searchParams.get('years') || '3')));
        const result = await runBtcOfflineBacktest(env, years);
        return new Response(JSON.stringify(result), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
    }
    if (url.pathname === '/backtest-feature' && request.method === 'GET') {
      try {
        const feature = url.searchParams.get('feature') || 'regime_mag';
        const result = await runHistoryFeatureBacktest(env, feature);
        return new Response(JSON.stringify(result), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
    }
    if (url.pathname === '/backtest-combined' && request.method === 'GET') {
      try {
        const result = await runHistoryCombinedBacktest(env);
        return new Response(JSON.stringify(result), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
    }
    if (url.pathname === '/backtest-history' && request.method === 'GET') {
      try {
        const result = await getBacktestHistory(env);
        return new Response(JSON.stringify(result), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
    }
    if (url.pathname === '/backtest-regime-split' && request.method === 'GET') {
      try {
        const result = await runBtcRegimeSplitBacktest(env);
        return new Response(JSON.stringify(result), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
    }
    if (url.pathname === '/backtest-regime-split-history' && request.method === 'GET') {
      try {
        const result = await getRegimeSplitHistory(env);
        return new Response(JSON.stringify(result), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
    }
    if (url.pathname === '/link-backfill' && request.method === 'GET') {
      try {
        const days = Math.min(365, parseInt(url.searchParams.get('days') || '90', 10));
        const result = await backfillLinkHistory(env, days);
        return new Response(JSON.stringify(result), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
    }
    if (url.pathname === '/link-backfill-hourly' && request.method === 'GET') {
      try {
        const days = Math.min(30, parseInt(url.searchParams.get('days') || '20', 10));
        const result = await backfillLinkHistoryHourly(env, days);
        return new Response(JSON.stringify(result), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
    }
    if (url.pathname === '/link-predict' && request.method === 'GET') {
      try {
        const horizon = [12, 24].includes(parseInt(url.searchParams.get('horizon'), 10)) ? parseInt(url.searchParams.get('horizon'), 10) : 24;
        const snapshotBody = await readFreshPredictionSnapshot(env, 'LINK', horizon);
        if (snapshotBody) {
          return new Response(snapshotBody, { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        }
        const result = await linkPredictAndLog(env, horizon);
        try {
          result.selection = await selectionForServedPrediction(env, 'LINK', horizon, result);
        } catch (selErr) {
          result.selection = { ok: false, error: String(selErr) };
        }
        return new Response(JSON.stringify(result), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
    }
    if (url.pathname === '/link-calibration' && request.method === 'GET') {
      try {
        const horizon = [12, 24].includes(parseInt(url.searchParams.get('horizon'), 10)) ? parseInt(url.searchParams.get('horizon'), 10) : 24;
        const result = await getLinkCalibration(env, horizon);
        return new Response(JSON.stringify(result), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
    }
    if (url.pathname === '/link-calibration-history' && request.method === 'GET') {
      try {
        const horizon = [12, 24].includes(parseInt(url.searchParams.get('horizon'), 10)) ? parseInt(url.searchParams.get('horizon'), 10) : 24;
        const result = await getLinkCalibrationHistory(env, horizon);
        return new Response(JSON.stringify(result), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
    }
    if (url.pathname === '/link-chart-data' && request.method === 'GET') {
      try {
        const horizon = [12, 24].includes(parseInt(url.searchParams.get('horizon'), 10)) ? parseInt(url.searchParams.get('horizon'), 10) : 24;
        const result = await getLinkChartData(env, horizon);
        return new Response(JSON.stringify(result), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
    }
    if (url.pathname === '/link-gemini-analysis' && request.method === 'GET') {
      try {
        const limit = Math.min(50, parseInt(url.searchParams.get('limit') || '10', 10));
        const result = await getLinkGeminiHistory(env, limit);
        return new Response(JSON.stringify(result), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
    }
    if (url.pathname === '/run-link-analysis' && request.method === 'GET') {
      try {
        const result = await runLinkGeminiAnalysis(env, 'manual');
        return new Response(JSON.stringify(result), { status: geminiStatusToHttpCode(result.status), headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, status: 'error', error: String(err) }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
    }

    // ---- Research Lab (read-only, PR-7) — see the dedicated section
    // above `export default` for every function/constant these routes
    // call. No route below ever writes to D1. ----
    // Primary Research Lab = the learning loop (Market -> Research -> Learning). The previous technical page is
    // unchanged at /research-lab/advanced.
    // QUI-53: owner-only ETF Flows page and its same-origin assets (cryptoetf/owner-page.js). Holds no data; its script
    // reads /api/research/cryptoetf with the Research Lab session (authorizeOwnerRead). Read-only, no D1.
    { const etfOwnerPage = handleEtfOwnerPage(request, url); if (etfOwnerPage) return etfOwnerPage; }
    if (url.pathname === '/research-lab' && request.method === 'GET') {
      return new Response(LEARNING_LAB_HTML, { headers: { ...corsHeaders, 'Content-Type': 'text/html; charset=utf-8' } });
    }
    // Single-user device sign-in for Research Lab writes (see learning/learning-session.js).
    if (url.pathname === '/research-lab/signin' && request.method === 'GET') {
      return new Response(SIGNIN_HTML, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
    }
    if (url.pathname === '/research-lab/signin' && request.method === 'POST') {
      let body = null;
      try { body = await request.json(); } catch (_e) { body = null; }
      const r = await signIn(env, request, body);
      const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
      if (r.ok) headers['Set-Cookie'] = r.setCookie;
      return new Response(JSON.stringify(r.ok ? { ok: true, expires_ts: r.expires_ts } : { ok: false, error: r.error }), { status: r.status, headers });
    }
    if (url.pathname === '/research-lab/signout' && (request.method === 'POST' || request.method === 'GET')) {
      // Clearing a cookie is harmless, so GET works as a plain link; nothing else happens here.
      return new Response(request.method === 'GET' ? null : JSON.stringify({ ok: true }), {
        status: request.method === 'GET' ? 303 : 200,
        headers: request.method === 'GET'
          ? { 'Set-Cookie': clearedCookieHeader(), Location: '/research-lab', 'Cache-Control': 'no-store' }
          : { 'Set-Cookie': clearedCookieHeader(), 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
      });
    }
    if (url.pathname === '/research-lab/advanced' && request.method === 'GET') {
      return new Response(RESEARCH_LAB_HTML, { headers: { ...corsHeaders, 'Content-Type': 'text/html; charset=utf-8' } });
    }

    // ---- Learning loop API. GETs and /parse are read-only. Every POST that writes is STAGE7_ADMIN_TOKEN-gated and
    // writes only Stage 7 research rows (/findings), learning_candidates (/candidates, /candidate/update) or an
    // APPROVED-but-inactive v1_methodology_versions row (/candidate/decide). Nothing here touches V1 weights,
    // predictions or sentiment rows, and nothing activates a methodology version. ----
    if (url.pathname.startsWith('/api/learning/')) {
      const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      try {
        if (url.pathname === '/api/learning/market' && request.method === 'GET') {
          return json(await getLearningMarket(env));
        }
        if (url.pathname === '/api/learning/case' && request.method === 'GET') {
          const eventId = Number(url.searchParams.get('event_id'));
          if (!Number.isInteger(eventId) || eventId <= 0) return json({ ok: false, error: 'event_id must be a positive integer' }, 400);
          const result = await getLearningCase(env, eventId);
          return json(result, result.ok ? 200 : (result.status || 500));
        }
        if (url.pathname === '/api/learning/parse' && request.method === 'POST') {
          let body = null;
          try { body = await request.json(); } catch (_e) { return json({ ok: false, error: 'Invalid JSON body' }, 400); }
          return json(parseAiResearchResponse(body && body.text));
        }
        if (url.pathname === '/api/learning/session' && request.method === 'GET') {
          return new Response(JSON.stringify({ ok: true, ...(await getSessionState(env, request)) }), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
        }
        // Every learning write passes authorizeWrite() first (signed session cookie + same Origin + custom header, or
        // Bearer token), before any body parsing or database access. After that gate the request is acting as the
        // single authorized user, so the existing token-checked functions receive the configured token server-side.
        const WRITE_ROUTES = ['/api/learning/findings', '/api/learning/candidates', '/api/learning/candidate/update', '/api/learning/candidate/decide'];
        let authorizedToken = null;
        if (request.method === 'POST' && WRITE_ROUTES.includes(url.pathname)) {
          const gate = await authorizeWrite(env, request);
          if (!gate.ok) return json({ ok: false, error: gate.error }, gate.status);
          authorizedToken = env.STAGE7_ADMIN_TOKEN;
        }
        const bearer = () => authorizedToken;
        const readBody = async () => { try { return await request.json(); } catch (_e) { return null; } };
        const positiveInt = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };
        const send = (result) => json(result, result.ok ? 200 : (result.status || 500));
        if (url.pathname === '/api/learning/candidates' && request.method === 'GET') return json(await listCandidates(env));
        if (url.pathname === '/api/learning/versions' && request.method === 'GET') return json(await listVersions(env));
        if (url.pathname === '/api/learning/candidate' && request.method === 'GET') {
          const id = positiveInt(url.searchParams.get('id'));
          if (!id) return json({ ok: false, error: 'id must be a positive integer' }, 400);
          return send(await getCandidate(env, id));
        }
        if (url.pathname === '/api/learning/candidates' && request.method === 'POST') {
          const body = await readBody();
          const eventId = positiveInt(body && body.event_id);
          if (!eventId) return json({ ok: false, error: 'event_id must be a positive integer' }, 400);
          return send(await createCandidate(env, { eventId, providedToken: bearer() }));
        }
        if (url.pathname === '/api/learning/candidate/update' && request.method === 'POST') {
          const body = await readBody();
          const id = positiveInt(body && body.candidate_id);
          if (!id) return json({ ok: false, error: 'candidate_id must be a positive integer' }, 400);
          return send(await updateCandidate(env, { candidateId: id, fields: body.fields, adjustment: body.adjustment, submit: body.submit === true, providedToken: bearer() }));
        }
        if (url.pathname === '/api/learning/candidate/decide' && request.method === 'POST') {
          const body = await readBody();
          const id = positiveInt(body && body.candidate_id);
          if (!id) return json({ ok: false, error: 'candidate_id must be a positive integer' }, 400);
          return send(await decideCandidate(env, { candidateId: id, decision: body.decision, approver: body.approver, note: body.note, acknowledgeUnsupported: body.acknowledge_unsupported === true, providedToken: bearer() }));
        }
        if (url.pathname === '/api/learning/findings' && request.method === 'POST') {
          let body = null;
          try { body = await request.json(); } catch (_e) { return json({ ok: false, error: 'Invalid JSON body' }, 400); }
          const eventId = Number(body && body.event_id);
          if (!Number.isInteger(eventId) || eventId <= 0) return json({ ok: false, error: 'event_id must be a positive integer' }, 400);
          const result = await confirmLearningFinding(env, { eventId, provider: body.provider, finding: body.finding, providedToken: authorizedToken }, { registerStage7ResearchResponse });
          return json(result, result.ok ? 200 : (result.status || 500));
        }
      } catch (err) {
        // Never return raw D1 error text (it can carry SQL or stored values); the error goes to the Worker log.
        console.error('learning route error:', err);
        return json({ ok: false, code: 'LEARNING_INTERNAL_ERROR', error: 'Request failed. See the Worker logs.' }, 500);
      }
      return json({ ok: false, error: 'not_found' }, 404);
    }

    if (url.pathname === '/api/research-lab/dashboard' && request.method === 'GET') {
      try {
        const result = await getResearchLabDashboard(env);
        return new Response(JSON.stringify(result), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
    }

    if (url.pathname === '/api/research-lab/events' && request.method === 'GET') {
      try {
        const limit = Math.min(200, Math.max(1, parseInt(url.searchParams.get('limit') || '50', 10) || 50));
        const offset = Math.max(0, parseInt(url.searchParams.get('offset') || '0', 10) || 0);
        const result = await getResearchLabEvents(env, limit, offset);
        return new Response(JSON.stringify(result), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
    }

    if (url.pathname === '/api/research-lab/event' && request.method === 'GET') {
      try {
        const eventId = parseInt(url.searchParams.get('event_id'), 10);
        if (!Number.isFinite(eventId)) {
          return new Response(JSON.stringify({ ok: false, error: 'event_id must be an integer' }), { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        }
        const result = await getResearchLabEventDetail(env, eventId);
        return new Response(JSON.stringify(result), { status: result.ok ? 200 : 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
    }

    if (url.pathname === '/api/research-lab/sources' && request.method === 'GET') {
      try {
        const result = await getResearchLabSources(env);
        return new Response(JSON.stringify(result), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
    }

    if (url.pathname === '/api/research-lab/source-effectiveness' && request.method === 'GET') {
      try {
        const result = await getResearchLabSourceEffectiveness(env);
        return new Response(JSON.stringify(result), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
    }

    if (url.pathname === '/api/research-lab/pipeline-health' && request.method === 'GET') {
      try {
        const result = await getResearchLabPipelineHealth(env);
        return new Response(JSON.stringify(result), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
    }

    if (url.pathname === '/api/research-lab/registry' && request.method === 'GET') {
      try {
        const result = await getUnifiedResearchRegistry(env);
        return new Response(JSON.stringify(result), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
    }

    // ---- Stage 7 (research-lab UI layer): getResearchLabStage7Overview
    // already returns activated:false gracefully on its own when
    // migration 0016 is not yet applied -- this outer try/catch is only a
    // last-resort safety net against a genuinely unexpected error, same
    // convention as Experiment 5 immediately below. ----
    if (url.pathname === '/api/research-lab/stage7-overview' && request.method === 'GET') {
      try {
        const result = await getResearchLabStage7Overview(env);
        return new Response(JSON.stringify(result), { status: result.ok ? 200 : (result.status || 500), headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        const safe = stage7SafeError(err);
        return new Response(JSON.stringify(safe.body), { status: safe.status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
    }

    // Human registers a completed AI research response. Never executes,
    // evaluates, or interprets the submitted content in any way -- every
    // field is stored as inert JSON text (see registerStage7ResearchResponse's
    // own header comment). This is the ONLY write path for
    // stage7_research_responses; the scheduled stage7-research-pipeline/
    // run_stage7.py never writes to that table, only reads VALIDATED rows.
    //
    // SECURITY: requires `Authorization: Bearer <STAGE7_ADMIN_TOKEN>`,
    // checked by registerStage7ResearchResponse itself before any D1 call
    // -- see that function's own header comment for the full rationale.
    // The token is read here and passed straight through; it is never
    // logged, and the error responses below never echo request headers or
    // body content back to the caller.
    if (url.pathname === '/api/research-lab/stage7-register-response' && request.method === 'POST') {
      const send = (body, status) => new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      try {
        const authHeader = request.headers.get('Authorization') || '';
        const providedToken = authHeader.startsWith('Bearer ') ? authHeader.slice('Bearer '.length) : null;
        // Authorization first: an unauthorized caller gets 401/503 before the body is parsed or D1 is touched.
        const denied = stage7AuthorizeWrite(env, providedToken);
        if (denied) return send({ ok: false, error: denied.error }, denied.status);
        let body;
        try {
          body = await request.json();
        } catch (_err) {
          // The parser's message quotes part of the input, so it is never returned.
          return send({ ok: false, code: 'INVALID_JSON', error: 'Request body must be valid JSON.' }, 400);
        }
        if (!body || typeof body.request_id !== 'string' || !body.request_id.trim()) {
          return send({ ok: false, error: 'request_id is required' }, 400);
        }
        if (!body.findings || typeof body.findings !== 'object') {
          return send({ ok: false, error: 'findings object is required' }, 400);
        }
        const result = await registerStage7ResearchResponse(env, {
          requestId: body.request_id,
          provider: typeof body.provider === 'string' ? body.provider : null,
          submittedTs: Number.isFinite(body.submitted_ts) ? body.submitted_ts : null,
          findings: body.findings,
          sources: body.sources,
          confidence: typeof body.confidence === 'string' ? body.confidence : null,
          validated: body.validated === true,
          providedToken,
        });
        return send(result, result.status || (result.ok ? 200 : 500));
      } catch (err) {
        const safe = stage7SafeError(err);
        return send(safe.body, safe.status);
      }
    }

    // ---- Experiment 5 (research-lab UI layer): every handler already
    // returns activated:false gracefully on its own (see their own
    // try/catch above) rather than throwing when migrations 0008/0015
    // are not yet applied -- the outer try/catch here is only a last-
    // resort safety net against a genuinely unexpected error. ----
    if (url.pathname === '/api/research-lab/experiment5-overview' && request.method === 'GET') {
      try {
        const result = await getResearchLabExperiment5Overview(env);
        // Narrative is computed HERE, once, server-side, from this same
        // already-tested pure function -- never duplicated into the
        // page's own client-side script, so there is exactly one place
        // this deterministic explanation logic lives.
        const resultsForNarrative = await getResearchLabExperiment5Results(env);
        result.narrative = buildExperiment5NarrativeSummary(result, resultsForNarrative);
        return new Response(JSON.stringify(result), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
    }
    if (url.pathname === '/api/research-lab/experiment5-decisions' && request.method === 'GET') {
      try {
        const status = url.searchParams.get('status') || undefined;
        if (status !== undefined && !EXPERIMENT5_DECISION_STATUS_FILTERS.includes(status)) {
          return new Response(JSON.stringify({
            ok: false, error: `status must be one of ${EXPERIMENT5_DECISION_STATUS_FILTERS.join(', ')}`,
          }), { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        }
        const limit = parseInt(url.searchParams.get('limit') || '25', 10);
        const offset = parseInt(url.searchParams.get('offset') || '0', 10);
        const result = await getResearchLabExperiment5Decisions(env, {
          limit: Number.isFinite(limit) ? limit : 25,
          offset: Number.isFinite(offset) ? offset : 0,
          status,
        });
        return new Response(JSON.stringify(result), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
    }
    if (url.pathname === '/api/research-lab/experiment5-results' && request.method === 'GET') {
      try {
        const result = await getResearchLabExperiment5Results(env);
        return new Response(JSON.stringify(result), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
    }
    if (url.pathname === '/api/research-lab/experiment5-sentiment' && request.method === 'GET') {
      try {
        const sinceTs = parseInt(url.searchParams.get('since_ts') || '', 10);
        const result = await getResearchLabExperiment5SentimentSeries(env, Number.isFinite(sinceTs) ? sinceTs : undefined);
        return new Response(JSON.stringify(result), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
    }
    if (url.pathname === '/api/research-lab/experiment5-source-intelligence' && request.method === 'GET') {
      try {
        const result = await getResearchLabExperiment5SourceIntelligence(env);
        return new Response(JSON.stringify(result), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
    }
    if (url.pathname === '/api/research-lab/timeline' && request.method === 'GET') {
      try {
        const limit = parseInt(url.searchParams.get('limit') || '50', 10);
        const result = await getResearchLabTimeline(env, Number.isFinite(limit) ? limit : 50);
        return new Response(JSON.stringify(result), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
    }

    return new Response(JSON.stringify({ ok: false, error: 'not_found' }), {
      status: 404,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  },

  // Fires hourly (see wrangler.toml [triggers]); every 3rd hour logs predictions
  // and old ones get resolved regardless of whether anyone opens the page.
  // Same predictAndLog() the /predict route uses — one code path either way.
  // Two crons share this handler (see wrangler.toml): every 3h for
  // predict-and-log, once daily for the comprehensive Gemini analysis.
  // event.cron tells us which one fired, same dispatch pattern the
  // original PulseWorker already uses for its own two crons.
  async scheduled(event, env, ctx) {
    // OD-23: one cron string carries 07:00 and the scheduled GLM hours (the account allows 5 cron triggers). At 07:00 it
    // is the daily job below, unchanged; at the other hours it runs only one GLM analysis in this fresh invocation.
    if (event.cron === GLM_SCHEDULE_CRON) {
      const hour = new Date(event.scheduledTime).getUTCHours();
      if (hour !== 7) {
        let glmRun = null;
        if (glmRunHours(env).includes(hour)) {
          const cutoff = Math.floor(event.scheduledTime / 3600000) * 3600000;
          glmRun = glmScheduledRun(env, glmDeps(env), { cutoff, hour, now: event.scheduledTime, queryBudget: SV2_D1_QUERIES_PER_INVOCATION - SV2_D1_QUERY_RESERVE })
            .then((r) => logBounded('log', '', ({ evt: 'glm_scheduled', slot: hour, status: r.status, ran: r.ran, run_id: r.run_id || null, signal: r.signal || null, covered: r.covered || [], reason: r.reason || null, usage: r.usage || null })))
            .catch((err) => console.error('GLM scheduled run failed:', err));
          ctx.waitUntil(glmRun);
        }
        // Sentiment V3 (OD-26) after the V2 GLM analysis, on the D1 queries GLM cannot use (its worst case is reserved), so V3
        // never defers or delays it. Never in the hourly V2 chain, never in the prediction tick, never at 07:00.
        ctx.waitUntil(Promise.resolve(glmRun).then(() => runSentimentV3Cycle(env, { nowTs: event.scheduledTime, ctx, pricing: SV2_AI_PRICING,
          queryBudget: SV2_D1_QUERIES_PER_INVOCATION - SV2_D1_QUERY_RESERVE - (glmRun ? SV3_GLM_HOUR_RESERVED_QUERIES : 0), log: (o) => logBounded('log', '[cmc]', o) }))
          .then((r) => logBounded('log', '', ({ evt: 'sv3_cycle', slot: hour, ok: r.ok, skipped: r.skipped || false, written: r.written || 0, reason: r.reason || r.error || null,
            decisions: r.decisions || [], glm: r.glm || null, cmc_credits: r.cmc_refresh ? r.cmc_refresh.credits || 0 : 0, d1_queries: r.d1_queries ?? null })))
          .catch((err) => console.error('Sentiment V3 cycle failed:', err)));
        return;
      }
      const orig = event;
      event = { cron: '0 7 * * *', scheduledTime: orig.scheduledTime, noRetry: () => (typeof orig.noRetry === 'function' ? orig.noRetry() : undefined) };
    }
    if (event.cron === '0 7 * * *') {
      // Scheduled research stops (owner decision 2026-11-17): GEMINI_DAILY_CRON_ENABLED, EXP002_CRON_ENABLED and
      // EXP003_CRON_ENABLED = "0" skip only these SCHEDULED calls. No production prediction or selection reads their
      // output (gemini_daily_analysis / link_gemini_analysis feed only the history route; EXP-002/003 are logged-only).
      // Manual routes, stored rows and the resolution of past analyses are unchanged. Unset = enabled.
      if (scheduledResearchEnabled(env, 'GEMINI_DAILY_CRON_ENABLED')) {
        ctx.waitUntil(runGeminiDailyAnalysis(env, 'cron').catch(err => console.error('Daily Gemini analysis failed:', err)));
        ctx.waitUntil(runLinkGeminiAnalysis(env, 'cron').catch(err => console.error('Daily LINK Gemini analysis failed:', err)));
      }
      // GLM evidence intelligence daily signal (BTC 24 h, cutoff 07:00 UTC). Off unless GLM_SIGNAL_ENABLED = "1";
      // inference additionally needs GLM_INFERENCE_ENABLED = "1" and a Neuron budget. Never blocks anything below.
      ctx.waitUntil(glmDailySignalRun(env, glmDeps(env), { scheduledTs: event.scheduledTime })
        .then((r) => { if (r && r.status !== 'disabled') logBounded('log', '', ({ evt: 'glm_daily', status: r.status, run_id: r.run_id || null, signal: r.signal || null, usage: r.usage || null, reason: r.reason || null }));
          // the daily package holds every forecast issued before 07:00: pending triggers are recorded as covered by it (2026-11-21 audit, A)
          return r && r.run_id ? glmRecordCoveredByDaily(env, glmDeps(env), { cutoff: Math.floor(event.scheduledTime / 3600000) * 3600000, runId: r.run_id, now: event.scheduledTime })
            .then((c) => { if (c && (c.recorded || c.error)) logBounded('log', '', ({ evt: 'glm_daily_covered', recorded: c.recorded, refs: c.refs || [], error: c.error || null })); }) : null; })
        .catch((err) => console.error('GLM daily signal failed:', err)));
      // Recalibration is cheap and only needs daily freshness — resolved
      // counts move by at most a handful of predictions per day.
      for (const coin of ['BTC', 'LINK', 'ETH']) {
        for (const h of [12, 24]) {
          ctx.waitUntil(refreshCalibrationCurve(env, coin, h).catch(err => console.error(`Calibration refresh ${coin}/${h}h failed:`, err)));
          if (challengerEnabled(env)) ctx.waitUntil(refreshChallengerCalibrationCurve(env, coin, h).catch(err => console.error(`Challenger calibration refresh ${coin}/${h}h failed:`, err)));
          // Learning Roadmap §3 Experiments 2 and 3 -- research-only,
          // logged-only, decision-free (never call selectBestVariant or
          // decideSelection, never write to selection_decisions). Moved
          // here from the 3h tick on 2026-09-01 as part of fixing the
          // Challenger cron persistence stall: these two, plus
          // selectBestVariant, each ran a full eligibility+neighborhood+
          // scoring pass per coin/horizon on EVERY 3h tick, on top of
          // core+Challenger prediction generation -- across 6 concurrent
          // coin/horizon chains, that's what had grown large enough to
          // start starving Challenger's own insert for the heaviest
          // chains (BTC especially). Neither of these two feeds any
          // production decision, so daily freshness is enough; moving
          // them here removes 2 of those 3 passes from the contended 3h
          // tick entirely, on top of the query-batching in
          // fetchEligibilityCounts/fetchVariantRowsByTable. Also note
          // (2026-09-05): both are now further restricted to BTC only
          // (EXPERIMENT_2_COINS / MOMENTUM_EXPERIMENT_COINS) -- this loop
          // still iterates all three coins for the calibration refreshes
          // above, but these two calls return immediately, before any
          // D1 access, for LINK and ETH. Independently caught exactly as
          // before -- a failure here has never been able to affect
          // production selection and still can't.
          if (scheduledResearchEnabled(env, 'EXP002_CRON_ENABLED')) ctx.waitUntil(logAnomalyGateExperiment(env, coin, h).then(r => recordSelectionProvenance(env, 'selection_decisions_anomaly', coin, h, r, 'cron_daily')).catch(err => console.error(`Anomaly-gate experiment ${coin}/${h}h failed:`, err)));
          if (scheduledResearchEnabled(env, 'EXP003_CRON_ENABLED')) ctx.waitUntil(logMomentumSelectionExperiment(env, coin, h).catch(err => console.error(`Momentum experiment ${coin}/${h}h failed:`, err)));
        }
      }
    } else if (event.cron === '0 * * * *') {
      // ONE hourly trigger (owner decision 2026-10-31, H3): the account's 5 Cron Triggers are all used, so the former
      // "0 */3 * * *" trigger now fires hourly instead of adding one. Hours divisible by 3 (00, 03, ... 21 UTC) run the
      // production tick exactly as before; the other 16 hours run Event Detection in their own invocation, so
      // detection never shares an invocation (or its subrequest/D1 budget) with the prediction tick.
      const hour = new Date(event.scheduledTime).getUTCHours();
      if (hour % 3 === 0) {
        // ONE shared 3h tick, all three coins -- see runCoinCronTick's
        // own comment for why this reverted from three separate triggers
        // back to this shared-invocation shape (Cron Trigger account
        // budget on Workers Free).
        ctx.waitUntil(runCoinCronTick(env).then(
          () => refreshDailyReportCache(env).catch(err => console.error('Daily report cache refresh failed:', err))
        ));
      } else {
        // Sentiment V2 runs after detection, in the same non-tick invocation (never alongside the prediction tick), so
        // detection's writes complete first and a V2 failure cannot affect them. V2 is idempotent per V1 observation.
        // One counter of top-level D1 calls for the whole chain (D1 limits queries per invocation; a batch counts as one).
        const sv2Q = { n: 0 }, sv2Steps = {}, chain = { v: 'chain-1', ts: event.scheduledTime, steps: {} };
        env = { ...env, DB: sv2CountingDb(env.DB, sv2Q) };
        ctx.waitUntil(runAutomaticDetection(env, { trigger: 'cron', nowTs: event.scheduledTime })
          .then(r => { chain.run_id = r && r.run_id || null; chain.steps.detection = { ok: !!(r && r.ok), skipped: !!(r && r.skipped), q: sv2Q.n };
            logBounded('log', 'event detection (cron):', ({ ok: r.ok, skipped: r.skipped || false, reason: r.reason || r.error || null })); })
          .catch(err => { chain.steps.detection = { error: String(err).slice(0, 120), q: sv2Q.n }; console.error('Event detection (cron) failed:', err); })
          // Copy new V1 readings from `history` into the archive V2 reads. A failure is logged as an error and V2 still
          // runs on what the archive already holds (it never invents a missing reading).
          .then(() => syncV1ArchiveFromHistory(env, { nowTs: event.scheduledTime,
            queryBudget: SV2_D1_QUERIES_PER_INVOCATION - SV2_D1_QUERY_RESERVE - SV2_CYCLE_QUERY_HEADROOM - sv2Q.n }))
          .then(r => { const line = ({ ok: r.ok, skipped: r.skipped || false, copied: r.copied || 0, already_present: r.already_present || 0, history_last_ts: r.history_last_ts || null, invalid: r.invalid || [], errors: r.errors || [], deferred: r.deferred || 0, truncated: r.truncated || false });
            chain.steps.sync = { ok: !!r.ok, copied: r.copied || 0, q: sv2Q.n };
            if (r.ok) logBounded('log', 'v1 archive sync (cron):', line); else logBounded('error', 'v1 archive sync (cron) FAILED:', line); })
          .catch(err => { chain.steps.sync = { error: String(err).slice(0, 120), q: sv2Q.n }; console.error('V1 archive sync (cron) failed:', err); })
          // Baseline first (audit review 2026-11-21, decision 3): V2 cycle, then the collector, then GLM on what is left. GLM
          // is optional downstream intelligence: it never defers or delays V2 or the collector.
          .then(() => { sv2Steps.v2_start = sv2Q.n; return runSentimentV2Cycle(env, { nowTs: event.scheduledTime, queryBudget: SV2_D1_QUERIES_PER_INVOCATION - SV2_D1_QUERY_RESERVE - sv2Q.n }); })
          .then(r => { const line = ({ ok: r.ok, skipped: r.skipped || false, written: r.written || 0, reason: r.reason || null, deferred_readings: r.deferred_readings || [], d1_queries_before: sv2Steps.v2_start, d1_queries_after: sv2Q.n });
            chain.steps.v2 = { ok: !!r.ok, skipped: !!r.skipped, deferred: !!r.deferred_d1_budget, written: r.written || 0, reason: r.reason || null, q_before: sv2Steps.v2_start, q: sv2Q.n };
            if (r.deferred_d1_budget) logBounded('warn', 'sentiment v2 (cron) DEFERRED (D1 budget):', line); else logBounded('log', 'sentiment v2 (cron):', line); })
          .catch(err => { chain.steps.v2 = { error: String(err).slice(0, 120), q: sv2Q.n }; console.error('Sentiment V2 (cron) failed:', err); })
          // Independent evidence next: V2 decisions are past V1 timestamps, so evidence retrieved now could not count for them
          // anyway (point-in-time), and V2 gets the D1 query headroom first. The collector spends what is left before GLM.
          .then(() => sv2CollectGuarded(env, event.scheduledTime, () => SV2_D1_QUERIES_PER_INVOCATION - SV2_D1_QUERY_RESERVE - sv2Q.n))
          .then(r => { const line = ({ ok: r.ok, skipped: r.skipped || false, items_new: r.items_new || 0, items_duplicate: r.items_duplicate || 0, budget: r.budget || null, sources: (r.sources || []).map(x => `${x.id}:${x.status}`), errors: r.errors || [], d1_queries_after: sv2Q.n });
            // Skip reason persisted with the step (2026-11-21 review): which guard stopped it and the figures it compared.
            chain.steps.collector = { ok: !!r.ok, skipped: !!r.skipped, sources: (r.sources || []).length, items_new: r.items_new || 0, q: sv2Q.n,
              ...(r.skipped ? { reason: String(r.reason || 'unspecified').slice(0, 200), auto_stop: r.auto_stop || null,
                d1_today: r.d1_today || null, stops: r.stops ? { reads: r.stops.reads, writes: r.stops.writes } : null } : {}) };
            if (r.ok) logBounded('log', 'sv2 evidence (cron):', line); else logBounded('error', 'sv2 evidence (cron) FAILED:', line); })
          .catch(err => { chain.steps.collector = { error: String(err).slice(0, 120), q: sv2Q.n }; console.error('SV2 evidence (cron) failed:', err); })
          // Forecast-triggered GLM last, on the remaining D1 queries (it defers itself, without a marker, when they do not
          // cover one analysis). A CPU or wall-time overrun here can only cut GLM: V2 and evidence are already written.
          .then(() => glmForecastTrigger(env, glmDeps(env), { now: event.scheduledTime, queryBudget: SV2_D1_QUERIES_PER_INVOCATION - SV2_D1_QUERY_RESERVE - sv2Q.n }))
          .then(r => { chain.steps.glm = { status: r ? r.status : null, ran: !!(r && r.ran), q: sv2Q.n, ...(r && r.reason ? { reason: String(r.reason).slice(0, 200) } : {}), ...(r && r.run_id ? { run_id: r.run_id } : {}) }; if (r && r.status !== 'disabled' && r.status !== 'nothing_due') logBounded('log', 'glm forecast trigger (cron):', ({ status: r.status, ran: r.ran, trigger: r.trigger ? r.trigger.ref : null, run_id: r.run_id || null, covered: r.covered || r.recorded || r.due || [], reason: r.reason || null, d1_queries_after: sv2Q.n })); })
          .catch(err => { chain.steps.glm = { error: String(err).slice(0, 120), q: sv2Q.n }; console.error('GLM forecast trigger (cron) failed:', err); })
          // Per-step D1 counts and the V2 outcome, kept on this invocation's existing event_runs record (OPERATIONS.md §2-3):
          // one bounded UPDATE from the reserved queries. Read by GET /api/sentiment-v2/chain and the V2 freshness alert.
          .then(() => sv2RecordChain(env, chain))
          .catch(err => console.error('Chain record failed:', err)));
      }
    }
    // No catch-all else: an unrecognized event.cron does nothing.
    // refreshDailyReportCache runs once per 3h tick, after all three
    // coins' batches have settled (back to the original, pre-2026-09-05
    // shape now that dispatch is single-invocation again).
  },
};

// =====================================================================
// ---- D1 usage accounting (2026-11) ----
//
// Why: the account exhausted D1's daily rows-read allowance on 2026-11-08
// and nothing recorded which route or cron run consumed it. Every
// invocation now logs one line with the statements it ran and the rows D1
// reports as read and written (`meta.rows_read` / `meta.rows_written`).
//
// The wrapper only observes: each call is passed to the real binding
// unchanged and its result returned unchanged. `first()` returns no meta,
// so those calls are counted but their rows are not (`first_calls`).
// It runs no extra query and stores nothing. Set D1_USAGE_LOG = "0" to
// silence the log line.
// =====================================================================
function newD1Usage() {
  const usage = { statements: 0, rows_read: 0, rows_written: 0, writes: 0, first_calls: 0, without_meta: 0 };
  // Per-statement attribution (2026-11-16): rows read/written per SQL signature, kept off the enumerable fields so the
  // log line and every existing consumer of `usage` are unchanged. Read by recordD1UsageDaily for scheduled runs.
  Object.defineProperty(usage, 'bySig', { value: new Map(), enumerable: false });
  return usage;
}
// A statement's signature: its SQL text with whitespace collapsed, capped. Never includes bound values.
function d1Sig(sql) {
  return String(sql == null ? '' : sql).replace(/\s+/g, ' ').trim().slice(0, 100);
}
function noteD1Sig(usage, sig, result, firstCall) {
  if (!usage || !usage.bySig || sig === undefined) return;
  const e = usage.bySig.get(sig) || { calls: 0, rows_read: 0, rows_written: 0, first_calls: 0 };
  e.calls++;
  if (firstCall) e.first_calls++;
  const meta = result && result.meta;
  if (meta) { e.rows_read += Number(meta.rows_read) || 0; e.rows_written += Number(meta.rows_written) || 0; }
  usage.bySig.set(sig, e);
}

function noteD1Result(usage, result) {
  usage.statements++;
  const meta = result && result.meta;
  if (meta && (meta.rows_read != null || meta.rows_written != null)) {
    usage.rows_read += Number(meta.rows_read) || 0;
    usage.rows_written += Number(meta.rows_written) || 0;
  } else {
    usage.without_meta++;
  }
}

function instrumentD1Statement(stmt, usage, sig) {
  return {
    __d1Statement: stmt,
    __d1Sig: sig,
    bind: (...args) => instrumentD1Statement(stmt.bind(...args), usage, sig),
    first: async (...args) => { usage.statements++; usage.first_calls++; noteD1Sig(usage, sig, null, true); return stmt.first(...args); },
    all: async (...args) => { const r = await stmt.all(...args); noteD1Result(usage, r); noteD1Sig(usage, sig, r); return r; },
    run: async (...args) => { const r = await stmt.run(...args); usage.writes++; noteD1Result(usage, r); noteD1Sig(usage, sig, r); return r; },
    raw: async (...args) => { usage.statements++; usage.without_meta++; return stmt.raw(...args); },
  };
}

function instrumentD1(db, usage) {
  return new Proxy(db, {
    get(target, prop) {
      if (prop === 'prepare') return (sql) => instrumentD1Statement(target.prepare(sql), usage, d1Sig(sql));
      if (prop === 'batch') {
        return async (statements) => {
          const results = await target.batch(statements.map((s) => (s && s.__d1Statement ? s.__d1Statement : s)));
          usage.writes += statements.length;
          (results || []).forEach((r, i) => { noteD1Result(usage, r); noteD1Sig(usage, statements[i] && statements[i].__d1Sig, r); });
          return results;
        };
      }
      const value = target[prop];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

// Always wraps when there is a DB: the counts also tell the read-route cache
// whether an invocation wrote. D1_USAGE_LOG = "0" only silences the log line.
function withD1Usage(env, usage) {
  if (!env || !env.DB) return env;
  // __d1Usage: this invocation's live counters, so a guard inside the invocation can add usage not yet recorded in
  // d1_usage_daily (recording happens after the invocation's work settles).
  return { ...env, DB: instrumentD1(env.DB, usage), __d1Usage: usage };
}

function logD1Usage(usage, fields, env) {
  try {
    if (!usage.statements || (env && env.D1_USAGE_LOG === '0')) return;
    logBounded('log', '', ({ evt: 'd1_usage', ...fields, ...usage }));
  } catch { /* accounting must never affect the invocation */ }
}

// Daily totals per route and cron, in D1 (table d1_usage_daily, migration 0026), so consumption can be read
// back without access to Workers Logs. One upsert per recorded invocation, on the raw binding so it is not
// itself counted. Only invocations that matter are recorded: every scheduled run, and requests that read at
// least D1_USAGE_RECORD_MIN_ROWS rows (cheap cached or snapshot reads are left out, so this adds no write to
// them). Without the table the recording is skipped. D1_USAGE_TABLE = "0" disables it. Never throws.
const D1_USAGE_RECORD_MIN_ROWS = 50;
const D1_USAGE_STMT_TOP = 12;          // per scheduled run: the heaviest statements recorded under kind 'stmt'
const D1_USAGE_STMT_MIN_ROWS = 500;    // ... and only those that read at least this many rows in the run
const D1_USAGE_TABLE_RETRY_MS = 10 * 60 * 1000;
let d1UsageTableUnavailableUntil = 0;

// Automatic stop for the evidence collector: before a collection run, one bounded read of today's recorded D1 usage
// (d1_usage_daily) plus this invocation's own live counters (not yet recorded). At or above the stop thresholds the
// collector does not run; V1, predictions, event detection and V2 scoring are never affected. The recorded total is
// a LOWER bound of the account's real usage: .first() reads record no rows, and other Workers on the account (V1's
// sentiment-ff75) do not record here. The default stop is therefore conservative, 50% of the Workers Free daily
// allowance (5,000,000 rows read, 100,000 rows written), leaving half for what is not counted. Thresholds can be
// lowered (never raised past the allowance) with SV2_COLLECTOR_D1_READ_STOP / SV2_COLLECTOR_D1_WRITE_STOP. If usage
// cannot be read, the collector does not run.
const SV2_D1_DAILY_READS = 5000000;
const SV2_D1_DAILY_WRITES = 100000;
const SV2_D1_USAGE_MAX_AGE_MS = 2 * 3600000;   // hourly invocations each record; older than this means recording stopped
function sv2CollectorD1Stops(env) {
  const lim = (v, def, cap) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.min(n, cap) : def; };
  return { reads: lim(env.SV2_COLLECTOR_D1_READ_STOP, 0.5 * SV2_D1_DAILY_READS, SV2_D1_DAILY_READS),
    writes: lim(env.SV2_COLLECTOR_D1_WRITE_STOP, 0.5 * SV2_D1_DAILY_WRITES, SV2_D1_DAILY_WRITES) };
}
async function sv2CollectGuarded(env, nowTs, budgetFn, { requireFresh = true } = {}) {
  if (String(env.SV2_COLLECTOR_ENABLED || '0') !== '1') return sv2CollectEvidence(env, { nowTs, queryBudget: budgetFn() });
  if (budgetFn() < 1 + 2 + 3) return { ok: true, skipped: true, reason: 'D1 query headroom too small for the usage guard and one feed' };
  const stops = sv2CollectorD1Stops(env);
  // The guard is only as good as the recorded usage: with recording switched off it would read a stale, low total.
  if (env.D1_USAGE_TABLE === '0') return { ok: false, skipped: true, auto_stop: 'usage_recording_off', reason: 'collector stopped: D1 usage recording is disabled (D1_USAGE_TABLE=0)' };
  let used;
  try {
    // Today's totals, and the newest record of today or yesterday (every hourly invocation writes one), so a table that
    // has stopped being updated is detected instead of trusted.
    const today = new Date(nowTs).toISOString().slice(0, 10), yesterday = new Date(nowTs - 86400000).toISOString().slice(0, 10);
    used = await env.DB.prepare('SELECT COALESCE(SUM(CASE WHEN day = ? THEN rows_read END), 0) AS r, COALESCE(SUM(CASE WHEN day = ? THEN rows_written END), 0) AS w, MAX(last_ts) AS t FROM d1_usage_daily WHERE day >= ? AND kind <> ? LIMIT 1')
      .bind(today, today, yesterday, 'stmt').first();     // per-statement rows (kind 'stmt') are already inside their run's total
  } catch (err) {
    console.error('sv2 collector usage guard: read failed:', String((err && err.message) || err));
    return { ok: false, skipped: true, auto_stop: 'usage_unreadable', reason: 'collector stopped: daily D1 usage could not be read' };
  }
  const newest = used && used.t !== null && used.t !== undefined ? Number(used.t) : null;
  // The hourly cron records every invocation, so a missing or old record means recording has stopped. Required on every
  // path by default, including the owner run route on production. Only a Worker configured with
  // SV2_USAGE_GUARD_REQUIRE_FRESH = "0" (the staging config: no Cron Trigger, so few records) skips this age check;
  // the thresholds and the recording-off check always apply.
  if (requireFresh && (newest === null || nowTs - newest > SV2_D1_USAGE_MAX_AGE_MS)) {
    return { ok: false, skipped: true, auto_stop: 'usage_stale', reason: `collector stopped: newest D1 usage record is ${newest === null ? 'missing' : Math.round((nowTs - newest) / 60000) + ' min old'}` };
  }
  const live = env.__d1Usage || {};
  const r = (Number(used && used.r) || 0) + (Number(live.rows_read) || 0), w = (Number(used && used.w) || 0) + (Number(live.rows_written) || 0);
  if (r >= stops.reads || w >= stops.writes) {
    const reason = `collector stopped: daily D1 usage ${r} rows read / ${w} written reached the stop (${stops.reads} / ${stops.writes})`;
    console.warn('sv2 collector usage guard:', reason);
    return { ok: true, skipped: true, auto_stop: 'd1_daily_budget', reason, d1_today: { rows_read: r, rows_written: w }, stops };
  }
  return sv2CollectEvidence(env, { nowTs, queryBudget: budgetFn() });
}

async function recordD1UsageDaily(env, usage, kind, key, now = Date.now()) {
  try {
    if (!env || !env.DB || env.D1_USAGE_TABLE === '0' || now < d1UsageTableUnavailableUntil) return false;
    if (!usage.statements) return false;
    if (kind !== 'scheduled' && usage.rows_read < D1_USAGE_RECORD_MIN_ROWS) return false;
    const day = new Date(now).toISOString().slice(0, 10);
    await env.DB.prepare(
      `INSERT INTO d1_usage_daily (day, kind, key, invocations, statements, rows_read, rows_written, max_rows_read, last_ts)
       VALUES (?,?,?,1,?,?,?,?,?)
       ON CONFLICT(day, kind, key) DO UPDATE SET invocations = invocations + 1, statements = statements + excluded.statements,
         rows_read = rows_read + excluded.rows_read, rows_written = rows_written + excluded.rows_written,
         max_rows_read = MAX(max_rows_read, excluded.max_rows_read), last_ts = excluded.last_ts`
    ).bind(day, kind, String(key || 'unknown').slice(0, 120), usage.statements, usage.rows_read, usage.rows_written, usage.rows_read, now).run();
    // Scheduled runs also record their heaviest statements (kind 'stmt', key '<cron>|<SQL signature>'), so the cost of a
    // tick can be attributed per query. These rows are excluded from every total (the /d1-usage day totals and the
    // collector's daily stop), so nothing is counted twice. At most D1_USAGE_STMT_TOP rows, one batch.
    if (kind === 'scheduled' && usage.bySig && usage.bySig.size) {
      const top = [...usage.bySig].filter(([, e]) => e.rows_read >= D1_USAGE_STMT_MIN_ROWS)
        .sort((a, b) => b[1].rows_read - a[1].rows_read).slice(0, D1_USAGE_STMT_TOP);
      if (top.length) {
        await env.DB.batch(top.map(([sig, e]) => env.DB.prepare(
          `INSERT INTO d1_usage_daily (day, kind, key, invocations, statements, rows_read, rows_written, max_rows_read, last_ts)
           VALUES (?,'stmt',?,1,?,?,?,?,?)
           ON CONFLICT(day, kind, key) DO UPDATE SET invocations = invocations + 1, statements = statements + excluded.statements,
             rows_read = rows_read + excluded.rows_read, rows_written = rows_written + excluded.rows_written,
             max_rows_read = MAX(max_rows_read, excluded.max_rows_read), last_ts = excluded.last_ts`
        ).bind(day, `${String(key || 'unknown')}|${sig}`.slice(0, 120), e.calls, e.rows_read, e.rows_written, e.rows_read, now)));
      }
    }
    return true;
  } catch (err) {
    if (/no such table/i.test(String(err && err.message || err))) d1UsageTableUnavailableUntil = Date.now() + D1_USAGE_TABLE_RETRY_MS;
    return false;
  }
}

// Read side of d1_usage_daily for GET /d1-usage: per-day totals and the per-route / per-cron rows behind them.
// The totals are a lower bound on billed rows read: requests under D1_USAGE_RECORD_MIN_ROWS rows are not
// recorded, and the upserts into this table are not counted. Read-only; at most `days` days of a small table.
const D1_USAGE_DAILY_READ_LIMIT = 5000000; // D1 free plan: rows read per day (UTC)

async function getD1UsageSummary(env, days = 7, now = Date.now()) {
  const n = Math.max(1, Math.min(31, Number.isFinite(days) ? Math.floor(days) : 7));
  const since = new Date(now - (n - 1) * 86400000).toISOString().slice(0, 10);
  let results;
  try {
    ({ results } = await env.DB.prepare(
      `SELECT day, kind, key, invocations, statements, rows_read, rows_written, max_rows_read, last_ts
       FROM d1_usage_daily WHERE day >= ? ORDER BY day DESC, rows_read DESC LIMIT 4000`
    ).bind(since).all());
  } catch (err) {
    if (/no such table/i.test(String(err && err.message || err))) return { ok: true, recording: false, days: [] };
    throw err;
  }
  const byDay = new Map();
  for (const r of results || []) {
    if (!byDay.has(r.day)) byDay.set(r.day, { day: r.day, rows_read: 0, rows_written: 0, invocations: 0, pct_of_daily_read_limit: 0, entries: [], statements_top: [] });
    const d = byDay.get(r.day);
    // Per-statement rows already count inside their run's totals: listed separately, never added again.
    if (r.kind === 'stmt') {
      const cut = String(r.key).indexOf('|');
      d.statements_top.push({ run: cut >= 0 ? r.key.slice(0, cut) : '', sql: cut >= 0 ? r.key.slice(cut + 1) : r.key, runs: r.invocations,
        calls: r.statements, rows_read: r.rows_read, rows_written: r.rows_written, max_rows_read_per_run: r.max_rows_read, last_ts: r.last_ts });
      continue;
    }
    d.rows_read += r.rows_read; d.rows_written += r.rows_written; d.invocations += r.invocations;
    d.entries.push({ kind: r.kind, key: r.key, invocations: r.invocations, statements: r.statements, rows_read: r.rows_read,
      rows_written: r.rows_written, max_rows_read: r.max_rows_read, last_ts: r.last_ts });
  }
  const out = [...byDay.values()];
  for (const d of out) d.pct_of_daily_read_limit = Math.round((d.rows_read / D1_USAGE_DAILY_READ_LIMIT) * 1000) / 10;
  return {
    ok: true, recording: true, today: new Date(now).toISOString().slice(0, 10), daily_read_limit: D1_USAGE_DAILY_READ_LIMIT,
    note: `Lower bound: requests reading fewer than ${D1_USAGE_RECORD_MIN_ROWS} rows are not recorded.`,
    days: out,
  };
}

// =====================================================================
// ---- Read-route cache (2026-11) ----
//
// The dashboard polls a set of read-only routes that each scan whole
// tables (chart data, calibration, selection history, ...). Their data
// changes only when something writes: the scheduled tick, the stalled-
// cron refresh, the daily job or an operator route. Responses are kept in
// this isolate's memory, keyed by the full request URL and a data epoch.
//
// Epoch = newest prediction_snapshots.computed_ts (written by every tick;
// one read of at most 6 rows) plus the current hour. A tick therefore
// invalidates every entry at once, and anything written outside a tick
// (daily calibration refresh, operator routes) is visible within the hour.
// Any invocation in this isolate that writes to D1 clears the cache.
//
// Only routes verified write-free and repeatable are listed. Responses are
// stored byte-for-byte with their headers; the only addition is the
// X-Route-Cache header. ROUTE_CACHE = "0" disables it.
// =====================================================================
const ROUTE_CACHE_PATHS = new Set([
  '/chart-data', '/eth-chart-data', '/link-chart-data',
  '/calibration', '/eth-calibration', '/link-calibration',
  '/calibration-history', '/eth-calibration-history', '/link-calibration-history',
  '/challenger-calibration', '/challenger-calibration-history', '/variant-calibration',
  '/selection-history', '/select-variant', '/challenger-recent',
  '/backtest-history', '/backtest-regime-split-history', '/calibration-curve',
]);
const ROUTE_CACHE_MAX_ENTRIES = 64;
const ROUTE_CACHE_MAX_BYTES = 1024 * 1024;
const ROUTE_CACHE_EPOCH_BUCKET_MS = 60 * 60 * 1000;
const routeCache = new Map(); // key -> { status, headers, body }

function routeCacheKey(url, epoch) {
  const params = [...url.searchParams.entries()].sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : (a[0] < b[0] ? -1 : 1)));
  return `${url.pathname}?${new URLSearchParams(params).toString()}#${epoch}`;
}

async function routeCacheEpoch(env) {
  let snapshotEpoch = 'none';
  if (predictionSnapshotsEnabled(env)) {
    try {
      const row = await env.DB.prepare('SELECT MAX(computed_ts) AS e FROM prediction_snapshots').first();
      if (row && row.e != null) snapshotEpoch = String(row.e);
    } catch (err) {
      notePredictionSnapshotError(err, 'route_cache_epoch');
    }
  }
  return `${snapshotEpoch}:${Math.floor(Date.now() / ROUTE_CACHE_EPOCH_BUCKET_MS)}`;
}

function routeCacheGet(key) {
  const hit = routeCache.get(key);
  if (!hit) return null;
  routeCache.delete(key); routeCache.set(key, hit); // most recently used last
  return hit;
}

function routeCachePut(key, entry) {
  if (entry.body.length > ROUTE_CACHE_MAX_BYTES) return;
  routeCache.set(key, entry);
  while (routeCache.size > ROUTE_CACHE_MAX_ENTRIES) routeCache.delete(routeCache.keys().next().value);
}

function routeCacheClear() { routeCache.clear(); }

async function serveWithRouteCache(request, env, ctx, handle) {
  let url;
  try { url = new URL(request.url); } catch { return handle(); }
  if (request.method !== 'GET' || !ROUTE_CACHE_PATHS.has(url.pathname) || (env && env.ROUTE_CACHE === '0')) return handle();
  const key = routeCacheKey(url, await routeCacheEpoch(env));
  const hit = routeCacheGet(key);
  if (hit) {
    const headers = new Headers(hit.headers);
    headers.set('X-Route-Cache', 'hit');
    return new Response(hit.body, { status: hit.status, headers });
  }
  // Second layer (2026-11-22, D1 free-tier alert): the Cache API, shared by every isolate in a location. An isolate
  // cache alone missed on most requests because requests land on many isolates. Same key (URL + epoch), so a tick
  // still invalidates everything and other writes are visible within the hour, as documented above.
  const edge = env && env.ROUTE_EDGE_CACHE === '0' ? null : routeEdgeCache();
  const edgeKey = edge ? routeEdgeKey(url, key) : null;
  if (edge) {
    try {
      const e = await edge.match(edgeKey);
      if (e) {
        const body = await e.text();
        const headers = [...e.headers.entries()].filter(([k]) => k.toLowerCase() !== 'cache-control');
        routeCachePut(key, { status: 200, headers, body });
        const out = new Headers(headers);
        out.set('X-Route-Cache', 'edge');
        return new Response(body, { status: 200, headers: out });
      }
    } catch (err) { console.error('route edge cache read failed:', String(err)); }
  }
  const response = await handle();
  if (!response || response.status !== 200) return response;
  const body = await response.text();
  const headers = [...response.headers.entries()];
  routeCachePut(key, { status: response.status, headers, body });
  if (edge) {
    const stored = new Headers(headers);
    stored.set('Cache-Control', `public, max-age=${ROUTE_EDGE_TTL_S}`);
    const put = edge.put(edgeKey, new Response(body, { status: 200, headers: stored })).catch((err) => console.error('route edge cache write failed:', String(err)));
    if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(put); else await put;
  }
  const out = new Headers(headers);
  out.set('X-Route-Cache', 'miss');
  return new Response(body, { status: response.status, headers: out });
}

// The epoch already changes every hour, so an entry is never served past its hour; the TTL only bounds storage.
const ROUTE_EDGE_TTL_S = 3600;
function routeEdgeCache() { return typeof caches !== 'undefined' && caches && caches.default ? caches.default : null; }
function routeEdgeKey(url, key) {
  return new Request(`${url.origin}/__route-cache${url.pathname}?k=${encodeURIComponent(key)}`, { method: 'GET' });
}

// =====================================================================
// ---- Read-once per scheduled run (2026-11) ----
//
// One 3-hourly tick runs predictions, backfills, challengers and
// selection for 3 coins x 2 horizons, and several of those re-read the
// same full price series. Measured in the local replay: 122 SELECTs, of
// which 78 repeat an earlier statement.
//
// Within one scheduled invocation, a SELECT whose exact SQL and bound
// values were already read returns the earlier result. It is invalidated
// by any write to a table it reads; a write whose target table cannot be
// determined clears everything. A result is stored only if no write to
// its tables happened while it was in flight, so overlapping chains see
// what they would have seen without it. Results are stored as JSON and
// re-parsed on every hit, so callers that mutate a result (e.g. reverse())
// cannot affect another caller. TICK_READ_MEMO = "0" disables it.
// =====================================================================
const SQL_TABLE_RE = /\b(?:FROM|JOIN)\s+([A-Za-z_][A-Za-z0-9_]*)/gi;
const SQL_WRITE_TARGET_RE = /^\s*(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|REPLACE\s+INTO|UPDATE(?:\s+OR\s+\w+)?|DELETE\s+FROM)\s+([A-Za-z_][A-Za-z0-9_]*)/i;

function sqlReadTables(sql) {
  const out = new Set();
  for (const m of String(sql).matchAll(SQL_TABLE_RE)) out.add(m[1].toLowerCase());
  return out;
}

function isReadOnlySql(sql) {
  return /^\s*(SELECT|WITH)\b/i.test(String(sql)) && !/\b(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(String(sql));
}

function makeTickReadMemo(db) {
  const entries = new Map();      // key -> { tables: Set, json, kind }
  const generation = new Map();   // table -> write counter
  let globalGen = 0;
  const stats = { hits: 0, misses: 0, invalidations: 0 };
  const genOf = (tables) => [...tables].map((t) => `${t}:${generation.get(t) || 0}`).join(',') + `|${globalGen}`;

  function noteWrite(sql) {
    const m = String(sql).match(SQL_WRITE_TARGET_RE);
    if (!m) { globalGen++; entries.clear(); stats.invalidations++; return; }
    const table = m[1].toLowerCase();
    generation.set(table, (generation.get(table) || 0) + 1);
    for (const [k, e] of entries) if (e.tables.has(table)) { entries.delete(k); stats.invalidations++; }
  }

  async function memoRead(sql, args, kind, exec) {
    const tables = sqlReadTables(sql);
    const key = `${kind}\u0000${sql}\u0000${JSON.stringify(args)}`;
    const hit = entries.get(key);
    if (hit) { stats.hits++; return JSON.parse(hit.json); }
    stats.misses++;
    const before = genOf(tables);
    const result = await exec();
    if (genOf(tables) === before) {
      try { entries.set(key, { tables, json: JSON.stringify(result === undefined ? null : result) }); } catch { /* unserialisable: not stored */ }
    }
    return result;
  }

  function wrap(stmt, sql, args) {
    return {
      __d1Statement: stmt && stmt.__d1Statement ? stmt.__d1Statement : stmt,
      __memoSql: sql,
      bind: (...a) => wrap(stmt.bind(...a), sql, a),
      all: (...a) => (isReadOnlySql(sql) && !a.length ? memoRead(sql, args, 'all', () => stmt.all()) : stmt.all(...a)),
      first: (...a) => (isReadOnlySql(sql) ? memoRead(sql, args, `first:${a.length ? a[0] : ''}`, () => stmt.first(...a)) : stmt.first(...a)),
      raw: (...a) => stmt.raw(...a),
      run: async (...a) => { noteWrite(sql); try { return await stmt.run(...a); } finally { noteWrite(sql); } },
    };
  }

  const memoDb = new Proxy(db, {
    get(target, prop) {
      if (prop === 'prepare') return (sql) => wrap(target.prepare(sql), sql, []);
      if (prop === 'batch') {
        return async (statements) => {
          const sqls = statements.map((st) => (st && st.__memoSql) || null);
          const inner = statements.map((st) => (st && st.__memoSql ? st.__d1Statement : st));
          for (const q of sqls) if (q == null || !isReadOnlySql(q)) noteWrite(q || '');
          try { return await target.batch(inner); } finally { for (const q of sqls) if (q == null || !isReadOnlySql(q)) noteWrite(q || ''); }
        };
      }
      if (prop === 'exec') return async (...a) => { noteWrite(''); try { return await target.exec(...a); } finally { noteWrite(''); } };
      const value = target[prop];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { db: memoDb, stats };
}

// =====================================================================
// ---- Reliable trigger for the hourly research funding collector (2026-11) ----
//
// research-funding-intraday-schedule.yml (EXP-23 v0.5.0 source variants)
// is scheduled hourly on GitHub Actions, but GitHub fired it 118 times in
// 624 hours (19%; median gap 5.2 h, measured 2026-11-12 from the run
// history). EXP-23's 2026-11-11 run reports the Hyperliquid variant not
// evaluable at 738 of 771 eligible hours (median first-observation lag
// 4.1 h). Cloudflare crons fire on time, so the hourly Worker cron asks
// GitHub to start that workflow. The collector, its pinned code and its
// data rules are unchanged; GitHub's own schedule stays as a fallback and
// the collector is idempotent. Runs only when RESEARCH_DISPATCH_TOKEN is
// set (fine-grained token: this repository, Actions: write). Never throws.
//
// The same token also starts prediction-staleness-alert.yml one hour after
// each production tick (hours 1, 4, 7, ... UTC): GitHub did not fire that
// workflow's own 3-hourly schedule once in its first 8 hours. The alert
// only reads public data. Its GitHub schedule stays, and remains the only
// check that still runs if this Worker's cron itself stops.
// =====================================================================
const RESEARCH_DISPATCH = {
  url: 'https://api.github.com/repos/quiquandon-oss/PulseWorkerV2/actions/workflows/research-funding-intraday-schedule.yml/dispatches',
  alertUrl: 'https://api.github.com/repos/quiquandon-oss/PulseWorkerV2/actions/workflows/prediction-staleness-alert.yml/dispatches',
  ref: 'main',
  timeoutMs: 10000,
};

// Switch for a scheduled research job: enabled unless the variable is exactly "0" (unset keeps prior behaviour).
function scheduledResearchEnabled(env, name) { return String((env && env[name]) ?? '1') !== '0'; }

function stalenessAlertDue(scheduledTime) {
  return Number.isFinite(scheduledTime) && new Date(scheduledTime).getUTCHours() % 3 === 1;
}

async function dispatchStalenessAlert(env, fetchImpl = fetch) {
  return dispatchResearchCollection(env, fetchImpl, RESEARCH_DISPATCH.alertUrl);
}

// EXP-023 pause (owner decision 2026-11-17): the hourly dispatch of research-funding-intraday-schedule.yml (EXP-023
// v0.5.0 funding variants) is off when RESEARCH_FUNDING_DISPATCH_ENABLED = "0". The staleness-alert dispatch is
// unaffected. Unset = enabled (unchanged behaviour).
function researchFundingDispatchEnabled(env) { return String((env && env.RESEARCH_FUNDING_DISPATCH_ENABLED) ?? '1') !== '0'; }

// QUI-16 option (b) (owner decision 2026-12-04): the hourly Worker cron starts exp004-timesfm.yml at 03:00, 04:00, 05:00
// and 06:00 UTC until today's BTC 24 h TimesFM forecast exists, so the 07:00 GLM decision run has a live forecast.
// GitHub's own schedule (best-effort) stays as a fallback. Chronos-2 follows through its workflow_run trigger.
// Same token as above (RESEARCH_DISPATCH_TOKEN). One bounded D1 read (indexed, LIMIT 1) per due hour. If that read
// fails, the Worker dispatches anyway: an extra research forecast is harmless, a missing one is the failure we fix.
// Switch: TIMESFM_DISPATCH_ENABLED = "0" turns it off. Never throws.
const TIMESFM_DISPATCH_URL = 'https://api.github.com/repos/quiquandon-oss/PulseWorkerV2/actions/workflows/exp004-timesfm.yml/dispatches';
const TIMESFM_DISPATCH_HOURS = [3, 4, 5, 6];

function timesfmDispatchDue(scheduledTime) {
  return Number.isFinite(scheduledTime) && TIMESFM_DISPATCH_HOURS.includes(new Date(scheduledTime).getUTCHours());
}

async function dispatchTimesfmIfMissing(env, scheduledTime, fetchImpl = fetch) {
  if (!scheduledResearchEnabled(env, 'TIMESFM_DISPATCH_ENABLED')) return { dispatched: false, reason: 'disabled' };
  if (!env || !env.RESEARCH_DISPATCH_TOKEN) return { dispatched: false, reason: 'no_token' };
  const dayStart = Math.floor(scheduledTime / 86400000) * 86400000;
  let exists = null;
  try {
    const r = await env.DB.prepare('SELECT 1 AS x FROM experiment_4_timesfm WHERE coin = ? AND horizon_hours = ? AND ts >= ? LIMIT 1')
      .bind('BTC', 24, dayStart).all();   // all(), not first(): D1 usage accounting records rows_read from its meta
    exists = !!(r && r.results && r.results.length);
  } catch (err) {
    logBounded('error', '', ({ evt: 'timesfm_dispatch_check', ok: false, error_message: String(err && err.message || err) }));
  }
  if (exists) return { dispatched: false, reason: 'forecast_exists' };
  // only_if_missing (PR #240 workflow input): the run re-checks after the workflow's concurrency queue, so a scheduled
  // run that wrote first makes this one skip (review 59fdc24a). Needs PR #240's workflow on main first.
  const r = await dispatchResearchCollection(env, fetchImpl, TIMESFM_DISPATCH_URL, { only_if_missing: true });
  return { ...r, check: exists === null ? 'check_failed' : 'missing' };
}

async function dispatchResearchCollection(env, fetchImpl = fetch, url = RESEARCH_DISPATCH.url, inputs = null) {
  if (!env || !env.RESEARCH_DISPATCH_TOKEN) return { dispatched: false, reason: 'no_token' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), RESEARCH_DISPATCH.timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.RESEARCH_DISPATCH_TOKEN}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'pulseworker-v2-research-dispatch',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(inputs ? { ref: RESEARCH_DISPATCH.ref, inputs } : { ref: RESEARCH_DISPATCH.ref }),
      signal: controller.signal,
    });
    const ok = res.status === 204;
    logBounded('log', '', ({ evt: 'research_dispatch', workflow: url.split('/').slice(-2)[0], status: res.status, ok }));
    return { dispatched: ok, status: res.status };
  } catch (err) {
    logBounded('error', '', ({ evt: 'research_dispatch', ok: false, error_message: String(err && err.message || err) }));
    return { dispatched: false, reason: 'error' };
  } finally {
    clearTimeout(timer);
  }
}

// ============================================================================================================
// Sentiment V2 (docs/SENTIMENT_V2_BUILD_SPEC.md; design and hypotheses: docs/SENTIMENT_V2_IMPLEMENTATION.md)
//
// Runs in parallel with V1 and never writes, rewrites or re-weights anything V1 owns. Inputs, read only:
// research_sentiment_archive (V1's archived observations: V1 score, BTC price, the 21 V1 source readings) and
// event_ledger (Event Detection). Output: sentiment_v2_results only. Each V2 decision is a V1 observation_ts, so
// V1, V2 and BTC share exact timestamps. Point-in-time: a decision at t uses only archive rows with
// observation_ts <= t and events with detected_ts <= t. No historical V2 is fabricated: the first cycle evaluates
// only the newest V1 observation, later cycles catch up on observations newer than the last V2 result.
// Deterministic core; AI is an optional, schema-validated annotation that never sets a number, and it is disabled
// unless a verified-free Workers AI model and a daily ceiling are configured. There is no other AI provider and no
// paid fallback.
// ============================================================================================================
// sv2-1.1.0 (2026-11-14, owner decision): adds independently collected evidence (sentiment-v2/collector.js) as extra
// sources in the existing families. sv2-1.0.0 results stay stored and visible; they are no longer computed.
const SENTIMENT_V2_VERSION = 'sv2-1.1.0';
const SV2_VERSIONS_SHOWN = ['sv2-1.0.0', 'sv2-1.1.0'];

function sv2Config() {
  return {
    version: SENTIMENT_V2_VERSION,
    // Spec §4.2 information families, filled only with sources V1 actually archives. `global` appears in V1's list of
    // known sources but not in current observations; a family with no observed source is reported, never imputed.
    families: {
      market_sentiment_news: ['fng', 'cryptonews', 'foufi'],
      derivatives_positioning: ['funding', 'longshort', 'hypefunding', 'hloi'],
      institutional_flows_etf: ['etfflows', 'sosovalue'],
      onchain_activity: ['onchain'],
      macroeconomic: ['macrogeo', 'yield10y', 'usd', 'oil', 'gold'],
      cross_asset_equities: ['nasdaq', 'sp500', 'ninemag'],
      market_structure_breadth: ['global'],
      regulation_geopolitics: ['regulatory', 'geopolitics'],
      corporate_treasury_catalysts: ['strc'],
    },
    staleAfterUnchanged: 10,                 // EXP-005 research/source_intelligence.py STALE_AFTER_N_OBSERVATIONS
    redundancyR: 0.9, redundancyMinN: 30, redundancyWindow: 120,
    eventLookbackMs: 72 * 3600000, eventHalfLifeMs: 24 * 3600000, eventMaxAdjust: 10, overlapFactor: 0.5,
    severityWeight: { LOW: 0.25, MEDIUM: 0.5, HIGH: 0.75, CRITICAL: 1 },
    roleWindowMs: 6 * 3600000, consequenceMove: 0.02, coincidentMove: 0.01,
    reactionLookbackMs: 30 * 86400000, horizonMs: 24 * 3600000,
    analogueK: 20, analogueMinN: 10, analogueMinFamilies: 5,
    historyMs: 31 * 86400000, maxCatchUp: 3, minCoverageOk: 0.5, priceToleranceMs: 3 * 3600000,
    maxIds: 20,
  };
}

function sv2Finite(x) {
  const n = typeof x === 'number' ? x : (x === null || x === undefined || x === '' ? NaN : Number(x));
  return Number.isFinite(n) ? n : null;
}

function sv2ParseSources(json) {
  let obj = json;
  if (typeof json === 'string') { try { obj = JSON.parse(json); } catch (e) { return {}; } }
  const out = {};
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return out;
  for (const [k, v] of Object.entries(obj)) {
    const n = sv2Finite(v);
    if (n !== null && n >= 0 && n <= 100) out[k] = n;     // V1 readings are 0-100; anything else is not a reading
  }
  return out;
}

function sv2History(rows) {
  // A price stored on the archive row belongs to that observation, so its timestamp is the row's own.
  return (rows || []).map(r => {
    const ts = Number(r.observation_ts), btc = sv2Finite(r.btc_price);
    const h = { ts, v1: sv2Finite(r.score), btc: btc !== null && btc > 0 ? btc : null, btc_ts: btc !== null && btc > 0 ? ts : null,
      src: sv2ParseSources(r.sources_json) };
    if (r.v1_origin) h.origin = r.v1_origin;
    return h;
  }).filter(r => Number.isFinite(r.ts)).sort((a, b) => a.ts - b.ts);
}

function sv2AttachPrices(hist, prices, toleranceMs) {
  // V1's archive rows carry no BTC price, so each observation gets the last btc_data price at or before its own
  // timestamp (never a later one), within the tolerance; otherwise none. Returns how many observations got a price.
  const ps = (prices || []).map(r => ({ ts: Number(r.ts), price: sv2Finite(r.btc_price) }))
    .filter(r => Number.isFinite(r.ts) && r.price !== null && r.price > 0).sort((a, b) => a.ts - b.ts);
  // Keep the dense price series (plus any archive-row prices) for point-in-time lookups at arbitrary times.
  const merged = ps.concat(hist.filter(h => h.btc !== null && h.btc_ts !== null && h.btc_ts !== undefined).map(h => ({ ts: h.btc_ts, price: h.btc })))
    .sort((a, b) => a.ts - b.ts);
  Object.defineProperty(hist, 'prices', { value: merged, enumerable: false, configurable: true, writable: true });
  let j = -1, n = 0;
  for (const h of hist) {
    while (j + 1 < ps.length && ps[j + 1].ts <= h.ts) j++;
    if (h.btc === null && j >= 0 && h.ts - ps[j].ts <= toleranceMs) { h.btc = ps[j].price; h.btc_ts = ps[j].ts; }
    if (h.btc !== null) n++;
  }
  return n;
}

function sv2IndexAtOrBefore(hist, ts) {
  let lo = 0, hi = hist.length - 1, ans = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (hist[mid].ts <= ts) { ans = mid; lo = mid + 1; } else hi = mid - 1; }
  return ans;
}

function sv2PriceAt(hist, ts, toleranceMs = 3 * 3600000) {
  // The last price observed at or before ts, and no older than the tolerance; otherwise none (never a stale price).
  if (hist.prices && hist.prices.length) {
    const ps = hist.prices;
    let lo = 0, hi = ps.length - 1, k = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (ps[mid].ts <= ts) { k = mid; lo = mid + 1; } else hi = mid - 1; }
    return k >= 0 && ts - ps[k].ts <= toleranceMs ? { ts: ps[k].ts, price: ps[k].price } : null;
  }
  for (let j = sv2IndexAtOrBefore(hist, ts); j >= 0 && hist[j].ts >= ts - toleranceMs; j--) {
    const h = hist[j];
    const pts = h.btc_ts !== undefined && h.btc_ts !== null ? h.btc_ts : h.ts;
    if (h.btc !== null && pts <= ts && ts - pts <= toleranceMs) return { ts: pts, price: h.btc };
  }
  return null;
}

function sv2SourceStatus(hist, i, cfg) {
  const known = new Set();
  for (let j = 0; j <= i; j++) for (const k of Object.keys(hist[j].src)) known.add(k);
  const cur = hist[i].src, out = {};
  for (const k of [...known].sort()) {
    if (!(k in cur)) { out[k] = { state: 'missing' }; continue; }
    let same = 1;
    for (let j = i - 1; j >= 0 && same < cfg.staleAfterUnchanged; j--) {
      if (!(k in hist[j].src)) continue;
      if (hist[j].src[k] === cur[k]) same++; else break;
    }
    out[k] = { state: same >= cfg.staleAfterUnchanged ? 'stale' : 'fresh', value: cur[k], unchanged_obs: same };
  }
  return out;
}

function sv2Pearson(xs, ys) {
  const n = xs.length;
  if (n < 2) return null;
  let mx = 0, my = 0;
  for (let i = 0; i < n; i++) { mx += xs[i]; my += ys[i]; }
  mx /= n; my /= n;
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i++) { const a = xs[i] - mx, b = ys[i] - my; sxy += a * b; sxx += a * a; syy += b * b; }
  if (sxx === 0 || syy === 0) return null;
  return sxy / Math.sqrt(sxx * syy);
}

function sv2FamilyOf(key, cfg) {
  for (const [fam, keys] of Object.entries(cfg.families)) if (keys.includes(key)) return fam;
  return null;
}

function sv2Redundancy(hist, i, keys, cfg) {
  // Highly correlated sources over the recent window (point-in-time: rows <= i). Within one family they are merged
  // into one group so the family is not counted twice; across families they are reported as overlap only.
  const lo = Math.max(0, i - cfg.redundancyWindow + 1);
  const pairs = [];
  const parent = {};
  const find = k => (parent[k] === k ? k : (parent[k] = find(parent[k])));
  for (const k of keys) parent[k] = k;
  for (let a = 0; a < keys.length; a++) {
    for (let b = a + 1; b < keys.length; b++) {
      const xs = [], ys = [];
      for (let j = lo; j <= i; j++) {
        const s = hist[j].src;
        if (keys[a] in s && keys[b] in s) { xs.push(s[keys[a]]); ys.push(s[keys[b]]); }
      }
      if (xs.length < cfg.redundancyMinN) continue;
      const r = sv2Pearson(xs, ys);
      if (r === null || r < cfg.redundancyR) continue;
      const fa = sv2FamilyOf(keys[a], cfg), fb = sv2FamilyOf(keys[b], cfg);
      pairs.push({ a: keys[a], b: keys[b], r: Math.round(r * 1000) / 1000, n: xs.length, same_family: fa !== null && fa === fb });
      if (fa !== null && fa === fb) parent[find(keys[a])] = find(keys[b]);
    }
  }
  const group = {};
  for (const k of keys) group[k] = find(k);
  return { pairs, group };
}

function sv2Families(status, redundancy, cfg) {
  const out = {};
  for (const [fam, keys] of Object.entries(cfg.families)) {
    const observed = keys.filter(k => k in status);
    const fresh = observed.filter(k => status[k].state === 'fresh');
    const groups = {};
    for (const k of fresh) (groups[redundancy.group[k] || k] = groups[redundancy.group[k] || k] || []).push(status[k].value);
    const groupMeans = Object.values(groups).map(v => v.reduce((s, x) => s + x, 0) / v.length);
    out[fam] = {
      score: groupMeans.length ? groupMeans.reduce((s, x) => s + x, 0) / groupMeans.length : null,
      sources_fresh: fresh, sources_stale: observed.filter(k => status[k].state === 'stale'),
      sources_missing: observed.filter(k => status[k].state === 'missing'),
      sources_insufficient: observed.filter(k => status[k].state === 'insufficient'),
      sources_never_observed: keys.filter(k => !(k in status)),
      independent_groups: groupMeans.length,
    };
  }
  return out;
}

function sv2EventFamily(type, rule) {
  const s = `${type || ''} ${rule || ''}`.toLowerCase();
  if (/(price|move|volatil|drawdown|breakout|candle|return)/.test(s)) return 'market_structure_breadth';
  if (/(fund|open.?interest|\boi\b|liquidat|longshort|long.?short|basis|perp)/.test(s)) return 'derivatives_positioning';
  if (/(etf|flow|institution)/.test(s)) return 'institutional_flows_etf';
  if (/(onchain|on-chain|whale|exchange.?(in|out)flow|hack|exploit|stablecoin)/.test(s)) return 'onchain_activity';
  if (/(regulat|\bsec\b|law|legal|ban|geopolit|war|sanction|tariff)/.test(s)) return 'regulation_geopolitics';
  if (/(macro|cpi|fomc|fed|rate|yield|usd|dollar|oil|gold|inflation|jobs)/.test(s)) return 'macroeconomic';
  if (/(equit|nasdaq|s&p|sp500|stock|mag)/.test(s)) return 'cross_asset_equities';
  if (/(treasury|strategy|mstr|corporate|strc)/.test(s)) return 'corporate_treasury_catalysts';
  if (/(news|sentiment|fear|greed)/.test(s)) return 'market_sentiment_news';
  return 'unclassified';
}

function sv2EventReactions(events, hist, decisionTs, cfg) {
  // Event reaction / priced-in prior: realised BTC return over the horizon after earlier detections whose outcome was
  // already observable at decisionTs. Informational (a candidate input), never part of the sentiment score.
  const by = {};
  for (const e of events) {
    const d = Number(e.detected_ts);
    if (!(d >= decisionTs - cfg.reactionLookbackMs && d + cfg.horizonMs <= decisionTs)) continue;
    const p0 = sv2PriceAt(hist, d);
    let p1 = null;
    for (let j = Math.max(0, sv2IndexAtOrBefore(hist, d + cfg.horizonMs)); j < hist.length && hist[j].ts <= decisionTs; j++) {
      if (hist[j].ts >= d + cfg.horizonMs && hist[j].btc !== null) { p1 = hist[j].btc; break; }
    }
    if (!p0 || p1 === null) continue;
    const t = e.event_type || 'unknown';
    const r = p1 / p0.price - 1;
    const b = (by[t] = by[t] || { n: 0, sum: 0, up: 0 });
    b.n++; b.sum += r; if (r > 0) b.up++;
  }
  const out = {};
  for (const [t, b] of Object.entries(by)) out[t] = { n: b.n, mean_return: Math.round((b.sum / b.n) * 1e5) / 1e5, up_share: Math.round((b.up / b.n) * 1000) / 1000 };
  return out;
}

function sv2Events(events, hist, i, freshFamilies, cfg) {
  const t = hist[i].ts;
  const relevant = [], excluded = { other_asset: 0, expired: 0 };
  for (const e of events) {
    const d = Number(e.detected_ts);
    if (!(d <= t && d >= t - cfg.eventLookbackMs)) continue;
    if (e.expires_ts !== null && e.expires_ts !== undefined && Number(e.expires_ts) <= t) { excluded.expired++; continue; }
    const asset = String(e.asset || '').toUpperCase();
    if (asset && !['BTC', 'CRYPTO', 'MARKET', 'ALL', 'GLOBAL'].includes(asset)) { excluded.other_asset++; continue; }
    relevant.push(e);
  }
  const groups = {};
  for (const e of relevant) (groups[e.correlation_key || e.dedup_key || e.event_id] = groups[e.correlation_key || e.dedup_key || e.event_id] || []).push(e);
  const sevRank = { LOW: 1, MEDIUM: 2, HIGH: 3, CRITICAL: 4 };
  const reactions = sv2EventReactions(events, hist, t, cfg);
  const assessed = [];
  let keep = 1, wsum = 0, dsum = 0;
  for (const [key, list] of Object.entries(groups)) {
    list.sort((a, b) => (sevRank[b.severity] || 0) - (sevRank[a.severity] || 0) || Number(a.detected_ts) - Number(b.detected_ts));
    const rep = list[0];
    const first = Math.min(...list.map(e => Number(e.detected_ts)));
    const dirs = new Set(list.map(e => e.direction));
    const direction = dirs.size === 1 ? rep.direction : 'MIXED';
    const dir = direction === 'UP' ? 1 : direction === 'DOWN' ? -1 : 0;
    const novelty = Math.exp(-Math.LN2 * (t - first) / cfg.eventHalfLifeMs);
    const conf = sv2Finite(rep.confidence);
    const weight = (cfg.severityWeight[rep.severity] || 0) * novelty * (conf === null ? 1 : conf);
    const family = sv2EventFamily(rep.event_type, rep.rule_id);
    const p0 = sv2PriceAt(hist, first - cfg.roleWindowMs), p1 = sv2PriceAt(hist, first);
    const move = p0 && p1 ? p1.price / p0.price - 1 : null;
    let role = 'cause_candidate';
    if (family === 'market_structure_breadth') role = 'consequence';
    else if (move !== null && Math.abs(move) >= cfg.consequenceMove && Math.sign(move) === dir) role = 'consequence';
    else if (move !== null && Math.abs(move) >= cfg.coincidentMove) role = 'coincident';
    const overlaps = freshFamilies.has(family);
    keep *= 1 - Math.min(1, weight);
    wsum += weight;
    dsum += dir * weight * (overlaps ? cfg.overlapFactor : 1);
    assessed.push({ id: rep.event_id, group: key, type: rep.event_type, source: rep.source, severity: rep.severity,
      direction, first_detected_ts: first, source_ts: Number(rep.source_ts), persistence: list.length,
      novelty: Math.round(novelty * 1000) / 1000, weight: Math.round(weight * 1000) / 1000, family, role,
      overlaps_fresh_family: overlaps, prior_move_6h: move === null ? null : Math.round(move * 1e4) / 1e4,
      reaction_prior: reactions[rep.event_type] || null });
  }
  const intensity = Math.round((1 - keep) * 1000) / 1000;
  const balance = wsum > 0 ? dsum / wsum : 0;
  return { intensity, direction_balance: Math.round(balance * 1000) / 1000,
    adjustment: Math.round(cfg.eventMaxAdjust * intensity * balance * 100) / 100,
    events: assessed.sort((a, b) => b.weight - a.weight), excluded, n_raw: relevant.length, reactions };
}

function sv2Regime(hist, i) {
  // Transparent rule classifier (live). An HMM remains a research challenger (implementation doc, H5).
  const t = hist[i].ts, p = hist[i].btc;
  const at = d => sv2PriceAt(hist, t - d);
  const p24 = at(86400000), p7 = at(7 * 86400000), p30 = at(30 * 86400000);
  const vol = days => {
    const rs = [];
    for (let j = i; j > 0 && hist[j].ts >= t - days * 86400000; j--) {
      const a = hist[j - 1], b = hist[j];
      if (a.btc && b.btc && b.ts > a.ts) rs.push(Math.log(b.btc / a.btc) / Math.sqrt((b.ts - a.ts) / 3600000));
    }
    if (rs.length < 5) return null;
    const m = rs.reduce((s, x) => s + x, 0) / rs.length;
    return Math.sqrt(rs.reduce((s, x) => s + (x - m) ** 2, 0) / (rs.length - 1)) * Math.sqrt(24);
  };
  const r = q => (q && p ? p / q.price - 1 : null);
  const ret24 = r(p24), ret7 = r(p7), ret30 = r(p30), vol7 = vol(7), vol30 = vol(30);
  const out = { ret_24h: ret24, ret_7d: ret7, ret_30d: ret30, vol_7d: vol7, vol_30d: vol30 };
  for (const k of Object.keys(out)) if (out[k] !== null) out[k] = Math.round(out[k] * 1e5) / 1e5;
  if (p === null || ret7 === null || !p7 || p7.ts > t - 6.5 * 86400000) return { regime: 'insufficient_history', ...out };
  if ((vol7 !== null && vol30 !== null && vol30 > 0 && vol7 > 1.5 * vol30) || (ret24 !== null && Math.abs(ret24) >= 0.05)) return { regime: 'stress_high_volatility', ...out };
  const longRet = ret30 !== null ? ret30 : ret7;
  if (longRet >= 0.05 && ret7 >= 0) return { regime: 'bullish', ...out };
  if (longRet <= -0.05 && ret7 <= 0) return { regime: 'bearish', ...out };
  return { regime: 'sideways', ...out };
}

function sv2Profile(src, cfg) {
  const out = {};
  for (const [fam, keys] of Object.entries(cfg.families)) {
    const v = keys.filter(k => k in src).map(k => src[k]);
    if (v.length) out[fam] = v.reduce((s, x) => s + x, 0) / v.length;
  }
  return out;
}

function sv2Analogues(hist, i, cfg) {
  // Candidate predictive signal, kept apart from sentiment: the share of the k most similar earlier family profiles
  // whose BTC price rose over the horizon. Only analogues whose outcome was observable at the decision time count.
  const t = hist[i].ts, cur = sv2Profile(hist[i].src, cfg);
  const cands = [];
  for (let j = 0; j < i; j++) {
    if (hist[j].ts + cfg.horizonMs > t || hist[j].btc === null) continue;
    let p1 = null;
    for (let m = j + 1; m <= i; m++) if (hist[m].ts >= hist[j].ts + cfg.horizonMs && hist[m].btc !== null) { p1 = hist[m].btc; break; }
    if (p1 === null) continue;
    const prof = sv2Profile(hist[j].src, cfg);
    const common = Object.keys(cur).filter(f => f in prof);
    if (common.length < cfg.analogueMinFamilies) continue;
    const dist = Math.sqrt(common.reduce((s, f) => s + (cur[f] - prof[f]) ** 2, 0) / common.length);
    cands.push({ dist, up: p1 > hist[j].btc });
  }
  cands.sort((a, b) => a.dist - b.dist);
  const top = cands.slice(0, cfg.analogueK);
  const base = { method: 'family_profile_analogues', horizon_h: cfg.horizonMs / 3600000, validation: 'candidate_unvalidated', n: top.length };
  if (top.length < cfg.analogueMinN) return { ...base, status: 'insufficient_history', p_up: null };
  return { ...base, status: 'ok', p_up: Math.round((top.filter(c => c.up).length / top.length) * 1000) / 1000,
    mean_distance: Math.round((top.reduce((s, c) => s + c.dist, 0) / top.length) * 100) / 100 };
}

function sv2Classify(score) {
  if (score === null || score === undefined) return null;
  if (score < 25) return 'strongly_bearish';
  if (score < 45) return 'bearish';
  if (score <= 55) return 'neutral';
  if (score <= 75) return 'bullish';
  return 'strongly_bullish';
}

function sv2EvidenceSummary(evidence) {
  const out = {};
  for (const [k, v] of Object.entries(evidence)) {
    out[k] = { state: v.state, family: v.family, value: v.value ?? null, items: v.items || 0, hits: v.hits || 0,
      latest_ts: v.latest_ts ?? null, item_ids: (v.item_ids || []).map(x => x.id).slice(0, 10) };
  }
  return out;
}

function sv2Compute(hist, i, events, cfgIn, evidence = null) {
  const row = hist[i], t = row.ts;
  const status = sv2SourceStatus(hist, i, cfgIn);
  const v1Keys = Object.keys(status);
  // sv2-1.1.0: independent evidence sources join their registry family. Readings are point-in-time (evidence-score.js).
  // A source with nothing retrieved by t is not "known" (like a V1 source never seen in the window); stale and
  // insufficient sources are known but excluded from the score, never imputed as neutral.
  let cfg = cfgIn;
  if (evidence) {
    const fams = Object.fromEntries(Object.entries(cfgIn.families).map(([f, ks]) => [f, ks.slice()]));
    for (const [k, v] of Object.entries(evidence)) {
      if (!fams[v.family]) continue;
      fams[v.family].push(k);
      if (v.state === 'missing') continue;
      status[k] = v.state === 'fresh' ? { state: 'fresh', value: v.value, items: v.items, hits: v.hits, origin: 'evidence' }
        : { state: v.state, items: v.items || 0, hits: v.hits || 0, origin: 'evidence' };
    }
    cfg = { ...cfgIn, families: fams };
  }
  const keys = Object.keys(status);
  // Redundancy needs per-observation history, which only V1 sources have; evidence sources are their own group.
  const redundancy = sv2Redundancy(hist, i, v1Keys.filter(k => status[k].state !== 'missing'), cfgIn);
  const families = sv2Families(status, redundancy, cfg);
  const scored = Object.entries(families).filter(([, f]) => f.score !== null);
  const fresh = keys.filter(k => status[k].state === 'fresh');
  const coverage = keys.length ? fresh.length / keys.length : 0;
  const unmapped = keys.filter(k => sv2FamilyOf(k, cfg) === null);
  const freshFamilies = new Set(scored.map(([f]) => f));
  const ev = sv2Events(events, hist, i, freshFamilies, cfg);
  const regime = sv2Regime(hist, i);
  const predictive = sv2Analogues(hist, i, cfg);
  const missing = { missing: keys.filter(k => status[k].state === 'missing'), stale: keys.filter(k => status[k].state === 'stale'),
    insufficient: keys.filter(k => status[k].state === 'insufficient'),
    unmapped, families_without_sources: Object.entries(families).filter(([, f]) => !f.sources_fresh.length && !f.sources_stale.length && !f.sources_missing.length).map(([k]) => k),
    families_without_fresh_sources: Object.entries(families).filter(([, f]) => f.score === null).map(([k]) => k) };
  const base = { asset: 'BTC', decision_ts: t, calc_version: cfg.version, evidence_coverage: Math.round(coverage * 1000) / 1000,
    market_regime: regime.regime, regime, event_intensity: ev.intensity, events: ev, predictive, missing,
    redundancy: redundancy.pairs, evidence: evidence ? sv2EvidenceSummary(evidence) : null };
  if (!scored.length) {
    return { ...base, status: 'FAILED', degraded_reason: 'no_fresh_sources', sentiment_score: null, sentiment_class: null,
      confidence: 0, families: {}, supporting_ids: [], contradicting_ids: [] };
  }
  const composite = scored.reduce((s, [, f]) => s + f.score, 0) / scored.length;          // H1: equal family weights
  const score = Math.max(0, Math.min(100, composite + ev.adjustment));
  const famScores = scored.map(([, f]) => f.score);
  const mean = famScores.reduce((s, x) => s + x, 0) / famScores.length;
  const sd = famScores.length > 1 ? Math.sqrt(famScores.reduce((s, x) => s + (x - mean) ** 2, 0) / (famScores.length - 1)) : 0;
  const agreement = Math.max(0, 1 - sd / 25);
  const confidence = Math.round(Math.min(1, 0.6 * coverage + 0.4 * agreement) * 1000) / 1000;
  const famOut = {};
  for (const [fam, f] of Object.entries(families)) {
    famOut[fam] = { ...f, score: f.score === null ? null : Math.round(f.score * 100) / 100,
      contribution: f.score === null ? 0 : Math.round(((f.score - 50) / scored.length) * 100) / 100 };
  }
  const sign = Math.sign(score - 50);
  const supporting = [], contradicting = [];
  for (const k of fresh) {
    const s = Math.sign(status[k].value - 50);
    if (s === 0 || sign === 0) continue;
    (s === sign ? supporting : contradicting).push(status[k].origin === 'evidence' ? `${k}@${t}` : `v1:${k}@${t}`);
  }
  if (evidence) {
    for (const v of Object.values(evidence)) {
      if (v.state !== 'fresh') continue;
      for (const it of v.item_ids || []) {
        if (it.sign === 0 || sign === 0) continue;
        (it.sign === sign ? supporting : contradicting).push(`evidence:${it.id}`);
      }
    }
  }
  for (const e of ev.events) {
    const s = e.direction === 'UP' ? 1 : e.direction === 'DOWN' ? -1 : 0;
    if (s === 0 || sign === 0) continue;
    (s === sign ? supporting : contradicting).push(`event:${e.id}`);
  }
  const lowCoverage = coverage < cfg.minCoverageOk;
  return { ...base, status: lowCoverage ? 'DEGRADED' : 'OK', degraded_reason: lowCoverage ? 'low_evidence_coverage' : null,
    sentiment_score: Math.round(score * 100) / 100, sentiment_class: sv2Classify(score), confidence,
    composite_before_events: Math.round(composite * 100) / 100, families: famOut,
    supporting_ids: supporting.slice(0, cfg.maxIds), contradicting_ids: contradicting.slice(0, cfg.maxIds) };
}

// Newest evidence items usable at decision time ts (retrieved ≤ ts, inside the source's freshness window), at most 3 per
// source and 12 in total, for the AI annotation package. Titles only (no article bodies).
function sv2EvidenceItemsForAi(rows, ts, evidence) {
  const fresh = new Map(SV2_SOURCE_REGISTRY.map(s => [s.id, s]));
  const per = {}, out = [];
  const usable = (rows || []).filter(r => !r.dup_of && Number(r.retrieved_ts) <= ts).map(r => {
    const pub = r.published_ts === null || r.published_ts === undefined ? null : Number(r.published_ts);
    return { r, evTs: pub !== null && pub <= Number(r.retrieved_ts) ? pub : Number(r.retrieved_ts) };
  }).filter(x => { const s = fresh.get(x.r.source_id); return s && x.evTs <= ts && x.evTs >= ts - s.freshness_h * 3600000; })
    .sort((a, b) => b.evTs - a.evTs);
  for (const { r, evTs } of usable) {
    if ((per[r.source_id] = (per[r.source_id] || 0) + 1) > 3) continue;
    const st = evidence && evidence[`ev:${r.source_id}`];
    out.push({ id: `evidence:${r.evidence_id}`, source: r.source_id, family: fresh.get(r.source_id).family,
      title: String(r.title || '').slice(0, 200), evidence_ts: evTs,
      published_ts: r.published_ts === null || r.published_ts === undefined ? null : Number(r.published_ts),
      retrieved_ts: Number(r.retrieved_ts), url: r.canonical_url, source_state: st ? st.state : null });
    if (out.length >= 12) break;
  }
  return out;
}

function sv2AiPackage(result) {
  // Compact, timestamped evidence package; every item carries the identifier the AI must cite.
  const ids = [];
  const fams = {};
  for (const [f, v] of Object.entries(result.families || {})) {
    if (v.score === null) continue;
    fams[f] = { score: v.score, sources: v.sources_fresh.map(k => {
      const id = k.startsWith('ev:') ? `${k}@${result.decision_ts}` : `v1:${k}@${result.decision_ts}`;
      ids.push(id); return id; }) };
  }
  const events = (result.events.events || []).slice(0, 10).map(e => {
    ids.push(`event:${e.id}`);
    return { id: `event:${e.id}`, type: e.type, severity: e.severity, direction: e.direction, role: e.role, family: e.family,
      first_detected_ts: e.first_detected_ts, overlaps_fresh_family: e.overlaps_fresh_family };
  });
  const evidence = (result.evidence_items || []).map(x => { ids.push(x.id); return { id: x.id, source: x.source, family: x.family, title: x.title, evidence_ts: x.evidence_ts,
    published_ts: x.published_ts ?? null, retrieved_ts: x.retrieved_ts ?? null }; });
  // citable_ids: the exact identifiers the model may cite, listed once up front (staging probe 2026-11-15: with the only id
  // buried in a family's source list the model returned an empty cited_ids).
  const citable = [...new Set(ids)];
  return { pkg: { decision_ts: result.decision_ts, regime: result.market_regime, citable_ids: citable, families: fams, events, evidence,
    stale: result.missing.stale, missing: result.missing.missing }, allowedIds: citable };
}

// The structured fields an annotation may expose (API and storage); anything else in an older stored row is dropped.
function sv2StructuredAnnotation(out) {
  if (!out || typeof out !== 'object') return null;
  const arr = (x) => (Array.isArray(x) ? x : []);
  return { cited_ids: arr(out.cited_ids).filter(x => typeof x === 'string'),
    contradictions: arr(out.contradictions).map(c => ({ ids: [...new Set(arr(c && c.ids).filter(x => typeof x === 'string'))] })).filter(c => c.ids.length >= 2),
    event_relevance: arr(out.event_relevance).map(e => ({ id: e && e.id, relevance: e && e.relevance, overlap: e && e.overlap })),
    entities: arr(out.entities).map(e => ({ id: e && e.id, name: e && e.name, kind: e && e.kind })),
    figures: arr(out.figures).map(f => ({ id: f && f.id, value: f && f.value })) };
}
// Entity kinds the AI may assign. Entities and figures are extracted from stored evidence titles only: each must name an
// evidence item of the package and occur in that item's own title (an entity name as a case-insensitive substring, a
// figure as a whole numeric value), so nothing can be attributed to a source that did not say it.
function sv2ValidateAiOutput(obj, allowedIds, titles = {}) {
  const SV2_AI_ENTITY_KINDS = ['asset', 'organization', 'regulator', 'person', 'instrument', 'other'];
  const SV2_AI_MAX_EXTRACTED = 20;
  const errors = [];
  const allowed = new Set(allowedIds || []);
  const isStr = (x, max) => typeof x === 'string' && x.trim().length > 0 && x.length <= max;
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { ok: false, errors: ['not an object'] };
  // Structured output only (owner decision 2026-11-16, after staging probe #14 wrote an unsupported claim in its free-text
  // summary): no summary, uncertainty or other free text is accepted, so nothing the validator cannot ground is stored.
  const SV2_AI_OUTPUT_KEYS = ['cited_ids', 'contradictions', 'event_relevance', 'entities', 'figures'];
  const extra = Object.keys(obj).filter(k => !SV2_AI_OUTPUT_KEYS.includes(k));
  if (extra.length) errors.push(`unexpected fields: ${extra.join(',')}`);      // e.g. a summary, uncertainty or score
  if (!Array.isArray(obj.cited_ids) || !obj.cited_ids.length) errors.push('cited_ids must be a non-empty array');
  else for (const id of obj.cited_ids) if (!allowed.has(id)) errors.push(`cited id not in the evidence package: ${String(id).slice(0, 60)}`);
  if (!Array.isArray(obj.contradictions)) errors.push('contradictions must be an array');
  else for (const c of obj.contradictions) {
    // A contradiction is two or more distinct package ids, nothing else (no free-text note).
    if (!c || typeof c !== 'object' || Object.keys(c).some(k => k !== 'ids') || !Array.isArray(c.ids) || new Set(c.ids).size < 2
        || c.ids.length !== new Set(c.ids).size || !c.ids.every(id => allowed.has(id))) { errors.push('invalid contradiction entry'); break; }
  }
  if (!Array.isArray(obj.event_relevance)) errors.push('event_relevance must be an array');
  else for (const e of obj.event_relevance) {
    if (!e || !allowed.has(e.id) || !String(e.id).startsWith('event:') || !['low', 'medium', 'high'].includes(e.relevance)
        || !['none', 'partial', 'full'].includes(e.overlap)) { errors.push('invalid event_relevance entry'); break; }
  }
  const titleOf = (id) => (Object.prototype.hasOwnProperty.call(titles, id) && String(id).startsWith('evidence:') ? String(titles[id]) : null);
  if (!Array.isArray(obj.entities) || obj.entities.length > SV2_AI_MAX_EXTRACTED) errors.push(`entities must be an array of at most ${SV2_AI_MAX_EXTRACTED}`);
  else for (const e of obj.entities) {
    const t = e && allowed.has(e.id) ? titleOf(e.id) : null;
    // Whole-term match: the name must appear in the title bounded by non-letters/digits ("ETH" is not in "whether") (Codex P2).
    const named = (title, name) => new RegExp(`(?<![\\p{L}\\p{N}])${name.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'iu').test(title);
    if (t === null || !isStr(e.name, 80) || !SV2_AI_ENTITY_KINDS.includes(e.kind) || !named(t, e.name)) {
      errors.push(`invalid or ungrounded entity: ${String(e && e.name).slice(0, 40)}`); break; }
  }
  if (!Array.isArray(obj.figures) || obj.figures.length > SV2_AI_MAX_EXTRACTED) errors.push(`figures must be an array of at most ${SV2_AI_MAX_EXTRACTED}`);
  else for (const f of obj.figures) {
    const t = f && allowed.has(f.id) ? titleOf(f.id) : null;
    // A figure is ONE numeric literal (a JSON number, or a string such as "-1,500.5"): no units, words or ranges that would
    // let ungrounded text ride along with a grounded number (Codex P2).
    // The prompt asks for the value as a STRING copied from the title, so its digits survive JSON parsing exactly. A JSON
    // number is accepted only within the safe-integer range, where parsing cannot have rounded it (Codex P2).
    const v = f && ((typeof f.value === 'number' && Number.isFinite(f.value) && Math.abs(f.value) <= Number.MAX_SAFE_INTEGER) || typeof f.value === 'string') ? String(f.value).trim() : null;
    if (t === null || v === null || !/^-?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/.test(v) || sv2UngroundedNumbers([v], t).length) {
      errors.push(`invalid or ungrounded figure: ${String(v).slice(0, 40)}`); break; }
  }
  // The accepted output is rebuilt from the validated fields only, so an extra nested field (e.g. a "score" inside an
  // entity) can never be persisted or shown (Codex P2).
  return errors.length ? { ok: false, errors } : { ok: true, value: {
    cited_ids: [...obj.cited_ids],
    contradictions: obj.contradictions.map(c => ({ ids: [...c.ids] })),
    event_relevance: obj.event_relevance.map(e => ({ id: e.id, relevance: e.relevance, overlap: e.overlap })),
    entities: obj.entities.map(e => ({ id: e.id, name: e.name, kind: e.kind })),
    figures: obj.figures.map(f => ({ id: f.id, value: f.value })) } };
}

// Workers AI Neuron rates, from the Workers AI pricing page (developers.cloudflare.com/workers-ai/platform/pricing,
// updated 2026-11-12). Only priced models can run: an unknown model is refused rather than called unmetered.
// GLM-4.7-flash is listed as available on Workers Free (changelog 2026-07-28). On Workers Free, exceeding the account's
// 10,000 Neurons/day returns error 3036 and is not billed; this budget keeps V2 far below it (V1 also uses Workers AI).
const SV2_AI_PRICING = {
  '@cf/zai-org/glm-4.7-flash': { neurons_per_m_input: 5500, neurons_per_m_output: 36400 },
};
const SV2_AI_MAX_OUTPUT_TOKENS = 1200;          // max_completion_tokens: hard cap on generated tokens (incl. reasoning)
const SV2_AI_RESERVE_SQL = "INSERT INTO sv2_ai_neurons (day, reserved_ts, model, reserved_neurons, slot, status) " +
  "SELECT ?, ?, ?, ?, COALESCE((SELECT MAX(slot) FROM sv2_ai_neurons WHERE day = ?), 0) + 1, 'reserved' " +
  "WHERE (SELECT COALESCE(SUM(COALESCE(actual_neurons, reserved_neurons)), 0) FROM sv2_ai_neurons WHERE day = ?) + ? <= ?";

// D1 queries kept for the V2 GLM analysis at its scheduled hours before Sentiment V3 runs in the same invocation: GLM's worst case
// (glm/runner.js GLM_TRIGGER_RUN_QUERIES 17 + its 2 of slack). A test pins it to that bound.
const SV3_GLM_HOUR_RESERVED_QUERIES = 19;
const GLM_DAILY_NEURONS_MAX = 5000;   // OD-23 (2026-11-22): 50% of the account's free 10,000; was 1,000
// Worker internals the GLM runner reuses instead of duplicating (one Neuron ledger, one pricing table, one grounding rule).
function glmDeps(env) {
  // GLM's own daily Neuron cap (GLM_DAILY_NEURONS), separate from SV2_GLM_DAILY_NEURONS (per-cycle V2 annotation). Both
  // reserve through the same atomic sv2_ai_neurons ledger.
  // Reconciliation: a call's committed Neurons are its measured actual use once known, else its reservation (timeouts and
  // errors keep the reservation). Hard maximum GLM_DAILY_NEURONS_MAX (5,000 = 50% of the free 10,000, OD-23): any higher
  // setting is clamped; the shipped value is 5,000 (owner decision 2026-11-22, was 300).
  const n = Number(env.GLM_DAILY_NEURONS || '0');
  return { reserveSql: SV2_AI_RESERVE_SQL, pricing: SV2_AI_PRICING, budget: Number.isFinite(n) && n > 0 ? Math.min(n, GLM_DAILY_NEURONS_MAX) : 0, ungroundedNumbers: sv2UngroundedNumbers };
}

function sv2AiBudget(env) {
  const n = Number(env.SV2_GLM_DAILY_NEURONS || '0');
  return Number.isFinite(n) && n > 0 ? n : 0;
}

// Upper bound in Neurons for one call. Input: the prompt's UTF-8 byte length plus a chat-template allowance; a
// byte-level BPE tokenizer cannot emit more tokens than input bytes, so this holds for any language or script.
// Output: the max_completion_tokens cap. Both at the model's published rates.
const SV2_AI_TEMPLATE_TOKENS = 256;
function sv2AiEstimateNeurons(pricing, promptBytes) {
  const inTok = Math.ceil(promptBytes) + SV2_AI_TEMPLATE_TOKENS;
  return Math.ceil((inTok * pricing.neurons_per_m_input + SV2_AI_MAX_OUTPUT_TOKENS * pricing.neurons_per_m_output) / 1e6 * 100) / 100;
}

// Every number the AI writes in free text must already occur in the package it was given: no invented figures,
// prices or forecasts. Returns the offending numbers.
function sv2UngroundedNumbers(texts, pkgText) {
  // Whole numeric values only: a figure is grounded when the same number occurs as a complete value in the package,
  // never as a fragment of a longer one (e.g. 179 inside a 13-digit timestamp).
  // Exact decimal text, never a float: commas, leading integer zeros and trailing fraction zeros are dropped, so 1,500 /
  // 1500 / 1500.0 compare equal while 9007199254740993 never equals 9007199254740992 (Codex P2).
  const norm = (x) => {
    const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(String(x).replace(/,/g, ''));
    if (!m) return null;
    const int = m[2].replace(/^0+(?=\d)/, ''), frac = (m[3] || '').replace(/0+$/, '');
    return (m[1] && (int !== '0' || frac) ? '-' : '') + int + (frac ? '.' + frac : '');
  };
  // Signs count: -50 is not grounded by 50. A '-' is a sign only when it does not follow a letter or digit (so the
  // range "40-50" reads as 40 and 50).
  // A sign before a currency marker belongs to the amount: "-$50", "−€50" and "$-50" all read as -50 (same in package
  // and output), so an opposite-signed amount cannot pass as grounded by the unsigned figure.
  const signs = (x) => String(x || '')
    .replace(/\u2212(?=\s?(?:US)?[$€£¥]?\s?\d)/g, '-')
    .replace(/(^|[^\w.])-\s?(?:US)?[$€£¥]\s?(?=\d)/g, '$1-')
    .replace(/(?:US)?[$€£¥]\s?-(?=\d)/g, '-');
  // Package side: every plain value, plus every comma-grouped value read whole (a title's "1,500" grounds 1500 and "1,500";
  // Codex P2). The plain pass is kept so nothing that was grounded before stops being grounded.
  // A grouped value is read whole and then blanked out, so its parts ("1" and "500" of "1,500") never count as separate
  // values (Codex P2); every remaining plain value is read as before.
  const src = signs(pkgText);
  const GROUPED = /(?<![\w.,])-?\d{1,3}(?:,\d{3})+(?:\.\d+)?(?![\d.,])/g;
  const grouped = [...src.matchAll(GROUPED)].map(m => m[0]);
  const plain = [...src.replace(GROUPED, ' ').matchAll(/(?<![\w.])-?\d+(?:\.\d+)?(?![\d.])/g)].map(m => m[0]);
  const have = new Set([...grouped, ...plain].map(norm).filter(Boolean));
  const bad = [];
  for (const t of texts) {
    for (const m of signs(t).matchAll(/(?<![\w.,])-?\d{1,3}(?:,\d{3})+(?:\.\d+)?(?![\d.,])|(?<![\w.,])-?\d+(?:\.\d+)?(?![\d.])|(?<=\w)\d+(?:\.\d+)?(?![\d.])/g)) {
      const n = norm(m[0]);
      if (n === null || !have.has(n)) bad.push(m[0]);
    }
  }
  return bad;
}

const SV2_AI_PROMPT_VERSION = 'sv2-ai-prompt-6';     // bump whenever the system prompt text changes
async function sv2HexSha256(text) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(text)));
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
}
async function sv2RunAi(env, pkg, allowedIds, ledger) {
  // The only AI route: the account's Workers AI binding, a priced model and a daily Neuron budget. No other provider,
  // no paid fallback, no retries. The annotation never sets or changes a number in the result.
  const model = String(env.SENTIMENT_V2_AI_MODEL || '').trim();
  const budget = sv2AiBudget(env);
  if (!model || budget === 0) return { status: 'disabled', model: model || null, counted: false, reason: 'no model or no daily Neuron budget configured' };
  const pricing = SV2_AI_PRICING[model];
  if (!pricing) return { status: 'unpriced_model', model, counted: false, reason: 'model has no Neuron pricing entry; refusing to call it unmetered' };
  if (!env.AI || typeof env.AI.run !== 'function') return { status: 'unavailable', model, counted: false, reason: 'Workers AI binding unavailable' };
  try { if (await ledger.accountLimitedToday()) return { status: 'quota_guard', model, counted: false, reason: 'account free allocation reported exhausted today' }; }
  catch (err) { return { status: 'quota_guard', model, counted: false, reason: 'Neuron ledger unavailable: ' + String((err && err.message) || err).slice(0, 120) }; }
  const system = 'You extract structured references from a crypto sentiment evidence package. Return ONLY a JSON object with ' +
    'exactly the keys cited_ids, contradictions (array of {ids}: two or more ids of items that conflict), event_relevance ' +
    '(array of {id, relevance: low|medium|high, overlap: none|partial|full}), entities (array of {id, name, kind: asset|organization|regulator|person|instrument|other}, name copied from the ' +
    'title of evidence item id), figures (array of {id, value}, value a string holding one number copied exactly from the title of evidence item id: ' +
    'digits only, with an optional leading minus sign, thousands commas and decimal point; never a unit, percent sign, ' +
    'currency symbol, word or suffix such as K, M or B. Example: from "succeeding 92% of the time" the value is "92"; ' +
    'from "Lose $2.1 Billion" the value is "2.1". The unit stays in the cited title). ' +
    'cited_ids must hold one or more identifiers copied exactly from the package field citable_ids: the items that matter for ' +
    'crypto sentiment. Every id you write anywhere (cited_ids, contradictions, event_relevance, entities, figures) must be one of ' +
    'citable_ids. Write no summary, explanation, note, uncertainty or confidence rating and no other key or free text. Do not ' +
    'output any score, price target or forecast. Use only the package; do not add outside facts.';
  const user = JSON.stringify(pkg);
  // Traceability: every result from here on carries the hashes of the exact system prompt and evidence package sent to
  // the model, and the prompt version, so an annotation can be tied to its inputs and reproduced or audited later.
  const trace = { prompt_version: SV2_AI_PROMPT_VERSION, prompt_sha256: await sv2HexSha256(system), package_sha256: await sv2HexSha256(user) };
  const estimate = sv2AiEstimateNeurons(pricing, new TextEncoder().encode(system).length + new TextEncoder().encode(user).length);
  let slot;
  try { slot = await ledger.reserveNeurons(budget, estimate, model); }
  catch (err) { return { status: 'quota_guard', model, ...trace, counted: false, reason: 'reservation failed: ' + String((err && err.message) || err).slice(0, 120) }; }
  if (slot === null || slot === undefined) return { status: 'quota_guard', model, ...trace, counted: false, reason: `daily Neuron budget ${budget} would be exceeded (this call reserves ${estimate})` };
  const record = async (u) => { try { await ledger.recordNeurons(slot, u); } catch (_e) { /* the reservation still bounds the budget */ } };
  let raw;
  try {
    // GLM-4.7-flash reasons before answering; on staging (2026-11-15) the reasoning used the whole output cap and no answer
    // was returned. Thinking is turned off through the model's chat template and a JSON object is requested.
    raw = await env.AI.run(model, { messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
      max_completion_tokens: SV2_AI_MAX_OUTPUT_TOKENS, temperature: 0,
      chat_template_kwargs: { enable_thinking: false }, response_format: { type: 'json_object' } });
  } catch (err) {
    const msg = String((err && err.message) || err);
    // 3036: the account's daily free allocation is used up (not billed on Workers Free). 3040 / 429: model capacity or rate
    // limit, transient. Neither retries here or elsewhere; both are recorded against the reservation.
    const status = /3036|daily free allocation|neurons/i.test(msg) ? 'account_limited'
      : /3040|\b429\b|rate.?limit|out of capacity|capacity/i.test(msg) ? 'rate_limited' : 'error';
    await record({ status });
    return { status, model, ...trace, counted: true, reserved_neurons: estimate, reason: msg.slice(0, 200) };
  }
  const usage = raw && raw.usage ? raw.usage : null;
  const inTok = usage ? Number(usage.prompt_tokens) : null, outTok = usage ? Number(usage.completion_tokens) : null;
  const actual = Number.isFinite(inTok) && Number.isFinite(outTok)
    ? Math.round((inTok * pricing.neurons_per_m_input + outTok * pricing.neurons_per_m_output) / 1e6 * 1000) / 1000 : null;
  let obj = raw && typeof raw === 'object' && 'response' in raw ? raw.response
    : raw && raw.choices && raw.choices[0] && raw.choices[0].message ? raw.choices[0].message.content : raw;
  const meta = { reserved_neurons: estimate, input_tokens: Number.isFinite(inTok) ? inTok : null, output_tokens: Number.isFinite(outTok) ? outTok : null, actual_neurons: actual };
  // No answer text at all: say why (e.g. reasoning used the whole output cap) instead of a bare "not an object".
  if (obj === null || obj === undefined || (typeof obj === 'string' && !obj.trim())) {
    const choice = raw && raw.choices && raw.choices[0] ? raw.choices[0] : null;
    const finish = choice && choice.finish_reason ? String(choice.finish_reason).slice(0, 20) : null;
    const reasoned = !!(choice && choice.message && (choice.message.reasoning_content || choice.message.reasoning));
    await record({ ...meta, status: 'invalid_output' });
    return { status: 'invalid_output', model, ...trace, counted: true, ...meta,
      reason: `no answer text${finish ? ' (finish_reason ' + finish + ')' : ''}${reasoned ? '; reasoning only' : ''}${outTok >= SV2_AI_MAX_OUTPUT_TOKENS ? '; output cap reached' : ''}` };
  }
  if (typeof obj === 'string') {
    try { obj = JSON.parse(obj.trim().replace(/^```(?:json)?\s*/, '').replace(/```$/, '').trim()); }
    catch (e) { await record({ ...meta, status: 'invalid_output' }); return { status: 'invalid_output', model, ...trace, counted: true, ...meta, reason: 'output is not JSON' }; }
  }
  const titles = Object.fromEntries(((pkg && pkg.evidence) || []).map(x => [x.id, x.title]));
  const v = sv2ValidateAiOutput(obj, allowedIds, titles);
  if (!v.ok) { await record({ ...meta, status: 'invalid_output' }); return { status: 'invalid_output', model, ...trace, counted: true, ...meta, reason: v.errors.slice(0, 3).join('; ') }; }
  await record({ ...meta, status: 'ok' });
  return { status: 'ok', model, ...trace, counted: true, ...meta, output: v.value };
}

function sv2Row(result, ai, usage, nowTs) {
  let status = result.status, reason = result.degraded_reason;
  // Only an AI fault degrades a result. A budget stop (quota_guard, account_limited) or an unpriced/disabled model is the
  // designed €0 behaviour: the optional annotation is absent, ai_status says why, and the deterministic result stands.
  if (status === 'OK' && ai && ['error', 'invalid_output', 'unavailable', 'rate_limited'].includes(ai.status)) { status = 'DEGRADED'; reason = `ai_${ai.status}`; }
  return [result.asset, result.decision_ts, result.calc_version, status, reason, result.sentiment_score, result.sentiment_class,
    result.confidence, result.evidence_coverage, result.market_regime, JSON.stringify(result.regime), result.event_intensity,
    JSON.stringify({ direction_balance: result.events.direction_balance, adjustment: result.events.adjustment,
      events: result.events.events, excluded: result.events.excluded, n_raw: result.events.n_raw }),
    JSON.stringify(result.predictive), JSON.stringify({ families: result.families, composite_before_events: result.composite_before_events ?? null,
      redundancy: result.redundancy, evidence: result.evidence ?? null, evidence_status: result.evidence_status ?? null,
      ...(result.v1_input ? { v1_input: result.v1_input } : {}),
      ...(result.forecast_research ? { forecast_research: result.forecast_research } : {}) }),
    JSON.stringify(result.supporting_ids), JSON.stringify(result.contradicting_ids), JSON.stringify(result.missing),
    ai ? ai.model : null, ai ? ai.status : 'disabled', JSON.stringify(ai ? { reason: ai.reason || null, output: ai.output || null, reserved_neurons: ai.reserved_neurons ?? null, actual_neurons: ai.actual_neurons ?? null, input_tokens: ai.input_tokens ?? null, output_tokens: ai.output_tokens ?? null,
      prompt_version: ai.prompt_version ?? null, prompt_sha256: ai.prompt_sha256 ?? null, package_sha256: ai.package_sha256 ?? null } : {}),
    JSON.stringify(usage), nowTs];
}

const SV2_INSERT_SQL = 'INSERT OR IGNORE INTO sentiment_v2_results (asset, decision_ts, calc_version, status, degraded_reason, ' +
  'sentiment_score, sentiment_class, confidence, evidence_coverage, market_regime, regime_json, event_intensity, event_json, ' +
  'predictive_json, family_json, supporting_ids_json, contradicting_ids_json, missing_json, ai_model, ai_status, ai_json, ' +
  'usage_json, created_ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';

// ---- V1 archive copy in the Worker (2026-11-14) ----
// V2 reads V1 only from research_sentiment_archive. Until now the only writer was the Experiment 5 job in
// live-evidence-collection.yml (GitHub Actions, '0 */6 * * *'), whose scheduled runs start 0.5-5 h late or not at
// all, so V1 readings already in `history` reached V2 up to ~12 h late. This copies new `history` rows on the
// Worker's own hourly non-tick cron, right before the V2 cycle. Rows are identical to the Python job's
// (research/experiment5_pipeline.py + research/sentiment_archive.py): same columns, same canonicalisation, same
// content_hash, btc_price NULL (that job never copies it; V2 attaches btc_data prices). Only written_by and
// archived_ts differ, and neither is part of the hash. The GitHub job stays as a backstop and skips rows already
// archived. Read-only on `history`; writes only INSERT OR IGNORE into research_sentiment_archive (UNIQUE observation_ts).
const V1_ARCHIVE_SYNC_WINDOW_MS = 48 * 3600000;
const V1_ARCHIVE_SYNC_MAX_ROWS = 100;
const V1_ARCHIVE_WRITTEN_BY = 'pulseworker-v2-archive-sync';
const V1_ARCHIVE_SOURCE_WEIGHTS_VERSION = 'v1-unversioned';   // = experiment5_pipeline.py
const V1_ARCHIVE_SCHEMA_VERSION = 'exp5-v1';                   // = sentiment_archive.SCHEMA_VERSION
const V1_ARCHIVE_FUTURE_SKEW_MS = 5 * 60000;
const V1_ARCHIVE_INSERT_SQL = 'INSERT OR IGNORE INTO research_sentiment_archive (observation_ts, sources_json, score, ' +
  'technical_score, btc_price, gold_regime, source_weights_version, schema_version, written_by, content_hash, archived_ts) ' +
  'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';

// Python json.dumps(value, sort_keys=True, separators=(',', ':')) for the scalar values the hash covers (None, bool,
// int, float, str), so a Worker row hashes exactly like the Python job's row for the same observation.
function v1ArchivePyJson(v) {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'number') {
    if (!isFinite(v)) return v > 0 ? 'Infinity' : v < 0 ? '-Infinity' : 'NaN';
    if (Number.isInteger(v) && Math.abs(v) < 1e21) return String(v);   // JSON integers arrive in Python as int
    const a = Math.abs(v);
    if (a >= 1e-4 && a < 1e16) return String(v);                      // both use the shortest round-trip digits
    const [m, e] = v.toExponential().split('e');                       // Python repr: 1.5e-05, 1e+16
    const n = Number(e);
    return m + 'e' + (n < 0 ? '-' : '+') + String(Math.abs(n)).padStart(2, '0');
  }
  return JSON.stringify(String(v)).replace(/[\u007f-\uffff]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}

async function v1ArchiveContentHash(observationTs, sourcesText, score, technicalScore, btcPrice, goldRegime) {
  const payload = [String(observationTs), sourcesText === null || sourcesText === undefined ? 'null' : sourcesText,
    v1ArchivePyJson(score), v1ArchivePyJson(technicalScore), v1ArchivePyJson(btcPrice), v1ArchivePyJson(goldRegime),
    V1_ARCHIVE_SOURCE_WEIGHTS_VERSION, V1_ARCHIVE_SCHEMA_VERSION].join('\n');
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(payload));
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

// A history row is copied only if it is a real reading: integer timestamp not in the future, score in 0..100.
function v1ArchiveInvalidReason(row, now) {
  const ts = Number(row.ts);
  if (!Number.isInteger(ts) || ts <= 0) return 'invalid ts';
  if (ts > now + V1_ARCHIVE_FUTURE_SKEW_MS) return 'ts in the future';
  const score = row.score;
  if (typeof score !== 'number' || !isFinite(score) || score < 0 || score > 100) return 'score missing or outside 0..100';
  return null;
}

// Row-by-row fallback when the archive batch fails: each retry is one D1 query, so it is capped and bounded by the
// invocation's remaining budget. Rows not retried stay in `history` and are copied by a later run (INSERT OR IGNORE).
const V1_ARCHIVE_FALLBACK_MAX_ROWS = 5;
async function syncV1ArchiveFromHistory(env, { nowTs, queryBudget = Infinity } = {}) {
  if (String(env.V1_ARCHIVE_SYNC_ENABLED === undefined ? '1' : env.V1_ARCHIVE_SYNC_ENABLED) !== '1') {
    return { ok: true, skipped: true, reason: 'disabled' };
  }
  const now = nowTs || Date.now();
  const from = now - V1_ARCHIVE_SYNC_WINDOW_MS;
  const out = { ok: true, history_rows: 0, history_last_ts: null, copied: 0, already_present: 0, invalid: [], errors: [],
    truncated: false };
  let histRows, archived;
  try {
    const h = await env.DB.prepare('SELECT ts, score, sources_json, technical_score, gold_regime FROM history WHERE ts >= ? AND ts <= ? ORDER BY ts DESC LIMIT ?')
      .bind(from, now + V1_ARCHIVE_FUTURE_SKEW_MS, V1_ARCHIVE_SYNC_MAX_ROWS).all();
    histRows = h.results || [];
    const a = await env.DB.prepare('SELECT observation_ts FROM research_sentiment_archive WHERE observation_ts >= ? AND observation_ts <= ? ORDER BY observation_ts DESC LIMIT ?')
      .bind(from, now + V1_ARCHIVE_FUTURE_SKEW_MS, V1_ARCHIVE_SYNC_MAX_ROWS * 2).all();
    archived = new Set((a.results || []).map(r => Number(r.observation_ts)));
  } catch (err) {
    return { ...out, ok: false, errors: ['read failed: ' + String((err && err.message) || err).slice(0, 200)] };
  }
  out.history_rows = histRows.length;
  out.truncated = histRows.length >= V1_ARCHIVE_SYNC_MAX_ROWS;
  if (histRows.length) out.history_last_ts = Number(histRows[0].ts);
  const todo = histRows.filter(r => !archived.has(Number(r.ts))).sort((x, y) => Number(x.ts) - Number(y.ts));
  // All inserts in one db.batch(): one D1 query against the per-invocation limit, however many readings are copied,
  // so V2 keeps its headroom. If the batch fails, rows are retried one by one so one bad row cannot block the others.
  const prepared = [];
  for (const row of todo) {
    const bad = v1ArchiveInvalidReason(row, now);
    if (bad) { out.invalid.push({ ts: row.ts, reason: bad }); continue; }
    const ts = Number(row.ts);
    const sourcesText = typeof row.sources_json === 'string' && row.sources_json !== '' ? row.sources_json : '{}';
    const technical = row.technical_score === undefined ? null : row.technical_score;
    const gold = row.gold_regime === undefined ? null : row.gold_regime;
    const hash = await v1ArchiveContentHash(ts, sourcesText, row.score, technical, null, gold);
    prepared.push({ ts, stmt: () => env.DB.prepare(V1_ARCHIVE_INSERT_SQL).bind(ts, sourcesText, row.score, technical, null, gold,
      V1_ARCHIVE_SOURCE_WEIGHTS_VERSION, V1_ARCHIVE_SCHEMA_VERSION, V1_ARCHIVE_WRITTEN_BY, hash, now) });
  }
  const count = (r) => { if (r && r.meta && Number(r.meta.changes) > 0) out.copied++; else out.already_present++; };
  if (prepared.length) {
    let batched = null;
    if (typeof env.DB.batch === 'function') {
      try { batched = await env.DB.batch(prepared.map(p => p.stmt())); } catch (_e) { batched = null; }
    }
    if (batched) batched.forEach(count);
    else {
      // Reads (2) and the failed batch (1) are already spent from queryBudget.
      const spent = typeof env.DB.batch === 'function' ? 3 : 2;
      const allowed = Math.max(0, Math.min(V1_ARCHIVE_FALLBACK_MAX_ROWS, Math.floor(queryBudget - spent)));
      for (const p of prepared.slice(0, allowed)) {
        try { count(await p.stmt().run()); }
        catch (err) { out.errors.push(`insert ${p.ts} failed: ` + String((err && err.message) || err).slice(0, 200)); }
      }
      out.deferred = Math.max(0, prepared.length - allowed);
      if (out.deferred) out.errors.push(`batch failed; ${out.deferred} row(s) deferred to a later run (D1 query budget)`);
    }
  }
  out.ok = out.errors.length === 0;
  return out;
}

// ---- V1 server readings as a second V2 input (2026-11-16, owner decision) ----
// V1's composite reaches `history` (and so the archive) only while a browser has V1 open: about 6 readings a day.
// sentiment-ff75 also computes the V1 composite server-side every hour (scomp-v1, server_composite_readings; V1 default
// weights, sources reachable from a Worker only). With SV2_V1_SERVER_INPUT = "1" the V2 cycle scores those readings too,
// read directly from server_composite_readings (read-only: nothing is copied into research_sentiment_archive, whose
// Experiment 5 / PEV-1 population stays browser-only, and nothing into `history`).
// Method kept at its calibrated density: V2's context rules count OBSERVATIONS (a source unchanged for 10 observations
// is stale; redundancy uses the last 120), calibrated on the archive's density. Interleaving hourly rows would mark
// daily sources (fng, foufi) stale most of the day and change V2 for app readings too. So the context is always the
// archive: an app reading is scored exactly as before, and a server reading is scored as ONE extra observation appended
// to the archive context before it. Server readings never become context for any other decision.
// Point in time: a server reading's time is its computed_ts (after every source was fetched), not its hour slot.
// Skipped: below-floor (below_floor = 1) and composite-less readings. An archive row at the same millisecond wins.
// sources_json is assembled in SQL from provenance_json.sources (the archive's {source_id: 0-100} shape), so the Worker
// never parses the full provenance. Each result records its input in family_json.v1_input (browser | server).
const SV2_SERVER_V1_COLLECTOR = 'scomp-v1';
const SV2_SERVER_V1_MAX_ROWS = 2000;
// At most one server reading is scored per V2 run (the newest not yet decided): one decision costs ~2.6 ms CPU
// (measured 2026-11-16, 31-day archive context) and the cron invocation has 10 ms on Workers Free, shared with event
// detection and the evidence collector. V2 runs on 16 non-tick hours a day, so up to 16 server readings a day are
// scored; the others are left unscored (never back-filled, never imputed).
const SV2_SERVER_V1_PER_CYCLE = 1;
const SV2_SERVER_V1_SOURCES_SQL = "(SELECT json_group_object(json_extract(j.value, '$.id'), json_extract(j.value, '$.score')) " +
  "FROM json_each(s.provenance_json, '$.sources') j)";
function sv2ServerInputEnabled(env) { return String((env && env.SV2_V1_SERVER_INPUT) || '0') === '1'; }
// Server readings whose computed_ts is in (lo, hi], newest `newest`, returned oldest first in the archive's shape
// (observation_ts = computed_ts, score, btc_price null, sources_json) plus slot_ts and v1_origin. The slot_ts bound
// (primary key) keeps the read indexed; computed_ts follows its slot by seconds. withSources = false skips the
// per-source JSON (the comparison chart needs only the composite). Never throws: a missing table (staging) or a read
// error returns { rows: [], error }.
async function sv2ServerV1Rows(env, lo, hi, { withSources = true, newest = SV2_SERVER_V1_MAX_ROWS } = {}) {
  try {
    const r = await env.DB.prepare(`SELECT s.slot_ts, s.computed_ts, s.composite AS score${withSources ? ', ' + SV2_SERVER_V1_SOURCES_SQL + ' AS sources_json' : ''} ` +
      'FROM server_composite_readings s WHERE s.slot_ts > ? AND s.slot_ts <= ? AND s.computed_ts > ? AND s.computed_ts <= ? ' +
      'AND s.composite IS NOT NULL AND s.below_floor = 0 ORDER BY s.slot_ts DESC LIMIT ?').bind(lo - 3600000, hi, lo, hi, newest).all();
    const rows = (r.results || []).map(x => ({ observation_ts: Number(x.computed_ts), slot_ts: Number(x.slot_ts), score: x.score, btc_price: null,
      ...(withSources ? { sources_json: x.sources_json } : {}), v1_origin: 'server' })).reverse();
    return { rows, error: null, truncated: rows.length >= newest };
  } catch (err) {
    return { rows: [], error: String((err && err.message) || err).slice(0, 160), truncated: false };
  }
}
// Archive rows (origin browser) and server rows merged by timestamp; on an exact tie the archive row is kept.
function sv2MergeV1Inputs(archiveRows, serverRows) {
  const seen = new Set();
  const out = [];
  for (const r of archiveRows || []) { seen.add(Number(r.observation_ts)); out.push({ ...r, v1_origin: r.v1_origin || 'browser' }); }
  for (const r of serverRows || []) if (!seen.has(Number(r.observation_ts))) out.push(r);
  return out.sort((a, b) => Number(a.observation_ts) - Number(b.observation_ts));
}
// The context for one server reading: the archive observations strictly before it, then the reading itself.
function sv2ServerDecisionHist(archiveRows, serverRow, priceRows, toleranceMs) {
  const ts = Number(serverRow.observation_ts);
  const h = sv2History((archiveRows || []).filter(r => Number(r.observation_ts) < ts).concat([serverRow]));
  sv2AttachPrices(h, priceRows, toleranceMs);
  return h;
}

// Workers Free: D1 allows 50 queries per Worker invocation (a db.batch() counts as one). The non-tick cron chain counts
// its top-level D1 calls so the last step (the evidence collector) only uses the remaining headroom.
const SV2_D1_QUERIES_PER_INVOCATION = 50;
const SV2_D1_QUERY_RESERVE = 3;                  // d1_usage_daily recording and slack
// Worst-case top-level D1 calls of one V2 cycle: 6 reads + 1 grouped and up to 8 per-source evidence reads + 1 server
// V1 reading read (16 fixed)
// + 5 per pending reading (AI reserve, slot, settle, limit check, insert) x maxCatchUp 3 = 30. Kept free for V2 by the
// sync; the cycle itself checks the budget it is given and defers readings it could not finish (never a partial write).
const SV2_CYCLE_QUERIES_FIXED = 17;              // includes the server-reading read (SV2_V1_SERVER_INPUT) and the forecast-research batch
const SV2_CYCLE_QUERIES_PER_READING = 5;              // with the per-cycle AI annotation on (reserve, slot, settle, limit check, insert)
const SV2_CYCLE_QUERIES_PER_READING_NO_AI = 1;        // annotation off (production: SENTIMENT_V2_AI_MODEL = ""): the insert only
// Queries one reading really costs in this deployment (2026-11-21): reserving 5 when the annotation is off left the cycle
// deferred every hour once the forecast trigger shared the 50-query invocation budget.
function sv2CycleQueriesPerReading(env) {
  return String((env && env.SENTIMENT_V2_AI_MODEL) || '').trim() && sv2AiBudget(env) > 0 ? SV2_CYCLE_QUERIES_PER_READING : SV2_CYCLE_QUERIES_PER_READING_NO_AI;
}
const SV2_CYCLE_QUERY_HEADROOM = SV2_CYCLE_QUERIES_FIXED + 3 * SV2_CYCLE_QUERIES_PER_READING;
function sv2CountingDb(db, counter) {
  if (!db) return db;
  const wrapStmt = (st) => ({ ...st, __d1Statement: st.__d1Statement || st,
    bind: (...a) => wrapStmt(st.bind(...a)),
    first: (...x) => { counter.n++; return st.first(...x); },
    all: (...x) => { counter.n++; return st.all(...x); },
    run: (...x) => { counter.n++; return st.run(...x); },
    raw: (...x) => { counter.n++; return st.raw(...x); } });
  return { ...db, prepare: (sql) => wrapStmt(db.prepare(sql)),
    batch: (stmts) => { counter.n++; return db.batch(stmts.map(s => (s && s.__d1Statement ? s.__d1Statement : s))); },
    exec: (...x) => { counter.n++; return db.exec(...x); } };
}

// Baseline vs research-stage enhanced score per decision, plus GLM trigger and Neuron measurements (last 7 days).
async function getSv2ForecastResearch(env, nowTs, limit) {
  const since = nowTs - 7 * 86400000;
  const [res, runs, neur] = await env.DB.batch([
    env.DB.prepare('SELECT decision_ts, status, sentiment_score, family_json FROM sentiment_v2_results WHERE asset = ? AND calc_version = ? ORDER BY decision_ts DESC LIMIT ?').bind('BTC', SENTIMENT_V2_VERSION, limit),
    env.DB.prepare("SELECT status, CASE WHEN reason LIKE 'trigger:tfm:%' THEN 'timesfm' WHEN reason LIKE 'trigger:chr:%' THEN 'chronos' ELSE 'daily_0700' END AS origin, COUNT(*) AS n FROM glm_runs WHERE asset = 'BTC' AND decision_cutoff_ts >= ? GROUP BY status, origin").bind(since),
    env.DB.prepare('SELECT day, COUNT(*) AS calls, COALESCE(SUM(reserved_neurons), 0) AS reserved, COALESCE(SUM(actual_neurons), 0) AS actual, COALESCE(SUM(COALESCE(actual_neurons, reserved_neurons)), 0) AS committed, ' +
      "SUM(CASE WHEN status = 'account_limited' THEN 1 ELSE 0 END) AS account_limited FROM sv2_ai_neurons WHERE day >= ? GROUP BY day ORDER BY day DESC").bind(new Date(since).toISOString().slice(0, 10)),
  ]);
  const points = (res.results || []).map((r) => {
    let fr = null; try { fr = JSON.parse(r.family_json || '{}').forecast_research || null; } catch (_e) { fr = null; }
    return { decision_ts: r.decision_ts, status: r.status, baseline_score: r.sentiment_score, research: fr };
  });
  const withR = points.filter((p) => p.research && Number.isFinite(p.research.enhanced_score) && Number.isFinite(p.baseline_score));
  const deltas = withR.map((p) => p.research.enhanced_score - p.baseline_score);
  const srcCount = {};
  for (const p of withR) for (const [k, v] of Object.entries(p.research.sources || {})) { srcCount[k] = srcCount[k] || {}; srcCount[k][v.state] = (srcCount[k][v.state] || 0) + 1; }
  const glmApplied = withR.filter((p) => p.research.glm && p.research.glm.state === 'applied').length;
  const budget = Math.min(Number(env.GLM_DAILY_NEURONS || 0) || 0, GLM_DAILY_NEURONS_MAX);
  return { ok: true, stage: 'research', version: SV2F_VERSION,
    note: 'Research stage: the production sentiment_score is the baseline; enhanced_score is what the forecast family + GLM would give. No production scoring change.',
    summary: { decisions: points.length, with_research: withR.length,
      mean_delta: deltas.length ? Math.round(deltas.reduce((a, x) => a + x, 0) / deltas.length * 100) / 100 : null,
      max_abs_delta: deltas.length ? Math.round(Math.max(...deltas.map(Math.abs)) * 100) / 100 : null,
      class_changes: withR.filter((p) => sv2Classify(p.research.enhanced_score) !== sv2Classify(p.baseline_score)).length,
      source_states: srcCount, glm_applied_decisions: glmApplied },
    glm_runs_7d: runs.results || [],
    neurons_7d: { glm_daily_budget: budget, note: 'GLM ledger is an internal allocation, not the account-wide remaining Neurons (not readable with current access).', days: neur.results || [] },
    points };
}

// Point-in-time inputs for the research-stage forecast family: BTC 24 h production predictions (original, calibrated),
// TimesFM 2.5 forecasts, GLM signals (one batch, bounded) and the Chronos-2 ledger (GitHub research data, read-only).
async function sv2LoadForecastInputs(env, firstTs, lastTs, fetchImpl) {
  const lo = firstTs - SV2F_EVAL_WINDOW_MS - 2 * 86400000;
  const [pred, tfm, glm] = await env.DB.batch([
    env.DB.prepare('SELECT ts, p_up, calibrated_p_up, model_version, realized_up, resolved_ts FROM predictions WHERE horizon_hours = 24 AND ts >= ? AND ts <= ? ORDER BY ts DESC LIMIT 1000').bind(lo, lastTs),
    env.DB.prepare("SELECT id, ts AS issued_ts, target_ts, direction, model_version, correct, resolved_ts FROM experiment_4_timesfm WHERE coin = 'BTC' AND horizon_hours = 24 AND ts >= ? AND ts <= ? ORDER BY ts DESC LIMIT 300").bind(lo, lastTs),
    env.DB.prepare("SELECT signal_id, decision_cutoff_ts, valid_from_ts, valid_until_ts, direction, strength, eligibility FROM glm_signals WHERE asset = 'BTC' AND horizon_hours = 24 AND decision_cutoff_ts >= ? AND decision_cutoff_ts <= ? ORDER BY decision_cutoff_ts DESC LIMIT 100").bind(firstTs - 2 * 86400000, lastTs),
  ]);
  const chron = await fetchChronosLedger(fetchImpl || fetch);
  const chronos = chron.ledger && Array.isArray(chron.ledger.forecasts)
    ? chron.ledger.forecasts.filter((f) => f && f.coin === 'BTC' && Number(f.horizon_hours) === 24)
      .map((f) => ({ id: f.id, issued_ts: f.issued_ts, target_ts: f.target_ts, direction: f.direction, correct: f.correct ?? null,
        resolved_ts: f.resolved_ts ?? null, model_version: `${f.model_id || 'chronos'}@${f.model_revision_resolved || f.model_revision || '?'}` }))
    : null;
  return { predictions: pred.results || [], timesfm: tfm.results || [], glm: glm.results || [], chronos, chronos_error: chron.error || null,
    rows_read: (pred.results || []).length + (tfm.results || []).length + (glm.results || []).length };
}

function sv2ForecastResearchFor(result, ts, inp) {
  if (!inp || inp.error) return { version: SV2F_VERSION, status: 'unavailable', error: inp ? inp.error : 'no inputs', baseline_score: result.sentiment_score ?? null, enhanced_score: null };
  const sources = {
    model_original: sv2fModelSource(inp.predictions, ts, 'p_up'),
    model_calibrated: sv2fModelSource(inp.predictions, ts, 'calibrated_p_up'),
    forecast_timesfm: sv2fForecastSource(inp.timesfm, ts),
    forecast_chronos: inp.chronos ? sv2fForecastSource(inp.chronos, ts) : { state: 'unavailable', reason: 'chronos_ledger_' + (inp.chronos_error || 'unavailable') },
  };
  return sv2ForecastResearch(result, sources, sv2fGlm(inp.glm, ts));
}

// One summary per hourly non-tick invocation on its event_runs row (no new table, one query). Skipped when detection
// did not create a row this hour (then the alert reports "no invocation record").
async function sv2RecordChain(env, chain) {
  if (!chain || !chain.run_id) return { recorded: false, reason: 'no event_runs row this invocation' };
  chain.q_total = Object.values(chain.steps).reduce((m, x) => Math.max(m, Number(x && x.q) || 0), 0);
  await env.DB.prepare("UPDATE event_runs SET summary_json = json_set(COALESCE(summary_json, '{}'), '$.chain', json(?)) WHERE run_id = ?")
    .bind(JSON.stringify(chain), chain.run_id).run();
  return { recorded: true };
}
// The last hourly chain summaries (read-only, bounded to 48 rows, cached 5 min).
// Shadow rows with the production outcome (resolved through served_prediction_id) and a hit-rate summary per coin over
// the rows where both cores made a call and the outcome is known. Descriptive only: no promotion logic.
async function getKnnV2Shadow(env, limit) {
  let rows;
  try {
    const r = await env.DB.prepare(
      `SELECT s.coin, s.horizon_hours, s.served_prediction_id, s.served_ts, s.served_model_version, s.served_p_up,
              s.shadow_model_version, s.feature_pipeline, s.shadow_status, s.shadow_p_up, s.shadow_n_analogs, s.elapsed_ms,
              CASE s.coin WHEN 'BTC' THEN (SELECT realized_up FROM predictions WHERE id = s.served_prediction_id)
                          WHEN 'ETH' THEN (SELECT realized_up FROM eth_predictions WHERE id = s.served_prediction_id)
                          WHEN 'LINK' THEN (SELECT realized_up FROM link_predictions WHERE id = s.served_prediction_id) END AS realized_up
       FROM knn_v2_shadow s ORDER BY s.served_ts DESC LIMIT ?`
    ).bind(limit).all();
    rows = (r && r.results) || [];
  } catch (e) {
    if (/no such table/i.test(String(e))) return { ok: true, status: 'not_migrated', enabled: knnV2ShadowEnabled(env), rows: [] };
    throw e;
  }
  const summary = {};
  for (const x of rows) {
    const k = `${x.coin}_${x.horizon_hours}h`;
    const a = summary[k] || (summary[k] = { n_rows: 0, n_resolved: 0, served_hits: 0, shadow_hits: 0, disagreements: 0 });
    a.n_rows++;
    if (x.served_p_up == null || x.shadow_p_up == null) continue;
    const servedUp = x.served_p_up > 0.5, shadowUp = x.shadow_p_up > 0.5;
    if (servedUp !== shadowUp) a.disagreements++;
    if (x.realized_up == null) continue;
    a.n_resolved++;
    if (servedUp === (x.realized_up === 1)) a.served_hits++;
    if (shadowUp === (x.realized_up === 1)) a.shadow_hits++;
  }
  return { ok: true, status: 'ok', enabled: knnV2ShadowEnabled(env), feature_pipeline: FEATURE_PIPELINE_VERSION, summary, rows };
}

async function getSv2Chain(env, limit) {
  const r = await env.DB.prepare("SELECT run_id, started_ts, json_extract(summary_json, '$.chain') AS chain FROM event_runs WHERE trigger = 'cron' ORDER BY started_ts DESC LIMIT ?").bind(limit).all();
  return { ok: true, runs: ((r && r.results) || []).map((x) => { let c = null; try { c = x.chain ? JSON.parse(x.chain) : null; } catch (_e) { c = null; } return { run_id: x.run_id, started_ts: x.started_ts, chain: c }; }) };
}

async function runSentimentV2Cycle(env, { nowTs, queryBudget = Infinity, fetchImpl } = {}) {
  if (String(env.SENTIMENT_V2_ENABLED || '0') !== '1') return { ok: true, skipped: true, reason: 'disabled' };
  // Not enough D1 queries left in this invocation (shared with event detection) for even one reading: defer the whole
  // cycle before any query. Pending readings stay in the archive and a later run computes them.
  const perReading = sv2CycleQueriesPerReading(env);
  if (queryBudget < SV2_CYCLE_QUERIES_FIXED + perReading) {
    return { ok: true, skipped: true, deferred_d1_budget: true, reason: `deferred: D1 query budget (${Math.max(0, queryBudget)} left in this invocation)` };
  }
  const cfg = sv2Config();
  const now = nowTs || Date.now();
  const asset = 'BTC';
  let rowsRead = 0;
  // Fail closed until migration 0027 is applied: no V2 query runs and nothing errors before the table exists.
  const table = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sentiment_v2_results' LIMIT 1").first();
  if (!table) return { ok: true, skipped: true, reason: 'migration 0027 not applied (sentiment_v2_results missing)' };
  const last = await env.DB.prepare('SELECT MAX(decision_ts) AS t FROM sentiment_v2_results WHERE asset = ? AND calc_version = ?')
    .bind(asset, cfg.version).first();
  const lastTs = last && last.t !== null && last.t !== undefined ? Number(last.t) : null;
  const pendLimit = lastTs === null ? 1 : cfg.maxCatchUp;
  const pend = await env.DB.prepare('SELECT observation_ts FROM research_sentiment_archive WHERE observation_ts > ? AND observation_ts <= ? ORDER BY observation_ts DESC LIMIT ?')
    .bind(lastTs === null ? 0 : lastTs, now, pendLimit).all();
  let pendTs = (pend.results || []).map(r => Number(r.observation_ts));
  rowsRead += pendTs.length + 1;
  // Hourly V1 server readings are candidates on the same terms (newer than the last decision; newest maxCatchUp kept),
  // at most SV2_SERVER_V1_PER_CYCLE of them. An archive observation at the same millisecond wins.
  const serverOn = sv2ServerInputEnabled(env);
  let serverError = null;
  const serverByTs = new Map();
  if (serverOn) {
    const sp = await sv2ServerV1Rows(env, lastTs === null ? 0 : lastTs, now, { newest: Math.min(pendLimit, SV2_SERVER_V1_PER_CYCLE) });
    serverError = sp.error;
    rowsRead += sp.rows.length;
    const archived = new Set(pendTs);
    for (const r of sp.rows) if (!archived.has(r.observation_ts)) serverByTs.set(r.observation_ts, r);
    pendTs = pendTs.concat([...serverByTs.keys()]).sort((a, b) => b - a).slice(0, pendLimit);
  }
  const pending = pendTs.sort((a, b) => a - b);
  if (!pending.length) return { ok: true, written: 0, reason: 'no new V1 observation' };
  // Oldest first, as many as the remaining D1 budget allows; the rest stay pending (> the new MAX(decision_ts)).
  const fitReadings = Math.floor((queryBudget - SV2_CYCLE_QUERIES_FIXED) / perReading);
  const deferredReadings = pending.length > fitReadings ? pending.splice(fitReadings) : [];
  const lo = pending[0] - cfg.historyMs, hi = pending[pending.length - 1];
  const histRes = await env.DB.prepare('SELECT observation_ts, score, btc_price, sources_json FROM research_sentiment_archive WHERE observation_ts >= ? AND observation_ts <= ? ORDER BY observation_ts ASC')
    .bind(lo, hi).all();
  const histRows = histRes.results || [];
  const hist = sv2History(histRows);
  rowsRead += hist.length;
  if (serverError) console.warn('sentiment v2: V1 server readings unavailable, archive only:', serverError);
  // Newest first, so a cap can only cut the oldest context; reaching a cap is recorded and degrades the result.
  const PRICE_CAP = 20000, EVENT_CAP = 2000, EVIDENCE_CAP = 3000;
  const priceRes = await env.DB.prepare('SELECT ts, btc_price FROM btc_data WHERE ts >= ? AND ts <= ? ORDER BY ts DESC LIMIT ?')
    .bind(lo - cfg.priceToleranceMs, hi, PRICE_CAP).all();
  const priceRows = (priceRes.results || []).slice().reverse();
  rowsRead += priceRows.length;
  const truncatedInputs = [];
  if (priceRows.length >= PRICE_CAP) truncatedInputs.push(`btc_data from ${priceRows[0].ts}`);
  sv2AttachPrices(hist, priceRows, cfg.priceToleranceMs);
  let events = [], eventsError = null;
  try {
    const evRes = await env.DB.prepare('SELECT event_id, dedup_key, correlation_key, event_type, asset, source, source_ts, detected_ts, direction, severity, confidence, rule_id, expires_ts FROM event_ledger WHERE detected_ts >= ? AND detected_ts <= ? ORDER BY detected_ts DESC LIMIT ?')
      .bind(lo, hi, EVENT_CAP).all();
    events = (evRes.results || []).slice().reverse();
    rowsRead += events.length;
    if (events.length >= EVENT_CAP) truncatedInputs.push(`event_ledger from ${events[0].detected_ts}`);
  } catch (err) {
    eventsError = String((err && err.message) || err).slice(0, 160);
  }
  // sv2-1.1.0 independent evidence (migration 0029). Bounded: per freshness group, only rows retrieved within that
  // group's window before the oldest pending decision (a superset of what any decision can use), newest first, capped.
  // With the collector off (the staged-rollout state, possibly before migration 0029 exists) no evidence is read at all:
  // the decision is V1-only, exactly as before, and is not marked degraded. With it on, a failed read is visible.
  const collectorOn = String(env.SV2_COLLECTOR_ENABLED || '0') === '1';
  let evidenceRows = null, evidenceStatus = collectorOn ? 'ok' : 'collector_disabled', evidenceError = null;
  if (collectorOn) try {
    const groups = {};
    for (const src of SV2_SOURCE_REGISTRY) (groups[src.freshness_h] = groups[src.freshness_h] || []).push(src.id);
    const clauses = [], binds = [];
    for (const [fh, ids] of Object.entries(groups)) {
      clauses.push(`(source_id IN (${ids.map(() => '?').join(',')}) AND retrieved_ts >= ?)`);
      binds.push(...ids, pending[0] - Number(fh) * 3600000);
    }
    const er = await env.DB.prepare(`SELECT evidence_id, source_id, title, canonical_url, published_ts, retrieved_ts, dup_of FROM sv2_evidence WHERE retrieved_ts <= ? AND dup_of IS NULL AND (${clauses.join(' OR ')}) ORDER BY retrieved_ts DESC LIMIT ?`)
      .bind(hi, ...binds, EVIDENCE_CAP).all();
    evidenceRows = er.results || [];
    rowsRead += evidenceRows.length;
    if (evidenceRows.length >= EVIDENCE_CAP) truncatedInputs.push(`sv2_evidence from ${evidenceRows[evidenceRows.length - 1].retrieved_ts}`);
    // A source with nothing in its window: one indexed single-row lookup tells stale (older items exist) from missing.
    const present = new Set(evidenceRows.map(r => r.source_id));
    for (const src of SV2_SOURCE_REGISTRY) {
      if (present.has(src.id)) continue;
      const last = await env.DB.prepare('SELECT evidence_id, source_id, title, canonical_url, published_ts, retrieved_ts, dup_of FROM sv2_evidence WHERE source_id = ? AND retrieved_ts <= ? AND dup_of IS NULL ORDER BY retrieved_ts DESC LIMIT 1')
        .bind(src.id, hi).first();
      if (last) { evidenceRows.push(last); rowsRead++; }
    }
  } catch (err) {
    evidenceRows = null; evidenceStatus = 'unavailable';
    evidenceError = String((err && err.message) || err).slice(0, 160);
  }
  const day = new Date(now).toISOString().slice(0, 10);
  let aiNeuronsReserved = 0;
  // Atomic Neuron reservation (one conditional INSERT ... SELECT): succeeds only if today's committed total plus this
  // upper-bound estimate stays within the daily budget. Committed = max(reserved, actual) per earlier call.
  const reserveNeurons = async (budgetNeurons, estimate, model) => {
    const r = await env.DB.prepare(SV2_AI_RESERVE_SQL).bind(day, now, model, estimate, day, day, estimate, budgetNeurons).run();
    const ok = !!(r && r.meta && Number(r.meta.changes) > 0);
    if (!ok) return null;
    aiNeuronsReserved += estimate;
    const row = await env.DB.prepare('SELECT slot FROM sv2_ai_neurons WHERE rowid = ?').bind(r.meta.last_row_id).first();
    return row ? Number(row.slot) : null;
  };
  const recordNeurons = async (slot, u) => {
    if (slot === null || slot === undefined) return;
    await env.DB.prepare('UPDATE sv2_ai_neurons SET input_tokens = ?, output_tokens = ?, actual_neurons = ?, status = ? WHERE day = ? AND slot = ?')
      .bind(u.input_tokens ?? null, u.output_tokens ?? null, u.actual_neurons ?? null, u.status, day, slot).run();
  };
  const accountLimitedToday = async () => {
    const r = await env.DB.prepare("SELECT 1 AS x FROM sv2_ai_neurons WHERE day = ? AND status = 'account_limited' LIMIT 1").bind(day).first();
    return !!r;
  };
  // Research-stage forecast family (sentiment-v2/forecast-family.js, owner change request 2026-11-21): one batched
  // point-in-time read + the Chronos ledger fetch per cycle. Never changes sentiment_score; any failure is recorded.
  let forecastInputs;
  try {
    forecastInputs = await sv2LoadForecastInputs(env, pending[0], hi, fetchImpl);
    rowsRead += forecastInputs.rows_read;
  } catch (err) {
    forecastInputs = { error: String((err && err.message) || err).slice(0, 160) };
  }
  let written = 0;
  const decisions = [];
  for (const ts of pending) {
    // A server reading is scored on the archive context before it plus itself; an app reading on the archive as before.
    const srv = serverByTs.get(ts);
    const dh = srv ? sv2ServerDecisionHist(histRows, srv, priceRows, cfg.priceToleranceMs) : hist;
    const i = sv2IndexAtOrBefore(dh, ts);
    if (i < 0 || dh[i].ts !== ts) continue;
    const evidence = evidenceRows ? sv2EvidenceReadings(evidenceRows, ts, SV2_SOURCE_REGISTRY, SV2_EVIDENCE_RULES) : null;
    const result = sv2Compute(dh, i, events, cfg, evidence);
    result.evidence_status = evidenceStatus;
    result.v1_input = srv
      ? { origin: 'server', collector: SV2_SERVER_V1_COLLECTOR, table: 'server_composite_readings', slot_ts: srv.slot_ts, context: 'archive + this reading' }
      : { origin: 'browser', table: 'research_sentiment_archive' };
    if (evidenceRows) result.evidence_items = sv2EvidenceItemsForAi(evidenceRows, ts, evidence);
    if (evidenceError) { result.evidence_error = evidenceError; if (result.status === 'OK') { result.status = 'DEGRADED'; result.degraded_reason = 'evidence_unavailable'; } }
    if (eventsError) { result.events.error = eventsError; if (result.status === 'OK') { result.status = 'DEGRADED'; result.degraded_reason = 'event_ledger_unavailable'; } }
    if (truncatedInputs.length) {
      result.missing.truncated_inputs = truncatedInputs;
      if (result.status === 'OK') { result.status = 'DEGRADED'; result.degraded_reason = 'inputs_truncated'; }
    }
    try { result.forecast_research = sv2ForecastResearchFor(result, ts, forecastInputs); }
    catch (err) { result.forecast_research = { status: 'unavailable', error: String((err && err.message) || err).slice(0, 160) }; }
    let ai = { status: 'disabled', model: null, counted: false };
    if (result.sentiment_score !== null) {
      const { pkg, allowedIds } = sv2AiPackage(result);
      ai = await sv2RunAi(env, pkg, allowedIds, { reserveNeurons, recordNeurons, accountLimitedToday });
    }
    const usage = { d1_rows_read_cycle: rowsRead, ai_neurons_reserved_this_cycle: Math.round(aiNeuronsReserved * 100) / 100,
      ai_daily_neuron_budget: sv2AiBudget(env), evidence_rows: evidenceRows ? evidenceRows.length : null };
    const res = await env.DB.prepare(SV2_INSERT_SQL).bind(...sv2Row(result, ai, usage, now)).run();
    const changes = res && res.meta ? Number(res.meta.changes || 0) : 0;
    written += changes;
    decisions.push({ decision_ts: ts, status: result.status, score: result.sentiment_score, inserted: changes > 0, v1_origin: result.v1_input.origin });
  }
  return { ok: true, written, decisions, rows_read: rowsRead, ...(serverError ? { v1_server_error: serverError } : {}),
    ...(deferredReadings.length ? { deferred_d1_budget: true, deferred_readings: deferredReadings } : {}) };
}

const SV2_PERIODS_MS = { '24h': 86400000, '7d': 7 * 86400000, '30d': 30 * 86400000, '90d': 90 * 86400000, all: null };
const SV2_MAX_POINTS = 500;
const SV2_MAX_ROWS = 2000;               // per archive / V2 query
const SV2_MAX_PRICE_ROWS = 6000;         // btc_data is ~2.3x denser than V1 observations; an uncached request therefore
                                         // reads at most 2,000 + 2,000 + 6,000 rows plus two single-row lookups
const SV2_STALE_MS = 6 * 3600000;
const sv2ComparisonCache = new Map();

function sv2AlignSeries(v1Rows, v2Rows, maxPoints) {
  // V1 and BTC come from the same archived V1 observation; V2 joins on its decision_ts, which is that observation's
  // timestamp. Values are passed through exactly as stored. Downsampling keeps actual observations (never averages).
  const v2By = new Map((v2Rows || []).map(r => [Number(r.decision_ts), r]));
  const seen = new Set();
  const pts = (v1Rows || []).map(r => {
    const ts = Number(r.observation_ts);
    seen.add(ts);
    const v2 = v2By.get(ts);
    const pt = { ts, v1: sv2Finite(r.score), btc: sv2Finite(r.btc_price),
      v2: v2 ? sv2Finite(v2.sentiment_score) : null, v2_status: v2 ? v2.status : null };
    if (r.v1_origin) pt.v1_origin = r.v1_origin;
    if (v2 && v2.calc_version) pt.v2_version = v2.calc_version;
    if (r.btc_ts !== undefined) pt.btc_ts = r.btc_ts;
    return pt;
  });
  for (const [ts, v2] of v2By) if (!seen.has(ts)) pts.push({ ts, v1: null, btc: null, v2: sv2Finite(v2.sentiment_score), v2_status: v2.status });
  pts.sort((a, b) => a.ts - b.ts);
  if (pts.length <= maxPoints) return { points: pts, downsampled: false };
  // Every point that carries a V2 value is kept (V2 is the sparse series under comparison; a stride used to drop most
  // of them on long periods), plus the newest point. The V1/BTC-only points are thinned evenly into the remaining
  // budget. If V2 points alone exceed the budget, the plain stride applies to all points. Never above maxPoints + 1.
  const last = pts.length - 1;
  const must = new Set(pts.map((p, idx) => (p.v2 !== null || idx === last ? idx : -1)).filter(idx => idx >= 0));
  if (must.size >= maxPoints) {
    const step = Math.ceil(pts.length / maxPoints);
    return { points: pts.filter((p, idx) => idx % step === 0 || idx === last), downsampled: true, step };
  }
  const others = pts.map((p, idx) => idx).filter(idx => !must.has(idx));
  const step = Math.ceil(others.length / (maxPoints - must.size));
  const keep = new Set([...must, ...others.filter((idx, j) => j % step === 0)]);
  return { points: pts.filter((p, idx) => keep.has(idx)), downsampled: true, step };
}

function sv2SeriesStatus(points, v2Meta, nowTs) {
  const lastOf = key => { for (let j = points.length - 1; j >= 0; j--) if (points[j][key] !== null) return points[j].ts; return null; };
  const v1Last = lastOf('v1'), btcLast = lastOf('btc'), v2Last = v2Meta.last_ts;
  const v2InPeriod = points.filter(p => p.v2 !== null).length;
  return {
    v1: { last_ts: v1Last, stale: v1Last === null || nowTs - v1Last > SV2_STALE_MS },
    btc: { last_ts: btcLast, stale: btcLast === null || nowTs - btcLast > SV2_STALE_MS },
    v2: { first_ts: v2Meta.first_ts, last_ts: v2Last, points_in_period: v2InPeriod,
      available: v2Meta.n > 0, stale: v2Last === null || nowTs - v2Last > SV2_STALE_MS,
      insufficient_history: v2InPeriod < 2 },
  };
}

async function getSentimentV2Comparison(env, period, nowTs) {
  const span = SV2_PERIODS_MS[period];
  const from = span === null ? 0 : nowTs - span;
  // Newest rows first with a hard LIMIT, so every period (including `all`) reads at most SV2_MAX_ROWS rows per query.
  const v1 = await env.DB.prepare('SELECT observation_ts, score, btc_price FROM research_sentiment_archive WHERE observation_ts >= ? AND observation_ts <= ? ORDER BY observation_ts DESC LIMIT ?')
    .bind(from, nowTs, SV2_MAX_ROWS).all();
  let v1Rows = (v1.results || []).slice().reverse();
  let truncated = v1Rows.length >= SV2_MAX_ROWS;
  // Hourly V1 server readings (SV2_V1_SERVER_INPUT): shown on the V1 line with v1_origin 'server'. Composite only.
  let v1ServerError = null, v1ServerN = 0;
  if (sv2ServerInputEnabled(env)) {
    const sr = await sv2ServerV1Rows(env, from, nowTs, { withSources: false, newest: SV2_MAX_ROWS });
    v1ServerError = sr.error; v1ServerN = sr.rows.length;
    // Both lists are cut to the later of the two truncation points, so the merged series has no one-sided gap.
    let cut = null;
    if (truncated) cut = Number(v1Rows[0].observation_ts);
    if (sr.truncated && sr.rows.length) cut = Math.max(cut === null ? 0 : cut, sr.rows[0].observation_ts);
    v1Rows = sv2MergeV1Inputs(v1Rows, sr.rows);
    if (cut !== null) { v1Rows = v1Rows.filter(r => Number(r.observation_ts) >= cut); truncated = true; }
  }
  let v2Rows = [], meta = { n: 0, first_ts: null, last_ts: null }, latest = null, v2Error = null, versionSince = null;
  try {
    const v2From = truncated ? Number(v1Rows[0].observation_ts) : from;
    // Every shown calc version (sv2-1.0.0 history, sv2-1.1.0 current); where both exist for one timestamp the newer wins.
    const vIn = SV2_VERSIONS_SHOWN.map(() => '?').join(',');
    const v2 = await env.DB.prepare(`SELECT decision_ts, sentiment_score, status, calc_version FROM sentiment_v2_results WHERE asset = 'BTC' AND calc_version IN (${vIn}) AND decision_ts >= ? AND decision_ts <= ? ORDER BY decision_ts DESC LIMIT ?`)
      .bind(...SV2_VERSIONS_SHOWN, v2From, nowTs, SV2_MAX_ROWS).all();
    const byTs = new Map();
    for (const r of (v2.results || [])) {
      const prev = byTs.get(Number(r.decision_ts));
      if (!prev || SV2_VERSIONS_SHOWN.indexOf(r.calc_version) > SV2_VERSIONS_SHOWN.indexOf(prev.calc_version)) byTs.set(Number(r.decision_ts), r);
    }
    v2Rows = [...byTs.values()].sort((a, b) => Number(a.decision_ts) - Number(b.decision_ts));
    // Two indexed single-row lookups (asset, decision_ts): cost stays constant as V2 history grows.
    const firstRow = await env.DB.prepare(`SELECT decision_ts FROM sentiment_v2_results WHERE asset = 'BTC' AND calc_version IN (${vIn}) ORDER BY decision_ts ASC LIMIT 1`)
      .bind(...SV2_VERSIONS_SHOWN).first();
    const lastRow = await env.DB.prepare(`SELECT decision_ts, calc_version FROM sentiment_v2_results WHERE asset = 'BTC' AND calc_version IN (${vIn}) ORDER BY decision_ts DESC, calc_version DESC LIMIT 1`)
      .bind(...SV2_VERSIONS_SHOWN).first();
    // When the current version started (first sv2-1.1.0 result), for the chart's version marker.
    const curFirst = await env.DB.prepare("SELECT decision_ts FROM sentiment_v2_results WHERE asset = 'BTC' AND calc_version = ? ORDER BY decision_ts ASC LIMIT 1")
      .bind(SENTIMENT_V2_VERSION).first();
    versionSince = curFirst ? Number(curFirst.decision_ts) : null;
    meta = { n: lastRow ? 1 : 0, first_ts: firstRow ? Number(firstRow.decision_ts) : null, last_ts: lastRow ? Number(lastRow.decision_ts) : null };
    if (meta.last_ts !== null) {
      latest = await env.DB.prepare("SELECT decision_ts, calc_version, status, degraded_reason, sentiment_score, sentiment_class, confidence, evidence_coverage, market_regime, event_intensity, ai_status, ai_model, ai_json, family_json FROM sentiment_v2_results WHERE asset = 'BTC' AND calc_version = ? AND decision_ts = ?")
        .bind(lastRow.calc_version, meta.last_ts).first();
      if (latest) latest = sv2LatestView(latest);
    }
  } catch (err) {
    v2Error = String((err && err.message) || err).slice(0, 160);
  }
  // Newest V1 reading in `history` (one indexed row): when it is newer than the newest archived reading, V1 is
  // producing and the copy into the archive is what lags. Additive field; null if it cannot be read.
  let v1HistoryLastTs = null;
  try {
    const hl = await env.DB.prepare('SELECT ts FROM history ORDER BY ts DESC LIMIT 1').first();
    v1HistoryLastTs = hl && hl.ts !== null && hl.ts !== undefined ? Number(hl.ts) : null;
  } catch { v1HistoryLastTs = null; }
  let btcTruncated = false, btcFrom = null;
  if (v1Rows.some(r => sv2Finite(r.btc_price) === null)) {
    const tol = sv2Config().priceToleranceMs;
    const pr = await env.DB.prepare('SELECT ts, btc_price FROM btc_data WHERE ts >= ? AND ts <= ? ORDER BY ts DESC LIMIT ?')
      .bind(Math.max(0, (v1Rows.length ? Number(v1Rows[0].observation_ts) : from) - tol), nowTs, SV2_MAX_PRICE_ROWS).all();
    const prs = pr.results || [];
    btcTruncated = prs.length >= SV2_MAX_PRICE_ROWS;                 // older points then have no price: said, not hidden
    btcFrom = prs.length ? Number(prs[prs.length - 1].ts) : null;
    const tmp = v1Rows.map(r => ({ ts: Number(r.observation_ts), btc: sv2Finite(r.btc_price) }));
    sv2AttachPrices(tmp, (pr.results || []).slice().reverse(), tol);
    v1Rows.forEach((r, k) => { if (sv2Finite(r.btc_price) === null && tmp[k].btc !== null) { r.btc_price = tmp[k].btc; r.btc_ts = tmp[k].btc_ts; } });
  }
  const aligned = sv2AlignSeries(v1Rows, v2Rows, SV2_MAX_POINTS);
  return { ok: true, period, generated_at: nowTs, from_ts: from || null, to_ts: nowTs, calc_version: SENTIMENT_V2_VERSION,
    points: aligned.points, downsampled: aligned.downsampled, max_points: SV2_MAX_POINTS,
    truncated, truncated_from_ts: truncated ? Number(v1Rows[0].observation_ts) : null,
    btc_truncated: btcTruncated, btc_from_ts: btcTruncated ? btcFrom : null,
    series_status: sv2SeriesStatus(aligned.points, meta, nowTs), v2_latest: latest, v2_error: v2Error,
    v1_history_last_ts: v1HistoryLastTs, current_calc_version: SENTIMENT_V2_VERSION, current_version_since: versionSince,
    v1_server_input: { enabled: sv2ServerInputEnabled(env), collector: SV2_SERVER_V1_COLLECTOR, readings_in_period: v1ServerN, error: v1ServerError } };
}

// One minimal GLM call through the real Neuron ledger (same reservation SQL, same budget, same validation).
async function sv2GlmProbe(env, now) {
  const day = new Date(now).toISOString().slice(0, 10);
  // A realistic package: the newest stored, non-duplicate evidence items (real titles, sources and timestamps), cited by
  // their evidence ids. Nothing is invented: with no stored evidence the probe does not call the model.
  let rows = [];
  try {
    const r = await env.DB.prepare('SELECT evidence_id, source_id, family, title, published_ts, retrieved_ts FROM sv2_evidence WHERE dup_of IS NULL AND retrieved_ts <= ? ORDER BY retrieved_ts DESC, evidence_id LIMIT 6').bind(now).all();
    rows = (r && r.results) || [];
  } catch (e) {
    // A read failure (missing table, D1 outage) is not an empty table: report it as an error, distinct from the skip.
    return { status: 'error', counted: false, reason: `evidence read failed: ${String((e && e.message) || e).slice(0, 200)}` };
  }
  if (!rows.length) return { status: 'skipped', counted: false, reason: 'no stored evidence to build a probe package from' };
  const evidence = rows.map(x => {
    const pub = x.published_ts === null || x.published_ts === undefined ? null : Number(x.published_ts);
    const retr = Number(x.retrieved_ts);
    return { id: `evidence:${x.evidence_id}`, source: x.source_id, family: x.family, title: String(x.title || '').slice(0, 200),
      evidence_ts: pub !== null && pub <= retr ? pub : retr, published_ts: pub, retrieved_ts: retr };
  });
  const ids = evidence.map(x => x.id);
  const pkg = { decision_ts: now, regime: 'probe', citable_ids: ids, families: {}, events: [], evidence, stale: [], missing: [] };
  const ledger = {
    async accountLimitedToday() { return !!(await env.DB.prepare("SELECT 1 AS x FROM sv2_ai_neurons WHERE day = ? AND status = 'account_limited' LIMIT 1").bind(day).first()); },
    async reserveNeurons(budget, est, model) {
      const r = await env.DB.prepare(SV2_AI_RESERVE_SQL).bind(day, now, model, est, day, day, est, budget).run();
      if (!(r && r.meta && Number(r.meta.changes) > 0)) return null;
      const row = await env.DB.prepare('SELECT slot FROM sv2_ai_neurons WHERE rowid = ?').bind(r.meta.last_row_id).first();
      return row ? Number(row.slot) : null;
    },
    async recordNeurons(slot, u) {
      await env.DB.prepare('UPDATE sv2_ai_neurons SET input_tokens = ?, output_tokens = ?, actual_neurons = ?, status = ? WHERE day = ? AND slot = ?')
        .bind(u.input_tokens ?? null, u.output_tokens ?? null, u.actual_neurons ?? null, u.status, day, slot).run();
    },
  };
  return sv2RunAi(env, pkg, ids, ledger);
}

// Compact view of the newest V2 result for the API: parsed AI annotation and usage, evidence summary; no raw JSON.
function sv2LatestView(row) {
  let ai = null, fam = null;
  try { ai = JSON.parse(row.ai_json || '{}'); } catch (_e) { ai = null; }
  try { fam = JSON.parse(row.family_json || '{}'); } catch (_e) { fam = null; }
  const { ai_json, family_json, ...rest } = row;
  return { ...rest, ai_annotation: ai && ai.output ? sv2StructuredAnnotation(ai.output) : null,
    ai_usage: ai ? { reserved_neurons: ai.reserved_neurons ?? null, actual_neurons: ai.actual_neurons ?? null,
      input_tokens: ai.input_tokens ?? null, output_tokens: ai.output_tokens ?? null, reason: ai.reason ?? null } : null,
    // Which exact prompt and evidence package produced (or was refused for) this annotation.
    ai_trace: ai && ai.prompt_sha256 ? { prompt_version: ai.prompt_version ?? null, prompt_sha256: ai.prompt_sha256,
      package_sha256: ai.package_sha256 ?? null } : null,
    evidence: fam && fam.evidence ? fam.evidence : null, evidence_status: fam ? fam.evidence_status ?? null : null };
}

// Source registry with reliability and freshness, the last collection runs with their budget use, today's GLM Neuron
// use against its budget, and the configured limits. Every read is bounded (registry-sized or LIMIT).
// Tables created by migration 0029. One indexed sqlite_master lookup tells which exist, so the status and evidence
// routes can report missing schema accurately (and skip the reads that would fail) instead of passing SQL errors on.
const SV2_SCHEMA_TABLES = ['sv2_evidence', 'sv2_source_state', 'sv2_collection_runs', 'sv2_ai_neurons'];
const SV2_SCHEMA_MIGRATION = '0029_sv2_evidence_and_ai_budget';
async function sv2SchemaCheck(env, tables = SV2_SCHEMA_TABLES) {
  try {
    const r = await env.DB.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${tables.map(() => '?').join(',')}) LIMIT ${tables.length}`)
      .bind(...tables).all();
    const have = new Set((r.results || []).map(x => x.name));
    const missing = tables.filter(t => !have.has(t));
    return { ready: missing.length === 0, missing, required_migration: missing.length ? SV2_SCHEMA_MIGRATION : null };
  } catch (err) {
    console.error('sv2 schema check failed:', String((err && err.message) || err));
    return { ready: null, missing: [], required_migration: null, error: 'schema check failed' };
  }
}
// A read failure is reported by component only; the SQL detail goes to the Worker log, not the public response.
function sv2ReadError(component, err) {
  console.error(`sentiment v2 ${component} read failed:`, String((err && err.message) || err));
  return `${component}: read failed`;
}

async function getSentimentV2Status(env, nowTs) {
  const day = new Date(nowTs).toISOString().slice(0, 10);
  // health: 'ok' | 'degraded' (a read failed on existing tables) | 'schema_missing' (migration 0029 not applied) |
  // 'error' (the schema could not be checked). ok is false for schema_missing and error. Collector source failures
  // (a feed down, rate-limited, ...) are operational and reported per source; they do not change ok or health.
  const schema = await sv2SchemaCheck(env);
  const out = { ok: true, health: 'ok', schema, generated_at: nowTs, calc_version: SENTIMENT_V2_VERSION, versions_shown: SV2_VERSIONS_SHOWN,
    collector: { version: SV2_COLLECTOR_VERSION, enabled: String(env.SV2_COLLECTOR_ENABLED || '0') === '1', limits: SV2_COLLECTOR_LIMITS,
      disabled_sources: String(env.SV2_SOURCES_DISABLED || '').split(',').map(x => x.trim()).filter(Boolean), lexicon: SV2_LEXICON_SOURCE,
      evidence_rules: SV2_EVIDENCE_RULES },
    sources: [], runs: [], ai: null, errors: [], sources_failing: 0 };
  const canRead = schema.ready === true;
  if (schema.ready === false) {
    out.ok = false; out.health = 'schema_missing';
    out.errors.push(`schema_missing: ${schema.missing.join(', ')} (apply migration ${SV2_SCHEMA_MIGRATION})`);
  } else if (schema.ready === null) {
    out.ok = false; out.health = 'error'; out.errors.push('schema: check failed');
  }
  let states = {};
  if (canRead) {
    try {
      const r = await env.DB.prepare('SELECT * FROM sv2_source_state LIMIT 100').all();
      states = Object.fromEntries((r.results || []).map(x => [x.source_id, x]));
    } catch (err) { out.errors.push(sv2ReadError('sv2_source_state', err)); }
  }
  for (const src of SV2_SOURCE_REGISTRY) {
    const st = states[src.id] || null;
    let latest = null;
    if (canRead) {
      try {
        // Newest evidence time as the scorer defines it (sv2EvidenceReadings: published_ts when present and not after
        // retrieval, else retrieved_ts), among non-duplicate items retrieved within the freshness window. Bounded by
        // the (source_id, retrieved_ts) index. All items of one run share retrieved_ts, so ordering by it alone picked
        // an arbitrary (in practice the oldest) item and reported every source as not fresh (staging, 2026-11-15).
        const since = nowTs - src.freshness_h * 3600000;
        const w = await env.DB.prepare('SELECT MAX(CASE WHEN published_ts IS NOT NULL AND published_ts <= retrieved_ts THEN published_ts ELSE retrieved_ts END) AS ev_ts FROM sv2_evidence WHERE source_id = ? AND dup_of IS NULL AND retrieved_ts >= ? AND retrieved_ts <= ?')
          .bind(src.id, since, nowTs).first();
        latest = w && w.ev_ts !== null && w.ev_ts !== undefined ? { ev_ts: Number(w.ev_ts) } : null;
        if (!latest) {                                      // nothing retrieved in the window: newest item, for display
          const r = await env.DB.prepare('SELECT MAX(CASE WHEN published_ts IS NOT NULL AND published_ts <= retrieved_ts THEN published_ts ELSE retrieved_ts END) AS ev_ts FROM sv2_evidence WHERE source_id = ? AND dup_of IS NULL AND retrieved_ts = (SELECT MAX(retrieved_ts) FROM sv2_evidence WHERE source_id = ? AND dup_of IS NULL)')
            .bind(src.id, src.id).first();
          latest = r && r.ev_ts !== null && r.ev_ts !== undefined ? { ev_ts: Number(r.ev_ts) } : null;
        }
      } catch (err) {
        latest = null;
        const e = sv2ReadError('sv2_evidence', err);              // reported once, however many sources fail
        if (!out.errors.includes(e)) out.errors.push(e);
      }
    }
    const attempts = st ? Number(st.ok_count) + Number(st.fail_count) : 0;
    const lastEvidenceTs = latest ? latest.ev_ts : null;
    out.sources.push({ id: src.id, name: src.name, family: src.family, kind: src.kind, url: src.url, interval_min: src.interval_min,
      freshness_h: src.freshness_h, last_attempt_ts: st ? st.last_attempt_ts : null, last_success_ts: st ? st.last_success_ts : null,
      last_status: st ? st.last_status : 'NEVER_RUN', last_error: st ? st.last_error : null,
      consecutive_failures: st ? Number(st.consecutive_failures) : 0, reliability: attempts ? Math.round(Number(st.ok_count) / attempts * 1000) / 1000 : null,
      attempts, last_evidence_ts: lastEvidenceTs, fresh: lastEvidenceTs !== null && nowTs - lastEvidenceTs <= src.freshness_h * 3600000 });
    if (st && Number(st.consecutive_failures) > 0) out.sources_failing++;
  }
  if (canRead) try {
    const r = await env.DB.prepare('SELECT run_ts, items_seen, items_new, items_duplicate, subrequests, bytes, errors_json, sources_json FROM sv2_collection_runs ORDER BY run_ts DESC LIMIT 10').all();
    out.runs = (r.results || []).map(x => ({ run_ts: x.run_ts, items_seen: x.items_seen, items_new: x.items_new, items_duplicate: x.items_duplicate,
      subrequests: x.subrequests, bytes: x.bytes, errors: JSON.parse(x.errors_json || '[]'), sources: JSON.parse(x.sources_json || '[]').map(y => `${y.id}:${y.status}`) }));
  } catch (err) { out.errors.push(sv2ReadError('sv2_collection_runs', err)); }
  const model = String(env.SENTIMENT_V2_AI_MODEL || '').trim();
  const budget = sv2AiBudget(env);
  out.ai = { model: model || null, priced: !!SV2_AI_PRICING[model], daily_neuron_budget: budget, enabled: !!model && budget > 0 && !!SV2_AI_PRICING[model],
    day, calls: 0, reserved_neurons: 0, actual_neurons: 0, committed_neurons: 0, account_limited_today: false, remaining_neurons: budget,
    account_free_allocation_neurons: 10000, max_output_tokens: SV2_AI_MAX_OUTPUT_TOKENS };
  if (canRead) try {
    const r = await env.DB.prepare("SELECT COUNT(*) AS calls, COALESCE(SUM(reserved_neurons), 0) AS reserved, COALESCE(SUM(actual_neurons), 0) AS actual, COALESCE(SUM(COALESCE(actual_neurons, reserved_neurons)), 0) AS committed, MAX(CASE WHEN status = 'account_limited' THEN 1 ELSE 0 END) AS limited FROM sv2_ai_neurons WHERE day = ?").bind(day).first();
    if (r) Object.assign(out.ai, { calls: Number(r.calls), reserved_neurons: Math.round(Number(r.reserved) * 100) / 100, actual_neurons: Math.round(Number(r.actual) * 100) / 100,
      committed_neurons: Math.round(Number(r.committed) * 100) / 100, account_limited_today: Number(r.limited) === 1,
      remaining_neurons: Math.max(0, Math.round((budget - Number(r.committed)) * 100) / 100) });
  } catch (err) { out.errors.push(sv2ReadError('sv2_ai_neurons', err)); }
  if (out.health === 'ok' && out.errors.length) out.health = 'degraded';
  return out;
}

// Newest evidence items (duplicates excluded), with provenance and the deterministic lexicon score of each title.
async function getSentimentV2Evidence(env, nowTs, hours, limit) {
  const since = nowTs - hours * 3600000;
  // Missing schema is a known state (evidence storage not set up), not a failure: ok stays true, available false,
  // as before, with a stable reason instead of the SQL error text.
  const schema = await sv2SchemaCheck(env, ['sv2_evidence']);
  if (schema.ready === false) return { ok: true, available: false, health: 'schema_missing', schema, generated_at: nowTs, items: [],
    reason: `evidence storage not set up (apply migration ${SV2_SCHEMA_MIGRATION})` };
  try {
    // Newest first by evidence time (as the scorer defines it), not by retrieved_ts alone: every item of one collection
    // run shares retrieved_ts, so that order listed a run's oldest backlog items first (staging, 2026-11-15). The
    // retrieved_ts window keeps the sort bounded by the index.
    const r = await env.DB.prepare('SELECT evidence_id, source_id, family, canonical_url, title, published_ts, retrieved_ts, content_hash, collector_version FROM sv2_evidence WHERE retrieved_ts >= ? AND dup_of IS NULL ORDER BY (CASE WHEN published_ts IS NOT NULL AND published_ts <= retrieved_ts THEN published_ts ELSE retrieved_ts END) DESC, evidence_id LIMIT ?')
      .bind(since, limit).all();
    const names = Object.fromEntries(SV2_SOURCE_REGISTRY.map(s => [s.id, s.name]));
    return { ok: true, available: true, health: 'ok', generated_at: nowTs, hours, limit, items: (r.results || []).map(x => {
      const h = sv2ScoreHeadline(x.title);
      return { ...x, source_name: names[x.source_id] || x.source_id, lexicon_score: h.score, lexicon_hits: h.hits };
    }) };
  } catch (err) {
    return { ok: false, available: false, health: 'error', generated_at: nowTs, items: [], error: sv2ReadError('sv2_evidence', err) };
  }
}

// Market Pulse: V1's Market Bottom score as V1 logged it (history.bottom_score, calcBottomScore(false) in V1's app: Fear &
// Greed, BTC RSI 14d, drawdown from the cycle ATH, bear duration, capitulation catalyst, 30-day trend). Stages are V1's
// own labels (V1 renderBottomSignal); the frontend adds V1's "price still falling" rule from the 30-day BTC trend.
const MARKET_PULSE_BOTTOM_STALE_MS = 36 * 3600 * 1000;
async function getMarketPulseBottom(env, nowTs) {
  const r = await env.DB.prepare('SELECT ts, score, bottom_score FROM history ORDER BY rowid DESC LIMIT 5').all();
  const rows = ((r && r.results) || []).filter((x) => Number.isFinite(Number(x.ts)));
  const withBottom = rows.filter((x) => x.bottom_score !== null && x.bottom_score !== undefined && Number.isFinite(Number(x.bottom_score)));
  const latest = withBottom.reduce((a, x) => (!a || Number(x.ts) > Number(a.ts) ? x : a), null);
  if (!latest) return { ok: true, available: false, reason: 'V1 has not logged a bottom score recently', generated_ts: nowTs, source: 'V1 history.bottom_score' };
  const score = Math.max(0, Math.min(100, Number(latest.bottom_score)));
  const ageMs = nowTs - Number(latest.ts);
  return { ok: true, available: true, score, ts: Number(latest.ts), age_ms: ageMs, stale: ageMs > MARKET_PULSE_BOTTOM_STALE_MS,
    stale_after_ms: MARKET_PULSE_BOTTOM_STALE_MS, v1_score: Number.isFinite(Number(latest.score)) ? Number(latest.score) : null,
    generated_ts: nowTs, source: 'V1 history.bottom_score (V1 calcBottomScore, logged by the V1 app)',
    stages: [{ min: 70, label: 'Extreme Capitulation' }, { min: 50, label: 'High Bottom Probability' }, { min: 30, label: 'Early Bottom Setup' }, { min: 0, label: 'No Bottom Signal Detected' }] };
}

async function getSentimentV2ComparisonCached(env, period, nowTs) {
  const hit = sv2ComparisonCache.get(period);
  if (hit && nowTs - hit.at < 300000) return { result: hit.result, cache: 'hit' };
  const result = await getSentimentV2Comparison(env, period, nowTs);
  sv2ComparisonCache.set(period, { at: nowTs, result });
  return { result, cache: 'miss' };
}

export default {
  async fetch(request, env, ctx) {
    const usage = newD1Usage();
    const started = Date.now();
    let status = null;
    try {
      const wrappedEnv = withD1Usage(env, usage);
      const response = await serveWithRouteCache(request, wrappedEnv, ctx, () => pulseWorkerHandlers.fetch(request, wrappedEnv, ctx));
      status = response && response.status;
      return response;
    } finally {
      if (usage.rows_written > 0 || usage.writes > 0) { routeCacheClear(); freshnessCacheClear(); }
      let path = null;
      try { path = new URL(request.url).pathname; } catch { /* leave null */ }
      logD1Usage(usage, { kind: 'fetch', method: request.method, path, status, elapsed_ms: Date.now() - started }, env);
      const recording = recordD1UsageDaily(env, usage, 'fetch', `${request.method} ${path}`);
      if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(recording);
    }
  },

  async scheduled(event, env, ctx) {
    const usage = newD1Usage();
    const started = Date.now();
    const pending = [];
    const trackingCtx = {
      waitUntil(promise) { pending.push(promise); return ctx.waitUntil(promise); },
      passThroughOnException() { return ctx.passThroughOnException && ctx.passThroughOnException(); },
    };
    if (event && event.cron === '0 * * * *') {
      if (researchFundingDispatchEnabled(env)) ctx.waitUntil(dispatchResearchCollection(env)); // independent of the tick's work; never throws
      if (stalenessAlertDue(event.scheduledTime)) ctx.waitUntil(dispatchStalenessAlert(env));
    }
    let scheduledEnv = withD1Usage(env, usage);
    // QUI-16 (b): metered DB (scheduled D1 usage counts the read) and tracked, so usage is recorded after it settles.
    if (event && event.cron === '0 * * * *' && timesfmDispatchDue(event.scheduledTime)) trackingCtx.waitUntil(dispatchTimesfmIfMissing(scheduledEnv, event.scheduledTime)); // never throws
    let memo = null;
    if (scheduledEnv && scheduledEnv.DB && env.TICK_READ_MEMO !== '0') {
      memo = makeTickReadMemo(scheduledEnv.DB);
      scheduledEnv = { ...scheduledEnv, DB: memo.db };
    }
    try {
      return await pulseWorkerHandlers.scheduled(event, scheduledEnv, trackingCtx);
    } finally {
      // The tick's work runs inside waitUntil; report once it has all settled.
      ctx.waitUntil(Promise.allSettled(pending).then(() => {
        routeCacheClear();
        freshnessCacheClear();
        logD1Usage(usage, { kind: 'scheduled', cron: event && event.cron, elapsed_ms: Date.now() - started, ...(memo ? { memo_hits: memo.stats.hits, memo_misses: memo.stats.misses, memo_invalidations: memo.stats.invalidations } : {}) }, env);
        return recordD1UsageDaily(env, usage, 'scheduled', event && event.cron);
      }));
    }
  },
};
