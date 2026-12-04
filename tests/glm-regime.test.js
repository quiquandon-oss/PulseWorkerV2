// QUI-16 regime lane (glm-regime-2; v1 glm-regime-1). Owner decision 2026-12-04: production with a visible trend prior, learn from data.
// Real SQLite (node:sqlite) for the tick integration; synthetic Hyperliquid candles for the 1 d / 4 h snapshots.
import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { makeD1 } from './replay/d1-sqlite.mjs';
import { H, CUT, V1_DDL, V2_DDL, seed, mig } from './helpers/glm-fixture.js';
import { glmTickAdjust, glmRegimeInputs } from '../glm/runner.js';
import { regimeState, fitRegime, regimeLane, directionGuard, GLM_REGIME_PRIOR, GLM_REGIME_VERSION, GLM_REGIME_TREND_LABELS } from '../glm/regime.js';
import { glmLaneFlags } from '../glm/lanes.js';
import { checkFile } from '../scripts/production-migration.mjs';

const D = 24 * H;
const snap = (dir, vol = 'moderate', status = 'ok') => ({ status, hash: `h-${dir}-${vol}`, interpretation: { trend: { direction: dir }, volatility: { regime: vol } } });

describe('regimeState (C6 table)', () => {
  it('1 d directional with 4 h same / no-trend -> directional cell', () => {
    expect(regimeState(snap('bullish', 'low'), snap('bullish'))).toMatchObject({ state: 'directional', cell: 'up:low', h4: 'bullish' });
    expect(regimeState(snap('bearish', 'elevated'), snap('neutral'))).toMatchObject({ state: 'directional', cell: 'down:elevated', h4: 'no_trend' });
    expect(regimeState(snap('bearish'), snap('mixed'))).toMatchObject({ state: 'directional', h4: 'no_trend' });
  });
  it('4 h opposite -> transition; 4 h not ok -> conflict_unknown', () => {
    expect(regimeState(snap('bullish'), snap('bearish'))).toMatchObject({ state: 'transition', cell: null });
    expect(regimeState(snap('bearish'), snap('bullish'))).toMatchObject({ state: 'transition' });
    expect(regimeState(snap('bullish'), snap('bullish', 'low', 'stale'))).toMatchObject({ state: 'conflict_unknown', reason: 'snapshot_4h_not_ok' });
    expect(regimeState(snap('bullish'), null)).toMatchObject({ state: 'conflict_unknown' });
  });
  it('1 d neutral / mixed -> control whatever 4 h says; 1 d not ok -> ineligible', () => {
    expect(regimeState(snap('neutral'), snap('bearish'))).toMatchObject({ state: 'neutral', cell: null });
    expect(regimeState(snap('mixed'), null)).toMatchObject({ state: 'mixed' });
    expect(regimeState(snap('bullish', 'low', 'stale'), snap('bullish'))).toMatchObject({ state: 'ineligible', reason: 'snapshot_1d_stale' });
    expect(regimeState(null, snap('bullish'))).toMatchObject({ state: 'ineligible', reason: 'snapshot_1d_missing' });
    expect(regimeState(snap('unavailable'), snap('bullish'))).toMatchObject({ state: 'ineligible', reason: 'trend_1d_unavailable' });
    expect(regimeState(snap('bullish', 'unclassified'), snap('bullish'))).toMatchObject({ state: 'ineligible', reason: 'volatility_unclassified' });
  });
  it('v2 fail closed: an unknown, empty or null 1 d label is ineligible, never bearish', () => {
    for (const lab of ['sideways', 'BEARISH', 'strong_bullish', 'unknown', 'conflicting']) {
      expect(regimeState(snap(lab), snap('bearish'))).toMatchObject({ state: 'ineligible', cell: null, d: null, reason: 'trend_1d_unknown_label' });
    }
    expect(regimeState(snap(''), snap('bearish'))).toMatchObject({ state: 'ineligible', reason: 'trend_1d_unavailable' });
    expect(regimeState(snap(null), snap('bearish'))).toMatchObject({ state: 'ineligible', reason: 'trend_1d_unavailable' });
  });
  it('v2 fail closed: an unknown or empty 4 h label is conflict_unknown, never a pass of the veto', () => {
    for (const lab of ['sideways', 'Bullish', 'conflicting', '']) {
      expect(regimeState(snap('bearish'), snap(lab))).toMatchObject({ state: 'conflict_unknown', cell: null, reason: 'trend_4h_unknown_label' });
      expect(regimeState(snap('bullish'), snap(lab))).toMatchObject({ state: 'conflict_unknown', cell: null, reason: 'trend_4h_unknown_label' });
    }
    expect(regimeState(snap('bearish'), snap(null))).toMatchObject({ state: 'conflict_unknown', reason: 'snapshot_4h_not_ok' });
  });
  it('producer-consumer contract: the allow-list equals the labels technical/snapshot.js can emit', () => {
    const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'technical', 'snapshot.js'), 'utf8');
    const expr = src.slice(src.indexOf('const dir = '), src.indexOf(';', src.indexOf('const dir = ')));
    const emitted = [...new Set([...expr.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]))].sort();
    expect(emitted).toEqual([...GLM_REGIME_TREND_LABELS].sort());
  });
});

