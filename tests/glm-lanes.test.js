// QUI-16 direct lanes (glm-lanes-1) and qualification families (qui16-fam-1). Design: Linear doc d8753b798dd7 R3.
// Weights are owner-selected (2026-12-03), not validated. Real SQLite (node:sqlite) for the tick integration.
import { describe, it, expect, beforeEach } from 'vitest';
import { makeD1 } from './replay/d1-sqlite.mjs';
import { H, CUT, V1_DDL, V2_DDL, seed, mig } from './helpers/glm-fixture.js';
import { glmTickAdjust, glmLaneInputs } from '../glm/runner.js';
import { glmLaneFlags, foufiLane, sourceLean, macrogeoLane, positioningLane, composeLanes, GLM_LANES_VERSION } from '../glm/lanes.js';
import { normV1SourceObs, normV1Foufi } from '../glm/adapters.js';
import { familiesOf } from '../glm/signal.js';
import { buildPackage } from '../glm/package.js';
import { checkFile } from '../scripts/production-migration.mjs';

const T = CUT + 2 * H;   // tick
const valid = (lane, term) => ({ lane, validity: 'valid', term });
const ev = (o = {}) => ({ version: 'foufi-evidence-1', status: 'ok', quotes: [{ t: '03:12', fr: 'Je reste baissier', supports: 'BTC' }], horizon: 'days', horizon_quote: null, price_levels: [], dropped: { quotes: 0, price_levels: 0 }, ...o });
const digest = (o = {}) => ({ video_id: 'v1', published_ts: T - 5 * H, fetched_ts: T - 4 * H, transcript_status: 'ok',
  summary_json: JSON.stringify({ coins: { BTC: { score: o.score ?? -2, note: 'x' } }, evidence: o.evidence === undefined ? ev() : o.evidence }), ...(o.row || {}) });
const obs = (id, score, o = {}) => ({ slot_ts: T - H, source_id: id, status: 'ok', score, observed_at: T - H, fetched_at: T - H + 5e3, ...o });

describe('composition (design R3.1, the 7 worked cases)', () => {
  const C = (baseline, g, f, m, p) => composeLanes({ baseline_p_up: baseline, g, lanes: [valid('foufi', f), valid('macrogeo', m), valid('positioning', p)], totalCap: 0.10 });
  it('all bearish at max: raw -0.13 clamped to -0.10', () => {
    const c = C(0.45, -0.03, -0.06, -0.02, -0.02);
    expect(c).toMatchObject({ raw: -0.13, total: -0.1, final_p_up: 0.35, reason: 'applied_total_capped', total_capped: true });
  });
  it('conflict: terms net out', () => expect(C(0.45, 0, -0.06, 0.02, 0.02)).toMatchObject({ raw: -0.02, final_p_up: 0.43, reason: 'applied' }));
  it('all absent or stale: no change', () => {
    const c = composeLanes({ baseline_p_up: 0.45, g: 0, lanes: [{ lane: 'foufi', validity: 'stale', term: -0.06 }, { lane: 'macrogeo', validity: 'missing', term: 0 }], totalCap: 0.10 });
    expect(c).toMatchObject({ raw: 0, total: 0, final_p_up: 0.45, applied: 0, reason: 'no_lane_input' });
  });
  it('Foufi only', () => expect(C(0.45, 0, 0.03, 0, 0)).toMatchObject({ final_p_up: 0.48, reason: 'applied' }));
  it('flip blocked downwards (against the unchanged baseline)', () => expect(C(0.52, -0.03, -0.06, -0.02, 0)).toMatchObject({ raw: -0.11, total: -0.1, final_p_up: 0.5, flip_capped: true, reason: 'applied_no_flip_capped' }));
  it('flip blocked upwards', () => expect(C(0.45, 0, 0.06, 0.02, 0.02)).toMatchObject({ total: 0.1, final_p_up: 0.5, reason: 'applied_no_flip_capped' }));
  it('Foufi invalid, others bullish: invalid lane contributes 0', () => {
    const c = composeLanes({ baseline_p_up: 0.45, lanes: [{ lane: 'foufi', validity: 'invalid', term: 0.06 }, valid('macrogeo', 0.02), valid('positioning', 0.02)], totalCap: 0.10 });
    expect(c).toMatchObject({ raw: 0.04, final_p_up: 0.49, reason: 'applied' });
    expect(c.terms.foufi).toBe(0);
  });
  it('total cap can never exceed the code hard maximum 0.10; allowFlip lets it cross', () => {
    expect(composeLanes({ baseline_p_up: 0.5, lanes: [valid('foufi', 0.3)], totalCap: 0.5 }).total).toBe(0.1);
    expect(composeLanes({ baseline_p_up: 0.45, lanes: [valid('foufi', 0.1)], totalCap: 0.1, allowFlip: true }).final_p_up).toBe(0.55);
  });
  it('probability clamp 0.02 / 0.98 still applies', () => {
    expect(composeLanes({ baseline_p_up: 0.05, lanes: [valid('foufi', -0.1)], totalCap: 0.1 }).final_p_up).toBe(0.02);
  });
});

