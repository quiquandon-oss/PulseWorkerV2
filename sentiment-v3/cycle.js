// Sentiment V3 (CMC-augmented): scheduled cycle, hourly CMC refresh and read-only routes (docs/SENTIMENT_V3_CMC.md, OD-26).
//
// Runs in the GLM_SCHEDULE_CRON invocation (its own D1/subrequest budget; never in the hourly V2 chain), AFTER the scheduled V2
// GLM analysis when one runs that hour, so V3 can never defer, delay or starve V1, V2, the predictions tick or the V2 GLM.
//   1. V3 decisions: the stored sv2-1.1.0 results newer than the last V3 result (oldest first, at most SV3_MAX_CATCH_UP; the
//      first run takes only the newest: no back-filled history). CMC data = the newest cmc_snapshots row per dataset fetched AT
//      OR BEFORE the decision (no look-ahead). Writes only sentiment_v3_results (migration 0035), INSERT OR IGNORE.
//   2. Optional V3 GLM judgement (sv3-glm-0.2) for the newest decision: Workers AI, the shared atomic sv2_ai_neurons ledger,
//      inside the existing GLM_DAILY_NEURONS budget AND V3's own sub-cap SV3_GLM_DAILY_NEURONS, in the same single statement.
//   3. CMC refresh through cmc/api.js getDataset (the audited path: TTL cache, atomic credit reservation before every attempt,
//      300/day and 9,000/month ceilings, snapshots with hash and provenance), so the NEXT decisions have fresh snapshots.
// V1, V2, predictions, selection, calibration and the V2 GLM never read sentiment_v3_results.

import { getDataset, historyParams, CMC_RANGES, checkRateLimit } from '../cmc/api.js';
import { cmcConfig, CMC_ATTRIBUTION, CMC_ATTRIBUTION_TEXT, CMC_ATTRIBUTION_URL } from '../cmc/client.js';
import { SNAP_COLS, parseSnap } from '../cmc/store.js';
import { GLM_MODEL } from '../glm/contract.js';
import { SV3_VERSION, SV3_BASE_V2_VERSION, SV3_GLM_VERSION, SV3_ASSET, SV3_CMC_DATASETS, SV3_SOURCES, SV3_NEW_FAMILIES, SV3_GLM_VALID_MS, SV3_GLM_SYSTEM,
  sv3Compute, sv3ForecastResearch, sv3GlmPackage, sv3ValidateGlm, sv3GlmFor, sv3ParseV2Row } from './engine.js';

export const SV3_MAX_CATCH_UP = 3;
export const SV3_CYCLE_QUERIES = 5;            // state batch, pending read, snapshot batch, insert batch, + 1 slack
export const SV3_GLM_QUERIES = 3;              // atomic reservation, slot read, settlement
export const SV3_FETCH_QUERIES_PER_DATASET = 5; // getDataset worst case: snapshot read, reservation, settlement batch, snapshot write, prune
export const SV3_GLM_PROMPT_VERSION = 'sv3-glm-prompt-2'; // 2: asks for a short rationale
const SV3_GLM_MAX_OUTPUT_TOKENS = 600;
const SV3_GLM_TEMPLATE_TOKENS = 256;
const SV3_GLM_MODEL_TAG = (model) => `sv3:${model}`;   // ledger rows of V3 are told apart from V2's by this model tag

export function sv3Enabled(env) { return String((env && env.SV3_ENABLED) || '0') === '1'; }
export function sv3GlmBudget(env) {
  const n = Number((env && env.SV3_GLM_DAILY_NEURONS) || '0');
  return String((env && env.SV3_GLM_ENABLED) || '0') === '1' && Number.isFinite(n) && n > 0 ? Math.min(n, 1000) : 0;
}
function glmGlobalBudget(env) { const n = Number((env && env.GLM_DAILY_NEURONS) || '0'); return Number.isFinite(n) && n > 0 ? Math.min(n, 5000) : 0; }