describe('fitRegime (prior + data)', () => {
  it('no data: b = prior mean (the trend shows from day 1)', () => {
    const f = fitRegime([]);
    expect(f['up:low']).toMatchObject({ b: GLM_REGIME_PRIOR.up, b_dir: 0.25, u: 0, n: 0, n_dir: 0, prior: 0.25, basis: 'prior_dominated' });
    expect(f['down:elevated'].b).toBe(-0.25);
  });
  it('data moves b away from the prior, more data moves it further', () => {
    const rows = (n, y) => Array.from({ length: n }, () => ({ cell: 'down:low', p0: 0.5, y }));
    const few = fitRegime(rows(10, 1))['down:low'].b, many = fitRegime(rows(200, 1))['down:low'].b;
    expect(few).toBeGreaterThan(-0.25);
    expect(many).toBeGreaterThan(few);
    expect(many).toBeGreaterThan(0);   // bearish regime that keeps going up: the data reverses the prior
    expect(fitRegime(rows(200, 0))['down:low'].b).toBeLessThan(-0.25);
  });
  it('balanced outcomes around a correct baseline pull b toward 0', () => {
    const rows = Array.from({ length: 400 }, (_, i) => ({ cell: 'up:moderate', p0: 0.5, y: i % 2 }));
    expect(Math.abs(fitRegime(rows)['up:moderate'].b)).toBeLessThan(0.05);
  });
  it('partial pooling (R2): a sparse cell follows its direction; one row cannot move a cell far', () => {
    const many = Array.from({ length: 200 }, () => ({ cell: 'up:moderate', p0: 0.5, y: 0 }));
    const f = fitRegime([...many, { cell: 'up:low', p0: 0.5, y: 1 }]);
    expect(f['up:moderate'].b).toBeLessThan(0);                       // data reversed the bullish prior
    expect(f['up:elevated'].b).toBe(f['up:moderate'].b_dir);           // no own data: direction effect only
    expect(Math.abs(f['up:low'].u)).toBeLessThan(0.02);                // one row: tiny deviation
    expect(f['up:moderate'].basis).toBe('data');
    expect(f['down:low']).toMatchObject({ b: -0.25, basis: 'prior_dominated' });   // other direction untouched
  });
  it('invalid rows are ignored', () => {
    expect(fitRegime([{ cell: 'up:low', p0: 0, y: 1 }, { cell: 'up:low', p0: 0.5, y: null }, null])['up:low'].n).toBe(0);
  });
});