describe('flags', () => {
  it('lanes are off unless the total cap and a lane cap are > 0; caps clamp to 0.10', () => {
    expect(glmLaneFlags({}).enabled).toBe(false);
    expect(glmLaneFlags({ GLM_FOUFI_LANE_CAP: '0.06' }).enabled).toBe(false);
    expect(glmLaneFlags({ GLM_TOTAL_CAP: '0.10' }).enabled).toBe(false);
    expect(glmLaneFlags({ GLM_TOTAL_CAP: '0.5', GLM_FOUFI_LANE_CAP: '0.06' })).toMatchObject({ enabled: true, totalCap: 0.1, foufiCap: 0.06, sourceCap: 0 });
    expect(glmLaneFlags({ GLM_TOTAL_CAP: 'x', GLM_FOUFI_LANE_CAP: '0.06' }).enabled).toBe(false);
  });
});

describe('Foufi lane (fail-closed)', () => {
  it('score +-1 -> +-cap/2, +-2 -> +-cap, 0 -> 0', () => {
    expect(foufiLane(digest({ score: -2 }), T, 0.06)).toMatchObject({ validity: 'valid', direction: 'DOWN', term: -0.06, raw_score: -2 });
    expect(foufiLane(digest({ score: 1 }), T, 0.06)).toMatchObject({ direction: 'UP', term: 0.03 });
    expect(foufiLane(digest({ score: 0 }), T, 0.06)).toMatchObject({ validity: 'valid', term: 0, abstain_reason: 'neutral' });
  });
  it('carries provenance and freshness', () => {
    expect(foufiLane(digest(), T, 0.06)).toMatchObject({ lane: 'foufi', record_id: 'v1', observed_ts: T - 5 * H, first_available_ts: T - 4 * H, age_h: 5, freshness_limit_h: 30, evidence: { status: 'ok', quotes: 1, horizon: 'days' } });
  });
  it.each([
    ['no digest', null, 'no_digest'],
    ['older than 30 h', digest({ row: { published_ts: T - 31 * H, fetched_ts: T - 30 * H } }), 'older_than_30h'],
    ['summary generated after the tick', digest({ row: { fetched_ts: T + H } }), 'not_available_at_tick'],
    ['no first-available time (fetched_ts missing)', digest({ row: { fetched_ts: null } }), 'no_first_available_ts'],
    ['status not ok', digest({ row: { transcript_status: 'unstructured' } }), 'status_unstructured'],
    ['unparsable summary', digest({ row: { summary_json: '{' } }), 'summary_unparsable'],
    ['BTC not addressed', digest({ row: { summary_json: JSON.stringify({ coins: { BTC: { score: null } }, evidence: ev() }) } }), 'btc_not_addressed'],
    ['score out of range', digest({ score: 3 }), 'btc_score_invalid'],
    ['no evidence (pre-WP1 digest)', digest({ evidence: null }), 'no_verified_quote'],
    ['evidence without valid quote', digest({ evidence: ev({ status: 'no_valid_quote', quotes: [] }) }), 'no_verified_quote'],
    ['horizon longer than a week', digest({ evidence: ev({ horizon: 'months' }) }), 'horizon_months'],
  ])('%s -> term 0', (_n, row, reason) => {
    const l = foufiLane(row, T, 0.06);
    expect(l.abstain_reason).toBe(reason);
    expect(l.validity).not.toBe('valid');
    expect(composeLanes({ baseline_p_up: 0.45, lanes: [l], totalCap: 0.1 }).applied).toBe(0);
  });
  it('lane off when its cap is 0', () => expect(foufiLane(digest(), T, 0)).toMatchObject({ abstain_reason: 'lane_off', term: 0 }));
});

