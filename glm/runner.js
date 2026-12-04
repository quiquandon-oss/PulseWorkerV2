// GLM evidence intelligence: orchestration (contract §11). Three entry points, all fail-safe (never throw into the
// caller, never block V1/V2):
//   glmDailySignalRun  - the 07:00 UTC step: bounded reads -> package -> (optional) one GLM call -> validated,
//                        qualified signal -> one write batch.
//   glmTickAdjust      - per BTC 24 h tick: latest valid signal -> bounded adjustment -> idempotent ledger row.
//   handleGlmRoutes    - read-only, bounded, edge-cached research API.
// Worker internals that must exist only once (Neuron reservation SQL, pricing, grounding checker, budget) are injected
// by worker.js through `deps`.
import {
  GLM_MODEL, GLM_LIMITS, GLM_INPUT_VERSION, GLM_PROMPT_VERSION, GLM_SCHEMA_VERSION, GLM_RULE_VERSION, GLM_ADJUST, GLM_SCOPE,
  GLM_ELIGIBILITY, glmInferenceBlockers, GLM_TECH, GLM_COMPACT,
} from './contract.js';
import { fetchCandles } from '../technical/candles.js';
import { buildSnapshot } from '../technical/snapshot.js';
import { glmLearningPrepare, decisionFeatures, glmLearningSummary, glmDecisionDetail, GLM_LEARN_VERSION, sampleLabel } from './learning.js';
import { readGlmInputs, fetchChronosLedger, headlineBaseline, GLM_READ_ROWS_BOUND } from './adapters.js';
import { buildPackage } from './package.js';
import { glmContractFor, glmTriggerMode, glmContractMode, glmCompactHours, compactPackage, validateCompactOutput, classifyInvalid } from './compact.js';
import { validateGlmOutput, qualifySignal, computeAdjustment } from './signal.js';
import { glmLaneFlags, foufiLane, macrogeoLane, positioningLane, composeLanes, GLM_LANES_VERSION } from './lanes.js';
import { regimeState, fitRegime, regimeLane, directionGuard, GLM_REGIME_VERSION, GLM_REGIME_LIMITS, GLM_REGIME_ORIGIN } from './regime.js';

const H = 3600e3;

export function glmFlags(env) {
  const capNum = Number(env.GLM_INFLUENCE_CAP ?? '0');
  const cap = Number.isFinite(capNum) && capNum > 0 ? Math.min(capNum, GLM_ADJUST.hardMaxCap) : 0;
  return {
    signal: String(env.GLM_SIGNAL_ENABLED ?? '0') === '1',
    inference: String(env.GLM_INFERENCE_ENABLED ?? '0') === '1',
    tick: String(env.GLM_TICK_HOOK_ENABLED ?? '0') === '1',
    cap, mode: cap > 0 ? 'active' : 'shadow',
    allowFlip: String(env.GLM_ALLOW_FLIP ?? '0') === '1',
    // glm-input-4 inputs (default off; wrangler.toml switches them on). "0" = the run is built exactly as glm-input-3 inputs.
    technical: String(env.GLM_TECHNICAL_INPUT_ENABLED ?? '0') === '1',
    learning: String(env.GLM_LEARNING_ENABLED ?? '0') === '1',
    // OD-25 (2026-11-27): contract (legacy | compact | ramp) and trigger accounting (covered | per_forecast). Defaults keep the legacy behaviour.
    contract: glmContractMode(env), triggerMode: glmTriggerMode(env),
    // QUI-16 (2026-12-03): narrative / positioning qualification families. "0" = package built exactly as before.
    v1Families: String(env.GLM_V1_FAMILIES ?? '0') === '1',
  };
}

// Deterministic BTC technical snapshots at the cutoff (closed candles only, freshness judged at the cutoff). Two bounded
// reads of the existing public candle source; a failure makes that timeframe unavailable and never blocks the run.
export async function glmTechnicalSnapshots(cutoff, fetchImpl, calcTs) {
  const out = await Promise.all(GLM_TECH.timeframes.map(async (tf) => {
    const r = await fetchCandles(GLM_TECH.asset, tf, cutoff, fetchImpl);
    const { snapshot } = await buildSnapshot({ asset: GLM_TECH.asset, tf, rows: r.rows, asOfTs: cutoff, nowTs: cutoff, calcTs, fetchError: r.error });
    return snapshot;
  }));
  return { primary: GLM_TECH.primaryTimeframe, snapshots: out };
}

// Compact decision-time record of the technical evidence (stored in glm_runs.usage_json.decision_context; never rewritten).
function techContext(technical) {
  if (!technical) return null;
  const compact = (s) => (s ? { snapshot_id: s.snapshot_id, hash: s.hash, timeframe: s.timeframe, status: s.status, reason: s.reason || undefined,
    latest_candle_ts: s.latest_candle_ts, latest_close_ts: s.latest_close_ts, calculated_ts: s.calculated_ts, calc_version: s.calc_version,
    rules_version: s.rules_version, source: s.source, quality: s.quality, values: s.values,
    labels: s.interpretation ? { trend: s.interpretation.trend?.direction, trend_strength: s.interpretation.trend?.strength, momentum: s.interpretation.momentum?.state,
      recent_cross: s.interpretation.momentum?.recent_cross || null, volatility: s.interpretation.volatility?.regime, atr_risk: s.interpretation.atr?.movement_risk,
      bollinger_position: s.interpretation.bollinger?.position, bollinger_width: s.interpretation.bollinger?.width_state, agreement: s.interpretation.agreement?.state } : null } : null);
  const prim = technical.snapshots.find((x) => x.timeframe === technical.primary) || null;
  return { primary_timeframe: technical.primary, primary: compact(prim), others: technical.snapshots.filter((x) => x !== prim).map(compact),
    features: prim && prim.status !== 'expired' ? decisionFeatures(prim) : null };
}

// The information cutoff of a daily run: 07:00:00 UTC of the scheduled day (or of the previous day before 07:00).
export const GLM_DAILY_HOUR_UTC = 7;   // the '0 7 * * *' cron
// Owner decision 2026-11-22 (OD-23): up to 10 GLM analyses a day = the 07:00 daily run + 9 scheduled runs, each in its
// own cron invocation (GLM_SCHEDULE_CRON), at hours that are not prediction ticks (divisible by 3). GLM_RUN_HOURS_UTC overrides
// the list ("" = none). A scheduled run is the same function as the daily run at an hourly cutoff; an unchanged package
// is never sent twice (package_hash), so a quiet hour costs no Neurons. Persistence still compares with the previous
// day's signal (persistenceGapMs), so more runs per day do not make a direction eligible faster.
// 2026-11-27 (OD-25 follow-up): 13, 16 and 20 added so the compact contract is measured on a full day (12 scheduled + the 07:00 run).
// OD-28 (2026-11-29): 08 added. TimesFM and Chronos-2 forecasts issued at 06:00 reach the Worker at about 07:45, after the
// 07:00 daily run (whose package then held a forecast whose target had already passed); the 08:00 run is the first that sees
// the day's forecasts. The cron already fires at 08 (OD-26), so no cron string changes.
export const GLM_RUN_HOURS_DEFAULT = [2, 5, 8, 10, 11, 13, 14, 16, 17, 19, 20, 22, 23];
// One cron trigger (the account allows 5) fires at 07:00 and every scheduled hour: 07:00 keeps the daily jobs, the other
// hours run glmScheduledRun in an invocation of their own (the hourly chain has ~5 of its 50 D1 queries left for GLM).
// OD-26 (2026-11-27): 01, 04 and 08 UTC added so Sentiment V3 runs in this invocation every non-tick hour. GLM hours are
// unchanged: glmRunHours() decides them, and the added hours run no GLM analysis.
export const GLM_SCHEDULE_CRON = '0 1,2,4,5,7,8,10,11,13,14,16,17,19,20,22,23 * * *';
export function glmRunHours(env = {}) {
  const raw = env.GLM_RUN_HOURS_UTC;
  const list = raw === undefined || raw === null ? GLM_RUN_HOURS_DEFAULT
    : String(raw).split(',').map((x) => x.trim()).filter((x) => x !== '').map(Number);
  return [...new Set(list.filter((h) => Number.isInteger(h) && h >= 0 && h <= 23 && h % 3 !== 0 && h !== GLM_DAILY_HOUR_UTC))].sort((a, b) => a - b);
}
export function glmCutoff(ts) {
  const d = new Date(ts);
  let c = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), GLM_DAILY_HOUR_UTC, 0, 0);
  if (c > ts) c -= 24 * H;
  return c;
}

function errText(e) { return String((e && e.message) || e).slice(0, 200); }

// One GLM call through the shared, atomic Neuron ledger (sv2_ai_neurons). Fail-closed on every unknown.
async function glmInvoke(env, deps, pkg, nowTs, flags, { strict = false } = {}) {
  // GLM's own model switch (GLM_MODEL, default the verified model). Independent of SENTIMENT_V2_AI_MODEL, which drives the
  // separate per-cycle V2 annotation and stays off in production.
  const model = String(env.GLM_MODEL || GLM_MODEL).trim();
  if (!flags.inference) return { status: 'model_disabled', reason: 'GLM_INFERENCE_ENABLED is not "1"', counted: false };
  if (model !== GLM_MODEL) return { status: 'model_disabled', reason: 'GLM_MODEL is not the verified GLM model', counted: false };
  const budget = Number(deps.budget) || 0;
  if (budget <= 0) return { status: 'skipped_budget', reason: 'BUDGET_EXHAUSTED: GLM daily Neuron budget is 0', counted: false };
  const pricing = deps.pricing && deps.pricing[model];
  if (!pricing) return { status: 'model_unavailable', reason: 'model has no Neuron pricing entry', counted: false };
  if (!env.AI || typeof env.AI.run !== 'function') return { status: 'model_unavailable', reason: 'Workers AI binding unavailable', counted: false };
  const db = env.DB;
  const day = new Date(nowTs).toISOString().slice(0, 10);
  try {
    const lim = await db.prepare("SELECT 1 AS x FROM sv2_ai_neurons WHERE day = ? AND status = 'account_limited' LIMIT 1").bind(day).first();
    if (lim) return { status: 'quota_exhausted', reason: 'BUDGET_EXHAUSTED: account free allocation reported exhausted today (3036)', counted: false };
  } catch (e) { return { status: 'skipped_budget', reason: 'BUDGET_EXHAUSTED: GLM Neuron ledger cannot be read: ' + errText(e), counted: false }; }
  const bytes = new TextEncoder().encode(pkg.prompt.system).length + pkg.prompt.bytes;
  const estimate = Math.ceil(((bytes + 256) * pricing.neurons_per_m_input + GLM_LIMITS.maxCompletionTokens * pricing.neurons_per_m_output) / 1e6 * 100) / 100;
  let slot = null;
  try {
    const r = await db.prepare(deps.reserveSql).bind(day, nowTs, model, estimate, day, day, estimate, budget).run();
    if (r && r.meta && Number(r.meta.changes) > 0) {
      const row = await db.prepare('SELECT slot FROM sv2_ai_neurons WHERE rowid = ?').bind(r.meta.last_row_id).first();
      slot = row ? Number(row.slot) : null;
    }
  } catch (e) { return { status: 'skipped_budget', reason: 'BUDGET_EXHAUSTED: reservation failed: ' + errText(e), counted: false }; }
  if (slot === null) return { status: 'skipped_budget', reason: `BUDGET_EXHAUSTED: GLM daily Neuron budget ${budget} would be exceeded (estimate ${estimate})`, counted: false };
  const record = async (u) => {
    try {
      await db.prepare('UPDATE sv2_ai_neurons SET input_tokens = ?, output_tokens = ?, actual_neurons = ?, status = ? WHERE day = ? AND slot = ?')
        .bind(u.input_tokens ?? null, u.output_tokens ?? null, u.actual_neurons ?? null, u.status, day, slot).run();
    } catch (_e) { /* the reservation still bounds the budget */ }
  };
  let raw;
  let timer;
  try {
    const call = env.AI.run(model, {
      messages: [{ role: 'system', content: pkg.prompt.system }, { role: 'user', content: pkg.prompt.user }],
      max_completion_tokens: GLM_LIMITS.maxCompletionTokens, temperature: 0,
      chat_template_kwargs: { enable_thinking: false }, response_format: { type: 'json_object' },
    });
    const timeout = new Promise((_, rej) => { timer = setTimeout(() => rej(Object.assign(new Error('glm timeout'), { glmTimeout: true })), deps.aiTimeoutMs ?? GLM_LIMITS.aiTimeoutMs); });
    raw = await Promise.race([call, timeout]);
  } catch (e) {
    const msg = errText(e);
    if (e && e.glmTimeout) { await record({ status: 'timeout' }); return { status: 'timeout', reason: 'no answer within the time limit', counted: true, reserved_neurons: estimate }; }
    // 3036 = account daily free allocation used (recorded as account_limited so every later call today is refused).
    if (/3036|daily free allocation|neurons/i.test(msg)) { await record({ status: 'account_limited' }); return { status: 'quota_exhausted', reason: msg, counted: true, reserved_neurons: estimate }; }
    if (/3040|\b429\b|rate.?limit|capacity|5028|410/i.test(msg)) { await record({ status: 'rate_limited' }); return { status: 'model_unavailable', reason: msg, counted: true, reserved_neurons: estimate }; }
    await record({ status: 'error' });
    return { status: 'failed', reason: msg, counted: true, reserved_neurons: estimate };
  } finally { if (timer) clearTimeout(timer); }
  const usage = raw && raw.usage ? raw.usage : null;
  const inTok = usage ? Number(usage.prompt_tokens) : NaN;
  const outTok = usage ? Number(usage.completion_tokens) : NaN;
  const actual = Number.isFinite(inTok) && Number.isFinite(outTok)
    ? Math.round((inTok * pricing.neurons_per_m_input + outTok * pricing.neurons_per_m_output) / 1e6 * 1000) / 1000 : null;
  const meta = { reserved_neurons: estimate, input_tokens: Number.isFinite(inTok) ? inTok : null, output_tokens: Number.isFinite(outTok) ? outTok : null, actual_neurons: actual };
  let obj = raw && typeof raw === 'object' && 'response' in raw ? raw.response
    : raw && raw.choices && raw.choices[0] && raw.choices[0].message ? raw.choices[0].message.content : raw;
  // compact contract (strict): raw JSON only, whitespace trimming is the only cleanup; the legacy contract keeps stripping fences.
  if (typeof obj === 'string') obj = strict ? obj.trim() : obj.trim().replace(/^```(?:json)?\s*/, '').replace(/```$/, '').trim();
  return { status: 'answered', raw: obj, counted: true, meta, record };
}

