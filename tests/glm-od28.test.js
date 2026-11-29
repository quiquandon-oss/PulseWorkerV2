// OD-28 (2026-11-29, compact input 7 / prompt 12): forecast freshness, a silent decision history below a usable sample,
// figures copied from DATA, and the 08:00 run. Production evidence: 2026-11-29 07:00 held 2026-11-27 forecasts whose target
// had passed; 2 resolved decisions (0 correct) pushed answers to no_conclusion; "R02 is stale (29.4h old)" was rejected.
import { describe, it, expect } from 'vitest';
import { forecastStatus, forecastComparisonFromItems, compactPackage, buildAliasMap, validateCompactOutput, packageNumbers,
  deterministicLimitations, LEARNING_SILENT_SAMPLES } from '../glm/compact.js';
import { GLM_LIMITS } from '../glm/contract.js';
import { glmRunHours, GLM_RUN_HOURS_DEFAULT } from '../glm/runner.js';

const H = 3600e3, CUT = Date.UTC(2026, 10, 29, 7);
const fc = (ref, cls, dir, fa, target) => ({ ref, provenance_class: cls, independence_key: 'model:' + cls, derived_from: [],
  times: { first_available_ts: fa, target_ts: target }, content: { direction: dir } });

describe('forecast status', () => {
  it('live while the target is ahead and the row is not stale; expired once the target has passed; stale when too old', () => {
    expect(forecastStatus(fc('t', 'forecast_timesfm', 'UP', CUT - 2 * H, CUT + 20 * H), CUT)).toBe('live');
    expect(forecastStatus(fc('t', 'forecast_timesfm', 'UP', CUT - 38 * H, CUT - 14 * H), CUT)).toBe('expired');
    expect(forecastStatus(fc('t', 'forecast_timesfm', 'UP', CUT - GLM_LIMITS.staleForecastMs - H, CUT + H), CUT)).toBe('stale');
    expect(forecastStatus(fc('t', 'forecast_timesfm', 'UP', CUT, CUT + H), undefined)).toBe('unknown');
  });
  it('the comparison only uses live forecasts and says which are not current (production 2026-11-29 07:00)', () => {
    const items = [fc('tfm:174', 'forecast_timesfm', 'UP', CUT - 38 * H, CUT - 14 * H), fc('chr:x', 'forecast_chronos', 'UP', CUT - 38 * H, CUT - 14 * H)];
    const c = forecastComparisonFromItems({ items, cutoffTs: CUT });
    expect(c).toMatchObject({ timesfm_direction: 'MISSING', chronos_direction: 'MISSING', agreement: 'unavailable' });
    expect(c.note).toMatch(/TimesFM expired, Chronos-2 expired/);
    expect(deterministicLimitations({ items, cutoffTs: CUT, quality: {} })).toContain('no live TimesFM or Chronos-2 forecast at the cutoff');
    const live = [fc('tfm:176', 'forecast_timesfm', 'DOWN', CUT + H, CUT + 23 * H), items[1]];
    expect(forecastComparisonFromItems({ items: live, cutoffTs: CUT + 2 * H })).toMatchObject({ timesfm_direction: 'DOWN', chronos_direction: 'MISSING', agreement: 'partial' });
  });
});

// A package whose DATA block is built from its items, as package.js does.
function pkgOf(items, extra = {}) {
  const data = { header: { input_version: 'glm-input-5' }, items: items.map((i) => ({ ref: i.ref, class: i.provenance_class, key: i.independence_key, age_h: 29.4, content: i.content })) };
  return { cutoffTs: CUT, items, quality: { package_status: 'complete', missing_groups: [], degraded_groups: [], v1_sources_not_ok: {} },
    prompt: { system: 'legacy', user: 'DATA:\n' + JSON.stringify(data) }, ...extra };
}