describe('V1 source lanes', () => {
  it('lean thresholds, point-in-time and freshness', () => {
    expect(sourceLean(obs('macrogeo', 55), 'macrogeo', T).lean).toBe(1);
    expect(sourceLean(obs('macrogeo', 45), 'macrogeo', T).lean).toBe(-1);
    expect(sourceLean(obs('macrogeo', 50), 'macrogeo', T)).toMatchObject({ lean: 0, rec: { validity: 'valid', abstain_reason: 'neutral_band' } });
    expect(sourceLean(obs('macrogeo', 70, { slot_ts: T - 3 * H }), 'macrogeo', T).rec).toMatchObject({ validity: 'stale', abstain_reason: 'older_than_2h' });
    expect(sourceLean(obs('macrogeo', 70, { slot_ts: T + H }), 'macrogeo', T).rec.abstain_reason).toBe('not_available_at_tick');
    expect(sourceLean(obs('macrogeo', 70, { fetched_at: T + 1 }), 'macrogeo', T).rec.abstain_reason).toBe('not_available_at_tick');
    expect(sourceLean(obs('macrogeo', 70, { status: 'error' }), 'macrogeo', T).rec.abstain_reason).toBe('status_error');
    expect(sourceLean(obs('macrogeo', 170), 'macrogeo', T).rec.abstain_reason).toBe('score_out_of_range');
    expect(sourceLean(null, 'macrogeo', T).rec.validity).toBe('missing');
    expect(sourceLean(obs('macrogeo', 70, { fetched_at: null }), 'macrogeo', T).rec).toMatchObject({ validity: 'invalid', abstain_reason: 'no_first_available_ts', first_available_ts: null });
    expect(sourceLean(obs('macrogeo', 70, { fetched_at: undefined }), 'macrogeo', T).lean).toBe(0);
  });
  it('funding is read contrarian', () => {
    expect(sourceLean(obs('funding', 70), 'funding', T, { invert: true }).lean).toBe(-1);
  });
  it('macrogeo term = lean x cap', () => {
    expect(macrogeoLane(obs('macrogeo', 30), T, 0.02)).toMatchObject({ validity: 'valid', direction: 'DOWN', term: -0.02 });
  });
  it('positioning: both agree -> cap, one alone -> cap/2, opposite -> 0, components recorded separately', () => {
    expect(positioningLane(obs('hypefunding', 70), obs('funding', 30), T, 0.02)).toMatchObject({ term: 0.02, direction: 'UP' });   // funding low -> bullish
    expect(positioningLane(obs('hypefunding', 70), obs('funding', 50), T, 0.02).term).toBe(0.01);
    expect(positioningLane(obs('hypefunding', 70), null, T, 0.02).term).toBe(0.01);
    const opp = positioningLane(obs('hypefunding', 70), obs('funding', 70), T, 0.02);
    expect(opp).toMatchObject({ term: 0, abstain_reason: 'components_opposite' });
    expect(opp.components.hypefunding.direction).toBe('UP');
    expect(opp.components.funding).toMatchObject({ direction: 'DOWN', inverted: true });
    expect(positioningLane(null, null, T, 0.02)).toMatchObject({ validity: 'invalid', term: 0, abstain_reason: 'no_valid_component' });
  });
});

