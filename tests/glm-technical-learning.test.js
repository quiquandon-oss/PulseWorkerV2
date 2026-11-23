// Technical indicators as GLM inputs + GLM decision learning (glm-input-4 / glm-prompt-4 / glm-signal-3 / glm-qual-0.5,
// migration 0033). Real SQLite (node:sqlite). Covers: package content and no double counting, output validation against the
// deterministic snapshot, decision memory, outcome linking without look-ahead, bounded retrieval, kill switches, fail-safe
// paths, the unchanged bounded adjustment, and the read-only routes.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { makeD1 } from './replay/d1-sqlite.mjs';
import { extractFunctions, extractConstants, evalInScope } from './helpers/extract.js';
import { H, CUT, V1_DDL, V2_DDL, seed, LEDGER, mig } from './helpers/glm-fixture.js';
import { walkRows } from './helpers/candles.js';
import { glmDailySignalRun, glmTickAdjust, handleGlmRoutes, GLM_TRIGGER_RUN_QUERIES } from '../glm/runner.js';
import { validateGlmOutput, qualifySignal, familiesOf, isAiDerived } from '../glm/signal.js';
import { evaluateDecision, buildLearningContext, sampleLabel, GLM_LEARN_LIMITS } from '../glm/learning.js';
import { GLM_FAMILY_OF_CLASS } from '../glm/contract.js';

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
const WORKER = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'worker.js'), 'utf8');
const W = evalInScope(extractConstants('SV2_AI_RESERVE_SQL', 'SV2_AI_PRICING') + '\n' + extractFunctions('sv2UngroundedNumbers'));
const SNAP_DDL = 'CREATE TABLE prediction_snapshots (coin TEXT NOT NULL, horizon_hours INTEGER NOT NULL, computed_ts INTEGER, prediction_ts INTEGER, body_json TEXT, PRIMARY KEY (coin, horizon_hours))';
const ADJ_ROW = 'INSERT INTO glm_adjustments (coin, horizon_hours, prediction_ts, baseline_p_up, baseline_source, signal_id, signal_status, would_apply, applied, cap, final_p_up, mode, reason, rule_version, created_ts) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)';

let d1, nowTs, fetchLog;
const clock = () => nowTs;
// Hyperliquid candles that end exactly at the cutoff (4 h and 1 d); anything else (Chronos ledger URL) gets the ledger.
function mkFetch({ hlDown = false } = {}) {
  return vi.fn(async (url, init) => {
    fetchLog.push(String(url));
    if (String(url).includes('hyperliquid')) {
      if (hlDown) return { ok: false, status: 500 };
      const { req } = JSON.parse(init.body);
      const iv = req.interval === '1d' ? 24 * H : 4 * H;
      const n = 230;
      return { ok: true, status: 200, text: async () => JSON.stringify(walkRows(n, { t0: CUT - n * iv, iv, interval: req.interval, seed: req.interval === '1d' ? 11 : 5 })) };
    }
    return { ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify(LEDGER) };
  });
}
const deps = (extra = {}) => ({ reserveSql: W.SV2_AI_RESERVE_SQL, pricing: W.SV2_AI_PRICING, budget: 1000, ungroundedNumbers: W.sv2UngroundedNumbers, fetchImpl: mkFetch(), ...extra });
const BASE = { GLM_SIGNAL_ENABLED: '1', GLM_INFERENCE_ENABLED: '1', GLM_TICK_HOOK_ENABLED: '1', GLM_INFLUENCE_CAP: '0.03', GLM_RUN_HOURS_UTC: '' };
const ON = { ...BASE, GLM_TECHNICAL_INPUT_ENABLED: '1', GLM_LEARNING_ENABLED: '1' };
const mkEnv = (vars, ai) => ({ DB: d1.binding, ...(ai ? { AI: ai } : {}), ...vars });

