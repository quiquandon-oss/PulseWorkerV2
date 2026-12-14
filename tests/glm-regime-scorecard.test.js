// QUI-16 regime scorecard / daily report (descriptive only). Fixture = the 14 Dec 2026 evidence extract published in
// CryptoPulseV2 evidence/qui16-lanes-2026-12-14 (SHA-256 18c135b8...), whose figures ChatGPT accepted (c050db4f, e58a7904).
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { classifyRow, buildRegimeScorecard, buildDailyRegimeReport, populationCheck, calibrationBins, clusterBootstrap, wilson,
  handleRegimeScorecardRoute, COVERAGE_CLASSES, scorable, validDate } from '../glm/scorecard.js';

const FX = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'qui16-lanes-2026-12-14.json');
const raw = readFileSync(FX);
// The extract has no glm_regime join: mark the first tick written in [09:00, 10:00) UTC of each day as the origin (GLM_REGIME_ORIGIN).
const withOrigins = (rows) => { const seen = new Set();
  return rows.slice().sort((a, b) => a.prediction_ts - b.prediction_ts).map((r) => { const d = new Date(r.prediction_ts), k = d.toISOString().slice(0, 10);
    const o = d.getUTCHours() === 9 && !seen.has(k) ? (seen.add(k), 1) : 0; return { ...r, origin: o }; }); };
const ROWS = withOrigins(JSON.parse(raw).result[0].results);
const NOW = Date.parse('2026-12-14T05:15:46Z');
const B = 2000; // fewer replicates keep the suite fast; the route default is 10000

describe('fixture', () => {
  it('is the published evidence extract', () => {
    expect(createHash('sha256').update(raw).digest('hex')).toBe('18c135b8b1f4a345d36f799f1f9d4ff8eacebeba9c34ee56ec7b12a206d210a6');
    expect(ROWS.length).toBe(190);
  });
});

describe('scorecard on the 14 Dec extract reproduces the accepted evidence', () => {
  const sc = buildRegimeScorecard(ROWS, { now: NOW, B });
  const bear = sc.buckets.bearish.secondary_all_ticks;
  it('population: evidenced start, no missing or duplicate slot, 113 earlier rows excluded', () => {
    expect(sc.pipeline.start).toBe('2026-12-04T15:00:00.000Z');
    expect(sc.pipeline.rows_in_scope).toBe(77);
    expect(sc.pipeline.missing_3h_slots).toEqual([]);
    expect(sc.pipeline.duplicate_slots).toEqual([]);
    expect(sc.pipeline.rows_before_start_excluded).toBe(113);
  });
  it('coverage classes are exhaustive and match the reconciled counts', () => {
    const tot = Object.fromEntries(COVERAGE_CLASSES.map((k) => [k, 0]));
    for (const b of Object.values(sc.buckets)) for (const [k, v] of Object.entries(b.secondary_all_ticks.coverage?.classes || {})) tot[k] += v;
    expect(Object.values(tot).reduce((a, c) => a + c, 0)).toBe(77);
    expect(tot).toMatchObject({ unavailable: 0, ineligible: 2, transition: 3, no_flip_boundary_capped: 5, applied: 65, direction_off: 0, zero_applied_other: 0, version_excluded: 2 });
    expect(sc.pipeline.unavailable).toEqual({});
  });
  it('the two glm-regime-1 ticks before the glm-regime-2 deploy (b1cfb02, 18:15 UTC) are version_excluded, never mixed in', () => {
    const v1 = ROWS.map(classifyRow).filter((c) => c.coverage === 'version_excluded');
    expect(v1.map((c) => new Date(c.prediction_ts).toISOString())).toEqual(['2026-12-04T15:01:15.864Z', '2026-12-04T18:01:01.373Z']);
    expect(v1.every((c) => c.reason === 'regime:glm-regime-1')).toBe(true);
  });
  it('bearish, all ticks, glm-regime-2 only: 62 scored (the published 63 included one glm-regime-1 row)', () => {
    expect(bear.scored).toBe(62);
    expect(bear.pending).toBe(8);
    expect(bear.scores.brier.diff_served).toBeCloseTo(0.024067, 6);
    expect(bear.scores.brier.diff_regime_only).toBeCloseTo(0.022733, 6);
    expect(bear.scores.brier.lm_increment).toBeCloseTo(0.001335, 6);
    expect(bear.scores.log_loss.diff_served).toBeCloseTo(0.051634, 6);
    expect(bear.scores.log_loss.diff_regime_only).toBeCloseTo(0.048405, 6);
    expect(bear.safeguards).toEqual({ regime_active: 70, paths: { unchanged: 62, no_flip_partial: 5, blocked: 0, lm_added: 3, total_capped: 0 }, lane_capped: 34 });
    expect(bear.directional.ties_at_0_5).toBe(3);
    expect(bear.uncertainty.cluster).toBe('UTC day block');
    expect(bear.dependence).toMatch(/overlapping/);
  });
  it('bearish, 09:00 origins: n = 8, same delta as the offline cohort', () => {
    const p = sc.buckets.bearish.primary_09utc_origins;
    expect(p.scored).toBe(8);
    expect(p.scores.brier.diff_served).toBeCloseTo(0.0071, 4);
    expect(p.uncertainty.clusters).toBe(8);
  });
  it('every bucket is present; empty ones say "not evaluated"', () => {
    expect(Object.keys(sc.buckets)).toEqual(['bearish', 'bullish', 'sideways', 'transition', 'unknown']);
    expect(sc.buckets.bullish.secondary_all_ticks.status).toBe('not evaluated');
    expect(sc.buckets.sideways.primary_09utc_origins.status).toBe('not evaluated');
  });
  it('model basis comes from each row: all prior_dominated, train_n_dir 0..8', () => {
    expect(bear.model_basis.by_basis).toEqual({ prior_dominated: 70 });
    expect(bear.model_basis.train_n_dir.min).toBe(0);
    expect(bear.model_basis.train_n_dir.max).toBe(8);
  });
  it('header fields and descriptive-only flags', () => {
    expect(sc.descriptive_only).toBe(true);
    expect(sc.report_generated_utc).toBe('2026-12-14T05:15:46.000Z');
    expect(sc.objective_60pct.label).toBe('objective, not a result');
    expect(sc.rules.join(' ')).toMatch(/no threshold or pass\/fail/);
  });
});

