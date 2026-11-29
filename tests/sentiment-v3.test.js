// Sentiment V3 (CMC-augmented, OD-26): engine rules, point-in-time CMC inputs, the scheduled cycle on a local D1 with the real
// migrations, the V3 GLM contract and budget, read-only routes, and the isolation of V1/V2.
import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { makeD1 } from './replay/d1-sqlite.mjs';
import { normGlobal, normListings, normFearGreed, normAltcoinSeason, normGlobalHistory } from '../cmc/normalise.js';
import { resetCmcClientState } from '../cmc/client.js';
import { resetCmcApiState } from '../cmc/api.js';
import { resetCmcStoreState } from '../cmc/store.js';
import { sv3Compute, sv3CmcReadings, sv3ValidateGlm, sv3GlmFor, sv3ForecastResearch, sv3GlmPackage, sv3ParseV2Row, SV3_VERSION, SV3_SOURCES, SV3_CMC_DATASETS } from '../sentiment-v3/engine.js';
import { runSentimentV3Cycle, handleSv3Routes, sv3GlmBudget, SV3_MAX_CATCH_UP } from '../sentiment-v3/cycle.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const MIG = (f) => readFileSync(join(ROOT, '.ai/migrations', f), 'utf8');
const SETUP = [MIG('0027_sentiment_v2_results.sql'), MIG('0029_sv2_evidence_and_ai_budget.sql'), MIG('0034_cmc_market_intelligence.sql'), MIG('0035_sentiment_v3_results.sql')];
const FX = (n) => JSON.parse(readFileSync(join(ROOT, 'tests/fixtures/cmc', n), 'utf8'));
const H = 3600e3;
const T0 = Date.UTC(2026, 10, 22, 14, 0);
const KEY = 'test-key-not-real-0123456789';
const PRICING = { '@cf/zai-org/glm-4.7-flash': { neurons_per_m_input: 5500, neurons_per_m_output: 36400 } };

beforeEach(() => { resetCmcClientState(); resetCmcApiState(); resetCmcStoreState(); });

// A realistic stored V2 result (shape of sv2Row): seven scored families, breadth and treasury without a fresh source.
function v2Row(ts, over = {}) {
  const families = {
    market_sentiment_news: { score: 39.5, sources_fresh: ['fng', 'cryptonews'], sources_stale: ['foufi'], sources_missing: [], independent_groups: 2 },
    derivatives_positioning: { score: 38.75, sources_fresh: ['funding', 'longshort', 'hypefunding', 'hloi'], sources_stale: [], sources_missing: [], independent_groups: 4 },
    institutional_flows_etf: { score: 14, sources_fresh: ['etfflows', 'sosovalue'], sources_stale: [], sources_missing: [], independent_groups: 2 },
    onchain_activity: { score: 6, sources_fresh: ['onchain'], sources_stale: [], sources_missing: [], independent_groups: 1 },
    macroeconomic: { score: 37.6, sources_fresh: ['macrogeo', 'yield10y', 'usd', 'oil', 'gold'], sources_stale: [], sources_missing: [], independent_groups: 5 },
    cross_asset_equities: { score: 34.67, sources_fresh: ['nasdaq', 'sp500', 'ninemag'], sources_stale: [], sources_missing: [], independent_groups: 3 },
    market_structure_breadth: { score: null, sources_fresh: [], sources_stale: [], sources_missing: ['global'], independent_groups: 0 },
    regulation_geopolitics: { score: 14.5, sources_fresh: ['regulatory', 'geopolitics'], sources_stale: [], sources_missing: [], independent_groups: 2 },
    corporate_treasury_catalysts: { score: null, sources_fresh: [], sources_stale: ['strc'], sources_missing: [], independent_groups: 0 },
  };
  const events = { direction_balance: -0.324, adjustment: -2.42, n_raw: 3, excluded: {}, events: [
    { id: 'e1', type: 'LIQUIDATION_BURST', severity: 'CRITICAL', direction: 'MIXED', weight: 0.388, family: 'derivatives_positioning', overlaps_fresh_family: true },
    { id: 'e2', type: 'LIQUIDATION_BURST', severity: 'HIGH', direction: 'DOWN', weight: 0.366, family: 'derivatives_positioning', overlaps_fresh_family: true },
    { id: 'e3', type: 'LIQUIDATION_BURST', severity: 'HIGH', direction: 'DOWN', weight: 0.346, family: 'derivatives_positioning', overlaps_fresh_family: true } ] };
  const forecast_research = { version: 'sv2f-research-0.2', status: 'ok', sources: {
    model_original: { state: 'fresh', direction: 'DOWN', reading: 44, adjusted_hit_rate: 0.56, resolved_n: 30 },
    model_calibrated: { state: 'fresh', direction: 'DOWN', reading: 46, adjusted_hit_rate: 0.54, resolved_n: 30 },
    forecast_timesfm: { state: 'fresh', direction: 'UP', reading: 52, adjusted_hit_rate: 0.52, resolved_n: 20 },
    forecast_chronos: { state: 'missing', reason: 'no_live_forecast_at_decision' } } };
  return { asset: 'BTC', decision_ts: ts, calc_version: 'sv2-1.1.0', status: 'OK', degraded_reason: null, sentiment_score: 24.01, sentiment_class: 'strongly_bearish',
    confidence: 0.667, evidence_coverage: 0.826, market_regime: 'bearish', regime_json: JSON.stringify({ regime: 'bearish', ret_24h: -0.0251 }),
    event_intensity: 0.746, event_json: JSON.stringify(events), predictive_json: JSON.stringify({ method: 'family_profile_analogues', p_up: 0.3, n: 20 }),
    family_json: JSON.stringify({ families, composite_before_events: 26.43, forecast_research }),
    supporting_ids_json: JSON.stringify(['v1:fng@1', 'event:e2']), contradicting_ids_json: JSON.stringify(['v1:cryptonews@1']),
    missing_json: JSON.stringify({ missing: ['global', 'riskregime'], stale: ['foufi', 'strc'], insufficient: [], unmapped: ['riskregime'] }),
    ai_model: null, ai_status: 'disabled', ai_json: '{}', usage_json: '{}', created_ts: ts + 60e3, ...over };
}
const V2_INSERT = 'INSERT INTO sentiment_v2_results (asset, decision_ts, calc_version, status, degraded_reason, sentiment_score, sentiment_class, confidence, evidence_coverage, market_regime, regime_json, event_intensity, event_json, predictive_json, family_json, supporting_ids_json, contradicting_ids_json, missing_json, ai_model, ai_status, ai_json, usage_json, created_ts) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)';
const v2Vals = (r) => [r.asset, r.decision_ts, r.calc_version, r.status, r.degraded_reason, r.sentiment_score, r.sentiment_class, r.confidence, r.evidence_coverage, r.market_regime, r.regime_json, r.event_intensity, r.event_json, r.predictive_json, r.family_json, r.supporting_ids_json, r.contradicting_ids_json, r.missing_json, r.ai_model, r.ai_status, r.ai_json, r.usage_json, r.created_ts];