function nowFn(o) { return typeof o.now === 'function' ? o.now : () => Date.now(); }

// The 07:00 step. Returns a summary object (also logged by the caller). Never throws.
export async function glmDailySignalRun(env, deps = {}, opts = {}) {
  const flags = glmFlags(env);
  if (!flags.signal) return { status: 'disabled' };
  const now = nowFn(opts);
  const started = now();
  const cutoff = Number.isFinite(opts.cutoffTs) ? opts.cutoffTs : glmCutoff(opts.scheduledTs ?? started);
  const trigger = opts.trigger || null;   // forecast-triggered run (glmForecastTrigger): { source, ref, forecast_ts, counterpart }
  const slot = Number.isInteger(opts.slot) ? opts.slot : null;   // scheduled run hour (glmRunHours), else null
  const slotTag = slot === null ? null : `scheduled:${String(slot).padStart(2, '0')}`;
  const db = env.DB;
  const usage = { d1_calls: 0, d1_rows_read: 0, d1_rows_written: 0 };
  try {
    const raw = await readGlmInputs(db, cutoff);
    usage.d1_calls += raw.calls; usage.d1_rows_read += raw.rowsRead;
    // Baseline at the cutoff (latest BTC 24 h snapshot computed before it) and the previous signal (persistence).
    let baseline = null, previous = null;
    try {
      usage.d1_calls += 1;
      const [snap, prev] = await db.batch([
        db.prepare('SELECT computed_ts, body_json FROM prediction_snapshots WHERE coin = ? AND horizon_hours = ?').bind('BTC', 24),
        // Persistence compares with the signal of the previous day (cutoff 18-30 h earlier), not with an intraday
        // forecast-triggered run a few hours before.
        db.prepare('SELECT direction, eligibility, decision_cutoff_ts FROM glm_signals WHERE asset = ? AND horizon_hours = ? AND decision_cutoff_ts >= ? AND decision_cutoff_ts <= ? ORDER BY decision_cutoff_ts DESC LIMIT 1')
          .bind('BTC', 24, cutoff - GLM_LIMITS.persistenceGapMs[1], cutoff - GLM_LIMITS.persistenceGapMs[0]),
      ]);
      usage.d1_rows_read += (snap.results || []).length + (prev.results || []).length;
      const s = (snap.results || [])[0];
      if (s && Number(s.computed_ts) <= cutoff) { try { baseline = headlineBaseline(JSON.parse(s.body_json)); } catch (_e) { baseline = null; } }
      previous = (prev.results || [])[0] || null;
    } catch (e) {
      return { status: 'inputs_degraded', reason: 'glm tables or snapshots unavailable: ' + errText(e), usage };
    }
    const chron = await fetchChronosLedger(deps.fetchImpl || fetch);
    // glm-input-4: technical snapshot and resolved decision history. Each is optional and fail-safe.
    let technical = null, learning = null;
    if (flags.technical) {
      try { technical = await glmTechnicalSnapshots(cutoff, deps.fetchImpl || fetch, now()); raw.technical_requested = true; }
      catch (e) { technical = null; }
    }
    if (flags.learning) {
      const prim = technical ? technical.snapshots.find((x) => x.timeframe === technical.primary) : null;
      learning = await glmLearningPrepare(db, cutoff, prim && prim.status !== 'expired' ? decisionFeatures(prim) : null, { nowTs: now() });
      usage.d1_calls += learning.usage.d1_calls; usage.d1_rows_read += learning.usage.d1_rows_read; usage.d1_rows_written += learning.usage.d1_rows_written;
      raw.learning_requested = true;
    }
    const triggerRef = flags.triggerMode === 'per_forecast' && trigger ? trigger.ref : null;   // trigger identity is part of the hash only then
    let pkg = await buildPackage({ raw, cutoffTs: cutoff, chronosLedger: chron.ledger, baseline, technical, learning, triggerRef, v1Families: flags.v1Families });
    let contract = 'legacy', contractNote = null;
    if (glmContractFor(env, { hour: new Date(cutoff).getUTCHours() }) === 'compact') {
      const cp = await compactPackage(pkg, { triggerRef });
      if (cp) { pkg = cp; contract = 'compact'; } else contractNote = 'compact_package_unavailable_legacy_used';
    }
    const V = pkg.versions || { input: GLM_INPUT_VERSION, prompt: GLM_PROMPT_VERSION, schema: GLM_SCHEMA_VERSION };
    const runId = `glm_${pkg.package_hash.slice(0, 24)}_${cutoff}`;
    const degraded = Object.keys(raw.errors).length > 0;
    // Idempotency: one row per package hash. An identical package is never sent twice and never re-signals.
    usage.d1_calls += 1;
    const ins = await db.prepare(
      `INSERT OR IGNORE INTO glm_runs (run_id, asset, decision_cutoff_ts, started_ts, package_hash, input_version, prompt_version,
        schema_version, status, n_items, n_excluded, package_bytes, input_refs_json, missing_json, rule_version, reason)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).bind(runId, 'BTC', cutoff, started, pkg.package_hash, V.input, V.prompt, V.schema, 'started',
      pkg.items.length, pkg.excluded.length, pkg.prompt.bytes, JSON.stringify(pkg.input_refs), JSON.stringify(pkg.header.missing),
      GLM_RULE_VERSION, trigger ? `trigger:${trigger.ref};` : slotTag ? `${slotTag};` : null).run();
    usage.d1_rows_read += Number(ins?.meta?.rows_read ?? 0) || 0;
    if (!(ins && ins.meta && Number(ins.meta.changes) > 0)) {
      return { status: 'duplicate_package', run_id: runId, package_hash: pkg.package_hash, usage };
    }
    usage.d1_rows_written += 1;

    let runStatus, reason = null, output = null, validationErrors = null, droppedFindings = null, ai = { counted: false };
    if (pkg.items.length === 0) { runStatus = 'insufficient_evidence'; reason = 'empty package'; }
    else if (pkg.quality && pkg.quality.package_status === 'insufficient') {
      // glm-qual-0.3: too few usable input groups (or no usable model forecast): no model call, NO_SIGNAL.
      runStatus = 'insufficient_evidence';
      reason = 'package_insufficient: missing ' + pkg.quality.missing_groups.join(',');
    }
    else {
      const callCountBefore = usage.d1_calls;
      ai = await glmInvoke(env, deps, pkg, now(), flags, { strict: contract === 'compact' });
      usage.d1_calls = callCountBefore + (ai.counted ? 4 : (ai.status === 'model_disabled' ? 0 : 1));
      if (ai.status !== 'answered') { runStatus = ai.status; reason = ai.reason; }
      else {
        const v = contract === 'compact' ? validateCompactOutput(ai.raw, pkg, { outputTokens: ai.meta?.output_tokens })
          : validateGlmOutput(ai.raw, pkg, { ungroundedNumbers: deps.ungroundedNumbers });
        if (!v.ok) {
          runStatus = 'invalid_output';
          // a cut-off answer is named as such (it used every allowed output token), not only as malformed JSON
          validationErrors = contract === 'legacy' && Number(ai.meta?.output_tokens) >= GLM_LIMITS.maxCompletionTokens ? ['output_truncated_at_max_completion_tokens', ...v.errors] : v.errors;
          // Diagnosis without storing the whole invalid answer: its first 240 and last 160 characters (control characters removed).
          const rawText = (typeof ai.raw === 'string' ? ai.raw : JSON.stringify(ai.raw ?? null)).replace(/[\u0000-\u001f\u007f]+/g, ' ');
          validationErrors = [...validationErrors, 'raw_chars:' + rawText.length, 'raw_head:' + rawText.slice(0, 240), 'raw_tail:' + rawText.slice(-160)];
          await ai.record({ ...ai.meta, status: 'invalid_output' });
        }
        else { output = v.value; runStatus = output.status; await ai.record({ ...ai.meta, status: 'ok' }); }
        if (v.dropped && v.dropped.length) { droppedFindings = v.dropped; reason = `dropped ${v.dropped.length} finding(s) with invalid type: ${v.dropped.map((d) => d.type).join(',')}`; }
        if (v.trimmed && Object.keys(v.trimmed).length) {
          const t = Object.entries(v.trimmed).map(([k, n]) => `${n} ${k}`).join(', ');
          reason = (reason ? reason + '; ' : '') + `trimmed beyond the maxima (explanation only): ${t}`;
        }
      }
    }
    if (contractNote) reason = (reason ? reason + '; ' : '') + contractNote;
    if (degraded && (runStatus === 'model_disabled' || runStatus === 'completed')) reason = (reason ? reason + '; ' : '') + 'inputs_degraded: ' + Object.keys(raw.errors).join(',');
    if (trigger) reason = `trigger:${trigger.ref}; counterpart ${trigger.counterpart || 'unknown'}` + (reason ? '; ' + reason : '');
    else if (slotTag) reason = slotTag + (reason ? '; ' + reason : '');
    const finished = now();
    const sig = qualifySignal({ output, pkg, previous, runStatus });
    sig.valid_from_ts = finished;
    const k = GLM_ADJUST.strengthK[sig.strength] ?? 0;
    const wouldApply = ['UP', 'DOWN'].includes(sig.direction) ? (sig.direction === 'UP' ? 1 : -1) * k * GLM_ADJUST.referenceCap : 0;
    const sigRow = (h, s, would) => db.prepare(
      `INSERT OR IGNORE INTO glm_signals (signal_id, run_id, asset, horizon_hours, decision_cutoff_ts, valid_from_ts, valid_until_ts,
        direction, strength, eligibility, proposed_direction, proposed_strength, reasons_json, supporting_families_json,
        contradicting_families_json, supporting_refs_json, contradicting_refs_json, timesfm_ref, chronos_ref, models_live,
        would_apply, reference_cap, rule_version, created_ts) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).bind(`${runId}:${h}`, runId, 'BTC', h, cutoff, finished, cutoff + GLM_LIMITS.signalValidityMs, s.direction, s.strength ?? null,
      s.eligibility, s.proposed_direction ?? null, s.proposed_strength ?? null, JSON.stringify(s.reasons),
      JSON.stringify(s.supporting_families || []), JSON.stringify(s.contradicting_families || []),
      JSON.stringify(s.supporting_refs || []), JSON.stringify(s.contradicting_refs || []), s.timesfm_ref ?? null, s.chronos_ref ?? null,
      s.models_live ? 1 : 0, Math.round(would * 1e6) / 1e6, GLM_ADJUST.referenceCap, GLM_RULE_VERSION, finished);
    const noSignal12 = { direction: 'NO_SIGNAL', eligibility: 'NO_SIGNAL', reasons: [GLM_SCOPE.noSignalReasons[12]] };
    // rows read by the final write batch (index lookups of the UPDATE/INSERTs) are not known until it runs; they are
    // reported by d1_usage_daily for the invocation and returned in this function's result as final_batch_rows_read.
    const runUsage = { ...usage, d1_calls: usage.d1_calls + 1, d1_rows_written: usage.d1_rows_written + 2,
      reserved_neurons: ai.reserved_neurons ?? ai.meta?.reserved_neurons ?? 0, input_tokens: ai.meta?.input_tokens ?? null,
      output_tokens: ai.meta?.output_tokens ?? null, actual_neurons: ai.meta?.actual_neurons ?? null,
      chronos_fetch: chron.error || 'ok', package_bytes: pkg.prompt.bytes, trimmed: pkg.trimmed, coverage: pkg.coverage, quality: pkg.quality, wall_ms: finished - started,
      read_rows_bound: GLM_READ_ROWS_BOUND, trigger, dropped_findings: droppedFindings, contract, trigger_mode: flags.triggerMode,
      // Decision memory (glm-input-4): what this decision saw, by reference and hash. Written once with the run, never rewritten.
      decision_context: (technical || learning) ? {
        baseline: baseline ? { baseline_p_up: baseline.baseline_p_up, baseline_source: baseline.baseline_source, chosen_variant: baseline.chosen_variant ?? null } : null,
        technical: techContext(technical),
        learning: learning ? { available: learning.available, error: learning.error || undefined, version: GLM_LEARN_VERSION,
          ref: learning.context ? `learn:BTC:24:${cutoff}` : null, sample: learning.context ? learning.context.sample : null,
          example_signal_ids: learning.context ? learning.context.example_signal_ids : [], overall: learning.context ? learning.context.overall : null,
          same_trend_and_volatility: learning.context ? learning.context.same_trend_and_volatility : null,
          resolved_now: learning.resolved_now, pending: learning.pending ?? null } : null,
        forecasts: { timesfm_ref: pkg.items.find((i) => i.provenance_class === 'forecast_timesfm')?.ref ?? null,
          chronos_ref: pkg.items.find((i) => i.provenance_class === 'forecast_chronos')?.ref ?? null },
      } : undefined };
    // A forecast-triggered run writes signals only when the model actually answered; a skipped or failed trigger run is
    // recorded in glm_runs (status + reason) but never replaces the day's signal with a NO_SIGNAL that was not analysed.
    const writeSignals = !(trigger || slotTag) || (ai.status === 'answered' && output !== null);
    const fin = await db.batch([
      db.prepare(`UPDATE glm_runs SET finished_ts = ?, model = ?, status = ?, reason = ?, output_json = ?, validation_errors_json = ?, usage_json = ?
                  WHERE run_id = ?`).bind(finished, ai.counted ? GLM_MODEL : null, runStatus, reason, output ? JSON.stringify(output) : null,
        validationErrors ? JSON.stringify(validationErrors) : null, JSON.stringify(runUsage), runId),
      ...(writeSignals ? [sigRow(24, sig, wouldApply), sigRow(12, noSignal12, 0)] : []),
    ]);
    const finalRows = (fin || []).reduce((s, r) => s + (Number(r?.meta?.rows_read ?? 0) || 0), 0);
    return { status: runStatus, run_id: runId, signal: { direction: sig.direction, eligibility: sig.eligibility, reasons: sig.reasons },
      usage: { ...runUsage, final_batch_rows_read: finalRows, d1_rows_read_total: runUsage.d1_rows_read + finalRows } };
  } catch (e) {
    return { status: 'failed', reason: errText(e), usage };
  }
}