describe('fail closed', () => {
  const active = ROWS.findIndex((r) => classifyRow(r).coverage === 'applied');
  const mut = (fn) => { const rs = structuredClone(ROWS); fn(rs); return rs; };
  it('a served final the replay cannot reproduce is unavailable, never scored', () => {
    const rs = mut((r) => { r[active].final_p_up += 0.01; });
    expect(classifyRow(rs[active])).toMatchObject({ coverage: 'unavailable', reason: 'replay_mismatch_gt_1e-9', verified: false });
    const sc = buildRegimeScorecard(rs, { now: NOW, B: 200 });
    expect(sc.buckets.bearish.secondary_all_ticks.coverage.classes.unavailable).toBe(1);
  });
  it.each([
    ['missing_lane_row', (r) => { r.lanes_json = null; }],
    ['lanes_json_unparseable', (r) => { r.lanes_json = '{bad'; }],
    ['missing_baseline_p_up', (r) => { r.baseline_p_up = null; }],
    ['missing_regime_record', (r) => { const L = JSON.parse(r.lanes_json); L.lanes = L.lanes.filter((l) => l.lane !== 'regime'); r.lanes_json = JSON.stringify(L); }],
    ['missing_regime_term', (r) => { const L = JSON.parse(r.lanes_json); L.lanes.find((l) => l.lane === 'regime').term = null; r.lanes_json = JSON.stringify(L); }],
  ])('%s -> unavailable', (reason, fn) => {
    const rs = mut((r) => fn(r[active]));
    expect(classifyRow(rs[active])).toMatchObject({ coverage: 'unavailable', reason });
  });
  // ChatGPT f20b072a §1: a missing / null term must never be read as 0 or slip through a NaN comparison.
  const setLane = (r, lane, v) => { const L = JSON.parse(r.lanes_json); const l = L.lanes.find((x) => x.lane === lane); l.validity = 'valid'; if (v === undefined) delete l.term; else l.term = v; r.lanes_json = JSON.stringify(L); };
  const setG = (r, v) => { const L = JSON.parse(r.lanes_json); if (v === undefined) delete L.glm.raw_term; else L.glm.raw_term = v; r.lanes_json = JSON.stringify(L); };
  it.each([
    ['valid non-regime lane, term missing', (r) => setLane(r, 'macrogeo', undefined), 'missing_lane_field'],
    ['valid non-regime lane, term null', (r) => setLane(r, 'positioning', null), 'missing_lane_field'],
    ['valid non-regime lane, term NaN', (r) => setLane(r, 'foufi', NaN), 'missing_lane_field'],
    ['glm.raw_term missing', (r) => setG(r, undefined), 'missing_glm_term'],
    ['glm.raw_term null', (r) => setG(r, null), 'missing_glm_term'],
  ])('%s -> unavailable, not verified, in no score denominator', (_, fn, reason) => {
    const rs = mut((r) => fn(r[active]));
    const c = classifyRow(rs[active]);
    expect(c).toMatchObject({ coverage: 'unavailable', reason, verified: false });
    expect(scorable({ ...c, resolved: true })).toBe(false);
    const clean = buildRegimeScorecard(ROWS, { now: NOW, B: 200 }).buckets.bearish.secondary_all_ticks;
    const sc = buildRegimeScorecard(rs, { now: NOW, B: 200 });
    const b = sc.buckets.bearish.secondary_all_ticks;
    expect(b.scored).toBe(clean.scored - 1);
    expect(b.scores.n).toBe(clean.scored - 1);
    expect(sc.objective_60pct.n).toBe(buildRegimeScorecard(ROWS, { now: NOW, B: 200 }).objective_60pct.n - 1);
  });
  it('a NaN replay output can never pass the gate', () => {
    const rs = mut((r) => { const L = JSON.parse(r[active].lanes_json); L.caps.total = 0.1; r[active].baseline_p_up = Number.NaN; r[active].lanes_json = JSON.stringify(L); });
    expect(classifyRow(rs[active])).toMatchObject({ coverage: 'unavailable', verified: false });
  });
  it('a deleted tick is reported as a missing slot', () => {
    const rs = ROWS.filter((_, i) => i !== active);
    expect(populationCheck(rs.map(classifyRow)).missing_3h_slots).toEqual([new Date(Math.floor(ROWS[active].prediction_ts / 10800e3) * 10800e3).toISOString()]);
  });
  it('another regime version is version_excluded and not scored', () => {
    const rs = mut((r) => { const L = JSON.parse(r[active].lanes_json); L.lanes.find((l) => l.lane === 'regime').version = 'glm-regime-1'; r[active].lanes_json = JSON.stringify(L); });
    expect(classifyRow(rs[active])).toMatchObject({ coverage: 'version_excluded', reason: 'regime:glm-regime-1' });
  });
  it('a guard switch-off is direction_off', () => {
    const rs = mut((r) => { const L = JSON.parse(r[active].lanes_json); const g = L.lanes.find((l) => l.lane === 'regime');
      g.term = 0; g.abstain_reason = 'direction_switched_off'; L.terms.regime = 0; r[active].lanes_json = JSON.stringify(L); r[active].final_p_up = r[active].baseline_p_up; });
    expect(classifyRow(rs[active])).toMatchObject({ coverage: 'direction_off', reason: 'direction_switched_off', verified: true });
  });
});