// The mock model reads the DATA it was given and answers consistently with the deterministic labels (or not, via `tweak`).
function consistentAnswer(user, tweak = (a) => a) {
  const data = JSON.parse(user.slice(user.indexOf('{')));
  const tech = data.items.find((i) => i.ref === data.header.technical?.primary_ref);
  const learn = data.items.find((i) => i.class === 'glm_learning');
  const momMap = { positive_strengthening: 'positive_strengthening', positive_weakening: 'positive_weakening', negative_strengthening: 'negative_strengthening', negative_weakening: 'negative_weakening', flat: 'flat' };
  const volMap = { low: 'low', moderate: 'moderate', elevated: 'elevated' };
  const a = {
    status: 'completed',
    horizons: [{ horizon_hours: 24, direction: 'DOWN', strength: 'moderate', supporting_refs: ['tfm:1', 'chr:BTC_24h_live', 'ev:ev_c'], contradicting_refs: [], rationale: 'Both models point down' }],
    findings: [{ type: 'model_forecast', claim: 'TimesFM and Chronos both forecast DOWN', refs: ['tfm:1', 'chr:BTC_24h_live'] }],
    forecast_comparison: { timesfm_direction: 'DOWN', chronos_direction: 'DOWN', agreement: 'agree', note: 'aligned' },
    gemini_vs_original: [],
    technical_assessment: tech ? { refs: [tech.ref], trend: tech.content.trend.direction, momentum: momMap[tech.content.momentum.state] || 'unavailable',
      volatility: volMap[tech.content.volatility.regime] || 'moderate', indicator_agreement: String(tech.content.agreement.state).startsWith('aligned') ? 'aligned' : tech.content.agreement.state === 'conflicting' ? 'conflicting' : 'mixed',
      evidence_relation: 'mixed', direction_effect: 'neutral', risk_note: 'volatility qualifies risk only', note: 'EMA, MACD and momentum counted once' }
      : { refs: [], trend: 'unavailable', momentum: 'unavailable', volatility: 'unavailable', indicator_agreement: 'unavailable', evidence_relation: 'unavailable', direction_effect: 'unavailable', risk_note: 'no technical data', note: 'technical data missing' },
    learning_assessment: learn ? { ref: learn.ref, sample: learn.content.sample, effect: 'more_caution', note: 'small sample' } : { ref: null, sample: 'none', effect: 'unavailable', note: 'no history' },
    uncertainty: 'medium', limitations: ['thin evidence'],
  };
  return tweak(a);
}
const aiConsistent = (tweak) => ({ run: vi.fn(async (_m, opts) => ({ response: JSON.stringify(consistentAnswer(opts.messages[1].content, tweak)), usage: { prompt_tokens: 6000, completion_tokens: 700 } })) });

beforeEach(() => {
  d1 = makeD1([...V1_DDL, ...V2_DDL, SNAP_DDL, mig('0031_glm_signal.sql'), mig('0033_glm_decision_outcomes.sql')]);
  seed(d1.db);
  d1.db.prepare('INSERT INTO prediction_snapshots VALUES (?,?,?,?,?)').run('BTC', 24, CUT - H, CUT - H, JSON.stringify({ status: 'ok', ts: CUT - H, p_up: 0.58, selection: { ok: true, chosen_variant: 'original' } }));
  nowTs = CUT + 30e3; fetchLog = [];
});
const run = () => d1.db.prepare('SELECT * FROM glm_runs ORDER BY started_ts DESC LIMIT 1').get();