const VALUES = {
  global_latest: normGlobal(FX('global_latest.json').data).value,
  listings_top100: normListings(FX('listings_top14.json').data).value,
  fear_greed: normFearGreed(FX('fng_latest.json').data).value,
  altcoin_season: normAltcoinSeason(FX('altseason.json').data).value,
  cmc100: { observed_ts: T0, value: 118.2, change_24h_pct: 0.9, n_constituents: 100 },
  // 30 daily points (the fixture has 2): +0.3 % a day, so the 7 d change is ~+2.1 %
  'global_history:1M': { observed_ts: T0, points: Array.from({ length: 30 }, (_, i) => ({ ts: T0 - (29 - i) * 86400e3, total_market_cap: 2e12 * 1.003 ** i, total_volume_24h: 7e10, btc_dominance: 58.6 })) },
};
const HIST_FIXTURE = normGlobalHistory(FX('global_hist.json').data).value;
const snap = (dataset, fetched, value = VALUES[dataset]) => ({ dataset, fetched_ts: fetched, observed_ts: fetched - 60e3, payload_hash: `h_${dataset}_${fetched}`.padEnd(64, '0'), value });
const allSnaps = (fetched) => Object.fromEntries(SV3_CMC_DATASETS.map((d) => [d.dataset, snap(d.dataset, fetched)]));