// Forecast-triggered GLM (owner change request 2026-11-21 §6; revised 2026-11-21 after the audit review, decisions 3-4).
// Every eligible TimesFM 2.5 / Chronos-2 BTC 24 h forecast issued in the last 36 h is its own trigger opportunity and gets
// its own glm_runs record (run, covered, skipped_budget). Runs LAST in the hourly chain, on the D1 queries baseline V2 and
// the collector left: it never defers them. Per invocation: 1 scan query, 1 budget-gate query, at most ONE model call,
// one batched marker write. A due forecast that does not fit this hour gets no marker and is offered again next hour
// (bounded by the 36 h freshness rule). A forecast skipped for budget is offered once more after the 00:00 UTC reset if
// still fresh. A run left 'started' for over an hour (invocation cut short) does not count. Never throws.
export const GLM_TRIGGER_RUN_QUERIES = 17;   // 14 + up to 3 for decision learning (read batch, context batch, outcome write)   // worst case D1 calls for one analysis (gate, package reads, run row, ledger, signal, markers)
export const GLM_TRIGGER_MAX_PER_PROVIDER = 4;

function glmMarkerInsert(db, { ref, cutoff, now, status, packageHash, reason, usage }) {
  return sha256Hex(ref + '|' + status).then((h) => db.prepare(`INSERT OR IGNORE INTO glm_runs (run_id, asset, decision_cutoff_ts, started_ts, finished_ts, package_hash, input_version, prompt_version,
    schema_version, status, reason, n_items, n_excluded, package_bytes, input_refs_json, missing_json, usage_json, rule_version) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .bind(`glm_${h.slice(0, 24)}_${cutoff}`, 'BTC', cutoff, now, now, packageHash, GLM_INPUT_VERSION, GLM_PROMPT_VERSION, GLM_SCHEMA_VERSION, status,
      reason, 0, 0, 0, '[]', '[]', JSON.stringify(usage || {}), GLM_RULE_VERSION));
}
async function glmWriteMarkers(db, rows) {
  if (!rows.length) return 0;
  const stmts = await Promise.all(rows.map((r) => glmMarkerInsert(db, r)));
  if (typeof db.batch === 'function') await db.batch(stmts); else for (const st of stmts) await st.run();
  return rows.length;
}
// Which forecasts still need an opportunity. Pure (exported for tests).
// Budget retry (owner decision 4, tightened 2026-11-21 after review): a forecast skipped for budget gets ONE more chance,
// and only when ALL of these hold, so an old backlog is never replayed after midnight:
//   - it is offered by the 07:00 daily run (allowRetry), never by the hourly trigger: the daily run owns the day's budget,
//     its package already holds every forecast issued before its cutoff, and the retry costs no extra model call;
//   - the budget skip was on an earlier UTC day than this cutoff, and it is the forecast's only record;
//   - it is still the newest forecast of its provider (a newer TimesFM / Chronos forecast supersedes it);
//   - it is at most GLM_RETRY_MAX_AGE_MS old at the cutoff (its 24 h forecast window has not passed).
export const GLM_RETRY_MAX_AGE_MS = 24 * H;
export function glmRetryEligible(c, cands, cutoff) {
  const newest = !cands.some((x) => x.source === c.source && x.forecast_ts > c.forecast_ts);
  return newest && cutoff - c.forecast_ts <= GLM_RETRY_MAX_AGE_MS;
}
export function glmDueForecasts(cands, marks, cutoff, now, { allowRetry = false } = {}) {
  const day = (ts) => new Date(ts).toISOString().slice(0, 10);
  return cands.filter((c) => {
    const mine = marks.filter((m) => Number(m.ts) >= c.forecast_ts && String(m.reason || '').startsWith(`trigger:${c.ref};`))
      .filter((m) => !(m.status === 'started' && now - Number(m.started_ts || m.ts) > H));   // interrupted run: not an opportunity
    if (!mine.length) return true;
    return allowRetry && mine.length === 1 && mine[0].status === 'skipped_budget' && day(Number(mine[0].ts)) < day(cutoff)
      && glmRetryEligible(c, cands, cutoff);
  });
}
async function glmTriggerScan(db, cutoff, fetchImpl) {
  const lo = cutoff - GLM_LIMITS.staleForecastMs;
  const scan = await db.prepare(`SELECT 'tfm' AS k, id, ts, NULL AS reason, NULL AS status, NULL AS started_ts FROM (SELECT id, ts FROM experiment_4_timesfm WHERE coin = 'BTC' AND horizon_hours = 24 AND ts <= ? AND ts >= ? ORDER BY ts DESC LIMIT ${GLM_TRIGGER_MAX_PER_PROVIDER})
    UNION ALL SELECT * FROM (SELECT 'seen' AS k, NULL AS id, decision_cutoff_ts AS ts, reason, status, started_ts FROM glm_runs WHERE asset = 'BTC' AND decision_cutoff_ts >= ? AND reason LIKE 'trigger:%' LIMIT 300)`)
    .bind(cutoff, lo, lo).all();
  const rows = (scan && scan.results) || [];
  const chron = await fetchChronosLedger(fetchImpl);
  const chr = chron.ledger && Array.isArray(chron.ledger.forecasts)
    ? chron.ledger.forecasts.filter((f) => f && f.coin === 'BTC' && Number(f.horizon_hours) === 24 && Number(f.issued_ts) <= cutoff && Number(f.issued_ts) >= lo)
      .sort((a, b) => Number(b.issued_ts) - Number(a.issued_ts)).slice(0, GLM_TRIGGER_MAX_PER_PROVIDER) : [];
  const cands = rows.filter((r) => r.k === 'tfm').map((t) => ({ source: 'timesfm', ref: `tfm:${t.id}`, forecast_ts: Number(t.ts) }))
    .concat(chr.map((f) => ({ source: 'chronos', ref: `chr:${f.id}`, forecast_ts: Number(f.issued_ts) })))
    .sort((a, b) => a.forecast_ts - b.forecast_ts);
  return { cands, marks: rows.filter((r) => r.k === 'seen'), chronos_error: chron.error || null };
}
const glmCounterpart = (c, cands, chronErr) => {
  const other = cands.filter((x) => x.source !== c.source).slice(-1)[0];
  return other ? `${other.source} ${other.ref} issued ${new Date(other.forecast_ts).toISOString()}`
    : `${c.source === 'timesfm' ? 'chronos' : 'timesfm'} missing${c.source === 'timesfm' && chronErr ? ' (' + chronErr + ')' : ''}`;
};

export async function glmForecastTrigger(env, deps = {}, { now = Date.now(), fetchImpl, queryBudget = Infinity } = {}) {
  const flags = glmFlags(env);
  if (!flags.signal || !flags.inference) return { ran: false, status: 'disabled' };
  if (queryBudget < 1) return { ran: false, status: 'deferred_d1_budget', reason: 'no D1 query left for the trigger scan this hour' };
  const db = env.DB;
  const cutoff = Math.floor(now / H) * H;
  // The 07:00 daily run fires in the same minute as this hourly chain (two cron invocations in parallel). Both may reach a
  // model call; the Neuron reservation is atomic, so the budget holds, but the hourly trigger could win the race and leave
  // the daily run without budget. In the daily run's hour the trigger therefore does nothing and writes nothing: the daily
  // run's package holds every forecast issued before 07:00 and records them as covered.
  if (new Date(cutoff).getUTCHours() === GLM_DAILY_HOUR_UTC) return { ran: false, status: 'daily_window', reason: 'the 07:00 daily run covers this hour' };
  // Scheduled hours (OD-23) have their own cron invocation (GLM_SCHEDULE_CRON, fresh D1 query budget): like 07:00, the
  // hourly chain does nothing there, so the two parallel invocations never race for the budget.
  if (glmRunHours(env).includes(new Date(cutoff).getUTCHours())) return { ran: false, status: 'scheduled_window', reason: 'the scheduled GLM run covers this hour' };
  try {
    const { cands, marks, chronos_error } = await glmTriggerScan(db, cutoff, fetchImpl || deps.fetchImpl || fetch);
    const due = glmDueForecasts(cands, marks, cutoff, now);   // hourly: new forecasts only, never budget retries
    if (!due.length) return { ran: false, status: 'nothing_due', candidates: cands.map((c) => c.ref), chronos_error };
    for (const c of due) c.counterpart = glmCounterpart(c, cands, chronos_error);
    if (queryBudget < 3) return { ran: false, status: 'deferred_d1_budget', due: due.map((c) => c.ref), reason: 'not enough D1 queries left for the budget gate' };
    const gate = await glmBudgetGate(db, deps, now);
    if (!gate.ok) {
      // every due forecast gets its own BUDGET_EXHAUSTED record, in one batched write
      await glmWriteMarkers(db, due.map((c) => ({ ref: c.ref, cutoff, now, status: 'skipped_budget', packageHash: `none:${c.ref}:${cutoff}`,
        reason: `trigger:${c.ref}; counterpart ${c.counterpart}; ${gate.reason}`, usage: { trigger: c, budget: gate } })));
      return { ran: false, status: 'skipped_budget', reason: gate.reason, trigger: due[0], recorded: due.map((c) => c.ref) };
    }
    if (queryBudget - 2 < GLM_TRIGGER_RUN_QUERIES) {
      return { ran: false, status: 'deferred_d1_budget', due: due.map((c) => c.ref), reason: `D1 queries left (${queryBudget - 2}) below one analysis (${GLM_TRIGGER_RUN_QUERIES}); offered again next hour` };
    }
    // one analysis: every due forecast was issued before this cutoff, so the same package holds all of them
    const lead = due[0];
    const r = await glmDailySignalRun(env, deps, { now: deps.now || (() => Date.now()), cutoffTs: cutoff, trigger: lead });
    // per_forecast (OD-25): every forecast ref is its own opportunity. Only this run's forecast is accounted for; the others
    // stay unmarked and are offered again by the next scheduled invocation. Never "covered" by another forecast's run.
    const covered = glmFlags(env).triggerMode === 'per_forecast' ? [] : (r.status === 'duplicate_package' ? due : due.slice(1));
    if (r.run_id && covered.length) {
      await glmWriteMarkers(db, covered.map((c) => ({ ref: c.ref, cutoff, now, status: 'duplicate_package', packageHash: `covered:${c.ref}:${cutoff}`,
        reason: `trigger:${c.ref}; counterpart ${c.counterpart}; covered by run ${r.run_id}`, usage: { trigger: c, covered_by: r.run_id } })));
    }
    return { ran: true, status: r.status, run_id: r.run_id || null, signal: r.signal || null, trigger: lead, covered: covered.map((c) => c.ref), usage: r.usage || null };
  } catch (e) {
    return { ran: false, status: 'failed', reason: errText(e) };
  }
}

// A scheduled run (OD-23) in the hourly chain: budget gate, one analysis at this hour's cutoff, then every forecast
// pending at the cutoff is recorded as covered by it (as the 07:00 run does). Deferred, without a record, when the
// D1 queries left do not cover one analysis. Never throws.
export async function glmScheduledRun(env, deps = {}, { cutoff, hour, now = Date.now(), fetchImpl, queryBudget = Infinity } = {}) {
  try {
    if (queryBudget - 2 < GLM_TRIGGER_RUN_QUERIES) {
      return { ran: false, status: 'deferred_d1_budget', reason: `D1 queries left (${queryBudget}) below one analysis (${GLM_TRIGGER_RUN_QUERIES + 2})` };
    }
    const perForecast = glmFlags(env).triggerMode === 'per_forecast';
    // per_forecast (OD-25): the oldest pending TimesFM / Chronos forecast gets this invocation's analysis. One inference per
    // invocation (D1 / CPU bounds): the other pending forecasts wait, unmarked, for the next scheduled hour. No new cron.
    let due = [];
    if (perForecast) {
      const scan = await glmTriggerScan(env.DB, cutoff, fetchImpl || deps.fetchImpl || fetch);
      due = glmDueForecasts(scan.cands, scan.marks, cutoff, now, { allowRetry: true });
      for (const c of due) c.counterpart = glmCounterpart(c, scan.cands, scan.chronos_error);
    }
    const gate = await glmBudgetGate(env.DB, deps, now);
    if (!gate.ok) {
      // budget exhausted: every pending forecast gets its own skipped_budget record (accounted individually); V2 is unaffected
      if (due.length) await glmWriteMarkers(env.DB, due.map((c) => ({ ref: c.ref, cutoff, now, status: 'skipped_budget', packageHash: `none:${c.ref}:${cutoff}`,
        reason: `trigger:${c.ref}; counterpart ${c.counterpart}; ${gate.reason}`, usage: { trigger: c, budget: gate } })));
      return { ran: false, status: 'skipped_budget', reason: `scheduled:${String(hour).padStart(2, '0')}; ${gate.reason}`, ...(due.length ? { recorded: due.map((c) => c.ref) } : {}) };
    }
    if (due.length) {
      const lead = due[0];
      const t = await glmDailySignalRun(env, deps, { now: deps.now || (() => Date.now()), cutoffTs: cutoff, trigger: lead });
      return { ran: !!(t && t.run_id && t.status !== 'duplicate_package'), status: t ? t.status : 'failed', run_id: (t && t.run_id) || null,
        signal: (t && t.signal) || null, origin: lead.source, trigger: lead.ref, slot: hour, pending: due.slice(1).map((c) => c.ref), covered: [],
        usage: (t && t.usage) || null, ...(t && t.reason ? { reason: t.reason } : {}) };
    }
    const r = await glmDailySignalRun(env, deps, { now: deps.now || (() => Date.now()), cutoffTs: cutoff, slot: hour });
    const covered = r && r.run_id && r.status !== 'duplicate_package'
      ? await glmRecordCoveredByDaily(env, deps, { cutoff, runId: r.run_id, now, fetchImpl }) : { recorded: 0 };
    return { ran: !!(r && r.run_id && r.status !== 'duplicate_package'), status: r ? r.status : 'failed', run_id: (r && r.run_id) || null,
      signal: (r && r.signal) || null, origin: 'scheduled', slot: hour, covered: covered.refs || [], usage: (r && r.usage) || null,
      ...(r && r.reason ? { reason: r.reason } : {}) };
  } catch (e) {
    return { ran: false, status: 'failed', reason: errText(e) };
  }
}

// The 07:00 daily run (own invocation and D1 budget) also stands for every trigger still pending at its cutoff: its package
// holds all forecasts issued before the cutoff, so each gets a 'covered' record. Guarantees every eligible forecast an
// analysis opportunity within 36 h even when the hourly chain never has room. Two D1 calls at most. Never throws.
export async function glmRecordCoveredByDaily(env, deps = {}, { cutoff, runId, now = Date.now(), fetchImpl } = {}) {
  try {
    if (!runId) return { recorded: 0 };
    // per_forecast (OD-25): a daily or scheduled analysis never closes a forecast trigger; each has its own run.
    if (glmFlags(env).triggerMode === 'per_forecast') return { recorded: 0, skipped: 'per_forecast' };
    const { cands, marks, chronos_error } = await glmTriggerScan(env.DB, cutoff, fetchImpl || deps.fetchImpl || fetch);
    const due = glmDueForecasts(cands, marks, cutoff, now, { allowRetry: true });   // the one place a budget retry happens
    for (const c of due) c.counterpart = glmCounterpart(c, cands, chronos_error);
    const n = await glmWriteMarkers(env.DB, due.map((c) => ({ ref: c.ref, cutoff, now, status: 'duplicate_package', packageHash: `covered:${c.ref}:${cutoff}`,
      reason: `trigger:${c.ref}; counterpart ${c.counterpart}; covered by daily run ${runId}`, usage: { trigger: c, covered_by: runId } })));
    return { recorded: n, refs: due.map((c) => c.ref) };
  } catch (e) {
    return { recorded: 0, error: errText(e) };
  }
}

// GLM's own allocation (an internal share, NOT proof of the account-wide remaining Neurons, which this Worker cannot read):
// today's committed Neurons in the ledger (actual when reconciled, else the reservation) plus one maximum-size call must
// fit under the GLM budget, and no account-allocation error (3036) may have been seen today.
export async function glmBudgetGate(db, deps, now) {
  const budget = Number(deps.budget) || 0;
  const pricing = deps.pricing && deps.pricing[GLM_MODEL];
  if (budget <= 0) return { ok: false, reason: 'BUDGET_EXHAUSTED: GLM daily Neuron budget is 0', budget };
  if (!pricing) return { ok: false, reason: 'BUDGET_EXHAUSTED: no Neuron pricing for the GLM model', budget };
  const day = new Date(now).toISOString().slice(0, 10);
  const maxCall = Math.ceil(((GLM_LIMITS.maxPromptBytes + 4096 + 256) * pricing.neurons_per_m_input + GLM_LIMITS.maxCompletionTokens * pricing.neurons_per_m_output) / 1e6 * 100) / 100;
  try {
    const r = await db.prepare("SELECT COALESCE(SUM(COALESCE(actual_neurons, reserved_neurons)), 0) AS used, MAX(CASE WHEN status = 'account_limited' THEN 1 ELSE 0 END) AS limited FROM sv2_ai_neurons WHERE day = ?").bind(day).first();
    const used = Number(r && r.used) || 0;
    if (r && Number(r.limited) === 1) return { ok: false, reason: 'BUDGET_EXHAUSTED: account free allocation reported exhausted today (3036)', budget, used };
    if (used + maxCall > budget) return { ok: false, reason: `BUDGET_EXHAUSTED: ${Math.round(used * 100) / 100} of ${budget} GLM Neurons used, one call needs up to ${maxCall}`, budget, used, max_call: maxCall };
    return { ok: true, budget, used, max_call: maxCall };
  } catch (e) {
    return { ok: false, reason: 'BUDGET_EXHAUSTED: GLM Neuron ledger cannot be read: ' + errText(e), budget };
  }
}

async function sha256Hex(text) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(text)));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Tick hook (BTC 24 h only reads the DB; other coin/horizons return NO_SIGNAL with zero queries). Never throws.
export async function glmTickAdjust(env, { coin, horizon, predictResult, selection, now = Date.now(), fetchImpl = fetch }) {
  const flags = glmFlags(env);
  if (!flags.tick) return null;
  try {
    if (!predictResult || predictResult.status !== 'ok' || predictResult.persisted !== true) return null;
    const base = headlineBaseline({ ...predictResult, selection });
    const predictionTs = Number(predictResult.ts);
    const common = { mode: flags.mode, rule_version: GLM_RULE_VERSION, baseline_p_up: base ? base.baseline_p_up : null,
      baseline_source: base ? base.baseline_source : null };
    if (!GLM_SCOPE.assets.includes(coin) || !GLM_SCOPE.horizons.includes(horizon)) {
      const r = computeAdjustment({ signal: null, baseline_p_up: base ? base.baseline_p_up : NaN, predictionTs, coin, horizonHours: horizon, influenceCap: flags.cap });
      return { ...common, signal_id: null, signal_status: 'NO_SIGNAL', adjustment: 0, would_apply_adjustment: 0, final_p_up: common.baseline_p_up, reason: r.reason };
    }
    if (!base || !Number.isFinite(predictionTs)) return { ...common, signal_id: null, signal_status: 'NO_SIGNAL', adjustment: 0, would_apply_adjustment: 0, final_p_up: common.baseline_p_up, reason: 'no_baseline' };
    const db = env.DB;
    const sigRes = await db.prepare(
      `SELECT signal_id, run_id, asset, horizon_hours, direction, strength, eligibility, valid_from_ts, valid_until_ts, supporting_refs_json FROM glm_signals
       WHERE asset = ? AND horizon_hours = ? AND decision_cutoff_ts <= ? ORDER BY decision_cutoff_ts DESC LIMIT 1`,
    ).bind(coin, horizon, predictionTs).all();
    const sig = (sigRes && sigRes.results && sigRes.results[0]) || null;
    const r0 = computeAdjustment({ signal: sig, baseline_p_up: base.baseline_p_up, predictionTs, coin, horizonHours: horizon, influenceCap: flags.cap, allowFlip: flags.allowFlip });
    // QUI-16 direct lanes (owner-selected weights, not validated; design doc d8753b798dd7 R3). Off unless GLM_TOTAL_CAP and a
    // lane cap are > 0: then this tick is exactly as before. Lane inputs are read point-in-time; an input or code failure
    // makes that lane contribute 0 and never blocks the GLM term.
    const lf = glmLaneFlags(env);
    let r = r0, lanes = null;
    if (lf.enabled) {
      const inputs = await glmLaneInputs(db, predictionTs);
      const recs = [
        foufiLane(inputs.foufi, predictionTs, lf.foufiCap),
        macrogeoLane(inputs.obs.macrogeo, predictionTs, lf.sourceCap),
        positioningLane(inputs.obs.hypefunding, inputs.obs.funding, predictionTs, lf.sourceCap),
      ];
      let regime = null;
      if (lf.regimeCap > 0) { regime = await glmRegimeInputs(db, predictionTs, base.baseline_p_up, lf.regimeCap, now, fetchImpl, lf.regimeDirections); recs.push(regime.lane); }
      const c = composeLanes({ baseline_p_up: base.baseline_p_up, g: r0.raw_term || 0, lanes: recs, totalCap: lf.totalCap, allowFlip: flags.allowFlip });
      lanes = { version: GLM_LANES_VERSION, weights: 'owner-selected 2026-12-03, not validated',
        caps: { foufi: lf.foufiCap, source: lf.sourceCap, total: c.total_cap, glm: r0.cap }, glm: { raw_term: r0.raw_term || 0, reason: r0.reason },
        lanes: recs, terms: c.terms, raw: c.raw, total: c.total, flip_capped: c.flip_capped, total_capped: c.total_capped, reason: c.reason,
        read_errors: inputs.errors.length ? inputs.errors : undefined };
      if (regime) await glmRegimeWrite(db, { coin, horizon, predictionTs, p0: base.baseline_p_up, baselineSource: base.baseline_source, chosenVariant: base.chosen_variant ?? null, regime, now, lanes });
      // reason stays one code the existing UI knows: the GLM reason when no lane moved p_up, otherwise the composition reason
      // (applied | applied_total_capped | applied_no_flip_capped). The GLM reason is always kept in lanes.glm.reason.
      r = { ...r0, applied: c.applied, final_p_up: c.final_p_up, reason: c.reason === 'no_lane_input' ? r0.reason : c.reason };
    }
    // Why: the model's own rationale and its top findings for the signal in force (one PK read, only when a signal applies).
    let explanation = null;
    if (sig && r.signal_status !== 'NO_SIGNAL') explanation = await glmExplanation(db, sig);
    const vals = [coin, horizon, predictionTs, base.baseline_p_up, base.baseline_source, base.chosen_variant ?? null,
      r.signal_status === 'NO_SIGNAL' ? null : (sig ? sig.signal_id : null), r.signal_status, r.would_apply, r.applied, r.cap,
      r.final_p_up, flags.mode, r.reason, GLM_RULE_VERSION, now];
    await db.prepare(
      `INSERT OR IGNORE INTO glm_adjustments (coin, horizon_hours, prediction_ts, baseline_p_up, baseline_source, chosen_variant, signal_id,
        signal_status, would_apply, applied, cap, final_p_up, mode, reason, rule_version, created_ts) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).bind(...vals).run();
    if (lanes) {
      // Per-lane audit (migration 0036, one row per tick, same key as glm_adjustments). An audit write failure (for example the
      // table is not created yet) never changes the adjustment: the ledger row above already holds baseline, applied and final.
      try {
        await db.prepare('INSERT OR IGNORE INTO glm_adjustment_lanes (coin, horizon_hours, prediction_ts, lanes_version, lanes_json, created_ts) VALUES (?,?,?,?,?,?)')
          .bind(coin, horizon, predictionTs, GLM_LANES_VERSION, JSON.stringify(lanes), now).run();
      } catch (e) {
        lanes.audit = /no such table/i.test(errText(e)) ? 'lanes_table_missing' : 'lanes_write_failed: ' + errText(e).slice(0, 120);
      }
    }
    return { ...common, signal_id: sig && r.signal_status !== 'NO_SIGNAL' ? sig.signal_id : null, signal_status: r.signal_status,
      direction: r.signal_status !== 'NO_SIGNAL' && sig ? sig.direction : null, strength: r.signal_status !== 'NO_SIGNAL' && sig ? sig.strength : null,
      adjustment: r.applied, would_apply_adjustment: r.would_apply, cap: r.cap, final_p_up: r.final_p_up, reason: r.reason, explanation,
      ...(lanes ? { lanes } : {}) };
  } catch (e) {
    return { mode: flags.mode, signal_status: 'NO_SIGNAL', adjustment: 0, error: errText(e) };
  }
}