// A past answered decision (as glm-input-4 would have stored it) with its decision-time technical features.
function pastDecision(cutoffTs, { proposed = 'UP', trend = 'bullish', volatility = 'moderate', agreement = 'aligned_bullish', momentum = 'positive_strengthening' } = {}) {
  const runId = `glm_${'a'.repeat(16)}${String(cutoffTs).slice(-8)}_${cutoffTs}`;
  d1.db.prepare(`INSERT INTO glm_runs (run_id, asset, decision_cutoff_ts, started_ts, finished_ts, package_hash, input_version, prompt_version, schema_version, status, n_items, n_excluded, package_bytes, input_refs_json, rule_version, usage_json)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(runId, 'BTC', cutoffTs, cutoffTs, cutoffTs + 60e3, 'h' + cutoffTs, 'glm-input-4', 'glm-prompt-4', 'glm-signal-3', 'completed', 10, 0, 100, '[]', 'glm-qual-0.5',
    JSON.stringify({ decision_context: { technical: { features: { timeframe: '4h', snapshot_id: 'tech:BTC:4h:' + cutoffTs, trend, volatility, agreement, momentum } } } }));
  d1.db.prepare(`INSERT INTO glm_signals (signal_id, run_id, asset, horizon_hours, decision_cutoff_ts, valid_from_ts, valid_until_ts, direction, strength, eligibility, proposed_direction, proposed_strength, reasons_json, reference_cap, rule_version, created_ts)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(runId + ':24', runId, 'BTC', 24, cutoffTs, cutoffTs + 60e3, cutoffTs + 24 * H, proposed === 'NEUTRAL' ? 'NO_SIGNAL' : proposed, 'weak', proposed === 'NEUTRAL' ? 'NO_SIGNAL' : 'CANDIDATE', proposed, 'weak', '[]', 0.05, 'glm-qual-0.5', cutoffTs + 60e3);
  return runId + ':24';
}

describe('technical evidence in the GLM package', () => {
  it('BTC 4 h + 1 d snapshots become items in the market family with the market key (no double counting); header names the primary', async () => {
    const ai = aiConsistent();
    const r = await glmDailySignalRun(mkEnv(ON, ai), deps(), { scheduledTs: CUT, now: clock });
    expect(r.status).toBe('completed');
    const user = ai.run.mock.calls[0][1].messages[1].content;
    const data = JSON.parse(user.slice(user.indexOf('{')));
    const tech = data.items.filter((i) => i.class === 'technical_indicators');
    expect(tech.map((i) => i.ref.split(':').slice(0, 3).join(':')).sort()).toEqual(['tech:BTC:1d', 'tech:BTC:4h']);
    const mkt = data.items.find((i) => i.class === 'market_data');
    for (const t of tech) expect(t.key).toBe(mkt.key);   // same independence key as the btc_data market summary
    expect(GLM_FAMILY_OF_CLASS.technical_indicators).toBe('market');
    expect(data.header.technical).toMatchObject({ primary_timeframe: '4h', primary_status: 'ok' });
    expect(data.header.technical.primary_ref).toMatch(/^tech:BTC:4h:/);
    const t4 = tech.find((i) => i.ref === data.header.technical.primary_ref);
    expect(Date.parse(t4.available)).toBeLessThanOrEqual(CUT);   // closed before the cutoff
    expect(Object.keys(t4.content.values)).toEqual(expect.arrayContaining(['macd', 'macd_signal', 'macd_hist', 'ema12', 'ema26', 'bb_upper', 'bb_mid', 'bb_lower', 'atr14', 'momentum10', 'rv20_pct']));
    // prompt duties
    const sys = ai.run.mock.calls[0][1].messages[0].content;
    for (const phrase of ['ONE piece of directional evidence', 'never add bullish or bearish weight', 'never an automatic reversal', 'explain the disagreement', 'never as directional support', 'must not claim a pattern is reliable'])
      expect(sys).toContain(phrase);
    // two bounded candle reads, nothing else new
    expect(fetchLog.filter((u) => u.includes('hyperliquid'))).toHaveLength(2);
  });

  it('decision memory: snapshot id/hash, labels, learning refs, baseline and forecast refs stored with the run; versions bumped', async () => {
    await glmDailySignalRun(mkEnv(ON, aiConsistent()), deps(), { scheduledTs: CUT, now: clock });
    const rr = run();
    expect([rr.input_version, rr.prompt_version, rr.schema_version, rr.rule_version]).toEqual(['glm-input-5', 'glm-prompt-8', 'glm-signal-4', 'glm-qual-0.5']);
    const ctx = JSON.parse(rr.usage_json).decision_context;
    expect(ctx.technical.primary).toMatchObject({ timeframe: '4h', status: 'ok', calc_version: 'tech-1.0.0' });
    expect(ctx.technical.primary.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(ctx.technical.features).toMatchObject({ timeframe: '4h' });
    expect(ctx.learning).toMatchObject({ available: true, ref: `learn:BTC:24:${CUT}`, sample: 'none' });
    expect(ctx.baseline).toMatchObject({ baseline_p_up: 0.58, baseline_source: 'p_up' });
    expect(ctx.forecasts).toEqual({ timesfm_ref: 'tfm:1', chronos_ref: 'chr:BTC_24h_live' });
    const refs = JSON.parse(rr.input_refs_json);
    expect(refs.some((x) => x.class === 'technical_indicators' && /^[0-9a-f]{64}$/.test(x.hash))).toBe(true);
    const out = JSON.parse(rr.output_json);
    expect(out.technical_assessment.refs[0]).toMatch(/^tech:BTC:4h:/);
  });

  it('the qualification and the bounded adjustment are unchanged: technical items add no corroboration family', async () => {
    await glmDailySignalRun(mkEnv(ON, aiConsistent()), deps(), { scheduledTs: CUT, now: clock });
    const s = d1.db.prepare('SELECT * FROM glm_signals WHERE horizon_hours = 24').get();
    expect(s.eligibility).toBe('CANDIDATE');   // day 1 never applies
    expect(JSON.parse(s.supporting_families_json).sort()).toEqual(['model_forecast', 'news']);
    const g = await glmTickAdjust(mkEnv(ON), { coin: 'BTC', horizon: 24, predictResult: { status: 'ok', persisted: true, ts: CUT + 2 * H, p_up: 0.58 }, selection: { ok: true, chosen_variant: 'original' }, now: CUT + 2 * H });
    expect(g.adjustment).toBe(0);
    expect(g.final_p_up).toBe(0.58);
    expect(g.explanation.technical_assessment.refs[0]).toMatch(/^tech:BTC:4h:/);
  });

  it('a technical label that contradicts the computed snapshot is rejected (invalid_output, NO_SIGNAL, baseline kept)', async () => {
    const flip = (a) => ({ ...a, technical_assessment: { ...a.technical_assessment, trend: a.technical_assessment.trend === 'bearish' ? 'bullish' : 'bearish' } });
    const r = await glmDailySignalRun(mkEnv(ON, aiConsistent(flip)), deps(), { scheduledTs: CUT, now: clock });
    const rr = run();
    // only a contradiction of a directional computed trend is an error; mixed/neutral computed trends accept any qualifier
    const ctx = JSON.parse(rr.usage_json).decision_context;
    if (['bullish', 'bearish'].includes(ctx.technical.features.trend)) {
      expect(r.status).toBe('invalid_output');
      expect(JSON.parse(rr.validation_errors_json).join(' ')).toMatch(/technical_assessment.trend: contradicts/);
      expect(d1.db.prepare('SELECT direction FROM glm_signals WHERE horizon_hours = 24').get().direction).toBe('NO_SIGNAL');
    }
  });

  it('missing technical_assessment with technical data, or more_confidence on a non-usable sample, is rejected', async () => {
    const r1 = await glmDailySignalRun(mkEnv(ON, aiConsistent((a) => { const b = { ...a }; delete b.technical_assessment; return b; })), deps(), { scheduledTs: CUT, now: clock });
    expect(r1.status).toBe('invalid_output');
    d1.db.exec('DELETE FROM glm_runs; DELETE FROM glm_signals; DELETE FROM sv2_ai_neurons');
    const r2 = await glmDailySignalRun(mkEnv(ON, aiConsistent((a) => ({ ...a, learning_assessment: { ...a.learning_assessment, effect: 'more_confidence' } }))), deps(), { scheduledTs: CUT, now: clock });
    expect(r2.status).toBe('invalid_output');
    expect(JSON.parse(run().validation_errors_json).join(' ')).toMatch(/more_confidence needs a usable sample/);
  });

  it('candle source down: run continues, technical reported missing, "unavailable" assessment accepted', async () => {
    const r = await glmDailySignalRun(mkEnv(ON, aiConsistent()), deps({ fetchImpl: mkFetch({ hlDown: true }) }), { scheduledTs: CUT, now: clock });
    expect(r.status).toBe('completed');
    const rr = run();
    expect(JSON.parse(rr.missing_json)).toEqual(expect.arrayContaining(['technical_4h:http_500', 'technical_1d:http_500']));
    expect(JSON.parse(rr.output_json).technical_assessment.trend).toBe('unavailable');
  });

  it('an answer that used every output token is recorded as truncated (production 2026-11-22 10:00 failure mode)', async () => {
    const ai = { run: vi.fn(async () => ({ response: '{"status":"completed","horizons":[{"horizon_hours":24,"dir', usage: { prompt_tokens: 8000, completion_tokens: 3500 } })) };
    const r = await glmDailySignalRun(mkEnv(ON, ai), deps(), { scheduledTs: CUT, now: clock });
    expect(r.status).toBe('invalid_output');
    const ve = JSON.parse(run().validation_errors_json);
    expect(ve.slice(0, 3)).toEqual(['output_truncated_at_max_completion_tokens', 'malformed_json', 'raw_chars:58']);
    expect(ve[3]).toBe('raw_head:{"status":"completed","horizons":[{"horizon_hours":24,"dir');
    expect(ve[4].startsWith('raw_tail:')).toBe(true);
    const sys = ai.run.mock.calls[0][1].messages[0].content;
    expect(sys).not.toContain('(at most 12)'); expect(sys).toContain('(at most 4).'); expect(sys).toContain('Do NOT return a findings list');
    expect(ai.run.mock.calls[0][1].max_completion_tokens).toBe(3500);
    expect(ai.run.mock.calls[0][1].messages[0].content).toContain('written in this order: status, horizons, technical_assessment, learning_assessment');
    expect(ai.run.mock.calls[0][1].messages[0].content).toContain('Be concise');
  });

  it('kill switches off: no candle read, no learning query, package as glm-input-3 inputs', async () => {
    const ai = aiConsistent();
    await glmDailySignalRun(mkEnv(BASE, ai), deps(), { scheduledTs: CUT, now: clock });
    expect(fetchLog.some((u) => u.includes('hyperliquid'))).toBe(false);
    expect(d1.log.some((l) => /glm_decision_outcomes/.test(l.sql))).toBe(false);
    const user = ai.run.mock.calls[0][1].messages[1].content;
    expect(user).not.toMatch(/technical_indicators|glm_learning/);
    expect(JSON.parse(run().usage_json).decision_context).toBeUndefined();
  });

  it('the run stays within the per-analysis D1 query bound used by the trigger budget', async () => {
    pastDecision(CUT - 48 * H);
    const r = await glmDailySignalRun(mkEnv(ON, aiConsistent()), deps(), { scheduledTs: CUT, now: clock });
    expect(GLM_TRIGGER_RUN_QUERIES).toBe(17);
    expect(r.usage.d1_calls).toBeLessThanOrEqual(GLM_TRIGGER_RUN_QUERIES);
  });
});

describe('decision learning', () => {
  it('links a due decision to its authoritative outcome (first prediction in its validity window) without look-ahead', async () => {
    const due = pastDecision(CUT - 48 * H, { proposed: 'UP', trend: 'bullish' });
    const notYet = pastDecision(CUT - 30 * H, { proposed: 'DOWN' });   // its first tick resolves AFTER the cutoff
    const tooRecent = pastDecision(CUT - 12 * H);                      // cannot be resolved yet (24 h horizon)
    await glmDailySignalRun(mkEnv(ON, aiConsistent()), deps(), { scheduledTs: CUT, now: clock });
    const o = d1.db.prepare('SELECT * FROM glm_decision_outcomes').all();
    expect(o.map((x) => x.signal_id)).toEqual([due]);
    const p = d1.db.prepare('SELECT * FROM predictions WHERE ts = ?').get(CUT - 42 * H);
    expect(o[0]).toMatchObject({ outcome_status: 'resolved', outcome_prediction_id: p.id, realized_up: p.realized_up, resolved_ts: p.resolved_ts,
      evaluation: p.realized_up === 1 ? 'correct' : 'incorrect', technical_alignment: p.realized_up === 1 ? 'supported' : 'contradicted', trend: 'bullish', eval_version: 'glm-learn-1' });
    expect(o[0].resolved_ts).toBeLessThanOrEqual(CUT);
    expect(notYet).toBeTruthy(); expect(tooRecent).toBeTruthy();
    // the decision records are never rewritten
    expect(d1.log.filter((l) => /^UPDATE glm_signals|^UPDATE glm_runs SET .*usage_json/i.test(l.sql) && /decision_cutoff_ts/.test(l.sql))).toHaveLength(0);
    // the resolved decision is in the learning item of this run
    const ctx = JSON.parse(run().usage_json).decision_context;
    expect(ctx.learning.resolved_now).toEqual([due]);
    expect(ctx.learning.overall.n).toBe(1);
    expect(ctx.learning.sample === 'insufficient' || ctx.learning.sample === 'none').toBe(true);
  });

  it('pure evaluation: pending until resolved at or before the cutoff; unresolvable after the grace; neutral not scored', () => {
    const sig = { signal_id: 's', run_id: 'r', decision_cutoff_ts: 0, valid_from_ts: 10, valid_until_ts: 100, direction: 'UP', eligibility: 'CANDIDATE', proposed_direction: 'UP' };
    const preds = [{ id: 1, ts: 50, realized_up: 1, resolved_ts: 500 }];
    expect(evaluateDecision({ sig, preds, cutoff: 499, nowTs: 0 })).toBeNull();
    expect(evaluateDecision({ sig, preds, cutoff: 500, nowTs: 0 })).toMatchObject({ evaluation: 'correct', realized_up: 1 });
    expect(evaluateDecision({ sig: { ...sig, proposed_direction: 'NEUTRAL' }, preds, cutoff: 500, nowTs: 0 })).toMatchObject({ evaluation: 'neutral' });
    expect(evaluateDecision({ sig, preds: [], cutoff: 100 + GLM_LEARN_LIMITS.unresolvableAfterMs, nowTs: 0 })).toMatchObject({ evaluation: 'unresolvable', realized_up: null });
    const adj = new Map([[50, { baseline_p_up: 0.52, applied: 0.02, final_p_up: 0.54 }]]);
    expect(evaluateDecision({ sig, preds, adjByTs: adj, cutoff: 500, nowTs: 0 })).toMatchObject({ applied: 0.02, final_p_up: 0.54, final_correct: 1 });
  });

  it('retrieval: only outcomes resolved by the cutoff, similar conditions first, sample labels never overstate', () => {
    const mk = (i, o) => ({ signal_id: 's' + i, decision_cutoff_ts: i, resolved_ts: 100 + i, outcome_status: 'resolved', evaluation: 'correct', realized_up: 1, trend: 'bullish', volatility: 'elevated', agreement: 'aligned_bullish', momentum: 'flat', proposed_direction: 'UP', ...o });
    const rows = [mk(1), mk(2, { trend: 'bearish' }), mk(3, { evaluation: 'incorrect' }), mk(4, { resolved_ts: 10_000 })];
    const c = buildLearningContext(rows, { timeframe: '4h', trend: 'bullish', volatility: 'elevated', agreement: 'aligned_bullish', momentum: 'flat' }, 1000);
    expect(c.overall.n).toBe(3);   // the outcome resolved after the cutoff is excluded
    expect(c.same_trend_and_volatility).toMatchObject({ n: 2, correct: 1, incorrect: 1, sample: 'insufficient' });
    expect(c.examples[0].trend).toBe('bullish');
    expect([0, 4, 9, 10].map(sampleLabel)).toEqual(['none', 'insufficient', 'limited', 'usable']);
  });

  it('learning items are context only: they never corroborate, even if cited as support', () => {
    expect(isAiDerived({ provenance_class: 'glm_learning', content: {} })).toBe(true);
    const items = new Map([['learn:x', { ref: 'learn:x', provenance_class: 'glm_learning', family: 'glm_history', independence_key: 'glm:history', content: {} }],
      ['tech:x', { ref: 'tech:x', provenance_class: 'technical_indicators', family: 'market', independence_key: 'market:btc', content: {} }],
      ['mkt:x', { ref: 'mkt:x', provenance_class: 'market_data', family: 'market', independence_key: 'market:btc', content: {} }]]);
    const f = familiesOf(['learn:x', 'tech:x', 'mkt:x'], items);
    expect(f).toEqual({ families: ['market'], independentKeys: 1, aiOnlyKeys: 1 });
  });

  it('learning table missing: the run continues without history (reported), nothing breaks', async () => {
    d1.db.exec('DROP TABLE glm_decision_outcomes');
    const r = await glmDailySignalRun(mkEnv(ON, aiConsistent()), deps(), { scheduledTs: CUT, now: clock });
    expect(r.status).toBe('completed');
    const rr = run();
    expect(JSON.parse(rr.usage_json).decision_context.learning.available).toBe(false);
    expect(JSON.parse(rr.missing_json)).toContain('decision_history:unavailable');
    expect(JSON.parse(rr.output_json).learning_assessment).toMatchObject({ ref: null, sample: 'none' });
  });
});

describe('read-only routes', () => {
  const get = async (path) => (await handleGlmRoutes(new Request('https://w' + path), mkEnv(ON), new URL('https://w' + path), {})).json();
  it('/api/glm/technical, /api/glm/learning and /api/glm/decision expose the chain baseline -> technical -> GLM -> adjustment -> outcome', async () => {
    pastDecision(CUT - 48 * H);
    await glmDailySignalRun(mkEnv(ON, aiConsistent()), deps(), { scheduledTs: CUT, now: clock });
    const sig = d1.db.prepare('SELECT signal_id, valid_from_ts FROM glm_signals WHERE decision_cutoff_ts = ? AND horizon_hours = 24').get(CUT);
    d1.db.prepare(ADJ_ROW).run('BTC', 24, CUT + 2 * H, 0.58, 'p_up', null, 'CANDIDATE', -0.033, 0, 0.03, 0.58, 'active', 'candidate_not_applied', 'glm-qual-0.5', CUT + 2 * H);
    const t = await get('/api/glm/technical');
    expect(t.ok).toBe(true);
    expect(t.decision_context.technical.primary.timeframe).toBe('4h');
    expect(t.interpretation.technical_assessment.refs[0]).toMatch(/^tech:BTC:4h:/);
    expect(t.adjustment).toMatchObject({ baseline_p_up: 0.58, applied: 0, final_p_up: 0.58 });
    expect(t.flags).toMatchObject({ technical_input: true, learning: true, influence_cap: 0.03 });
    const l = await get('/api/glm/learning?limit=10');
    expect(l.learning.overall.directional).toBe(1);
    expect(l.learning.overall.sample).toBe('insufficient');
    expect(l.learning.unresolved.count).toBeGreaterThanOrEqual(1);   // today's decision is unresolved
    const d = await get('/api/glm/decision?id=' + sig.signal_id);
    expect(d.decision.technical.primary.timeframe).toBe('4h');
    expect(d.decision.baseline.baseline_p_up).toBe(0.58);
    expect(d.decision.adjustments).toHaveLength(1);
    expect(d.decision.outcome).toBeNull();
    const old = await get('/api/glm/decision?id=' + d1.db.prepare('SELECT signal_id FROM glm_decision_outcomes').get().signal_id);
    expect(old.decision.outcome.outcome_status).toBe('resolved');
    expect((await handleGlmRoutes(new Request('https://w/api/glm/decision?id=x'), mkEnv(ON), new URL('https://w/api/glm/decision?id=x'), {})).status).toBe(400);
  });
  it('/api/glm/technical survives a predictions table without outcome columns (adjustment still shown)', async () => {
    await glmDailySignalRun(mkEnv(ON, aiConsistent()), deps(), { scheduledTs: CUT, now: clock });
    d1.db.prepare(ADJ_ROW).run('BTC', 24, CUT + 2 * H, 0.58, 'p_up', null, 'NO_SIGNAL', 0, 0, 0.03, 0.58, 'active', 'no_signal', 'glm-qual-0.5', CUT + 2 * H);
    d1.db.exec('DROP TABLE predictions; CREATE TABLE predictions (id INTEGER PRIMARY KEY, ts INTEGER, horizon_hours INTEGER, p_up REAL)');
    const t = await get('/api/glm/technical');
    expect(t.ok).toBe(true);
    expect(t.adjustment).toMatchObject({ baseline_p_up: 0.58, final_p_up: 0.58 });
  });
  it('/api/glm/learning without the table: ok with an explicit unavailable note', async () => {
    d1.db.exec('DROP TABLE glm_decision_outcomes');
    const l = await get('/api/glm/learning');
    expect(l).toMatchObject({ ok: true, learning: null });
    expect(l.unavailable).toMatch(/not available/);
  });
});

describe('wiring and migration', () => {
  it('worker.js routes /api/technical; migration 0033 is additive with a rollback', () => {
    expect(WORKER).toMatch(/handleTechnicalRoute\(request, env, url, corsHeaders\)/);
    const m = mig('0033_glm_decision_outcomes.sql');
    expect(m).not.toMatch(/\b(DROP|ALTER|DELETE|UPDATE)\b/i);
    expect(m).toMatch(/CREATE INDEX IF NOT EXISTS idx_glm_outcomes_asset_h_resolved ON glm_decision_outcomes \(asset, horizon_hours, resolved_ts\)/);
    expect(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '.ai/rollback/0033_glm_decision_outcomes.down.sql'), 'utf8')).toMatch(/DROP TABLE IF EXISTS glm_decision_outcomes/);
  });
  it('validation helper still accepts glm-signal-2 style output when the package has no technical or learning item', () => {
    const pkg = { refs: new Set(['tfm:1']), items: [{ ref: 'tfm:1', provenance_class: 'forecast_timesfm' }], prompt: { user: '' } };
    const out = { status: 'no_conclusion', horizons: [], findings: [], forecast_comparison: { timesfm_direction: 'UP', chronos_direction: 'MISSING', agreement: 'unavailable', note: 'x' }, gemini_vs_original: [], uncertainty: 'high', limitations: [] };
    expect(validateGlmOutput(out, pkg).ok).toBe(true);
    expect(qualifySignal({ output: out, pkg }).direction).toBe('NO_SIGNAL');
  });
});