const SV3_INSERT_SQL = 'INSERT OR IGNORE INTO sentiment_v3_results (asset, decision_ts, calc_version, base_calc_version, status, degraded_reason, ' +
  'sentiment_score, sentiment_class, confidence, evidence_coverage, v2_sentiment_score, enhanced_score, market_regime, regime_json, event_intensity, ' +
  'event_json, predictive_json, family_json, cmc_json, forecast_json, supporting_ids_json, contradicting_ids_json, missing_json, ai_model, ai_status, ' +
  'ai_json, usage_json, created_ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';
const V2_COLS = 'decision_ts, calc_version, status, degraded_reason, sentiment_score, confidence, evidence_coverage, market_regime, regime_json, ' +
  'event_intensity, event_json, predictive_json, family_json, supporting_ids_json, contradicting_ids_json, missing_json';
// Neuron reservation: the shared daily total stays within GLM_DAILY_NEURONS AND V3's own rows stay within SV3_GLM_DAILY_NEURONS.
const SV3_GLM_RESERVE_SQL = "INSERT INTO sv2_ai_neurons (day, reserved_ts, model, reserved_neurons, slot, status) " +
  "SELECT ?, ?, ?, ?, COALESCE((SELECT MAX(slot) FROM sv2_ai_neurons WHERE day = ?), 0) + 1, 'reserved' " +
  "WHERE (SELECT COALESCE(SUM(COALESCE(actual_neurons, reserved_neurons)), 0) FROM sv2_ai_neurons WHERE day = ?) + ? <= ? " +
  "AND (SELECT COALESCE(SUM(COALESCE(actual_neurons, reserved_neurons)), 0) FROM sv2_ai_neurons WHERE day = ? AND model = ?) + ? <= ?";

function counting(db, counter) {
  if (!db) return db;
  const wrap = (st) => ({ ...st, __d1Statement: st.__d1Statement || st, bind: (...a) => wrap(st.bind(...a)),
    first: (...x) => { counter.n++; return st.first(...x); }, all: (...x) => { counter.n++; return st.all(...x); },
    run: (...x) => { counter.n++; return st.run(...x); }, raw: (...x) => { counter.n++; return st.raw(...x); } });
  return { ...db, prepare: (sql) => wrap(db.prepare(sql)),
    batch: (stmts) => { counter.n++; return db.batch(stmts.map((s) => (s && s.__d1Statement ? s.__d1Statement : s))); } };
}

const errText = (e) => String((e && e.message) || e).slice(0, 160);

export function sv3Row(r, ai, usage, now) {
  const fr = r.forecast_research || null;
  return [r.asset, r.decision_ts, r.calc_version, r.base_calc_version, r.status, r.degraded_reason, r.sentiment_score, r.sentiment_class, r.confidence,
    r.evidence_coverage, r.v2_sentiment_score, fr && Number.isFinite(fr.enhanced_score) ? fr.enhanced_score : null, r.market_regime,
    JSON.stringify(r.regime || {}), r.event_intensity, JSON.stringify(r.events || {}), JSON.stringify(r.predictive || {}),
    JSON.stringify({ families: r.families, composite_before_events: r.composite_before_events ?? null, agreement: r.agreement ?? null,
      new_families: SV3_NEW_FAMILIES, v2_status: r.v2_status }),
    JSON.stringify(r.cmc || {}), JSON.stringify(fr || {}), JSON.stringify(r.supporting_ids || []), JSON.stringify(r.contradicting_ids || []),
    JSON.stringify(r.missing || {}), ai ? ai.model || null : null, ai ? ai.status : 'disabled',
    JSON.stringify(ai ? { version: SV3_GLM_VERSION, prompt_version: ai.prompt_version || null, reason: ai.reason || null, output: ai.output || null,
      signal: ai.signal || null, reserved_neurons: ai.reserved_neurons ?? null, actual_neurons: ai.actual_neurons ?? null,
      input_tokens: ai.input_tokens ?? null, output_tokens: ai.output_tokens ?? null, package_sha256: ai.package_sha256 || null } : {}),
    JSON.stringify(usage || {}), now];
}