// QUI-16 regime lane inputs at the tick (glm/regime.js). Two snapshots (1 d, 4 h) at the tick time from the memoised public
// candle source, then one bounded read of the learning rows: daily origins (origin = 1) in a directional state whose 24 h
// outcome resolved before the tick. Never throws. A failed snapshot makes the lane abstain; a failed learning read leaves
// the prior only (recorded in train_error).
export async function glmRegimeInputs(db, tickTs, p0, cap, now = Date.now(), fetchImpl = fetch, enabled = ['up', 'down']) {
  let st = null, fit = null, trainError = null, rows = [];
  try {
    const t = await glmTechnicalSnapshots(tickTs, fetchImpl, now);
    const by = Object.fromEntries((t.snapshots || []).map((s) => [s.timeframe, s]));
    st = regimeState(by['1d'] || null, by['4h'] || null);
  } catch (e) { st = { state: 'ineligible', reason: 'snapshot_error: ' + errText(e).slice(0, 80) }; }
  try {
    const res = await db.prepare('SELECT r.cell AS cell, r.p0 AS p0, r.b AS b, p.realized_up AS y FROM glm_regime r JOIN predictions p ON p.ts = r.prediction_ts AND p.horizon_hours = r.horizon_hours ' +
      "WHERE r.coin = 'BTC' AND r.horizon_hours = 24 AND r.origin = 1 AND r.state = 'directional' AND r.regime_version = ? " +
      'AND r.prediction_ts < ? AND p.realized_up IS NOT NULL AND p.resolved_ts < ? ' +
      'ORDER BY r.prediction_ts DESC LIMIT ' + GLM_REGIME_LIMITS.trainRows).bind(GLM_REGIME_VERSION, tickTs, tickTs).all();
    rows = ((res && res.results) || []).map((r) => ({ cell: r.cell, p0: Number(r.p0), b: r.b == null ? NaN : Number(r.b), y: Number(r.y) }));
  } catch (e) { trainError = /no such table/i.test(errText(e)) ? 'regime_table_missing' : 'train_read_failed: ' + errText(e).slice(0, 120); }
  fit = fitRegime(rows);
  const guard = directionGuard(rows, cap);
  const lane = regimeLane(st, p0, fit, cap, tickTs, { guard, enabled });
  return { lane: trainError ? { ...lane, train_error: trainError } : lane, state: st, fit, guard };
}