describe('tick integration (glmTickAdjust)', () => {
  let d1;
  const AUDIT = mig('0036_glm_adjustment_lanes.sql');
  const BASE = { GLM_SIGNAL_ENABLED: '1', GLM_TICK_HOOK_ENABLED: '1', GLM_INFLUENCE_CAP: '0.03' };
  const LANES = { ...BASE, GLM_FOUFI_LANE_CAP: '0.06', GLM_SOURCE_LANE_CAP: '0.02', GLM_TOTAL_CAP: '0.10' };
  const pr = (o = {}) => ({ status: 'ok', persisted: true, ts: T, p_up: 0.45, ...o });
  const sel = { ok: true, chosen_variant: 'original' };
  const env = (vars) => ({ DB: d1.binding, ...vars });
  function setup(withAudit = true) {
    d1 = makeD1([...V1_DDL, ...V2_DDL, mig('0031_glm_signal.sql'), ...(withAudit ? [AUDIT] : [])]);
    seed(d1.db);
    d1.db.prepare('DELETE FROM foufi_digest').run();
    d1.db.prepare('DELETE FROM server_source_observations').run();
    d1.db.prepare('INSERT INTO foufi_digest (video_id, published_ts, title, url, transcript_status, summary_json, overall_lean, fetched_ts) VALUES (?,?,?,?,?,?,?,?)')
      .run('vidQ', T - 5 * H, 't', 'u', 'ok', digest().summary_json, 'bearish', T - 4 * H);
    for (const [id, sc] of [['macrogeo', 30], ['hypefunding', 30], ['funding', 70], ['fng', 10]]) {
      d1.db.prepare('INSERT INTO server_source_observations (slot_ts, source_id, status, score, observed_at, fetched_at, collector_version) VALUES (?,?,?,?,?,?,?)').run(T - H, id, 'ok', sc, T - H, T - H + 5e3, 'scomp-v1');
    }
    d1.log.length = 0;
  }
  beforeEach(() => setup());

  it('lanes off: tick is exactly as before (no lane reads, no audit row, no lanes object)', async () => {
    const g = await glmTickAdjust(env(BASE), { coin: 'BTC', horizon: 24, predictResult: pr(), selection: sel });
    expect(g.lanes).toBeUndefined();
    expect(g.final_p_up).toBe(0.45);
    expect(d1.log.some((l) => /foufi_digest|server_source_observations|glm_adjustment_lanes/.test(l.sql))).toBe(false);
    expect(d1.db.prepare('SELECT COUNT(*) n FROM glm_adjustment_lanes').get().n).toBe(0);
  });

  it('lanes on: all bearish -> -0.10 total, ledger keeps baseline, audit row written once', async () => {
    const g = await glmTickAdjust(env(LANES), { coin: 'BTC', horizon: 24, predictResult: pr(), selection: sel, now: T });
    // foufi -0.06, macrogeo -0.02, positioning -0.02 (hype bearish, funding high -> contrarian bearish), no GLM signal
    expect(g.lanes.terms).toEqual({ g: 0, foufi: -0.06, macrogeo: -0.02, positioning: -0.02 });
    expect(g).toMatchObject({ baseline_p_up: 0.45, final_p_up: 0.35, adjustment: -0.1 });
    expect(g.reason).toBe('applied');
    expect(g.lanes.glm.reason).toBe('no_signal');
    const row = d1.db.prepare('SELECT baseline_p_up, applied, final_p_up FROM glm_adjustments').get();
    expect(row).toEqual({ baseline_p_up: 0.45, applied: -0.1, final_p_up: 0.35 });
    const a = d1.db.prepare('SELECT lanes_version, lanes_json FROM glm_adjustment_lanes').get();
    expect(a.lanes_version).toBe(GLM_LANES_VERSION);
    const j = JSON.parse(a.lanes_json);
    expect(j.weights).toMatch(/not validated/);
    expect(j.lanes.map((l) => l.lane)).toEqual(['foufi', 'macrogeo', 'positioning']);
    await glmTickAdjust(env(LANES), { coin: 'BTC', horizon: 24, predictResult: pr(), selection: sel, now: T });
    expect(d1.db.prepare('SELECT COUNT(*) n FROM glm_adjustment_lanes').get().n).toBe(1);
  });

  it('no-flip against the baseline: baseline 0.52 stops at 0.50', async () => {
    const g = await glmTickAdjust(env(LANES), { coin: 'BTC', horizon: 24, predictResult: pr({ p_up: 0.52 }), selection: sel });
    expect(g.final_p_up).toBe(0.5);
    expect(g.lanes.flip_capped).toBe(true);
    expect(g.reason).toBe('applied_no_flip_capped');
  });

  it('audit table missing (migration 0036 not applied): adjustment and ledger row unchanged', async () => {
    setup(false);
    const g = await glmTickAdjust(env(LANES), { coin: 'BTC', horizon: 24, predictResult: pr(), selection: sel });
    expect(g.final_p_up).toBe(0.35);
    expect(g.lanes.audit).toBe('lanes_table_missing');
    expect(d1.db.prepare('SELECT final_p_up FROM glm_adjustments').get().final_p_up).toBe(0.35);
  });

  it('a failed lane read abstains (fail-closed) and is recorded', async () => {
    const broken = { prepare: (sql) => (/foufi_digest/.test(sql) ? { bind: () => ({ first: async () => { throw new Error('boom'); } }) } : d1.binding.prepare(sql)) };
    const r = await glmLaneInputs(broken, T);
    expect(r.foufi).toBe(null);
    expect(r.errors[0]).toMatch(/^foufi:boom/);
    expect(r.obs.macrogeo.score).toBe(30);
  });

  it('point-in-time: a digest published after the tick is not used', async () => {
    d1.db.prepare('UPDATE foufi_digest SET published_ts = ?, fetched_ts = ?').run(T + H, T + H);
    const g = await glmTickAdjust(env(LANES), { coin: 'BTC', horizon: 24, predictResult: pr(), selection: sel });
    expect(g.lanes.lanes[0]).toMatchObject({ lane: 'foufi', abstain_reason: 'no_digest', term: 0 });
    expect(g.final_p_up).toBe(0.41);
  });

  it('no lane input: reason is the unchanged GLM reason', async () => {
    d1.db.prepare('DELETE FROM foufi_digest').run();
    d1.db.prepare('DELETE FROM server_source_observations').run();
    const g = await glmTickAdjust(env(LANES), { coin: 'BTC', horizon: 24, predictResult: pr(), selection: sel });
    expect(g).toMatchObject({ final_p_up: 0.45, adjustment: 0, reason: 'no_signal' });
    expect(g.lanes.reason).toBe('no_lane_input');
  });

  it('out-of-scope coins and horizons are untouched', async () => {
    const g = await glmTickAdjust(env(LANES), { coin: 'ETH', horizon: 24, predictResult: pr(), selection: sel });
    expect(g.lanes).toBeUndefined();
    expect(g.final_p_up).toBe(0.45);
  });
});