async function sha256(text) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(text)));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// One V3 GLM call. deps: { pricing } (worker's SV2_AI_PRICING). Never throws; never retries; never another provider.
export async function sv3RunGlm(env, db, pkg, allowedIds, { now, pricing }) {
  const budget = sv3GlmBudget(env), global = glmGlobalBudget(env);
  const model = String(env.GLM_MODEL || GLM_MODEL);
  if (!budget) return { status: 'disabled', model: null, reason: 'SV3_GLM_ENABLED is not "1" or SV3_GLM_DAILY_NEURONS is 0' };
  if (!global) return { status: 'disabled', model: null, reason: 'GLM_DAILY_NEURONS is 0' };
  const price = pricing && pricing[model];
  if (!price) return { status: 'unpriced_model', model, reason: 'no Neuron pricing for this model: refused' };
  if (!env.AI || typeof env.AI.run !== 'function') return { status: 'unavailable', model, reason: 'Workers AI binding unavailable' };
  const user = JSON.stringify(pkg);
  const bytes = new TextEncoder().encode(SV3_GLM_SYSTEM).length + new TextEncoder().encode(user).length;
  const estimate = Math.ceil(((bytes + SV3_GLM_TEMPLATE_TOKENS) * price.neurons_per_m_input + SV3_GLM_MAX_OUTPUT_TOKENS * price.neurons_per_m_output) / 1e6 * 100) / 100;
  const day = new Date(now).toISOString().slice(0, 10), tag = SV3_GLM_MODEL_TAG(model);
  const trace = { prompt_version: SV3_GLM_PROMPT_VERSION, package_sha256: await sha256(user) };
  let slot = null;
  try {
    const r = await db.prepare(SV3_GLM_RESERVE_SQL).bind(day, now, tag, estimate, day, day, estimate, global, day, tag, estimate, budget).run();
    if (!(r && r.meta && Number(r.meta.changes) > 0)) return { status: 'quota_guard', model, ...trace, reason: `budget would be exceeded (V3 ${budget}/day, shared ${global}/day; this call reserves ${estimate})` };
    const s = await db.prepare('SELECT slot FROM sv2_ai_neurons WHERE rowid = ?').bind(r.meta.last_row_id).first();
    slot = s ? Number(s.slot) : null;
  } catch (e) { return { status: 'quota_guard', model, ...trace, reason: 'reservation failed: ' + errText(e) }; }
  const record = async (u) => {
    if (slot === null) return;
    try { await db.prepare('UPDATE sv2_ai_neurons SET input_tokens = ?, output_tokens = ?, actual_neurons = ?, status = ? WHERE day = ? AND slot = ?')
      .bind(u.input_tokens ?? null, u.output_tokens ?? null, u.actual_neurons ?? null, u.status, day, slot).run(); } catch { /* the reservation still bounds the budget */ }
  };
  let raw;
  try {
    raw = await env.AI.run(model, { messages: [{ role: 'system', content: SV3_GLM_SYSTEM }, { role: 'user', content: user }],
      max_completion_tokens: SV3_GLM_MAX_OUTPUT_TOKENS, temperature: 0, chat_template_kwargs: { enable_thinking: false }, response_format: { type: 'json_object' } });
  } catch (e) {
    const msg = String((e && e.message) || e);
    const status = /3036|daily free allocation|neurons/i.test(msg) ? 'account_limited' : /3040|\b429\b|rate.?limit|capacity/i.test(msg) ? 'rate_limited' : 'error';
    await record({ status });
    return { status, model, ...trace, reserved_neurons: estimate, reason: msg.slice(0, 200) };
  }
  const usage = raw && raw.usage ? raw.usage : null;
  const inTok = usage ? Number(usage.prompt_tokens) : null, outTok = usage ? Number(usage.completion_tokens) : null;
  const actual = Number.isFinite(inTok) && Number.isFinite(outTok) ? Math.round((inTok * price.neurons_per_m_input + outTok * price.neurons_per_m_output) / 1e6 * 1000) / 1000 : null;
  const meta = { reserved_neurons: estimate, input_tokens: Number.isFinite(inTok) ? inTok : null, output_tokens: Number.isFinite(outTok) ? outTok : null, actual_neurons: actual };
  let obj = raw && typeof raw === 'object' && 'response' in raw ? raw.response
    : raw && raw.choices && raw.choices[0] && raw.choices[0].message ? raw.choices[0].message.content : raw;
  if (typeof obj === 'string') {
    try { obj = JSON.parse(obj.trim().replace(/^```(?:json)?\s*/, '').replace(/```$/, '').trim()); }
    catch { await record({ ...meta, status: 'invalid_output' }); return { status: 'invalid_output', model, ...trace, ...meta, reason: 'output is not JSON' }; }
  }
  const v = sv3ValidateGlm(obj, allowedIds);
  if (!v.ok) { await record({ ...meta, status: 'invalid_output' }); return { status: 'invalid_output', model, ...trace, ...meta, reason: v.errors.slice(0, 3).join('; ') }; }
  await record({ ...meta, status: 'ok' });
  return { status: 'ok', model, ...trace, ...meta, output: v.value };
}