describe('regimeLane', () => {
  const fit = fitRegime([]);
  it('prior at baseline 0.5: +0.0622 capped to +0.06 (bullish), -0.06 (bearish)', () => {
    expect(regimeLane(regimeState(snap('bullish', 'low'), snap('bullish')), 0.5, fit, 0.06)).toMatchObject({ lane: 'regime', validity: 'valid', direction: 'UP', term: 0.06, b: 0.25, p_a: 0.562177 });
    expect(regimeLane(regimeState(snap('bearish', 'low'), snap('bearish')), 0.5, fit, 0.06)).toMatchObject({ direction: 'DOWN', term: -0.06 });
    expect(regimeLane(regimeState(snap('bullish', 'low'), snap('bullish')), 0.5, fit, 0.10).term).toBe(0.062177);
  });
  it('controls give 0 (valid), exclusions abstain (invalid), off gives lane_off', () => {
    expect(regimeLane(regimeState(snap('bullish'), snap('bearish')), 0.5, fit, 0.06)).toMatchObject({ validity: 'valid', term: 0, abstain_reason: 'transition' });
    expect(regimeLane(regimeState(snap('neutral'), null), 0.5, fit, 0.06)).toMatchObject({ validity: 'valid', term: 0, abstain_reason: 'neutral' });
    expect(regimeLane(regimeState(snap('bullish'), null), 0.5, fit, 0.06)).toMatchObject({ validity: 'invalid', term: 0, abstain_reason: 'snapshot_4h_not_ok' });
    expect(regimeLane(regimeState(snap('bullish'), snap('bullish')), NaN, fit, 0.06)).toMatchObject({ validity: 'invalid', abstain_reason: 'no_baseline' });
    expect(regimeLane(regimeState(snap('bullish'), snap('bullish')), 0.5, fit, 0)).toMatchObject({ validity: 'missing', abstain_reason: 'lane_off' });
  });
});

describe('per-direction switch-off (owner option B, 2026-12-04)', () => {
  // Worked example given to Olivier: baseline 0.50, bearish adjustment to 0.44 (b = -0.25, capped at -0.06).
  const days = (right, wrong, d = 'down') => [
    ...Array.from({ length: right }, () => ({ cell: d + ':moderate', p0: 0.5, b: d === 'down' ? -0.25 : 0.25, y: d === 'down' ? 0 : 1 })),
    ...Array.from({ length: wrong }, () => ({ cell: d + ':moderate', p0: 0.5, b: d === 'down' ? -0.25 : 0.25, y: d === 'down' ? 1 : 0 })),
  ];
  it('14 right / 16 wrong: worse by 0.0076 > 0.005 -> that direction off', () => {
    const g = directionGuard(days(14, 16), 0.06);
    expect(g.down).toMatchObject({ n: 30, off: true });
    expect(g.down.diff).toBeCloseTo(0.0076, 4);
    expect(g.up).toMatchObject({ n: 0, off: false });
  });
  it('15 / 15: worse by 0.0036, within tolerance -> stays on; 18 / 12 better -> on', () => {
    expect(directionGuard(days(15, 15), 0.06).down).toMatchObject({ off: false });
    expect(directionGuard(days(15, 15), 0.06).down.diff).toBeCloseTo(0.0036, 4);
    expect(directionGuard(days(18, 12), 0.06).down.diff).toBeLessThan(0);
  });
  it('fewer than 30 resolved days: never off, however bad', () => {
    expect(directionGuard(days(0, 29), 0.06).down.off).toBe(false);
  });
  it('only the failing direction is off; the other still adjusts', () => {
    const guard = directionGuard([...days(12, 18, 'up'), ...days(20, 10, 'down')], 0.06);
    expect(guard.up.off).toBe(true);
    expect(guard.down.off).toBe(false);
    const fit = fitRegime([]);
    const up = regimeLane(regimeState(snap('bullish'), snap('bullish')), 0.5, fit, 0.06, null, { guard });
    const down = regimeLane(regimeState(snap('bearish'), snap('bearish')), 0.5, fit, 0.06, null, { guard });
    expect(up).toMatchObject({ validity: 'valid', term: 0, abstain_reason: 'direction_switched_off', would_term: 0.06, b: 0.25 });
    expect(up.guard).toMatchObject({ n: 30, off: true });
    expect(down).toMatchObject({ term: -0.06, direction: 'DOWN' });
  });
  it('manual switch GLM_REGIME_DIRECTIONS: "up" disables bearish only', () => {
    expect(glmLaneFlags({ GLM_REGIME_DIRECTIONS: 'up' }).regimeDirections).toEqual(['up']);
    expect(glmLaneFlags({}).regimeDirections).toEqual(['up', 'down']);
    expect(glmLaneFlags({ GLM_REGIME_DIRECTIONS: '' }).regimeDirections).toEqual([]);
    const l = regimeLane(regimeState(snap('bearish'), snap('bearish')), 0.5, fitRegime([]), 0.06, null, { enabled: ['up'] });
    expect(l).toMatchObject({ term: 0, abstain_reason: 'direction_disabled_config', would_term: -0.06 });
  });
});