describe('over-long explanation lists (production 2026-11-22 17:00)', () => {
  it('more than 12 findings / 6 limitations: the first ones are kept and the trim reported; the decision part stays strict', async () => {
    const many = (a) => ({ ...a, findings: Array.from({ length: 15 }, () => a.findings[0]), limitations: Array.from({ length: 8 }, (_, i) => 'limit ' + 'abcdefgh'[i]) });
    const r = await glmDailySignalRun(mkEnv(ON, aiConsistent(many)), deps(), { scheduledTs: CUT, now: clock });
    expect(r.status).toBe('completed');
    const rr = run(), out = JSON.parse(rr.output_json);
    expect(out.findings).toHaveLength(12);
    expect(out.limitations).toEqual(['limit a', 'limit b', 'limit c', 'limit d', 'limit e', 'limit f']);
    expect(rr.reason).toMatch(/trimmed beyond the maxima \(explanation only\): 3 findings, 2 limitations/);
    // the decision part is never trimmed or repaired: a contradicting technical label is still rejected
    d1.db.exec('DELETE FROM glm_runs; DELETE FROM glm_signals; DELETE FROM sv2_ai_neurons');
    const bad = (a) => ({ ...many(a), horizons: 'not an array' });
    const r2 = await glmDailySignalRun(mkEnv(ON, aiConsistent(bad)), deps(), { scheduledTs: CUT, now: clock });
    expect(r2.status).toBe('invalid_output');
  });
});