// Snapshot as of t for every V3 dataset and every decision, in ONE D1 batch (one query).
async function snapshotsAsOf(db, times) {
  const stmts = [];
  for (const t of times) for (const d of SV3_CMC_DATASETS) stmts.push(db.prepare(`SELECT ${SNAP_COLS} FROM cmc_snapshots WHERE dataset = ? AND fetched_ts <= ? ORDER BY fetched_ts DESC LIMIT 1`).bind(d.dataset, t));
  if (!stmts.length) return {};
  const res = await db.batch(stmts);
  const out = {};
  let i = 0;
  for (const t of times) {
    out[t] = {};
    for (const d of SV3_CMC_DATASETS) { const row = res[i++]; out[t][d.dataset] = parseSnap(row && row.results && row.results[0]); }
  }
  return out;
}

// Refresh the V3 datasets through the audited CMC path, each only if the remaining D1 query budget still covers it.
export async function sv3RefreshCmc(env, { now, budgetLeft, ctx, fetchImpl, log }) {
  const cfg = cmcConfig(env);
  if (!cfg.enabled) return { ok: true, skipped: true, reason: `CMC disabled (${cfg.reason})`, datasets: [] };
  const out = [];
  for (const d of SV3_CMC_DATASETS) {
    if (budgetLeft() < SV3_FETCH_QUERIES_PER_DATASET) { out.push({ dataset: d.dataset, state: 'deferred_d1_budget' }); continue; }
    const opts = d.range ? { params: historyParams(d.range, now), ttlMs: CMC_RANGES[d.range].ttlMs } : {};
    try {
      const r = await getDataset(env, d.dataset, d.endpoint, opts, { now: () => now, ctx, fetchImpl, log });
      out.push({ dataset: d.dataset, state: r.state, cache: r.cache, credits: r.cache === 'miss' ? r.credits || 0 : 0, error: r.error || null });
    } catch (e) { out.push({ dataset: d.dataset, state: 'error', error: errText(e) }); }
  }
  return { ok: true, datasets: out, credits: out.reduce((s, x) => s + (x.credits || 0), 0) };
}