describe('metric contract', () => {
  it('calibration: inner edges go to the upper bin, 1.0 to the last bin, n < 5 flagged small', () => {
    const b = calibrationBins([{ final: 0.3, y: 1 }, { final: 0.29999, y: 0 }, { final: 1.0, y: 1 }, { final: 0.5, y: 0 }]);
    expect(b[3].n).toBe(1); expect(b[2].n).toBe(1); expect(b[9].n).toBe(1); expect(b[5].n).toBe(1); expect(b[5].small).toBe(true);
  });
  it('Wilson 95%: 29 / 73 -> [0.293, 0.512]', () => {
    const [lo, hi] = wilson(29, 73); expect(lo).toBeCloseTo(0.293, 3); expect(hi).toBeCloseTo(0.512, 3);
    expect(wilson(0, 0)).toBeNull();
  });
  it('bootstrap is reproducible from its seed and unavailable below 2 clusters', () => {
    const rows = [{ p0: 0.6, final: 0.55, regime_only: 0.55, y: 1, k: 'a' }, { p0: 0.6, final: 0.55, regime_only: 0.55, y: 0, k: 'b' }, { p0: 0.4, final: 0.45, regime_only: 0.45, y: 1, k: 'c' }];
    const a = clusterBootstrap(rows, (c) => c.k, { B: 500, seed: 3 }), b = clusterBootstrap(rows, (c) => c.k, { B: 500, seed: 3 });
    expect(a).toEqual(b); expect(a.clusters).toBe(3);
    expect(clusterBootstrap(rows.slice(0, 1), (c) => c.k, { B: 500 }).unavailable).toMatch(/fewer than 2/);
  });
});