// One glm_regime row per tick (migration 0037). origin = 1 for the fixed daily origin (KPI v4): the first row of this regime
// version with the EARLIEST prediction_ts in the 09:00-10:00 UTC slot, in ANY state. DB-enforced (review c2a13224): after a
// write in the slot, one UPDATE sets origin = 1 on the slot's minimum prediction_ts and 0 on the others, so the result does not
// depend on write order (a delayed earlier row takes the origin back; a later row never takes it). Slot rows resolve 24 h
// later, so the move never touches a row that has trained anything. It is a learning sample only when its state is
// directional (the learning read filters on state). A write failure never changes the adjustment.
export async function glmRegimeWrite(db, { coin, horizon, predictionTs, p0, baselineSource = null, chosenVariant = null, regime, now, lanes }) {
  const D = 24 * H, day = Math.floor(predictionTs / D) * D;
  const s0 = day + GLM_REGIME_ORIGIN.slotStartH * H, s1 = day + GLM_REGIME_ORIGIN.slotEndH * H;
  // v2 (KPI v4): any state may be the origin; a missing or non-directional 09:00 origin is a visible coverage outcome.
  const canOrigin = predictionTs >= s0 && predictionTs < s1 ? 1 : 0;
  const l = regime.lane, st = regime.state || {};
  // Baseline provenance (review R5): p0 is the served headline baseline of this tick (same value and key as glm_adjustments).
  const detail = { version: GLM_REGIME_VERSION, baseline: { p0, source: baselineSource, chosen_variant: chosenVariant }, state: st, lane: l, fit: regime.fit, guard: regime.guard ?? null };
  try {
    await db.prepare('INSERT OR IGNORE INTO glm_regime (coin, horizon_hours, prediction_ts, regime_version, origin, state, cell, p0, b, term, train_n, detail_json, created_ts) ' +
      "VALUES (?,?,?,?, CASE WHEN ? = 1 AND NOT EXISTS (SELECT 1 FROM glm_regime WHERE coin = ? AND horizon_hours = ? AND regime_version = ? AND prediction_ts >= ? AND prediction_ts < ?) THEN 1 ELSE 0 END, ?,?,?,?,?,?,?,?)")
      .bind(coin, horizon, predictionTs, GLM_REGIME_VERSION, canOrigin, coin, horizon, GLM_REGIME_VERSION, s0, s1, st.state ?? null, st.cell ?? null, p0,
        l.b ?? null, l.term ?? 0, l.train_n ?? null, JSON.stringify(detail), now).run();
    if (canOrigin) {
      const slot = 'coin = ? AND horizon_hours = ? AND regime_version = ? AND prediction_ts >= ? AND prediction_ts < ?';
      await db.prepare(`UPDATE glm_regime SET origin = CASE WHEN prediction_ts = (SELECT MIN(prediction_ts) FROM glm_regime WHERE ${slot}) THEN 1 ELSE 0 END WHERE ${slot}`)
        .bind(coin, horizon, GLM_REGIME_VERSION, s0, s1, coin, horizon, GLM_REGIME_VERSION, s0, s1).run();
    }
  } catch (e) {
    lanes.regime_audit = /no such table/i.test(errText(e)) ? 'regime_table_missing' : 'regime_write_failed: ' + errText(e).slice(0, 120);
  }
}

// QUI-16 lane inputs at the tick (point-in-time, 2 bounded reads). Never throws: a failed read leaves that input null,
// so the lane abstains (fail-closed) and the error is kept in the audit record.
export async function glmLaneInputs(db, tickTs) {
  const out = { foufi: null, obs: { macrogeo: null, hypefunding: null, funding: null }, errors: [] };
  try {
    out.foufi = await db.prepare('SELECT video_id, published_ts, fetched_ts, transcript_status, summary_json FROM foufi_digest ' +
      'WHERE published_ts IS NOT NULL AND published_ts <= ? ORDER BY published_ts DESC LIMIT 1').bind(tickTs).first() || null;
  } catch (e) { out.errors.push('foufi:' + errText(e).slice(0, 120)); }
  try {
    const res = await db.prepare('SELECT slot_ts, source_id, status, score, observed_at, fetched_at FROM server_source_observations ' +
      "WHERE source_id IN ('macrogeo', 'hypefunding', 'funding') AND slot_ts <= ? AND slot_ts > ? ORDER BY slot_ts DESC LIMIT 9")
      .bind(tickTs, tickTs - 3 * H).all();
    for (const row of (res && res.results) || []) if (out.obs[row.source_id] === null) out.obs[row.source_id] = row;
  } catch (e) { out.errors.push('v1_sources:' + errText(e).slice(0, 120)); }
  return out;
}