// The V3 cycle. queryBudget: D1 queries this invocation may still spend. Never throws.
export async function runSentimentV3Cycle(env, { nowTs, queryBudget = 40, ctx, fetchImpl, log, pricing } = {}) {
  if (!sv3Enabled(env)) return { ok: true, skipped: true, reason: 'disabled' };
  const now = nowTs || Date.now();
  const q = { n: 0 };
  const db = counting(env.DB, q);
  const envQ = { ...env, DB: db };
  const left = () => queryBudget - q.n;
  if (left() < SV3_CYCLE_QUERIES) return { ok: true, skipped: true, deferred_d1_budget: true, reason: `deferred: ${queryBudget} D1 queries left` };
  const out = { ok: true, written: 0, decisions: [], glm: null, cmc_refresh: null };
  try {
    let state;
    try {
      state = await db.batch([
        db.prepare('SELECT MAX(decision_ts) AS t FROM sentiment_v3_results WHERE asset = ? AND calc_version = ?').bind(SV3_ASSET, SV3_VERSION),
        db.prepare("SELECT decision_ts, ai_json FROM sentiment_v3_results WHERE asset = ? AND calc_version = ? AND ai_status = 'ok' ORDER BY decision_ts DESC LIMIT 1").bind(SV3_ASSET, SV3_VERSION),
      ]);
    } catch (e) {
      if (/no such table/i.test(String(e))) return { ok: true, skipped: true, reason: 'migration 0035 not applied (sentiment_v3_results missing)' };
      throw e;
    }
    const lastTs = state[0].results && state[0].results[0] && state[0].results[0].t !== null && state[0].results[0].t !== undefined ? Number(state[0].results[0].t) : null;
    let lastSignal = null;
    try { const a = state[1].results && state[1].results[0] ? JSON.parse(state[1].results[0].ai_json || '{}') : null; lastSignal = a && a.signal ? a.signal : null; } catch { lastSignal = null; }
    const pend = lastTs === null
      ? await db.prepare(`SELECT ${V2_COLS} FROM sentiment_v2_results WHERE asset = ? AND calc_version = ? AND decision_ts <= ? ORDER BY decision_ts DESC LIMIT 1`).bind(SV3_ASSET, SV3_BASE_V2_VERSION, now).all()
      : await db.prepare(`SELECT ${V2_COLS} FROM sentiment_v2_results WHERE asset = ? AND calc_version = ? AND decision_ts > ? AND decision_ts <= ? ORDER BY decision_ts ASC LIMIT ?`).bind(SV3_ASSET, SV3_BASE_V2_VERSION, lastTs, now, SV3_MAX_CATCH_UP).all();
    const v2rows = ((pend && pend.results) || []).map(sv3ParseV2Row).sort((a, b) => a.decision_ts - b.decision_ts);
    if (v2rows.length) {
      let snaps = {}, snapError = null;
      try { snaps = await snapshotsAsOf(db, v2rows.map((r) => r.decision_ts)); } catch (e) { snapError = errText(e); }
      const results = v2rows.map((v2) => {
        const r = sv3Compute(v2, { snapshots: snaps[v2.decision_ts] || {} });
        if (snapError) { r.cmc.error = snapError; if (r.status === 'OK') { r.status = 'DEGRADED'; r.degraded_reason = 'cmc_snapshots_unreadable'; } }
        r.v2_forecast = (v2.family && v2.family.forecast_research) || null;
        return r;
      });
      // V3 GLM: one call at most, for the newest decision, when the budget allows and nothing valid already covers it.
      const newest = results[results.length - 1];
      let ai = { status: 'disabled', model: null, reason: 'V3 GLM off' };
      if (sv3GlmBudget(env) && newest.sentiment_score !== null && left() >= SV3_GLM_QUERIES + 2) {
        const pre = sv3ForecastResearch(newest, newest.v2_forecast, null);
        const { pkg, allowedIds } = sv3GlmPackage(newest, pre);
        ai = await sv3RunGlm(env, db, pkg, allowedIds, { now, pricing });
        if (ai.status === 'ok') {
          ai.signal = { decision_ts: newest.decision_ts, valid_until_ts: newest.decision_ts + SV3_GLM_VALID_MS, direction: ai.output.direction,
            strength: ai.output.strength, corroborated: ai.output.corroborated, cited_ids: ai.output.cited_ids, model: ai.model, version: SV3_GLM_VERSION };
          lastSignal = ai.signal;
        }
      } else if (sv3GlmBudget(env) && newest.sentiment_score !== null) ai = { status: 'deferred_d1_budget', model: null, reason: 'not enough D1 queries left for a V3 GLM call' };
      out.glm = { status: ai.status, reason: ai.reason || null };
      const stmts = [];
      for (const r of results) {
        const isNewest = r === newest;
        const signal = isNewest && ai.status === 'ok' ? ai.signal : lastSignal;
        r.forecast_research = sv3ForecastResearch(r, r.v2_forecast, sv3GlmFor(signal, r.decision_ts));
        const rowAi = isNewest ? ai : { status: 'not_called', model: null, reason: 'one V3 GLM call per run, for the newest decision' };
        stmts.push(db.prepare(SV3_INSERT_SQL).bind(...sv3Row(r, rowAi, { d1_queries_cycle: q.n, v2_rows: v2rows.length, run_ts: now }, now)));
      }
      const ins = await db.batch(stmts);
      out.written = (ins || []).reduce((s, x) => s + Number((x && x.meta && x.meta.changes) || 0), 0);
      out.decisions = results.map((r) => ({ decision_ts: r.decision_ts, status: r.status, v2: r.v2_sentiment_score, v3: r.sentiment_score,
        enhanced: r.forecast_research ? r.forecast_research.enhanced_score : null, cmc_fresh: r.cmc.fresh_sources }));
    } else out.reason = 'no new V2 decision';
  } catch (e) {
    out.ok = false; out.error = errText(e);
  }
  // CMC refresh last, on what is left (it only serves the next decisions; it never delays this run's V3 rows).
  try { out.cmc_refresh = await sv3RefreshCmc(envQ, { now, budgetLeft: () => left() - 1, ctx, fetchImpl, log }); }
  catch (e) { out.cmc_refresh = { ok: false, error: errText(e) }; }
  out.d1_queries = q.n;
  return out;
}