describe('daily report', () => {
  const d = buildDailyRegimeReport(ROWS, { date: '2026-12-13', now: NOW });
  it('pipeline: 8 expected, 8 written, origin present, no missing slot', () => {
    expect(d.A_pipeline).toMatchObject({ expected_ticks: 8, written_ticks: 8, lane_rows: 8, missing_slots: [], duplicate_slots: [] });
    expect(d.A_pipeline.origin_09utc).toMatch(/^2026-12-13T09:0/);
    expect(d.B_C_ticks).toHaveLength(8);
  });
  it('every unresolved tick is listed as pending (8 applied + 1 abstained), never scored', () => {
    expect(d.E_outcomes.pending).toHaveLength(9);
    expect(d.E_outcomes.pending.filter((p) => p.coverage === 'applied' || p.coverage === 'no_flip_boundary_capped')).toHaveLength(8);
    expect(d.B_C_ticks.filter((t) => t.outcome === 'pending').length).toBe(7); // 6 applied + 1 ineligible on 13 Dec
  });
  it('header has data_as_of, generated and outcome cut-off fields; guard shows origins until minN', () => {
    expect(Object.keys(d)).toEqual(expect.arrayContaining(['data_as_of_utc', 'report_generated_utc', 'outcome_cutoff_utc']));
    expect(d.D_guard.latest_record).toMatchObject({ n: 8, off: false, origins_until_minN: 22 });
  });
  it('an invalid or impossible date is refused', () => {
    for (const d of ['x', '2026-02-30', '2026-13-01', '2026-12-32']) expect(buildDailyRegimeReport(ROWS, { date: d }).ok).toBe(false);
    expect(validDate('2026-12-13')).toBe(true);
  });
  // ChatGPT f20b072a §2: versions are never mixed, also in the daily outcomes section.
  it('a resolved, replayable glm-regime-1 row resolving on the report date is not scored', () => {
    const v1 = ROWS.find((r) => r.prediction_ts === Date.parse('2026-12-04T15:01:15.864Z'));
    expect(classifyRow(v1)).toMatchObject({ coverage: 'version_excluded', verified: true });
    expect(v1.realized_up === 0 || v1.realized_up === 1).toBe(true);
    const rs = ROWS.map((r) => ({ ...r, resolved_ts: r === v1 ? Date.parse('2026-12-05T15:05:00Z') : r.resolved_ts }));
    const rep = buildDailyRegimeReport(rs, { date: '2026-12-05', now: NOW });
    expect(rep.E_outcomes.resolved_during_day.map((x) => x.prediction_ts)).not.toContain('2026-12-04T15:01:15.864Z');
    expect(rep.E_outcomes.resolved_not_scored).toContainEqual({ prediction_ts: '2026-12-04T15:01:15.864Z', coverage: 'version_excluded', reason: 'regime:glm-regime-1' });
  });
});