// The explanation shown with an applied/candidate signal: rationale + up to 3 findings (claim, type, refs) and the
// supporting refs, all copied from the validated model output. Never throws; null when unavailable.
export async function glmExplanation(db, sig) {
  try {
    const row = await db.prepare('SELECT output_json FROM glm_runs WHERE run_id = ?').bind(sig.run_id).first();
    const out = row && row.output_json ? JSON.parse(row.output_json) : null;
    const h = out && Array.isArray(out.horizons) ? out.horizons[0] : null;
    if (!h) return null;
    return { run_id: sig.run_id, rationale: String(h.rationale || '').slice(0, 400),
      findings: (out.findings || []).slice(0, 3).map((f) => ({ type: f.type, claim: String(f.claim || '').slice(0, 240), refs: (f.refs || []).slice(0, 6) })),
      supporting_refs: (h.supporting_refs || []).slice(0, 10), uncertainty: out.uncertainty || null,
      technical_assessment: out.technical_assessment || null, learning_assessment: out.learning_assessment || null };
  } catch (_e) { return null; }
}

// Prospective evaluation (owner mandate 2026-11-20 §10): baseline V2 vs GLM-influenced V2 on resolved BTC 24 h ticks.
// Pure over the rows so it can be tested; the route reads at most 500 ledger rows joined to their predictions.
const brier = (p, y) => (p - y) * (p - y);
export function glmEvaluationSummary(rows) {
  const vb = (v) => (v == null || !Number.isFinite(v) ? null : v < 0.33 ? 'low_vol' : v < 0.67 ? 'mid_vol' : 'high_vol');
  const empty = () => ({ ticks: 0, resolved: 0, signal_ticks: 0, applied_ticks: 0, abstained_ticks: 0,
    hits_baseline: 0, hits_final: 0, brier_baseline: 0, brier_final: 0, false_activations: 0, helpful_activations: 0,
    abs_adjustment_sum: 0, max_abs_adjustment: 0 });
  const add = (g, r) => {
    g.ticks += 1;
    const adj = Number(r.applied) || 0;
    if (r.signal_status && r.signal_status !== 'NO_SIGNAL') g.signal_ticks += 1; else g.abstained_ticks += 1;
    if (adj !== 0) { g.applied_ticks += 1; g.abs_adjustment_sum += Math.abs(adj); g.max_abs_adjustment = Math.max(g.max_abs_adjustment, Math.abs(adj)); }
    if (r.realized_up === 0 || r.realized_up === 1) {
      const y = Number(r.realized_up), b = Number(r.baseline_p_up), f = Number(r.final_p_up);
      g.resolved += 1;
      if ((b >= 0.5 ? 1 : 0) === y) g.hits_baseline += 1;
      if ((f >= 0.5 ? 1 : 0) === y) g.hits_final += 1;
      g.brier_baseline += brier(b, y); g.brier_final += brier(f, y);
      if (adj !== 0) { if ((adj > 0 ? 1 : 0) === y) g.helpful_activations += 1; else g.false_activations += 1; }
    }
  };
  const fin = (g) => {
    const r4 = (x) => Math.round(x * 1e4) / 1e4;
    return { ticks: g.ticks, resolved: g.resolved, coverage: g.ticks ? r4(g.applied_ticks / g.ticks) : null,
      abstention: g.ticks ? r4(g.abstained_ticks / g.ticks) : null, signal_ticks: g.signal_ticks, applied_ticks: g.applied_ticks,
      directional_accuracy: { baseline: g.resolved ? r4(g.hits_baseline / g.resolved) : null, final: g.resolved ? r4(g.hits_final / g.resolved) : null },
      brier: { baseline: g.resolved ? r4(g.brier_baseline / g.resolved) : null, final: g.resolved ? r4(g.brier_final / g.resolved) : null },
      activations: { helpful: g.helpful_activations, false: g.false_activations },
      adjustment: { mean_abs: g.applied_ticks ? r4(g.abs_adjustment_sum / g.applied_ticks) : 0, max_abs: r4(g.max_abs_adjustment) } };
  };
  const all = empty(); const by = {};
  for (const r of rows || []) {
    add(all, r);
    for (const key of [`${r.coin}:${r.horizon_hours}`, `regime:${vb(r.volatility_percentile) || 'unknown'}`, `mode:${r.mode}`]) add(by[key] = by[key] || empty(), r);
  }
  const overall = fin(all);
  return { overall, groups: Object.fromEntries(Object.entries(by).map(([k, g]) => [k, fin(g)])),
    sufficient_for_claims: overall.resolved >= 30 && overall.applied_ticks >= 30,
    note: 'Prospective, resolved ticks only. No claim of improvement is valid before at least 30 resolved applied ticks.' };
}

export async function glmEvaluation(env, limit = 500) {
  const r = await env.DB.prepare(
    `SELECT a.coin, a.horizon_hours, a.prediction_ts, a.baseline_p_up, a.final_p_up, a.applied, a.signal_status, a.mode,
       p.realized_up, p.volatility_percentile
     FROM glm_adjustments a LEFT JOIN predictions p ON p.horizon_hours = a.horizon_hours AND p.ts = a.prediction_ts
     WHERE a.coin = ? AND a.horizon_hours = ? AND a.chosen_variant IS NOT 'staging_probe' ORDER BY a.prediction_ts DESC LIMIT ?`,
  ).bind('BTC', 24, limit).all();
  return glmEvaluationSummary(r.results || []);
}

// ---------- read-only research routes ----------