async function putSnap(d1, s) {
  await d1.binding.prepare('INSERT INTO cmc_snapshots (dataset, endpoint, fetched_ts, observed_ts, cmc_timestamp, credits, status, issues_json, payload_json, payload_hash, norm_version, client_version, git_sha, correlation_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .bind(s.dataset, '/x', s.fetched_ts, s.observed_ts, null, 1, 'ok', '[]', JSON.stringify(s.value), s.payload_hash, 'cmc-norm-1', 'cmc-client-1', null, null).run();
}
function res(status, body) { const text = JSON.stringify(body); return { status, ok: status < 300, headers: { get: () => null }, text: async () => text, json: async () => body }; }
function mockCmc() {
  const calls = [];
  const byPath = {
    '/v1/global-metrics/quotes/latest': FX('global_latest.json'), '/v1/cryptocurrency/listings/latest': FX('listings_top14.json'),
    '/v3/fear-and-greed/latest': FX('fng_latest.json'), '/v1/altcoin-season-index/latest': FX('altseason.json'),
    '/v3/index/cmc100-latest': { status: { error_code: 0, credit_count: 1 }, data: { value: 118.2, value_24h_percentage_change: 0.9, last_update: '2026-11-22T14:55:00.000Z', constituents: [] } },
    '/v1/global-metrics/quotes/historical': FX('global_hist.json'),
  };
  return { calls, fetchImpl: async (url) => { const u = new URL(url); calls.push(u.pathname); return byPath[u.pathname] ? res(200, byPath[u.pathname]) : res(404, { status: { error_code: 404 } }); } };
}
const mockAi = (answer) => { const calls = []; return { calls, run: async (model, input) => { calls.push({ model, input }); return { response: answer, usage: { prompt_tokens: 900, completion_tokens: 40 } }; } }; };
const ENV = (d1, extra = {}) => ({ DB: d1.binding, SV3_ENABLED: '1', CMC_API_KEY: KEY, CMC_ENABLED: '1', GLM_DAILY_NEURONS: '5000', ...extra });
const tableHash = async (d1, t) => JSON.stringify((await d1.binding.prepare(`SELECT * FROM ${t} ORDER BY 1`).all()).results);

describe('engine: V3 = V2 + CMC sources with V2 rules', () => {
  const v2 = sv3ParseV2Row(v2Row(T0));
  it('no CMC snapshot: the V3 score equals V2, CMC-only families stay empty and the row says cmc_unavailable', () => {
    const r = sv3Compute(v2, { snapshots: {} });
    expect(r.sentiment_score).toBe(24.01);
    expect(r.composite_before_events).toBe(26.43);
    expect(r.status).toBe('DEGRADED');
    expect(r.degraded_reason).toBe('cmc_unavailable');
    expect(r.families.market_rotation.score).toBeNull();
    expect(r.families.global_market.score).toBeNull();
    // V2's own coverage is reproduced from its stored source lists (19 fresh of 23 known); missing CMC is not "known"
    expect(r.evidence_coverage).toBeCloseTo(0.826, 3);
    expect(r.calc_version).toBe(SV3_VERSION);
    expect(r.base_calc_version).toBe('sv2-1.1.0');
  });
  it('fresh CMC fills market_structure_breadth and the two new families; composite is the equal-family mean', () => {
    const t = T0, snaps = allSnaps(t - 30 * 60e3);
    const r = sv3Compute(v2, { snapshots: snaps });
    const { readings } = sv3CmcReadings(snaps, t);
    expect(Object.values(readings).every((x) => x.state === 'fresh')).toBe(true);
    expect(readings.cmc_fear_greed.value).toBe(VALUES.fear_greed.value);
    const b = readings.cmc_breadth_24h.value, b7 = readings.cmc_breadth_7d.value;
    expect(r.families.market_structure_breadth.score).toBeCloseTo((b + b7) / 2, 2);
    expect(r.families.market_structure_breadth.origin).toBe('cmc');
    // market_sentiment_news: two V2 groups (mean 39.5) + CMC Fear & Greed as a third independent group
    expect(r.families.market_sentiment_news.score).toBeCloseTo((39.5 * 2 + readings.cmc_fear_greed.value) / 3, 2);
    expect(r.families.market_sentiment_news.origin).toBe('v2+cmc');
    const scored = Object.values(r.families).filter((f) => f.score !== null);
    expect(scored).toHaveLength(10);
    const v2Sum = 26.43 * 7 - 39.5;
    const expected = (v2Sum + r.families.market_sentiment_news.score + r.families.market_structure_breadth.score + r.families.market_rotation.score + r.families.global_market.score) / 10;
    expect(r.composite_before_events).toBeCloseTo(expected, 1);
    expect(r.status).toBe('OK');
    expect(r.cmc.provenance.every((p) => p.payload_hash && p.fetched_ts <= t)).toBe(true);
    expect(r.supporting_ids.concat(r.contradicting_ids).some((id) => id.startsWith('cmc:cmc_fear_greed@'))).toBe(true);
    expect(r.evidence_coverage).toBeCloseTo((19 + 7) / (23 + 7), 3);
  });
  it('stale and missing snapshots are excluded, never imputed as 50', () => {
    const snaps = allSnaps(T0 - 4 * H);                     // older than the 3 h limit (history keeps 36 h)
    const r = sv3Compute(v2, { snapshots: snaps });
    expect(r.cmc.readings.cmc_fear_greed.state).toBe('stale');
    expect(r.cmc.readings.cmc_mcap_7d.state).toBe('fresh');
    expect(r.families.market_rotation.score).toBeNull();
    expect(r.families.market_rotation.sources_stale).toEqual(['cmc_altcoin_season', 'cmc_dominance_shift']);
    expect(r.missing.cmc.stale.length).toBe(6);
  });
  it('no look-ahead: a snapshot fetched after the decision is refused', () => {
    expect(() => sv3Compute(v2, { snapshots: { fear_greed: snap('fear_greed', T0 + 1) } })).toThrow(/look-ahead/);
  });
  it('events: overlap is re-evaluated against V3 fresh families with V2 formula (a breadth event is halved once breadth is fresh)', () => {
    const row = v2Row(T0);
    const ev = JSON.parse(row.event_json);
    ev.events = [{ id: 'm1', type: 'PRICE_MOVE', severity: 'HIGH', direction: 'DOWN', weight: 0.5, family: 'market_structure_breadth', overlaps_fresh_family: false }];
    ev.adjustment = -3.73; ev.direction_balance = -1;
    const p = sv3ParseV2Row({ ...row, event_json: JSON.stringify(ev), event_intensity: 0.373 });
    expect(sv3Compute(p, { snapshots: {} }).events.adjustment).toBe(-3.73);
    const r = sv3Compute(p, { snapshots: allSnaps(T0 - 60e3) });
    expect(r.events.overlap_reevaluated).toEqual(['m1']);
    expect(r.events.adjustment).toBeCloseTo(10 * 0.373 * -0.5, 2);
  });
  it('a FAILED V2 row with fresh CMC is still computed from CMC families and marked low coverage, never OK', () => {
    const row = v2Row(T0, { status: 'FAILED', sentiment_score: null, family_json: JSON.stringify({ families: {}, composite_before_events: null }), missing_json: JSON.stringify({ missing: ['fng', 'funding', 'nasdaq', 'etfflows', 'onchain', 'usd', 'oil', 'gold', 'regulatory', 'sp500'], stale: [], insufficient: [], unmapped: [] }) });
    const r = sv3Compute(sv3ParseV2Row(row), { snapshots: allSnaps(T0 - 60e3) });
    expect(r.status).not.toBe('OK');
  });
  it('every CMC mapping stays on the 0-100 scale for extreme inputs', () => {
    const g = { ...VALUES.global_latest, btc_dominance_change_pp: 9, total_market_cap_change_24h_pct: -40 };
    const { readings } = sv3CmcReadings({ ...allSnaps(T0 - 1), global_latest: snap('global_latest', T0 - 1, g) }, T0);
    for (const r of Object.values(readings)) if (r.state === 'fresh') { expect(r.value).toBeGreaterThanOrEqual(0); expect(r.value).toBeLessThanOrEqual(100); }
    expect(readings.cmc_dominance_shift.value).toBeLessThan(1);
    expect(Object.keys(SV3_SOURCES)).toHaveLength(7);
  });
  it('a history snapshot too short for a 7 d change is insufficient (not stale, not 50)', () => {
    const { readings } = sv3CmcReadings({ ...allSnaps(T0 - 1), 'global_history:1M': snap('global_history:1M', T0 - 1, HIST_FIXTURE) }, T0);
    expect(readings.cmc_mcap_7d.state).toBe('insufficient');
  });
});

describe('V3 GLM contract (sv3-glm-0.2)', () => {
  const r = sv3Compute(sv3ParseV2Row(v2Row(T0)), { snapshots: allSnaps(T0 - 60e3) });
  const pre = sv3ForecastResearch(r, JSON.parse(v2Row(T0).family_json).forecast_research, null);
  const { pkg, allowedIds } = sv3GlmPackage(r, pre);
  const cmcId = allowedIds.find((x) => x.startsWith('cmc:')), famId = allowedIds.find((x) => x.startsWith('family:'));
  it('package: citable ids for families, CMC readings, forecasts and events; no raw CMC payload', () => {
    expect(pkg.citable_ids).toEqual(allowedIds);
    expect(allowedIds.some((x) => x.startsWith('forecast:'))).toBe(true);
    expect(allowedIds.some((x) => x.startsWith('event:'))).toBe(true);
    expect(JSON.stringify(pkg)).not.toMatch(/"assets"|"quote"/);
  });
  it('validation is strict: no extra keys, known ids only, strength rules', () => {
    expect(sv3ValidateGlm({ direction: 'UP', strength: 'weak', cited_ids: [cmcId, famId], contradictions: [] }, allowedIds)).toMatchObject({ ok: true, value: { corroborated: true } });
    expect(sv3ValidateGlm({ direction: 'UP', strength: 'weak', cited_ids: [cmcId], contradictions: [] }, allowedIds).value.corroborated).toBe(false);
    expect(sv3ValidateGlm({ direction: 'UP', strength: 'weak', cited_ids: [cmcId], contradictions: [], score: 70 }, allowedIds).ok).toBe(false);
    expect(sv3ValidateGlm({ direction: 'UP', strength: 'weak', cited_ids: ['cmc:invented@x'], contradictions: [] }, allowedIds).ok).toBe(false);
    expect(sv3ValidateGlm({ direction: 'NONE', strength: 'strong', cited_ids: [famId], contradictions: [] }, allowedIds).ok).toBe(false);
    expect(sv3ValidateGlm({ direction: 'DOWN', strength: null, cited_ids: [famId], contradictions: [] }, allowedIds).ok).toBe(false);
    expect(sv3ValidateGlm({ direction: 'DOWN', strength: 'strong', cited_ids: [famId], contradictions: [{ ids: [famId] }] }, allowedIds).ok).toBe(false);
  });
  it('rationale: optional plain text, trimmed and sanitised; never affects direction or corroboration', () => {
    const base = { direction: 'DOWN', strength: 'weak', cited_ids: [cmcId, famId], contradictions: [] };
    expect(sv3ValidateGlm(base, allowedIds).value.rationale).toBeNull();
    const v = sv3ValidateGlm({ ...base, rationale: '  Breadth <b>weak</b>\nand fear high. ' + 'x'.repeat(400) }, allowedIds);
    expect(v.ok).toBe(true);
    expect(v.value.rationale.startsWith('Breadth b weak /b and fear high.')).toBe(true);
    expect(v.value.rationale.length).toBe(300);
    expect(v.value).toMatchObject({ direction: 'DOWN', strength: 'weak', corroborated: true });
    expect(sv3ValidateGlm({ ...base, rationale: 42 }, allowedIds).ok).toBe(false);
  });
  it('applied only when corroborated and valid; bounded to 5 points; never across 50 (no-flip)', () => {
    const sig = { decision_ts: T0, valid_until_ts: T0 + 6 * H, direction: 'UP', strength: 'strong', corroborated: true };
    expect(sv3GlmFor(sig, T0 + H)).toMatchObject({ state: 'applied', adjustment: 5 });
    expect(sv3GlmFor(sig, T0 - 1).state).toBe('not_yet_valid');
    expect(sv3GlmFor(sig, T0 + 6 * H).state).toBe('expired');
    expect(sv3GlmFor({ ...sig, corroborated: false }, T0).state).toBe('not_eligible');
    const fr = sv3ForecastResearch({ ...r, sentiment_score: 48, composite_before_events: 48 + 2.42 }, { sources: {} }, sv3GlmFor(sig, T0));
    expect(fr.enhanced_score).toBe(50);
    expect(fr.glm.clipped_no_flip).toBe(true);
  });
});

describe('cycle on a local D1 (real migrations 0027, 0029, 0034, 0035)', () => {
  async function world({ v2 = [T0 - 2 * H, T0 - H], snaps = [T0 - 3 * H + 1, T0 - 90 * 60e3] } = {}) {
    const d1 = makeD1(SETUP);
    for (const ts of v2) await d1.binding.prepare(V2_INSERT).bind(...v2Vals(v2Row(ts))).run();
    for (const f of snaps) for (const d of SV3_CMC_DATASETS) await putSnap(d1, snap(d.dataset, f));
    return d1;
  }
  it('first run: only the newest V2 decision (no back-fill); writes only sentiment_v3_results; V2 untouched; idempotent', async () => {
    const d1 = await world();
    const before = await tableHash(d1, 'sentiment_v2_results');
    const m = mockCmc();
    const logStart = d1.log.length;
    const r = await runSentimentV3Cycle(ENV(d1), { nowTs: T0, queryBudget: 47, fetchImpl: m.fetchImpl });
    expect(r.ok).toBe(true);
    expect(r.written).toBe(1);
    expect(r.decisions[0].decision_ts).toBe(T0 - H);
    expect(await tableHash(d1, 'sentiment_v2_results')).toBe(before);
    const rows = (await d1.binding.prepare('SELECT * FROM sentiment_v3_results').all()).results;
    expect(rows).toHaveLength(1);
    expect(rows[0].calc_version).toBe(SV3_VERSION);
    const cmc = JSON.parse(rows[0].cmc_json);
    // snapshot fetched 90 min before the decision is the one used; the one fetched during this run (after the decision) is not
    expect(cmc.provenance.find((p) => p.dataset === 'fear_greed').fetched_ts).toBe(T0 - 90 * 60e3);
    expect(rows[0].enhanced_score).not.toBeNull();
    // CMC refresh through the audited ledger: credits reserved and settled, snapshots stored with a hash
    const led = (await d1.binding.prepare('SELECT reserved, actual FROM cmc_credit_budget').all()).results;
    expect(led[0].actual).toBeGreaterThan(0);
    expect(led[0].reserved).toBe(led[0].actual);
    expect(m.calls.length).toBeLessThanOrEqual(6);
    const writes = d1.log.slice(logStart).filter((x) => /^(INSERT|UPDATE|DELETE)/i.test(x.sql)).map((x) => (x.sql.match(/^(?:INSERT(?: OR IGNORE)? INTO|UPDATE|DELETE FROM) (\w+)/i) || [])[1]);
    expect(writes).toContain('sentiment_v3_results');
    expect(writes.filter((w) => !/sentiment_v3_results|cmc_snapshots|cmc_credit_budget|cmc_usage_daily/.test(w))).toEqual([]);
    const again = await runSentimentV3Cycle(ENV(d1), { nowTs: T0 + 1, queryBudget: 47, fetchImpl: mockCmc().fetchImpl });
    expect(again.written).toBe(0);
    expect(again.reason).toBe('no new V2 decision');
  });
  it('catch-up: later runs take the V2 decisions after the last V3 one, oldest first, at most 3', async () => {
    const d1 = await world({ v2: [T0 - 6 * H, T0 - 5 * H, T0 - 4 * H, T0 - 3 * H, T0 - 2 * H, T0 - H] });
    await d1.binding.prepare("INSERT INTO sentiment_v3_results (asset, decision_ts, calc_version, base_calc_version, status, ai_status, created_ts) VALUES ('BTC', ?, ?, 'sv2-1.1.0', 'OK', 'disabled', ?)").bind(T0 - 6 * H, SV3_VERSION, T0).run();
    const r = await runSentimentV3Cycle(ENV(d1, { CMC_ENABLED: '0' }), { nowTs: T0, queryBudget: 47 });
    expect(r.decisions.map((x) => x.decision_ts)).toEqual([T0 - 5 * H, T0 - 4 * H, T0 - 3 * H]);
    expect(SV3_MAX_CATCH_UP).toBe(3);
    expect(r.cmc_refresh.skipped).toBe(true);
  });
  it('respects the D1 query budget it is given (defers, never a partial write)', async () => {
    const d1 = await world();
    expect((await runSentimentV3Cycle(ENV(d1), { nowTs: T0, queryBudget: 3 })).deferred_d1_budget).toBe(true);
    const r = await runSentimentV3Cycle(ENV(d1), { nowTs: T0, queryBudget: 12, fetchImpl: mockCmc().fetchImpl });
    expect(r.written).toBe(1);
    expect(r.d1_queries).toBeLessThanOrEqual(12);
    expect(r.cmc_refresh.datasets.some((x) => x.state === 'deferred_d1_budget')).toBe(true);
  });
  it('disabled, or migration 0035 missing: no query against V3 and nothing written', async () => {
    const d1 = await world();
    expect(await runSentimentV3Cycle({ ...ENV(d1), SV3_ENABLED: '0' }, { nowTs: T0 })).toMatchObject({ skipped: true, reason: 'disabled' });
    const bare = makeD1([MIG('0027_sentiment_v2_results.sql')]);
    expect((await runSentimentV3Cycle(ENV(bare), { nowTs: T0 })).reason).toMatch(/0035 not applied/);
  });
  it('V3 GLM: one call for the newest decision through the shared Neuron ledger and the V3 sub-cap; output validated; enhanced score only', async () => {
    const d1 = await world();
    const ai = mockAi(null);
    // the model answers with ids it was given: build the answer from the real package
    ai.run = async (model, input) => {
      ai.calls.push({ model, input });
      const pkg = JSON.parse(input.messages[1].content);
      const cmc = pkg.citable_ids.find((x) => x.startsWith('cmc:')), fam = pkg.citable_ids.find((x) => x.startsWith('family:'));
      return { response: { direction: 'DOWN', strength: 'moderate', cited_ids: [cmc, fam], contradictions: [] }, usage: { prompt_tokens: 1500, completion_tokens: 40 } };
    };
    const env = ENV(d1, { AI: ai, SV3_GLM_ENABLED: '1', SV3_GLM_DAILY_NEURONS: '400' });
    const r = await runSentimentV3Cycle(env, { nowTs: T0, queryBudget: 47, fetchImpl: mockCmc().fetchImpl, pricing: PRICING });
    expect(r.glm.status).toBe('ok');
    expect(ai.calls).toHaveLength(1);
    expect(ai.calls[0].model).toBe('@cf/zai-org/glm-4.7-flash');
    const row = (await d1.binding.prepare('SELECT sentiment_score, enhanced_score, forecast_json, ai_status, ai_json FROM sentiment_v3_results').all()).results[0];
    const fr = JSON.parse(row.forecast_json);
    expect(fr.glm.state).toBe('applied');
    expect(fr.glm.adjustment).toBeCloseTo(-10 / 3, 2);
    expect(row.ai_status).toBe('ok');
    const led = (await d1.binding.prepare('SELECT model, status, actual_neurons FROM sv2_ai_neurons').all()).results;
    expect(led).toEqual([expect.objectContaining({ model: 'sv3:@cf/zai-org/glm-4.7-flash', status: 'ok' })]);
  });
  it('V3 GLM budget: refused when the V3 sub-cap or the shared GLM budget would be exceeded (no model call)', async () => {
    const d1 = await world();
    const day = new Date(T0).toISOString().slice(0, 10);
    await d1.binding.prepare("INSERT INTO sv2_ai_neurons (day, slot, reserved_ts, model, reserved_neurons, actual_neurons, status) VALUES (?, 1, ?, '@cf/zai-org/glm-4.7-flash', 4990, 4990, 'ok')").bind(day, T0).run();
    const ai = mockAi({ direction: 'NONE', strength: null, cited_ids: ['x'], contradictions: [] });
    const r = await runSentimentV3Cycle(ENV(d1, { AI: ai, SV3_GLM_ENABLED: '1', SV3_GLM_DAILY_NEURONS: '400' }), { nowTs: T0, queryBudget: 47, fetchImpl: mockCmc().fetchImpl, pricing: PRICING });
    expect(r.glm.status).toBe('quota_guard');
    expect(ai.calls).toHaveLength(0);
    expect(sv3GlmBudget({ SV3_GLM_ENABLED: '1', SV3_GLM_DAILY_NEURONS: '99999' })).toBe(1000);
    expect(sv3GlmBudget({ SV3_GLM_ENABLED: '0', SV3_GLM_DAILY_NEURONS: '400' })).toBe(0);
  });
  it('V3 GLM invalid output: stored as invalid_output, no adjustment, baseline unchanged', async () => {
    const d1 = await world();
    const ai = mockAi({ direction: 'UP', strength: 'strong', cited_ids: ['made-up'], contradictions: [], score: 90 });
    const r = await runSentimentV3Cycle(ENV(d1, { AI: ai, SV3_GLM_ENABLED: '1', SV3_GLM_DAILY_NEURONS: '400' }), { nowTs: T0, queryBudget: 47, fetchImpl: mockCmc().fetchImpl, pricing: PRICING });
    expect(r.glm.status).toBe('invalid_output');
    const row = (await d1.binding.prepare('SELECT forecast_json FROM sentiment_v3_results').all()).results[0];
    expect(JSON.parse(row.forecast_json).glm.state).toBe('missing');
  });
});

describe('routes /api/sentiment-v3/* (read-only, same exposure rules as /api/cmc/*)', () => {
  const allow = () => ({ async limit() { return { success: true }; } });
  const call = (path, env, deps = {}, method = 'GET') => handleSv3Routes(new Request('https://w' + path, { method }), env, new URL('https://w' + path), {}, { now: () => T0, ...deps });
  const v2Comparison = async () => ({ result: { points: [{ ts: T0 - H, v1: 30, v2: 24.01, btc: 66000 }, { ts: T0 - 30 * 60e3, v1: 31, v2: null, btc: 66100 }], series_status: { v2: { last_ts: T0 - H } } } });
  it('comparison: V1/V2/BTC from the V2 comparison, V3 joined on the same timestamp, attribution included', async () => {
    const d1 = makeD1(SETUP);
    await d1.binding.prepare("INSERT INTO sentiment_v3_results (asset, decision_ts, calc_version, base_calc_version, status, sentiment_score, enhanced_score, ai_status, created_ts) VALUES ('BTC', ?, ?, 'sv2-1.1.0', 'OK', 27.5, 26.9, 'disabled', ?)").bind(T0 - H, SV3_VERSION, T0).run();
    const env = { DB: d1.binding, CMC_API_KEY: KEY, CMC_ENABLED: '1', CMC_RATE_LIMITER: allow(), CMC_GLOBAL_RATE_LIMITER: allow(), ROUTE_EDGE_CACHE: '0' };
    const res = await call('/api/sentiment-v3/comparison?period=24h', env, { v2Comparison });
    const j = await res.json();
    expect(res.status).toBe(200);
    expect(j.points[0]).toEqual({ ts: T0 - H, v1: 30, v2: 24.01, btc: 66000, v3: 27.5, v3_enhanced: 26.9, v3_status: 'OK' });
    expect(j.points[1].v3).toBeNull();
    expect(j.attribution_text).toBe('Data provided by CoinMarketCap.com');
    expect(j.governance).toMatch(/No accuracy improvement is claimed/);
    const l = await (await call('/api/sentiment-v3/latest', env)).json();
    expect(l.latest.sentiment_score).toBe(27.5);
    expect(l.config.calc_version).toBe(SV3_VERSION);
    expect(JSON.stringify(l)).not.toContain(KEY);
  });
  it('input validation, GET only, unknown routes; fail closed without rate limiters while CMC is enabled', async () => {
    const d1 = makeD1(SETUP);
    const env = { DB: d1.binding, CMC_API_KEY: KEY, CMC_ENABLED: '1', CMC_RATE_LIMITER: allow(), CMC_GLOBAL_RATE_LIMITER: allow(), ROUTE_EDGE_CACHE: '0' };
    expect((await call('/api/sentiment-v3/comparison?period=5y', env, { v2Comparison })).status).toBe(400);
    expect((await call('/api/sentiment-v3/latest', env, {}, 'POST')).status).toBe(405);
    expect((await call('/api/sentiment-v3/nope', env)).status).toBe(404);
    expect((await call('/api/sentiment-v3/latest', { DB: d1.binding, CMC_API_KEY: KEY, CMC_ENABLED: '1' })).status).toBe(503);
    const deny = { async limit() { return { success: false }; } };
    expect((await call('/api/sentiment-v3/latest', { ...env, CMC_RATE_LIMITER: deny })).status).toBe(429);
    expect(await handleSv3Routes(new Request('https://w/api/other'), env, new URL('https://w/api/other'))).toBeNull();
  });
  it('latest before migration 0035: not_migrated, not an error', async () => {
    const j = await (await call('/api/sentiment-v3/latest', { DB: makeD1([]).binding, CMC_ENABLED: '0', ROUTE_EDGE_CACHE: '0' })).json();
    expect(j.state).toBe('not_migrated');
    expect(j.ok).toBe(true);
  });
});

describe('real worker.js scheduled() entry point', () => {
  it('GLM_SCHEDULE_CRON at 04 UTC (no GLM hour): runs the V3 cycle, writes a V3 row, never touches V2', async () => {
    const { default: worker } = await import('../worker.js');
    const { GLM_SCHEDULE_CRON } = await import('../glm/runner.js');
    const at = Date.UTC(2026, 10, 22, 4, 0);
    const d1 = makeD1(SETUP);
    await d1.binding.prepare(V2_INSERT).bind(...v2Vals(v2Row(at - H))).run();
    for (const d of SV3_CMC_DATASETS) await putSnap(d1, snap(d.dataset, at - 2 * H));
    const before = await tableHash(d1, 'sentiment_v2_results');
    const pending = [];
    // CMC disabled here (no network in tests): the cycle computes from stored snapshots and skips the refresh
    await worker.scheduled({ cron: GLM_SCHEDULE_CRON, scheduledTime: at }, { DB: d1.binding, SV3_ENABLED: '1', CMC_ENABLED: '0', GLM_DAILY_NEURONS: '5000' }, { waitUntil: (p) => pending.push(p) });
    await Promise.all(pending);
    const rows = (await d1.binding.prepare('SELECT decision_ts, status, sentiment_score FROM sentiment_v3_results').all()).results;
    expect(rows).toEqual([expect.objectContaining({ decision_ts: at - H, status: 'OK' })]);
    expect(await tableHash(d1, 'sentiment_v2_results')).toBe(before);
  });
});

describe('wiring, schedule and migration 0035', () => {
  const W = readFileSync(join(ROOT, 'worker.js'), 'utf8');
  it('runs in the GLM_SCHEDULE_CRON invocation after the V2 GLM, with GLM\'s worst-case D1 queries reserved', async () => {
    const { GLM_TRIGGER_RUN_QUERIES, GLM_SCHEDULE_CRON, glmRunHours } = await import('../glm/runner.js');
    expect(Number(W.match(/const SV3_GLM_HOUR_RESERVED_QUERIES = (\d+);/)[1])).toBeGreaterThanOrEqual(GLM_TRIGGER_RUN_QUERIES + 2);
    expect(W).toMatch(/ctx\.waitUntil\(Promise\.resolve\(glmRun\)\.then\(\(\) => runSentimentV3Cycle\(env/);
    // every non-tick hour; 01 and 04 run no GLM analysis. 08 is a GLM hour since OD-28 (first run after the day's forecasts
    // arrive): V3 then runs on the budget left after GLM's reserved worst case, as at every other GLM hour.
    const hours = GLM_SCHEDULE_CRON.split(' ')[1].split(',').map(Number);
    expect(hours).toEqual([1, 2, 4, 5, 7, 8, 10, 11, 13, 14, 16, 17, 19, 20, 22, 23]);
    expect(hours.every((h) => h % 3 !== 0 || h === 7)).toBe(true);
    for (const h of [1, 4]) expect(glmRunHours({})).not.toContain(h);
    expect(glmRunHours({})).toContain(8);
  });
  it('V2 never reads V3; V3 reads V2 results only through SELECT', () => {
    expect(W).not.toMatch(/sentiment_v3_results/);
    const cyc = readFileSync(join(ROOT, 'sentiment-v3/cycle.js'), 'utf8');
    expect(cyc).not.toMatch(/(INSERT|UPDATE|DELETE)[^'"]*sentiment_v2_results/i);
    expect(cyc).not.toMatch(/(INSERT|UPDATE|DELETE)[^'"]*\b(history|predictions|glm_runs|glm_signals|research_sentiment_archive)\b/i);
  });
  it('migration 0035 is additive; its rollback drops only its own objects; staging plan includes it', async () => {
    const sm = await import('../scripts/staging-migrations.mjs');
    expect(sm.assertAdditive('0035_sentiment_v3_results.sql', MIG('0035_sentiment_v3_results.sql')).map((o) => o.name)).toEqual(['sentiment_v3_results', 'idx_sv3_asset_version_ts']);
    expect(sm.PLAN.map((p) => p.file)).toContain('0035_sentiment_v3_results.sql');
    const down = readFileSync(join(ROOT, '.ai/rollback/0035_sentiment_v3_results.down.sql'), 'utf8');
    expect(down.match(/DROP (TABLE|INDEX) IF EXISTS (\w+)/g)).toEqual(['DROP INDEX IF EXISTS idx_sv3_asset_version_ts', 'DROP TABLE IF EXISTS sentiment_v3_results']);
  });
  it('the CMC key never appears in V3 source, config or responses', () => {
    for (const f of ['sentiment-v3/engine.js', 'sentiment-v3/cycle.js', 'wrangler.toml', 'wrangler.staging.toml']) expect(readFileSync(join(ROOT, f), 'utf8')).not.toMatch(/X-CMC_PRO_API_KEY|CMC_API_KEY\s*=/);
  });
});