describe('flags', () => {
  it('regime cap alone enables the lanes; total cap still required', () => {
    expect(glmLaneFlags({ GLM_REGIME_LANE_CAP: '0.06', GLM_TOTAL_CAP: '0.10' })).toMatchObject({ regimeCap: 0.06, enabled: true });
    expect(glmLaneFlags({ GLM_REGIME_LANE_CAP: '0.06', GLM_TOTAL_CAP: '0' }).enabled).toBe(false);
    expect(glmLaneFlags({ GLM_REGIME_LANE_CAP: '0.5', GLM_TOTAL_CAP: '0.10' }).regimeCap).toBe(0.1);
  });
});

// Synthetic candles: a steady trend gives EMA12 vs EMA26 and close on the same side (bullish / bearish).
function candles(tf, endTs, slope) {
  const iv = tf === '1d' ? D : 4 * H;
  const end = Math.floor(endTs / iv) * iv;
  return Array.from({ length: 210 }, (_, i) => {
    const t = end - (210 - i) * iv;
    const c = 50000 * (1 + slope * i) * (1 + 0.01 * Math.sin(i));
    return { t, o: c * 0.999, h: c * 1.01, l: c * 0.99, c, v: 10 };
  });
}
const fetchFor = (s1d, s4h, fail = {}) => async (_u, init) => {
  const req = JSON.parse(init.body).req;
  if (fail[req.interval]) return { ok: false, status: 500 };
  return { ok: true, text: async () => JSON.stringify(candles(req.interval, req.endTime, req.interval === '1d' ? s1d : s4h)) };
};