const JSON_HEADERS = { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300' };
function jparse(s, d = null) { if (s == null) return d; try { return JSON.parse(s); } catch { return d; } }

export async function glmStatus(env, nowTs = Date.now()) {
  const f = glmFlags(env);
  const model = String(env.GLM_MODEL || GLM_MODEL).trim();
  const out = {
    ok: true, versions: { input: GLM_INPUT_VERSION, prompt: GLM_PROMPT_VERSION, schema: GLM_SCHEMA_VERSION, rule: GLM_RULE_VERSION, model: GLM_MODEL },
    flags: { signal_enabled: f.signal, inference_enabled: f.inference, tick_hook_enabled: f.tick, influence_cap: f.cap, mode: f.mode,
      allow_flip: f.allowFlip, daily_neuron_budget: Number(env.GLM_DAILY_NEURONS || 0) || 0 },
    // OD-25: the contract in force per run (legacy versions above; compact versions below) and how forecast triggers are accounted.
    contract: { mode: f.contract, compact_hours_utc: glmCompactHours(env), compact_versions: { input: GLM_COMPACT.input, prompt: GLM_COMPACT.prompt, schema: GLM_COMPACT.schema },
      trigger_mode: f.triggerMode },
    scope: { assets: GLM_SCOPE.assets, horizons: GLM_SCOPE.horizons, run: '07:00 UTC daily', note: '12 h, ETH and LINK are NO_SIGNAL' },
    adjustment: { reference_cap: GLM_ADJUST.referenceCap, hard_max_cap: GLM_ADJUST.hardMaxCap, applied_cap: f.cap, no_flip: !f.allowFlip,
      persistence: 'UP/DOWN applies only when ELIGIBLE (same direction on two consecutive daily runs)', thresholds: 'provisional, not calibrated' },
    eligibility: GLM_ELIGIBILITY,
    blocker_codes: [...glmInferenceBlockers(), ...(f.inference ? [] : ['inference_disabled']), ...(f.tick ? [] : ['tick_hook_disabled'])],
    blockers: [
      ...(f.inference ? [] : ['inference disabled (GLM_INFERENCE_ENABLED != "1")']),
      ...(model === GLM_MODEL ? [] : ['GLM_MODEL is not the verified GLM model']),
      ...(f.tick ? [] : ['tick hook off (GLM_TICK_HOOK_ENABLED != "1"): adjustments not recorded yet']),
    ],
    last_run: null, counts: null,
  };
  try {
    const [last, cnt] = await env.DB.batch([
      env.DB.prepare('SELECT run_id, decision_cutoff_ts, started_ts, finished_ts, status, reason, model, n_items, n_excluded, package_bytes, usage_json FROM glm_runs WHERE asset = ? ORDER BY decision_cutoff_ts DESC LIMIT 1').bind('BTC'),
      env.DB.prepare("SELECT eligibility, COUNT(*) AS n FROM glm_signals WHERE asset = ? AND horizon_hours = 24 AND decision_cutoff_ts >= ? GROUP BY eligibility").bind('BTC', nowTs - 120 * 24 * H),
    ]);
    const l = (last.results || [])[0];
    out.last_run = l ? { ...l, usage: jparse(l.usage_json), usage_json: undefined } : null;
    out.counts = Object.fromEntries((cnt.results || []).map((r) => [r.eligibility, r.n]));
  } catch (e) { out.ok = false; out.error = 'glm tables unavailable: ' + errText(e); }
  return out;
}

export async function glmSignals(env, horizon, limit) {
  const r = await env.DB.prepare(
    `SELECT s.signal_id, s.run_id, s.horizon_hours, s.decision_cutoff_ts, s.valid_from_ts, s.valid_until_ts, s.direction, s.strength,
       s.eligibility, s.proposed_direction, s.proposed_strength, s.reasons_json, s.supporting_families_json, s.contradicting_families_json,
       s.supporting_refs_json, s.contradicting_refs_json, s.timesfm_ref, s.chronos_ref, s.models_live, s.would_apply, s.reference_cap,
       s.rule_version, r.status AS run_status, r.reason AS run_reason, r.output_json AS run_output_json
     FROM glm_signals s LEFT JOIN glm_runs r ON r.run_id = s.run_id
     WHERE s.asset = ? AND s.horizon_hours = ? ORDER BY s.decision_cutoff_ts DESC LIMIT ?`,
  ).bind('BTC', horizon, limit).all();
  return (r.results || []).map(({ run_output_json, ...x }) => ({
    ...x, why: glmWhy(jparse(run_output_json)), reasons: jparse(x.reasons_json, []), supporting_families: jparse(x.supporting_families_json, []),
    contradicting_families: jparse(x.contradicting_families_json, []), supporting_refs: jparse(x.supporting_refs_json, []),
    contradicting_refs: jparse(x.contradicting_refs_json, []),
    reasons_json: undefined, supporting_families_json: undefined, contradicting_families_json: undefined, supporting_refs_json: undefined, contradicting_refs_json: undefined,
  }));
}

// The model's own words for one run, copied from its validated output (display only): the 24 h rationale when it proposed
// a direction, plus its uncertainty, limitations and technical note, which also explain a no-conclusion run. Null when absent.
export function glmWhy(out) {
  if (!out || typeof out !== 'object') return null;
  const h = Array.isArray(out.horizons) ? out.horizons.find((x) => x && Number(x.horizon_hours) === 24) || out.horizons[0] : null;
  const ta = out.technical_assessment && typeof out.technical_assessment === 'object' ? out.technical_assessment : null;
  const why = { status: out.status || null, rationale: h && h.rationale ? String(h.rationale).slice(0, 400) : null,
    uncertainty: out.uncertainty ? String(out.uncertainty).slice(0, 20) : null,
    limitations: (Array.isArray(out.limitations) ? out.limitations : []).slice(0, 4).map((l) => String(l).slice(0, 200)),
    technical: ta && ta.note ? String(ta.note).slice(0, 200) : null };
  return why.rationale || why.limitations.length || why.technical ? why : null;
}

export async function glmRun(env, id) {
  const r = await env.DB.prepare('SELECT * FROM glm_runs WHERE run_id = ?').bind(id).first();
  if (!r) return null;
  return { ...r, input_refs: jparse(r.input_refs_json, []), missing: jparse(r.missing_json, []), output: jparse(r.output_json),
    validation_errors: jparse(r.validation_errors_json), usage: jparse(r.usage_json),
    input_refs_json: undefined, missing_json: undefined, output_json: undefined, validation_errors_json: undefined, usage_json: undefined };
}

// Baseline vs would-apply vs applied vs final, joined with the realized outcome once resolved (BTC 24 h).
export async function glmAdjustments(env, limit) {
  const r = await env.DB.prepare(
    `SELECT a.coin, a.horizon_hours, a.prediction_ts, a.baseline_p_up, a.baseline_source, a.chosen_variant, a.signal_id, a.signal_status,
       a.would_apply, a.applied, a.cap, a.final_p_up, a.mode, a.reason, a.rule_version, a.created_ts,
       p.target_ts, p.realized_up, p.resolved_ts
     FROM glm_adjustments a LEFT JOIN predictions p ON p.horizon_hours = a.horizon_hours AND p.ts = a.prediction_ts
     WHERE a.coin = ? AND a.horizon_hours = ? ORDER BY a.prediction_ts DESC LIMIT ?`,
  ).bind('BTC', 24, limit).all();
  return r.results || [];
}

// Every GLM run and trigger record (audit review 2026-11-21, P2-3): daily runs, forecast-triggered runs, covered and
// budget-skipped forecasts, newest first. Read-only, bounded (<= 50 rows), edge-cached like the other GLM routes.
export async function glmRuns(env, limit = 30) {
  const r = await env.DB.prepare(`SELECT run_id, decision_cutoff_ts, started_ts, finished_ts, status, reason, n_items, n_excluded, package_bytes, usage_json
    FROM glm_runs WHERE asset = 'BTC' ORDER BY decision_cutoff_ts DESC, started_ts DESC LIMIT ?`).bind(limit).all();
  return ((r && r.results) || []).map((x) => {
    let u = {}; try { u = JSON.parse(x.usage_json || '{}') || {}; } catch (_e) { u = {}; }
    const reason = String(x.reason || ''), m = reason.match(/^trigger:((tfm|chr):[^;]+);/);
    return { run_id: x.run_id, decision_cutoff_ts: x.decision_cutoff_ts, started_ts: x.started_ts, finished_ts: x.finished_ts, status: x.status,
      origin: m ? (m[2] === 'tfm' ? 'timesfm' : 'chronos') : /^scheduled:\d{2}/.test(reason) ? 'scheduled' : 'daily_0700', forecast_ref: m ? m[1] : null,
      covered_by: (reason.match(/covered by (?:daily )?run (glm_[0-9a-f]{24}_\d{13})/) || [])[1] || null,
      reason: reason.slice(0, 300), n_items: x.n_items, n_excluded: x.n_excluded, package_bytes: x.package_bytes,
      neurons: { reserved: u.reserved_neurons ?? null, actual: u.actual_neurons ?? null, input_tokens: u.input_tokens ?? null, output_tokens: u.output_tokens ?? null } };
  });
}

// Latest GLM technical interpretation: the newest run that recorded a decision context (glm-input-4), its validated
// technical / learning assessments, the qualified signal, and the newest BTC 24 h adjustment (baseline -> applied -> final).
export async function glmTechnicalLatest(env) {
  const db = env.DB;
  const runs = await db.prepare(`SELECT run_id, decision_cutoff_ts, finished_ts, status, reason, model, input_version, prompt_version, schema_version, rule_version, output_json, usage_json
      FROM glm_runs WHERE asset = 'BTC' ORDER BY decision_cutoff_ts DESC, started_ts DESC LIMIT 12`).all();
  // The outcome join is optional: if it fails (e.g. a reduced predictions schema), the ledger row is still shown.
  const adjSql = (join) => `SELECT a.prediction_ts, a.baseline_p_up, a.baseline_source, a.signal_id, a.signal_status, a.would_apply, a.applied, a.cap, a.final_p_up, a.mode, a.reason, a.rule_version
      ${join ? ', p.realized_up' : ''} FROM glm_adjustments a ${join ? 'LEFT JOIN predictions p ON p.horizon_hours = a.horizon_hours AND p.ts = a.prediction_ts' : ''}
      WHERE a.coin = 'BTC' AND a.horizon_hours = 24 ORDER BY a.prediction_ts DESC LIMIT 1`;
  let adj;
  try { adj = await db.prepare(adjSql(true)).all(); } catch (_e) { adj = await db.prepare(adjSql(false)).all(); }
  const rows = (runs.results || []).map((r) => ({ ...r, usage: jparse(r.usage_json, {}), output: jparse(r.output_json) }));
  const withCtx = rows.find((r) => r.usage && r.usage.decision_context) || null;
  const answered = rows.find((r) => r.output && r.usage && r.usage.decision_context) || null;
  let signal = null;
  if (answered) {
    const sg = await db.prepare('SELECT signal_id, direction, strength, eligibility, proposed_direction, proposed_strength, reasons_json, valid_from_ts, valid_until_ts FROM glm_signals WHERE signal_id = ?')
      .bind(answered.run_id + ':24').first();
    signal = sg ? { ...sg, reasons: jparse(sg.reasons_json, []), reasons_json: undefined } : null;
  }
  const brief = (r) => (r ? { run_id: r.run_id, decision_cutoff_ts: r.decision_cutoff_ts, finished_ts: r.finished_ts, status: r.status, reason: r.reason ? String(r.reason).slice(0, 240) : null,
    model: r.model, versions: { input: r.input_version, prompt: r.prompt_version, schema: r.schema_version, rule: r.rule_version } } : null);
  const h = answered && answered.output && Array.isArray(answered.output.horizons) ? answered.output.horizons[0] || null : null;
  return {
    latest_run: brief(rows[0] || null),
    context_run: brief(withCtx), decision_context: withCtx ? withCtx.usage.decision_context : null,
    interpretation_run: brief(answered),
    interpretation: answered ? { status: answered.output.status, direction: h ? h.direction : null, strength: h ? h.strength : null, rationale: h ? h.rationale : null,
      supporting_refs: h ? h.supporting_refs : [], contradicting_refs: h ? h.contradicting_refs : [],
      technical_assessment: answered.output.technical_assessment || null, learning_assessment: answered.output.learning_assessment || null,
      forecast_comparison: answered.output.forecast_comparison || null, findings: (answered.output.findings || []).slice(0, 6),
      uncertainty: answered.output.uncertainty || null, limitations: answered.output.limitations || [] } : null,
    interpretation_technical: answered ? answered.usage.decision_context.technical : null,
    signal,
    adjustment: (adj.results || [])[0] || null,
    flags: (() => { const f = glmFlags(env); return { mode: f.mode, influence_cap: f.cap, allow_flip: f.allowFlip, technical_input: f.technical, learning: f.learning }; })(),
    note: 'GLM scope is BTC 24 h. The adjustment moves the served BTC 24 h p_up only for ELIGIBLE signals, within the configured cap, never across 0.5.',
  };
}

// Response-quality telemetry (OD-25), read-only and bounded (one query, <= 200 rows of the run ledger, no migration): per contract
// (prompt version), how many runs reached the model, how many answers were valid / invalid (by cause) / no-conclusion, token and
// Neuron use, and the per-trigger accounting. First-attempt validity: there is no retry.
// Weekly GLM report (OD-28): per prompt version over the last `days` days of decision cutoffs, how often the model answered
// validly, how often it took a direction, how many proposals became eligible signals, and the hit rate of its resolved
// directional proposals with the sample label used everywhere else. Pure over the rows so it can be tested.
export function glmReportSummary({ runs = [], signals = [], outcomes = [], days, nowTs }) {
  const sig = new Map(signals.map((x) => [x.run_id, x])), out = new Map(outcomes.map((x) => [x.run_id, x]));
  const by = {};
  const blank = (pv) => ({ prompt_version: pv, runs: 0, model_calls: 0, completed: 0, no_conclusion: 0, invalid: 0, not_called: {},
    directional: 0, eligible: 0, resolved: 0, correct: 0, output_tokens: 0 });
  const add = (g, x) => {
    const u = jparse(x.usage_json, {}) || {};
    g.runs += 1;
    const called = u.input_tokens != null || ['completed', 'no_conclusion', 'insufficient_evidence', 'invalid_output'].includes(x.status);
    if (called) { g.model_calls += 1; g.output_tokens += Number(u.output_tokens) || 0; }
    if (x.status === 'completed') g.completed += 1;
    else if (x.status === 'no_conclusion' || x.status === 'insufficient_evidence') g.no_conclusion += 1;
    else if (x.status === 'invalid_output') g.invalid += 1;
    else g.not_called[x.status] = (g.not_called[x.status] || 0) + 1;
    const sg = sig.get(x.run_id);
    if (sg && (sg.proposed_direction === 'UP' || sg.proposed_direction === 'DOWN')) g.directional += 1;
    if (sg && sg.eligibility === 'ELIGIBLE') g.eligible += 1;
    const o = out.get(x.run_id);
    if (o && (o.evaluation === 'correct' || o.evaluation === 'incorrect')) { g.resolved += 1; if (o.evaluation === 'correct') g.correct += 1; }
  };
  const total = blank('all');
  for (const x of runs) { add(by[x.prompt_version || 'unknown'] || (by[x.prompt_version || 'unknown'] = blank(x.prompt_version || 'unknown')), x); add(total, x); }
  const r4 = (n, d) => (d ? Math.round((n / d) * 1e4) / 1e4 : null);
  const fin = (g) => ({ ...g, valid_rate: r4(g.completed + g.no_conclusion, g.model_calls), no_conclusion_rate: r4(g.no_conclusion, g.model_calls),
    directional_rate: r4(g.directional, g.model_calls), hit_rate: r4(g.correct, g.resolved), sample: sampleLabel(g.resolved),
    mean_output_tokens: g.model_calls ? Math.round(g.output_tokens / g.model_calls) : null });
  const all = fin(total);
  return { days, from_ts: nowTs - days * 24 * H, to_ts: nowTs, totals: all,
    by_prompt_version: Object.values(by).map(fin).sort((a, b) => String(b.prompt_version).localeCompare(String(a.prompt_version), 'en', { numeric: true })),
    reading: all.sample === 'usable' ? 'enough resolved directional decisions to compare hit rates between prompt versions'
      : `hit rate not yet meaningful: ${all.resolved} resolved directional decision${all.resolved === 1 ? '' : 's'} (needs 10 for a usable sample); judge the change by valid, no-conclusion and directional rates meanwhile`,
    note: 'Response validity and directional rate are not evidence of prediction accuracy. A decision resolves about 24 h after its validity window.' };
}
export async function glmReport(env, days = 7, nowTs = Date.now()) {
  const from = nowTs - days * 24 * H;
  const runs = await env.DB.prepare(`SELECT run_id, decision_cutoff_ts, status, prompt_version, usage_json FROM glm_runs
    WHERE asset = 'BTC' AND decision_cutoff_ts >= ? ORDER BY decision_cutoff_ts DESC LIMIT 500`).bind(from).all();
  const signals = await env.DB.prepare(`SELECT run_id, proposed_direction, direction, eligibility FROM glm_signals
    WHERE asset = 'BTC' AND horizon_hours = 24 AND decision_cutoff_ts >= ? LIMIT 500`).bind(from).all();
  let outcomes = { results: [] };
  try { outcomes = await env.DB.prepare(`SELECT run_id, evaluation FROM glm_decision_outcomes WHERE decision_cutoff_ts >= ? LIMIT 500`).bind(from).all(); }
  catch (_e) { /* outcome table absent: hit rates stay empty */ }
  return glmReportSummary({ runs: runs.results || [], signals: signals.results || [], outcomes: outcomes.results || [], days, nowTs });
}

export async function glmQuality(env, limit = 200) {
  const r = await env.DB.prepare(`SELECT decision_cutoff_ts, status, reason, prompt_version, schema_version, validation_errors_json, usage_json
    FROM glm_runs WHERE asset = 'BTC' ORDER BY decision_cutoff_ts DESC, started_ts DESC LIMIT ?`).bind(limit).all();
  const rows = (r && r.results) || [];
  const by = {};
  const trig = { timesfm: {}, chronos: {} };
  const bump = (o, k, n = 1) => { o[k] = (o[k] || 0) + n; };
  for (const x of rows) {
    const u = jparse(x.usage_json, {}) || {};
    const reason = String(x.reason || ''), m = reason.match(/^trigger:(tfm|chr):/);
    if (m) bump(trig[m[1] === 'tfm' ? 'timesfm' : 'chronos'], x.status);
    const key = `${x.prompt_version || 'unknown'}|${x.schema_version || 'unknown'}`;
    const g = by[key] || (by[key] = { prompt_version: x.prompt_version, schema_version: x.schema_version, runs: 0, model_calls: 0, valid: 0, no_conclusion: 0,
      invalid: 0, other_status: {}, invalid_by_cause: {}, patterns: {}, input_tokens: 0, output_tokens: 0, actual_neurons: 0, reserved_neurons: 0 });
    g.runs += 1;
    const called = u.input_tokens != null || ['completed', 'no_conclusion', 'invalid_output'].includes(x.status);
    if (called) {
      g.model_calls += 1; g.input_tokens += Number(u.input_tokens) || 0; g.output_tokens += Number(u.output_tokens) || 0;
      g.actual_neurons += Number(u.actual_neurons) || 0; g.reserved_neurons += Number(u.reserved_neurons) || 0;
    }
    if (x.status === 'completed') g.valid += 1;
    else if (x.status === 'no_conclusion' || x.status === 'insufficient_evidence' && called) g.no_conclusion += 1;
    else if (x.status === 'invalid_output') {
      const ve = jparse(x.validation_errors_json, []);
      g.invalid += 1; bump(g.invalid_by_cause, classifyInvalid(ve));
      // adjacent hourly runs often see the same evidence and fail the same way: count distinct failure patterns too
      const sig = (Array.isArray(ve) ? ve : []).filter((e) => typeof e === 'string' && !/^raw_(chars|head|tail):/.test(e))
        .map((e) => e.replace(/"[^"]*"/g, '""').replace(/\d+/g, '#')).sort().slice(0, 4).join(' | ') || 'unspecified';
      bump(g.patterns, sig);
    }
    else bump(g.other_status, x.status);
  }
  const groups = Object.values(by).map(({ patterns, ...g }) => ({ ...g, distinct_invalid_patterns: Object.keys(patterns).length,
    top_invalid_patterns: Object.entries(patterns).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([pattern, count]) => ({ pattern: pattern.slice(0, 300), count })), actual_neurons: Math.round(g.actual_neurons * 100) / 100, reserved_neurons: Math.round(g.reserved_neurons * 100) / 100,
    first_attempt_validity: g.model_calls ? Math.round((g.valid + g.no_conclusion) / g.model_calls * 1e4) / 1e4 : null }));
  // Impact funnel (read-only, two more bounded reads): where GLM's influence is lost between a run and a served prediction.
  let funnel = null;
  try {
    const sg = await env.DB.prepare(`SELECT direction, eligibility, reasons_json FROM glm_signals WHERE asset = 'BTC' AND horizon_hours = 24
      ORDER BY decision_cutoff_ts DESC, rowid DESC LIMIT ?`).bind(limit).all();
    const ad = await env.DB.prepare(`SELECT applied, reason FROM glm_adjustments WHERE coin = 'BTC' AND horizon_hours = 24 ORDER BY prediction_ts DESC LIMIT ?`).bind(limit).all();
    const S = (sg && sg.results) || [], A = (ad && ad.results) || [];
    const dir = {}, elig = {}, why = {}, adjWhy = {};
    for (const x of S) {
      bump(dir, x.direction || 'unknown'); bump(elig, x.eligibility || 'unknown');
      if (x.direction === 'NO_SIGNAL' || (x.eligibility === 'CANDIDATE')) { const r = (jparse(x.reasons_json, []) || [])[0] || 'unspecified'; bump(why, r); }
    }
    for (const x of A) bump(adjWhy, x.reason || 'unspecified');
    const top = (o) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([reason, count]) => ({ reason, count }));
    funnel = { signals: S.length, by_direction: dir, by_eligibility: elig, top_signal_reasons: top(why),
      served_ticks: A.length, applied_ticks: A.filter((x) => Number(x.applied) !== 0).length, tick_reasons: top(adjWhy),
      note: 'run -> valid answer -> directional signal -> CANDIDATE -> ELIGIBLE (same direction a day earlier) -> applied tick; the cap and persistence are unchanged' };
  } catch (_e) { funnel = null; }
  return { rows_read: rows.length, limit, note: 'validity = completed or no_conclusion answers / model calls; there is no retry, repair or second model', by_contract: groups, triggers: trig, impact_funnel: funnel };
}