// ---- Read-only routes: /api/sentiment-v3/comparison?period=, /api/sentiment-v3/latest ----
export const SV3_PERIODS = Object.freeze(['24h', '7d', '30d', '90d', 'all']);
const SV3_PERIOD_MS = { '24h': 86400e3, '7d': 7 * 86400e3, '30d': 30 * 86400e3, '90d': 90 * 86400e3, all: null };
const SV3_GOVERNANCE = 'Sentiment V3 is a research-stage parallel of Sentiment V2 with CoinMarketCap data as additional, point-in-time sources ' +
  '(owner decision OD-26). It does not change V1, V2, any prediction, selection, calibration or the V2 GLM. No accuracy improvement is claimed: ' +
  'the comparison is prospective and pre-registered (docs/SENTIMENT_V3_CMC.md); confidence measures coverage and agreement, not accuracy.';
const J = (s, d) => { try { return s ? JSON.parse(s) : d; } catch { return d; } };

function sv3Config(env) {
  const c = cmcConfig(env);
  return { enabled: sv3Enabled(env), calc_version: SV3_VERSION, base_calc_version: SV3_BASE_V2_VERSION, glm_version: SV3_GLM_VERSION,
    glm_daily_neurons: sv3GlmBudget(env), cmc_enabled: c.enabled, new_families: SV3_NEW_FAMILIES,
    sources: Object.fromEntries(Object.entries(SV3_SOURCES).map(([k, s]) => [k, { family: s.family, dataset: s.dataset, mapping: s.mapping }])),
    datasets: SV3_CMC_DATASETS.map((d) => ({ dataset: d.dataset, max_age_ms: d.maxAgeMs })) };
}