describe('route', () => {
  const env = (rows) => ({ GLM_REGIME_DIRECTIONS: 'up,down', DB: { prepare: () => ({ bind: () => ({ all: async () => ({ results: rows }) }) }) } });
  const get = (q, e) => handleRegimeScorecardRoute(new Request('https://w/api/glm/regime-scorecard' + q), e, new URL('https://w/api/glm/regime-scorecard' + q), {}, NOW);
  it('scorecard view: private, no-store, override shown', async () => {
    const r = await get('?b=200', env(ROWS));
    expect(r.status).toBe(200);
    expect(r.headers.get('Cache-Control')).toBe('private, no-store');
    const j = await r.json(); expect(j.guard.manual_override_GLM_REGIME_DIRECTIONS).toBe('up,down'); expect(j.B).toBe(200); expect(j.truncated).toBe(false);
  });
  it('daily view defaults to yesterday (UTC)', async () => {
    expect((await (await get('?view=daily', env(ROWS))).json()).date).toBe('2026-12-13');
  });
  it('at the row cap: newest rows kept, output marked INCOMPLETE, uncovered dates refused', async () => {
    const cap = 40; // emulate the cap: the DB returns the newest cap + 1 rows
    const desc = ROWS.slice().sort((a, b) => b.prediction_ts - a.prediction_ts).slice(0, cap + 1);
    const e = { DB: { prepare: () => ({ bind: () => ({ all: async () => ({ results: desc }) }) }) } };
    const { regimeScorecardRead } = await import('../glm/scorecard.js');
    const read = await regimeScorecardRead(e, { limit: cap });
    expect(read.truncated).toBe(true); expect(read.rows).toHaveLength(cap);
    expect(read.rows[read.rows.length - 1].prediction_ts).toBe(desc[0].prediction_ts);   // newest kept
    const sc = buildRegimeScorecard(read.rows, { now: NOW, B: 200, truncated: true });
    expect(sc.complete).toBe(false); expect(sc.incomplete).toMatch(/^INCOMPLETE/);
    expect(sc.pipeline.missing_3h_slots).toEqual([]);
    expect(buildDailyRegimeReport(read.rows, { date: '2026-12-13', now: NOW, truncated: true }).complete).toBe(false);
    expect(buildDailyRegimeReport(read.rows, { date: '2026-12-05', now: NOW, truncated: true })).toMatchObject({ ok: false });
  });
  // ChatGPT c3f1db22: the cap boundary is the slot CONTAINING the oldest row read (prediction_ts is 1-2 min after the slot).
  it('at the row cap the oldest retained row is kept, and the population and slot check start at its own slot', () => {
    const asc = ROWS.slice().sort((a, b) => a.prediction_ts - b.prediction_ts);
    const kept = asc.slice(-40);
    const first = kept[0];
    const slot = Math.floor(first.prediction_ts / 10800e3) * 10800e3;
    expect(first.prediction_ts).toBeGreaterThan(slot);                       // offset after the slot boundary
    const sc = buildRegimeScorecard(kept, { now: NOW, B: 200, truncated: true });
    expect(sc.pipeline.start).toBe(new Date(slot).toISOString());
    expect(sc.pipeline.rows_in_scope).toBe(40);                              // nothing read is dropped
    expect(sc.pipeline.rows_before_start_excluded).toBe(0);
    expect(sc.pipeline.missing_3h_slots).toEqual([]);
    expect(sc.incomplete).toContain(new Date(slot).toISOString());
    // delete the row of the second retained slot: the check, starting at the first retained slot, reports it
    const gap = buildRegimeScorecard(kept.filter((r) => r !== kept[1]), { now: NOW, B: 200, truncated: true });
    expect(gap.pipeline.start).toBe(new Date(slot).toISOString());
    expect(gap.pipeline.missing_3h_slots).toEqual([new Date(slot + 10800e3).toISOString()]);
  });
  it('bad input -> 400; failed read -> 503 unavailable; other paths -> null', async () => {
    expect((await get('?view=nope', env([]))).status).toBe(400);
    expect((await get('?view=daily&date=2026-1-1', env([]))).status).toBe(400);
    expect((await get('?view=daily&date=2026-02-30', env([]))).status).toBe(400);
    const bad = { DB: { prepare: () => { throw new Error('boom'); } } };
    const r = await get('', bad); expect(r.status).toBe(503); expect((await r.json()).unavailable).toMatch(/read failed/);
    expect(await handleRegimeScorecardRoute(new Request('https://w/api/glm/status'), {}, new URL('https://w/api/glm/status'))).toBeNull();
  });
});