describe('compact package view (input 7)', () => {
  const learn = (sample) => ({ ref: 'learn:BTC:24:' + CUT, provenance_class: 'glm_learning', independence_key: 'glm:history', derived_from: [],
    times: { first_available_ts: CUT }, content: { kind: 'glm_decision_history', sample, overall: { resolved: 2, correct: 0 } } });
  const ev = { ref: 'ev:1', provenance_class: 'collector_evidence', independence_key: 'k:ev', derived_from: [], times: { first_available_ts: CUT - H }, content: { text: 'event' } };
  it('forecast items carry their forecast_status', async () => {
    const c = await compactPackage(pkgOf([fc('tfm:174', 'forecast_timesfm', 'UP', CUT - 38 * H, CUT - 14 * H), ev]));
    const data = JSON.parse(c.prompt.user.slice(6));
    expect(data.items[0].content.forecast_status).toBe('expired');
    expect(c.prompt.system).toMatch(/only a "live" forecast is a current view/);
  });
  it('a none / insufficient decision history is reduced to its label: the counts are not shown', async () => {
    for (const s of LEARNING_SILENT_SAMPLES) {
      const c = await compactPackage(pkgOf([learn(s), ev]));
      const d = JSON.parse(c.prompt.user.slice(6)).items[0];
      expect(d.content).toEqual({ kind: 'glm_decision_history', sample: s, note: 'too few resolved decisions to judge: context only, no effect on the answer' });
    }
    const usable = JSON.parse((await compactPackage(pkgOf([learn('limited'), ev]))).prompt.user.slice(6)).items[0];
    expect(usable.content.overall).toEqual({ resolved: 2, correct: 0 });
  });
  it('the view changes the package hash (no duplicate_package across the version change)', async () => {
    const a = await compactPackage(pkgOf([learn('none'), ev])), b = await compactPackage(pkgOf([learn('limited'), ev]));
    expect(a.package_hash).not.toBe(b.package_hash);
  });
});

describe('figures in text (prompt 12)', () => {
  const ev = (r) => ({ ref: r, provenance_class: 'collector_evidence', independence_key: 'k:' + r, derived_from: [], times: { first_available_ts: CUT - H }, content: {} });
  const items = [ev('ev:1'), ev('ev:2')];
  const base = () => { const p = pkgOf(items); return { ...p, alias: buildAliasMap(items) }; };
  const ans = (lim) => JSON.stringify({ status: 'no_conclusion', horizons: [], technical_relation: 'unavailable', learning_effect: 'unavailable', uncertainty: 'high', limitations: [lim] });
  it('a figure copied verbatim from DATA is accepted (production 2026-11-28 23:00)', () => {
    expect(packageNumbers('{"age_h":29.4}').has('29.4')).toBe(true);
    expect(validateCompactOutput(ans('R02 is stale (29.4h old).'), base()).ok).toBe(true);
  });
  it('a figure that is not in DATA (rounded, converted or invented) is still rejected', () => {
    const r = validateCompactOutput(ans('R02 is stale (29h old).'), base());
    expect(r.ok).toBe(false);
    expect(r.errors.join(' ')).toMatch(/numeric figure in text/);
    expect(validateCompactOutput(ans('BTC may fall 3.7 percent'), base()).ok).toBe(false);
  });
});

describe('08:00 run', () => {
  it('08 UTC is a GLM hour by default: the first run after the 06:00 forecasts arrive (about 07:45)', () => {
    expect(GLM_RUN_HOURS_DEFAULT).toContain(8);
    expect(glmRunHours({})).toContain(8);
  });
});

import { glmReportSummary } from '../glm/runner.js';
describe('weekly report summary', () => {
  it('counts directional proposals, eligible signals and resolved hits per prompt version', () => {
    const runs = [
      { run_id: 'a', status: 'completed', prompt_version: 'glm-prompt-12', usage_json: '{"input_tokens":1,"output_tokens":100}' },
      { run_id: 'b', status: 'completed', prompt_version: 'glm-prompt-12', usage_json: '{"input_tokens":1,"output_tokens":120}' },
      { run_id: 'c', status: 'duplicate_package', prompt_version: 'glm-prompt-12', usage_json: '{}' },
    ];
    const signals = [{ run_id: 'a', proposed_direction: 'DOWN', eligibility: 'ELIGIBLE' }, { run_id: 'b', proposed_direction: 'UP', eligibility: 'CANDIDATE' }];
    const outcomes = [{ run_id: 'a', evaluation: 'correct' }, { run_id: 'b', evaluation: 'incorrect' }];
    const r = glmReportSummary({ runs, signals, outcomes, days: 7, nowTs: 0 });
    expect(r.by_prompt_version[0]).toMatchObject({ runs: 3, model_calls: 2, directional: 2, eligible: 1, resolved: 2, correct: 1, hit_rate: 0.5,
      sample: 'insufficient', not_called: { duplicate_package: 1 }, directional_rate: 1 });
    expect(r.reading).toMatch(/2 resolved directional decisions/);
  });
});