export async function sv3Latest(env, now) {
  let row = null, n = 0, first = null, error = null;
  try {
    const r = await env.DB.batch([
      env.DB.prepare('SELECT * FROM sentiment_v3_results WHERE asset = ? AND calc_version = ? ORDER BY decision_ts DESC LIMIT 1').bind(SV3_ASSET, SV3_VERSION),
      env.DB.prepare('SELECT COUNT(*) AS n, MIN(decision_ts) AS first_ts FROM sentiment_v3_results WHERE asset = ? AND calc_version = ?').bind(SV3_ASSET, SV3_VERSION),
    ]);
    row = r[0].results && r[0].results[0] ? r[0].results[0] : null;
    n = Number(r[1].results && r[1].results[0] ? r[1].results[0].n : 0) || 0;
    first = r[1].results && r[1].results[0] && r[1].results[0].first_ts !== null ? Number(r[1].results[0].first_ts) : null;
  } catch (e) { error = /no such table/i.test(String(e)) ? 'not_migrated' : errText(e); }
  const latest = row ? {
    decision_ts: Number(row.decision_ts), calc_version: row.calc_version, base_calc_version: row.base_calc_version, status: row.status, degraded_reason: row.degraded_reason,
    sentiment_score: row.sentiment_score, sentiment_class: row.sentiment_class, confidence: row.confidence, evidence_coverage: row.evidence_coverage,
    v2_sentiment_score: row.v2_sentiment_score, enhanced_score: row.enhanced_score, market_regime: row.market_regime, regime: J(row.regime_json, {}),
    event_intensity: row.event_intensity, events: J(row.event_json, {}), predictive: J(row.predictive_json, {}), family: J(row.family_json, {}),
    cmc: J(row.cmc_json, {}), forecast: J(row.forecast_json, {}), supporting_ids: J(row.supporting_ids_json, []), contradicting_ids: J(row.contradicting_ids_json, []),
    missing: J(row.missing_json, {}), ai_model: row.ai_model, ai_status: row.ai_status, ai: J(row.ai_json, {}), created_ts: Number(row.created_ts) } : null;
  return { ok: !error || error === 'not_migrated', generated_ts: now, config: sv3Config(env), state: error ? error : n ? 'ok' : 'no_results_yet',
    error: error && error !== 'not_migrated' ? error : null, results: n, first_decision_ts: first, latest,
    governance: SV3_GOVERNANCE, attribution: CMC_ATTRIBUTION, attribution_text: CMC_ATTRIBUTION_TEXT, attribution_url: CMC_ATTRIBUTION_URL };
}

// V1, V2 and BTC from the V2 comparison (same aligned timestamps), V3 joined on decision_ts.
export async function sv3Comparison(env, period, now, v2Comparison) {
  const span = SV3_PERIOD_MS[period];
  const from = span === null ? 0 : now - span;
  const base = await v2Comparison(period, now);
  const v2 = base && base.result ? base.result : base;
  let v3Rows = [], v3Error = null;
  try {
    const r = await env.DB.prepare('SELECT decision_ts, sentiment_score, enhanced_score, status FROM sentiment_v3_results WHERE asset = ? AND calc_version = ? AND decision_ts >= ? AND decision_ts <= ? ORDER BY decision_ts DESC LIMIT 2000')
      .bind(SV3_ASSET, SV3_VERSION, from, now).all();
    v3Rows = ((r && r.results) || []).reverse();
  } catch (e) { v3Error = /no such table/i.test(String(e)) ? 'not_migrated' : errText(e); }
  const by = new Map(v3Rows.map((x) => [Number(x.decision_ts), x]));
  const points = ((v2 && v2.points) || []).map((p) => {
    const x = by.get(Number(p.ts));
    if (x) by.delete(Number(p.ts));
    return { ts: p.ts, v1: p.v1 ?? null, v2: p.v2 ?? null, btc: p.btc ?? null, v3: x ? x.sentiment_score : null, v3_enhanced: x ? x.enhanced_score : null, v3_status: x ? x.status : null };
  });
  for (const [ts, x] of by) points.push({ ts, v1: null, v2: null, btc: null, v3: x.sentiment_score, v3_enhanced: x.enhanced_score, v3_status: x.status });
  points.sort((a, b) => a.ts - b.ts);
  const v3Last = v3Rows.length ? Number(v3Rows[v3Rows.length - 1].decision_ts) : null;
  return { ok: true, period, generated_at: now, from_ts: from || null, to_ts: now, calc_version: SV3_VERSION, points,
    series_status: { ...((v2 && v2.series_status) || {}), v3: { points_in_period: v3Rows.length, last_ts: v3Last, stale: v3Last === null || now - v3Last > 6 * 3600e3,
      insufficient_history: v3Rows.length < 2, error: v3Error } },
    v2_error: v2 && v2.v2_error ? v2.v2_error : null, downsampled: !!(v2 && v2.downsampled),
    governance: SV3_GOVERNANCE, attribution: CMC_ATTRIBUTION, attribution_text: CMC_ATTRIBUTION_TEXT, attribution_url: CMC_ATTRIBUTION_URL };
}