describe('glm-signal-4: no findings list (production 2026-11-22 19:00)', () => {
  it('an answer without findings is valid and qualifies; the prompt no longer asks for findings', async () => {
    const noFindings = (a) => { const b = { ...a }; delete b.findings; return b; };
    const ai = aiConsistent(noFindings);
    const r = await glmDailySignalRun(mkEnv(ON, ai), deps(), { scheduledTs: CUT, now: clock });
    expect(r.status).toBe('completed');
    expect(JSON.parse(run().output_json).findings).toBeUndefined();
    expect(d1.db.prepare('SELECT eligibility FROM glm_signals WHERE horizon_hours = 24').get().eligibility).toBe('CANDIDATE');
    const sys = ai.run.mock.calls[0][1].messages[0].content;
    expect(sys).toContain('Do NOT return a findings list');
    expect(sys).not.toMatch(/findings: \[\{"type"/);
    const g = await glmTickAdjust(mkEnv(ON), { coin: 'BTC', horizon: 24, predictResult: { status: 'ok', persisted: true, ts: CUT + 2 * H, p_up: 0.58 }, selection: { ok: true, chosen_variant: 'original' }, now: CUT + 2 * H });
    expect(g.explanation.findings).toEqual([]);
  });
});

describe('number grounding with honest rounding (production 2026-11-22 22:00)', () => {
  it('a DATA value rounded to fewer decimals is grounded; a number not derivable by rounding is still rejected', async () => {
    const { groundedByRounding } = await import('../glm/signal.js');
    const data = 'DATA: {"atr_pct_of_price":2.347,"ema12":60186.2,"rsi14":47.5648}';
    expect(groundedByRounding(['2.35', '60,186', '47.6', '48'], data)).toEqual([]);
    expect(groundedByRounding(['2.36', '60,187', '3.1', '47.5649'], data)).toEqual(['2.36', '60,187', '3.1', '47.5649']);
  });
  it('the technical item is quoted at prompt precision (>= 100 whole, else 2 decimals); the stored snapshot keeps full precision', async () => {
    const ai = aiConsistent();
    await glmDailySignalRun(mkEnv(ON, ai), deps(), { scheduledTs: CUT, now: clock });
    const user = ai.run.mock.calls[0][1].messages[1].content;
    const data = JSON.parse(user.slice(user.indexOf('{')));
    const t4 = data.items.find((i) => i.ref === data.header.technical.primary_ref);
    for (const [k, v] of Object.entries(t4.content.values)) if (typeof v === 'number') {
      if (Math.abs(v) >= 100) expect(Number.isInteger(v)).toBe(true); else expect(Math.round(v * 100) / 100).toBe(v);
    }
    const stored = JSON.parse(run().usage_json).decision_context.technical.primary.values;
    expect(Object.values(stored).some((v) => typeof v === 'number' && !Number.isInteger(v) && Math.abs(v) >= 100)).toBe(true);
  });
  it('end to end: quoting a DATA value rounded to 1 decimal validates; an invented number is rejected', async () => {
    const mk = (note) => ({ run: vi.fn(async (_m, opts) => {
      const user = opts.messages[1].content, data = JSON.parse(user.slice(user.indexOf('{')));
      const atr = data.items.find((i) => i.ref === data.header.technical.primary_ref).content.atr.atr_pct_of_price;
      return { response: JSON.stringify(consistentAnswer(user, (a) => ({ ...a, technical_assessment: { ...a.technical_assessment, note: note(atr) } }))), usage: { prompt_tokens: 6000, completion_tokens: 500 } };
    }) });
    const ok = await glmDailySignalRun(mkEnv(ON, mk((atr) => `ATR is about ${Number(atr).toFixed(1)} percent of price`)), deps(), { scheduledTs: CUT, now: clock });
    expect(ok.status).toBe('completed');
    d1.db.exec('DELETE FROM glm_runs; DELETE FROM glm_signals; DELETE FROM sv2_ai_neurons');
    const bad = await glmDailySignalRun(mkEnv(ON, mk(() => 'ATR is 987.65 percent of price')), deps(), { scheduledTs: CUT, now: clock });
    expect(bad.status).toBe('invalid_output');
    expect(JSON.parse(run().validation_errors_json).join(' ')).toMatch(/ungrounded_numbers: 987\.65/);
  });
});

describe('indicator periods are DATA (production 2026-11-23 07:00)', () => {
  it('"EMA 12 below EMA 26" and "MACD 12/26/9" validate; the periods are in the technical item', async () => {
    const quote = (a) => ({ ...a, technical_assessment: { ...a.technical_assessment, note: 'EMA 12 below EMA 26; MACD 12/26/9 histogram rising; Bollinger 20 x 2; ATR 14' } });
    const ai = aiConsistent(quote);
    const r = await glmDailySignalRun(mkEnv(ON, ai), deps(), { scheduledTs: CUT, now: clock });
    expect(r.status).toBe('completed');
    const user = ai.run.mock.calls[0][1].messages[1].content, data = JSON.parse(user.slice(user.indexOf('{')));
    const t4 = data.items.find((i) => i.ref === data.header.technical.primary_ref);
    expect(t4.content.params).toMatchObject({ ema_fast: 12, ema_slow: 26, macd_signal: 9, bb_period: 20, bb_k: 2, atr_period: 14, momentum_period: 10, vol_period: 20 });
  });
});