describe('tick integration (regime lane)', () => {
  let d1;
  const T = CUT + 2 * H;   // CUT is 07:00 UTC, so T (09:00) is an origin tick
  const ENV = { GLM_SIGNAL_ENABLED: '1', GLM_TICK_HOOK_ENABLED: '1', GLM_INFLUENCE_CAP: '0.03', GLM_REGIME_LANE_CAP: '0.06', GLM_TOTAL_CAP: '0.10' };
  const pr = (o = {}) => ({ status: 'ok', persisted: true, ts: T, p_up: 0.45, ...o });
  const sel = { ok: true, chosen_variant: 'original' };
  const env = (vars = ENV) => ({ DB: d1.binding, ...vars });
  function setup(withTable = true) {
    d1 = makeD1([...V1_DDL, ...V2_DDL, mig('0031_glm_signal.sql'), mig('0036_glm_adjustment_lanes.sql'), ...(withTable ? [mig('0037_glm_regime.sql')] : [])]);
    seed(d1.db);
    d1.db.prepare('DELETE FROM foufi_digest').run();
    d1.db.prepare('DELETE FROM server_source_observations').run();
  }
  beforeEach(() => setup());

  it('bearish 1 d + bearish 4 h: prior moves the served p_up down, audit + regime rows written, origin = 1', async () => {
    const g = await glmTickAdjust(env(), { coin: 'BTC', horizon: 24, predictResult: pr(), selection: sel, now: T, fetchImpl: fetchFor(-0.002, -0.002) });
    const lane = g.lanes.lanes.find((l) => l.lane === 'regime');
    expect(lane).toMatchObject({ state: 'directional', d1: 'bearish', direction: 'DOWN', b: -0.25, train_n: 0 });
    expect(g.lanes.terms.regime).toBe(lane.term);
    expect(g.final_p_up).toBeCloseTo(0.45 + lane.term, 6);
    expect(g.final_p_up).toBeLessThan(0.45);
    expect(lane.observed_ts).toBe(lane.prov_1d.latest_close_ts);
    expect(lane.first_available_ts).toBe(T);                      // calculated at the tick (now = T), not the close
    expect(lane.first_available_ts).toBeGreaterThanOrEqual(lane.observed_ts);
    expect(lane.diagnostics.d1).toHaveProperty('trend_strength');
    expect(lane.diagnostics.d1).toHaveProperty('momentum');
    expect(lane.diagnostics.h4).toHaveProperty('atr_movement_risk');
    expect(lane.age_h).toBeGreaterThan(0);
    expect(lane.age_h).toBeLessThanOrEqual(24.25);
    expect(lane.prov_4h).toMatchObject({ status: 'ok', freshness: 'fresh' });
    expect(lane.basis).toBe('prior_dominated');
    const det = JSON.parse(d1.db.prepare('SELECT detail_json FROM glm_regime').get().detail_json);
    expect(det.baseline).toEqual({ p0: 0.45, source: expect.any(String), chosen_variant: 'original' });
    const r = d1.db.prepare('SELECT regime_version, origin, state, cell, p0, b, term FROM glm_regime').get();
    expect(r).toMatchObject({ regime_version: GLM_REGIME_VERSION, origin: 1, state: 'directional', p0: 0.45, b: -0.25, term: lane.term });
    expect(d1.db.prepare('SELECT final_p_up FROM glm_adjustments').get().final_p_up).toBe(g.final_p_up);
  });

  it('non-original selected variant (T4): the selected headline is p0, served, stored and used by the learning fit', async () => {
    const sel2 = { ok: true, chosen_variant: 'challenger_flat', cycle_p_up: 0.62, chosen_p_up: 0.6 };
    const g = await glmTickAdjust(env(), { coin: 'BTC', horizon: 24, predictResult: pr({ p_up: 0.45 }), selection: sel2, now: T, fetchImpl: fetchFor(-0.002, -0.002) });
    expect(g.baseline_p_up).toBe(0.62);
    const lane = g.lanes.lanes.find((l) => l.lane === 'regime');
    expect(lane.p_a).toBeCloseTo(1 / (1 + Math.exp(-(Math.log(0.62 / 0.38) - 0.25))), 6);
    expect(g.final_p_up).toBeCloseTo(0.62 + lane.term, 6);
    const row = d1.db.prepare('SELECT p0, detail_json FROM glm_regime').get();
    expect(row.p0).toBe(0.62);
    expect(JSON.parse(row.detail_json).baseline).toEqual({ p0: 0.62, source: 'cycle_p_up', chosen_variant: 'challenger_flat' });
    expect(d1.db.prepare('SELECT baseline_p_up, chosen_variant FROM glm_adjustments').get()).toEqual({ baseline_p_up: 0.62, chosen_variant: 'challenger_flat' });
    // resolved next day: the fit reads p0 = 0.62 (not predictions.p_up = 0.45)
    d1.db.prepare('INSERT INTO predictions (ts, target_ts, p_up, horizon_hours, realized_up, resolved_ts) VALUES (?,?,?,?,?,?)').run(T, T + D, 0.45, 24, 0, T + D + H);
    const r = await glmRegimeInputs(d1.binding, T + 2 * D, 0.5, 0.06, T + 2 * D, fetchFor(-0.002, -0.002));
    expect(r.fit[row.detail_json ? JSON.parse(row.detail_json).state.cell : 'x'].n).toBe(1);
    const spy = { prepare: (sql) => { const st = d1.binding.prepare(sql); return { bind: (...a) => ({ all: async () => { const res = await st.bind(...a).all(); spy.rows = res.results; return res; } }) }; } };
    await glmRegimeInputs(spy, T + 2 * D, 0.5, 0.06, T + 2 * D, fetchFor(-0.002, -0.002));
    expect(spy.rows).toEqual([{ cell: JSON.parse(row.detail_json).state.cell, p0: 0.62, b: -0.25, y: 0 }]);
  });

  it('v2 fixed origin: only the 09:00-10:00 UTC slot; 08:00, 10:00, 12:00 and 07:00 are never origins', async () => {
    const f = fetchFor(0.002, 0.002);
    for (const ts of [T - H, T, T + H, T + 3 * H, CUT + D, CUT + D + 2 * H]) {   // 08, 09, 10, 12; next day 07, 09
      await glmTickAdjust(env(), { coin: 'BTC', horizon: 24, predictResult: pr({ ts }), selection: sel, now: ts, fetchImpl: f });
    }
    const rows = d1.db.prepare('SELECT prediction_ts, origin FROM glm_regime ORDER BY prediction_ts').all();
    expect(rows.map((r) => r.origin)).toEqual([0, 1, 0, 0, 0, 1]);
  });

  it('v2: a non-directional 09:00 tick IS the origin (state kept); a later directional tick never replaces it; it does not train', async () => {
    await glmTickAdjust(env(), { coin: 'BTC', horizon: 24, predictResult: pr(), selection: sel, now: T, fetchImpl: fetchFor(0.002, -0.002) });
    await glmTickAdjust(env(), { coin: 'BTC', horizon: 24, predictResult: pr({ ts: T + 3 * H }), selection: sel, now: T + 3 * H, fetchImpl: fetchFor(-0.002, -0.002) });
    const rows = d1.db.prepare('SELECT state, origin FROM glm_regime ORDER BY prediction_ts').all();
    expect(rows).toEqual([{ state: 'transition', origin: 1 }, { state: 'directional', origin: 0 }]);
    for (const ts of [T, T + 3 * H]) d1.db.prepare('INSERT INTO predictions (ts, target_ts, p_up, horizon_hours, realized_up, resolved_ts) VALUES (?,?,?,?,?,?)').run(ts, ts + D, 0.45, 24, 1, ts + D + H);
    const r = await glmRegimeInputs(d1.binding, T + 3 * D, 0.45, 0.06, T + 3 * D, fetchFor(-0.002, -0.002));
    expect(Object.values(r.fit).reduce((a, c) => a + c.n, 0)).toBe(0);   // neither row is a learning sample
  });

  it('v2 slot determinism, out of order: a later row written first loses the origin to the earlier row written after', async () => {
    const f = fetchFor(-0.002, -0.002);
    d1.db.prepare('INSERT INTO glm_regime (coin, horizon_hours, prediction_ts, regime_version, origin, state, cell, p0, b, term, train_n, detail_json, created_ts) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run('BTC', 24, T - 60000 + H, 'glm-regime-1', 1, 'directional', 'down:moderate', 0.45, -0.25, -0.06, 0, '{}', T);   // other version, in slot
    await glmTickAdjust(env(), { coin: 'BTC', horizon: 24, predictResult: pr({ ts: T + 30 * 60000 }), selection: sel, now: T + 30 * 60000, fetchImpl: f });
    expect(d1.db.prepare('SELECT origin FROM glm_regime WHERE prediction_ts = ?').get(T + 30 * 60000).origin).toBe(1);
    await glmTickAdjust(env(), { coin: 'BTC', horizon: 24, predictResult: pr(), selection: sel, now: T + 31 * 60000, fetchImpl: f });
    const rows = d1.db.prepare('SELECT prediction_ts, origin FROM glm_regime WHERE regime_version = ? ORDER BY prediction_ts').all(GLM_REGIME_VERSION);
    expect(rows).toEqual([{ prediction_ts: T, origin: 1 }, { prediction_ts: T + 30 * 60000, origin: 0 }]);
    // a row of another regime version in the same slot is never touched
    expect(d1.db.prepare("SELECT origin FROM glm_regime WHERE regime_version = 'glm-regime-1'").get().origin).toBe(1);
  });

  it('v2 slot determinism: two rows in one slot -> the first written (earliest prediction_ts) is the origin', async () => {
    const f = fetchFor(-0.002, -0.002);
    await glmTickAdjust(env(), { coin: 'BTC', horizon: 24, predictResult: pr(), selection: sel, now: T, fetchImpl: f });
    await glmTickAdjust(env(), { coin: 'BTC', horizon: 24, predictResult: pr({ ts: T + 30 * 60000 }), selection: sel, now: T + 30 * 60000, fetchImpl: f });
    const rows = d1.db.prepare('SELECT prediction_ts, origin FROM glm_regime ORDER BY prediction_ts').all();
    expect(rows).toEqual([{ prediction_ts: T, origin: 1 }, { prediction_ts: T + 30 * 60000, origin: 0 }]);
  });

  it('R9: an origin of an older regime version does not block the current version on the same day', async () => {
    d1.db.prepare('INSERT INTO glm_regime (coin, horizon_hours, prediction_ts, regime_version, origin, state, cell, p0, b, term, train_n, detail_json, created_ts) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run('BTC', 24, T - H, 'glm-regime-0', 1, 'directional', 'down:moderate', 0.45, -0.25, -0.06, 0, '{}', T - H);
    await glmTickAdjust(env(), { coin: 'BTC', horizon: 24, predictResult: pr(), selection: sel, now: T, fetchImpl: fetchFor(-0.002, -0.002) });
    expect(d1.db.prepare('SELECT origin FROM glm_regime WHERE prediction_ts = ?').get(T).origin).toBe(1);
  });

  it('4 h candles fail: the lane abstains (conflict_unknown), p_up unchanged', async () => {
    const g = await glmTickAdjust(env(), { coin: 'BTC', horizon: 24, predictResult: pr(), selection: sel, now: T, fetchImpl: fetchFor(-0.002, -0.002, { '4h': true }) });
    expect(g.lanes.lanes.find((l) => l.lane === 'regime')).toMatchObject({ state: 'conflict_unknown', validity: 'invalid', term: 0 });
    expect(g.final_p_up).toBe(0.45);
  });

  it('learning: resolved origins only, read before the tick; outcomes against the prior reverse b', async () => {
    const ins = d1.db.prepare('INSERT INTO glm_regime (coin, horizon_hours, prediction_ts, regime_version, origin, state, cell, p0, b, term, train_n, detail_json, created_ts) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)');
    const insP = d1.db.prepare('INSERT INTO predictions (ts, target_ts, p_up, horizon_hours, realized_up, resolved_ts) VALUES (?,?,?,?,?,?)');
    for (let k = 1; k <= 120; k++) {
      const ts = T - (k + 1) * D;
      ins.run('BTC', 24, ts, GLM_REGIME_VERSION, 1, 'directional', 'down:moderate', 0.45, -0.25, -0.06, 0, '{}', ts);
      insP.run(ts, ts + D, 0.45, 24, 1, ts + D + H);
    }
    // not learning samples: another mapping version; resolved after the tick
    insP.run(T - 200 * D, T - 199 * D, 0.45, 24, 1, T - 198 * D);
    ins.run('BTC', 24, T - 200 * D, 'glm-regime-0', 1, 'directional', 'down:moderate', 0.45, -0.25, -0.06, 0, '{}', T);
    insP.run(T - D + H, T + H, 0.45, 24, 1, T + 2 * H);
    ins.run('BTC', 24, T - D + H, GLM_REGIME_VERSION, 1, 'directional', 'down:moderate', 0.45, -0.25, -0.06, 0, '{}', T);
    const r = await glmRegimeInputs(d1.binding, T, 0.45, 0.06, T, fetchFor(-0.002, -0.002));
    expect(r.fit['down:moderate'].n).toBe(120);
    expect(r.fit['down:moderate'].b).toBeGreaterThan(0);
  });

  it('tick: a bearish direction switched off by its record serves the baseline, b still stored for scoring', async () => {
    const ins = d1.db.prepare('INSERT INTO glm_regime (coin, horizon_hours, prediction_ts, regime_version, origin, state, cell, p0, b, term, train_n, detail_json, created_ts) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)');
    const insP = d1.db.prepare('INSERT INTO predictions (ts, target_ts, p_up, horizon_hours, realized_up, resolved_ts) VALUES (?,?,?,?,?,?)');
    for (let k = 1; k <= 30; k++) {
      const ts = T - (k + 1) * D;
      ins.run('BTC', 24, ts, GLM_REGIME_VERSION, 1, 'directional', 'down:moderate', 0.5, -0.25, -0.06, 0, '{}', ts);
      insP.run(ts, ts + D, 0.5, 24, k <= 18 ? 1 : 0, ts + D + H);   // bearish call right on only 12 of 30 days
    }
    const g = await glmTickAdjust(env(), { coin: 'BTC', horizon: 24, predictResult: pr(), selection: sel, now: T, fetchImpl: fetchFor(-0.002, -0.002) });
    const lane = g.lanes.lanes.find((l) => l.lane === 'regime');
    expect(lane).toMatchObject({ abstain_reason: 'direction_switched_off', term: 0 });
    expect(lane.guard).toMatchObject({ n: 30, off: true });
    expect(g.final_p_up).toBe(0.45);
    const row = d1.db.prepare('SELECT b, term, origin FROM glm_regime WHERE prediction_ts = ?').get(T);
    expect(row.term).toBe(0);
    expect(Number.isFinite(row.b)).toBe(true);
    expect(row.origin).toBe(1);
  });

  it('regime table missing (migration 0037 not applied): prior only, adjustment still served, failure recorded', async () => {
    setup(false);
    const g = await glmTickAdjust(env(), { coin: 'BTC', horizon: 24, predictResult: pr(), selection: sel, now: T, fetchImpl: fetchFor(0.002, 0.002) });
    const lane = g.lanes.lanes.find((l) => l.lane === 'regime');
    expect(lane).toMatchObject({ direction: 'UP', b: 0.25, train_error: 'regime_table_missing' });
    expect(g.lanes.regime_audit).toBe('regime_table_missing');
    expect(g.final_p_up).toBeGreaterThan(0.45);
  });

  it('regime cap 0: tick is exactly as before (no candle fetch, no regime read or write)', async () => {
    let calls = 0;
    const g = await glmTickAdjust(env({ ...ENV, GLM_REGIME_LANE_CAP: '0', GLM_TOTAL_CAP: '0' }), { coin: 'BTC', horizon: 24, predictResult: pr(), selection: sel, now: T, fetchImpl: async () => { calls++; return { ok: false }; } });
    expect(calls).toBe(0);
    expect(g.lanes).toBeUndefined();
    expect(g.final_p_up).toBe(0.45);
    expect(d1.db.prepare('SELECT COUNT(*) n FROM glm_regime').get().n).toBe(0);
  });
});

describe('migration 0037', () => {
  it('is allow-listed and additive (one table, one index)', () => {
    expect(checkFile('0037_glm_regime.sql', mig('0037_glm_regime.sql'))).toMatchObject({ objects: ['glm_regime', 'idx_glm_regime_origin'] });
  });
});