const JSON_H = { 'Content-Type': 'application/json; charset=utf-8' };
// deps: { v2Comparison(period, now) }. Same exposure rules as /api/cmc/*: GET only, validated input, Cloudflare rate limits
// (fail closed when CMC is enabled and a binding is missing), shared edge cache, attribution in every response.
export async function handleSv3Routes(request, env, url, corsHeaders = {}, deps = {}) {
  if (!url.pathname.startsWith('/api/sentiment-v3/')) return null;
  const send = (obj, status = 200, cache = 'public, max-age=300', extra = {}) => new Response(JSON.stringify(obj), { status, headers: { ...corsHeaders, ...JSON_H, 'Cache-Control': cache, 'X-SV3': SV3_VERSION, ...extra } });
  const route = url.pathname.slice('/api/sentiment-v3/'.length);
  if (!['comparison', 'latest'].includes(route)) return send({ ok: false, error: 'unknown Sentiment V3 route' }, 404, 'no-store');
  if (request.method !== 'GET') return send({ ok: false, error: 'method not allowed' }, 405, 'no-store');
  const period = String(url.searchParams.get('period') || '7d').toLowerCase();
  if (route === 'comparison' && !SV3_PERIODS.includes(period)) return send({ ok: false, error: 'period must be one of 24h, 7d, 30d, 90d, all' }, 400, 'no-store');
  const lim = await checkRateLimit(request, env, cmcConfig(env));
  if (!lim.ok) return send({ ok: false, error: lim.error }, lim.status, 'no-store', lim.status === 429 ? { 'Retry-After': '60' } : {});
  const edge = env && env.ROUTE_EDGE_CACHE === '0' ? null : (typeof caches !== 'undefined' && caches.default ? caches.default : null);
  const key = new Request(`${url.origin}/api/sentiment-v3/${route}${route === 'comparison' ? '?period=' + period : ''}`, { method: 'GET' });
  if (edge) { try { const hit = await edge.match(key); if (hit) return new Response(hit.body, { headers: { ...corsHeaders, ...JSON_H, 'Cache-Control': 'public, max-age=300', 'X-SV3': SV3_VERSION, 'X-SV3-Cache': 'edge' } }); } catch { /* miss */ } }
  try {
    const now = (deps.now || Date.now)();
    const body = route === 'latest' ? await sv3Latest(env, now) : await sv3Comparison(env, period, now, deps.v2Comparison);
    const text = JSON.stringify(body);
    if (edge && body.ok) { try { await edge.put(key, new Response(text, { headers: { ...JSON_H, 'Cache-Control': 'public, max-age=300' } })); } catch { /* best effort */ } }
    return new Response(text, { headers: { ...corsHeaders, ...JSON_H, 'Cache-Control': 'public, max-age=300', 'X-SV3': SV3_VERSION, 'X-SV3-Cache': 'miss' } });
  } catch (e) {
    return send({ ok: false, error: errText(e), attribution: CMC_ATTRIBUTION }, 503, 'no-store');
  }
}