export async function handleGlmRoutes(request, env, url, corsHeaders = {}) {
  if (!url.pathname.startsWith('/api/glm/')) return null;
  if (request.method !== 'GET') return new Response(JSON.stringify({ ok: false, error: 'method not allowed' }), { status: 405, headers: { ...corsHeaders, ...JSON_HEADERS } });
  const int = (k, d, lo, hi) => Math.max(lo, Math.min(hi, parseInt(url.searchParams.get(k) || String(d), 10) || d));
  let key, compute;
  if (url.pathname === '/api/glm/status') { key = '/api/glm/status'; compute = () => glmStatus(env); }
  else if (url.pathname === '/api/glm/signals') {
    const h = int('horizon', 24, 12, 24) === 12 ? 12 : 24; const lim = int('limit', 14, 1, 30);
    key = `/api/glm/signals?horizon=${h}&limit=${lim}`; compute = async () => ({ ok: true, horizon_hours: h, signals: await glmSignals(env, h, lim) });
  } else if (url.pathname === '/api/glm/run') {
    const id = String(url.searchParams.get('id') || '');
    if (!/^glm_[0-9a-f]{24}_\d{13}$/.test(id)) return new Response(JSON.stringify({ ok: false, error: 'invalid id' }), { status: 400, headers: { ...corsHeaders, ...JSON_HEADERS } });
    key = `/api/glm/run?id=${id}`; compute = async () => { const run = await glmRun(env, id); return run ? { ok: true, run } : { ok: false, error: 'not found' }; };
  } else if (url.pathname === '/api/glm/adjustments') {
    const lim = int('limit', 24, 1, 60);
    key = `/api/glm/adjustments?limit=${lim}`; compute = async () => ({ ok: true, adjustments: await glmAdjustments(env, lim) });
  } else if (url.pathname === '/api/glm/runs') {
    const lim = int('limit', 30, 1, 50);
    key = `/api/glm/runs?limit=${lim}`; compute = async () => ({ ok: true, runs: await glmRuns(env, lim) });
  } else if (url.pathname === '/api/glm/technical') {
    key = '/api/glm/technical'; compute = async () => ({ ok: true, ...(await glmTechnicalLatest(env)) });
  } else if (url.pathname === '/api/glm/learning') {
    const lim = int('limit', 30, 1, 50);
    key = `/api/glm/learning?limit=${lim}`;
    compute = async () => { try { return { ok: true, learning: await glmLearningSummary(env, { limit: lim }) }; }
      catch (e) { return { ok: true, learning: null, unavailable: 'decision outcome table not available yet: ' + errText(e) }; } };
  } else if (url.pathname === '/api/glm/decision') {
    const id = String(url.searchParams.get('id') || '');
    if (!/^glm_[0-9a-f]{24}_\d{13}:(12|24)$/.test(id)) return new Response(JSON.stringify({ ok: false, error: 'invalid id' }), { status: 400, headers: { ...corsHeaders, ...JSON_HEADERS } });
    key = `/api/glm/decision?id=${id}`; compute = async () => { const d = await glmDecisionDetail(env, id); return d ? { ok: true, decision: d } : { ok: false, error: 'not found' }; };
  } else if (url.pathname === '/api/glm/quality') {
    const lim = int('limit', 200, 20, 200);
    key = `/api/glm/quality?limit=${lim}`; compute = async () => ({ ok: true, quality: await glmQuality(env, lim) });
  } else if (url.pathname === '/api/glm/report') {
    const days = int('days', 7, 1, 30);
    key = `/api/glm/report?days=${days}`; compute = async () => ({ ok: true, report: await glmReport(env, days) });
  } else if (url.pathname === '/api/glm/evaluation') {
    key = '/api/glm/evaluation'; compute = async () => ({ ok: true, evaluation: await glmEvaluation(env) });
  } else return new Response(JSON.stringify({ ok: false, error: 'not found' }), { status: 404, headers: { ...corsHeaders, ...JSON_HEADERS } });
  try {
    const edge = typeof caches !== 'undefined' && caches.default ? caches.default : null;
    const cacheKey = new Request(`${url.origin}${key}`, { method: 'GET' });
    if (edge) { const hit = await edge.match(cacheKey); if (hit) return new Response(hit.body, { headers: { ...corsHeaders, ...JSON_HEADERS, 'X-GLM-Cache': 'edge' } }); }
    const body = JSON.stringify(await compute());
    if (edge) { try { await edge.put(cacheKey, new Response(body, { headers: JSON_HEADERS })); } catch (_e) { /* cache is best effort */ } }
    return new Response(body, { headers: { ...corsHeaders, ...JSON_HEADERS } });
  } catch (e) {
    return new Response(JSON.stringify({ ok: false, error: 'glm data unavailable', detail: errText(e) }), { status: 503, headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
  }
}

// ---------- staging-only qualification probes (GLM_STAGING_PROBES = "1" exists only in wrangler.staging.toml) ----------

export function glmStagingProbesEnabled(env) { return String(env.GLM_STAGING_PROBES ?? '0') === '1'; }

// D1 wrapper that counts calls and the rows D1 itself reports (meta.rows_read / rows_written) for one measured step.
function countingDb(db, c) {
  const note = (r) => { c.rows_read += Number(r?.meta?.rows_read ?? 0) || 0; c.rows_written += Number(r?.meta?.rows_written ?? 0) || 0; };
  const wrap = (st) => ({
    __inner: st,
    bind: (...a) => wrap(st.bind(...a)),
    all: async (...a) => { c.calls += 1; const r = await st.all(...a); note(r); return r; },
    run: async (...a) => { c.calls += 1; const r = await st.run(...a); note(r); return r; },
    first: async (...a) => { c.calls += 1; c.first_calls += 1; return st.first(...a); },   // first() carries no meta
  });
  return { prepare: (sql) => wrap(db.prepare(sql)),
    batch: async (stmts) => { c.calls += 1; const rs = await db.batch(stmts.map((s) => (s && s.__inner ? s.__inner : s))); for (const r of rs || []) note(r); return rs; } };
}

// Tick-hook probe on a SYNTHETIC BTC 24 h prediction (marked chosen_variant 'staging_probe'), run twice to prove
// idempotency, plus an out-of-scope call (ETH) that must cost zero queries. Measures D1 calls/rows per call. Shadow only:
// the cap is forced to 0 here whatever the environment says. Never available outside staging.
export async function glmTickProbe(env, { now = Date.now(), baseline_p_up = 0.5 } = {}) {
  if (!glmStagingProbesEnabled(env)) return { ok: false, skipped: true, reason: 'GLM_STAGING_PROBES is not "1" (staging only)' };
  const predictionTs = Math.floor(now / 60000) * 60000;
  const pr = { status: 'ok', persisted: true, ts: predictionTs, p_up: 0.5, synthetic: true };
  const sel = { ok: true, chosen_variant: 'staging_probe', cycle_p_up: baseline_p_up };
  const measure = async (coin) => {
    const c = { calls: 0, first_calls: 0, rows_read: 0, rows_written: 0 };
    const penv = { ...env, DB: countingDb(env.DB, c), GLM_TICK_HOOK_ENABLED: '1', GLM_INFLUENCE_CAP: '0' };
    const t0 = Date.now();
    const glm = await glmTickAdjust(penv, { coin, horizon: 24, predictResult: pr, selection: sel, now });
    return { glm, d1: c, wall_ms: Date.now() - t0 };   // wall time includes I/O; Workers CPU time is not observable here
  };
  try {
    const first = await measure('BTC');
    const second = await measure('BTC');
    const eth = await measure('ETH');
    const row = await env.DB.prepare('SELECT COUNT(*) AS n FROM glm_adjustments WHERE coin = ? AND horizon_hours = ? AND prediction_ts = ?')
      .bind('BTC', 24, predictionTs).first();
    const ledgerRows = row ? Number(row.n) : null;
    const baselineKept = first.glm && first.glm.final_p_up === baseline_p_up && first.glm.adjustment === 0;
    const ok = !!first.glm && ledgerRows === 1 && second.d1.rows_written === 0 && eth.d1.calls === 0 && baselineKept;
    return { ok, synthetic: true, prediction_ts: predictionTs, baseline_p_up, first, second, out_of_scope_eth: eth,
      ledger_rows_for_ts: ledgerRows, idempotent: second.d1.rows_written === 0 && ledgerRows === 1, baseline_unchanged: baselineKept,
      note: 'synthetic staging prediction; shadow cap forced to 0; wall_ms includes D1 latency, not CPU' };
  } catch (e) {
    return { ok: false, error: errText(e) };
  }
}