describe('qualification families (qui16-fam-1)', () => {
  const rows = [obs('macrogeo', 30), obs('hypefunding', 70), obs('funding', 70), obs('fng', 20)].map((o) => ({ ...o, slot_ts: CUT - H, observed_at: CUT - H, fetched_at: CUT - H + 5e3 }));
  it('off: every V1 source stays in v1_sentiment as before', () => {
    expect(new Set(normV1SourceObs(rows).map((i) => i.family))).toEqual(new Set(['v1_sentiment']));
  });
  it('on: macrogeo narrative, hypefunding + funding one positioning key, leans recorded (funding contrarian)', () => {
    const it = Object.fromEntries(normV1SourceObs(rows, [], { v1Families: true }).map((i) => [i.content.source_id, i]));
    expect(it.macrogeo).toMatchObject({ family: 'narrative', content: { lean: 'bearish' } });
    expect(it.hypefunding).toMatchObject({ family: 'positioning', independence_key: `hl:${CUT - H}`, content: { lean: 'bullish' } });
    expect(it.funding).toMatchObject({ family: 'positioning', independence_key: `hl:${CUT - H}`, content: { lean: 'bearish' } });
    expect(it.fng.family).toBe('v1_sentiment');
  });
  const foufiRow = (evidence) => ({ video_id: 'vq', published_ts: CUT - 5 * H, fetched_ts: CUT - 4 * H, title: 't', url: 'https://www.youtube.com/watch?v=vq', transcript_status: 'ok',
    summary_json: JSON.stringify({ coins: { BTC: { score: -1, note: 'n' } }, evidence }) });
  it('Foufi video is narrative only with verified quotes; quotes are shown to GLM', () => {
    const on = normV1Foufi([foufiRow(ev())], CUT, { v1Families: true })[0];
    expect(on.family).toBe('narrative');
    expect(on.content.evidence.quotes[0]).toEqual({ t: '03:12', fr: 'Je reste baissier' });
    expect(normV1Foufi([foufiRow(ev({ status: 'no_valid_quote', quotes: [] }))], CUT, { v1Families: true })[0].family).toBe('news');
    expect(normV1Foufi([foufiRow(ev())], CUT)[0].family).toBe('news');
  });
  it('flag off: no evidence, no family, no lean in the items (package unchanged, PR-B non-activating)', () => {
    const off = normV1Foufi([foufiRow(ev())], CUT)[0];
    expect(off.content).not.toHaveProperty('evidence');
    expect(off).toEqual(normV1Foufi([foufiRow(undefined)], CUT)[0]);   // same item as a digest with no evidence at all
    for (const i of normV1SourceObs(rows)) {
      expect(i.content).not.toHaveProperty('qui16_family');
      expect(i.content).not.toHaveProperty('lean');
      expect(i.independence_key).toBe(`v1src:${i.content.source_id}`);
    }
  });
  it('flag off: the GLM prompt is identical whether or not the digest has evidence (except the summary hash)', async () => {
    const raw = (e) => ({ rows: { v1_foufi: [foufiRow(e)], v1_source_obs: rows }, errors: {} });
    const strip = (p) => p.prompt.user.replace(/"content_id":"[^"]*"/g, '"content_id":"X"').replace(/"(input_hash|package_hash|prompt_hash)":"[^"]*"/g, '"$1":"X"');
    const [a, b] = await Promise.all([buildPackage({ raw: raw(ev()), cutoffTs: CUT, chronosLedger: null, baseline: null }),
      buildPackage({ raw: raw(undefined), cutoffTs: CUT, chronosLedger: null, baseline: null })]);
    expect(a.prompt.user).not.toContain('Je reste baissier');
    expect(a.prompt.user).not.toContain('qui16');
    expect(strip(a)).toBe(strip(b));
    const on = await buildPackage({ raw: raw(ev()), cutoffTs: CUT, chronosLedger: null, baseline: null, v1Families: true });
    expect(on.prompt.user).toContain('Je reste baissier');
  });
  it('Foufi and macrogeo count as ONE family; positioning counts once', () => {
    const items = [...normV1SourceObs(rows, [], { v1Families: true }), ...normV1Foufi([foufiRow(ev())], CUT, { v1Families: true })];
    const byRef = new Map(items.map((i) => [i.ref, i]));
    const refs = items.filter((i) => ['macrogeo', 'hypefunding', 'funding'].includes(i.content.source_id) || i.provenance_class === 'original_source').map((i) => i.ref);
    expect(familiesOf(refs, byRef).families).toEqual(['narrative', 'positioning']);
  });
});

describe('migration 0036', () => {
  it('is allow-listed, purely additive, one table', () => {
    expect(checkFile('0036_glm_adjustment_lanes.sql', mig('0036_glm_adjustment_lanes.sql'))).toMatchObject({ objects: ['glm_adjustment_lanes'] });
  });
});
