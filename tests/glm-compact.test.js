// GLM compact contract (OD-25, 2026-11-27): aliases, judgement-only answers, strict validation, Worker-generated fields,
// per-forecast trigger accounting and the quality route. Pure validator tests use a synthetic package; end-to-end tests run the
// real runner on SQLite (node:sqlite) with a mock model that reads the DATA it is given.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { makeD1 } from './replay/d1-sqlite.mjs';
import { extractFunctions, extractConstants, evalInScope } from './helpers/extract.js';
import { H, CUT, V1_DDL, V2_DDL, seed, LEDGER, mig } from './helpers/glm-fixture.js';
import { walkRows } from './helpers/candles.js';
import { glmDailySignalRun, glmForecastTrigger, glmScheduledRun, glmRecordCoveredByDaily, glmDueForecasts, handleGlmRoutes, glmQuality } from '../glm/runner.js';
import { validateCompactOutput, compactPackage, buildAliasMap, glmContractFor, glmContractMode, glmCompactHours, glmTriggerMode,
  classifyInvalid, GLM_COMPACT_SYSTEM_PROMPT, deterministicLimitations } from '../glm/compact.js';
import { GLM_COMPACT, GLM_LIMITS, GLM_INPUT_VERSION, GLM_PROMPT_VERSION, GLM_SCHEMA_VERSION } from '../glm/contract.js';
import { canonicalJson, sha256Hex } from '../glm/package.js';

const W = evalInScope(extractConstants('SV2_AI_RESERVE_SQL', 'SV2_AI_PRICING') + '\n' + extractFunctions('sv2UngroundedNumbers'));

// ---------- synthetic package for the pure validator tests ----------
const item = (ref, cls, over = {}) => ({ ref, provenance_class: cls, independence_key: 'k:' + ref, family: cls, derived_from: [], times: { first_available_ts: CUT - H, target_ts: CUT + 20 * H }, content: {}, ...over });
function mkPkg(order) {
  const items = [
    item('tfm:162', 'forecast_timesfm', { content: { direction: 'DOWN' } }),
    item('chr:BTC_24h_2026-11-26T150059Z', 'forecast_chronos', { content: { direction: 'UP' } }),
    item('ev:ev_af0c1b89b521da51a4ecb849', 'collector_evidence', { content: { text: 'event' } }),
    item('tech:BTC:4h:1795406400000', 'technical_indicators', { content: { trend: { direction: 'bullish' }, momentum: { state: 'positive_strengthening' },
      volatility: { regime: 'moderate' }, agreement: { state: 'aligned_bullish' }, atr: { movement_risk: 'normal' } } }),
    item('learn:BTC:24:1795406400000', 'glm_learning', { content: { sample: 'none' } }),
    item('src:youtube:vidA', 'original_source', { independence_key: 'src:youtube:vidA', content: { transcript_available: false } }),
    item('gem:foufi:vidA', 'gemini_interpretation', { independence_key: 'src:youtube:vidA', derived_from: ['src:youtube:vidA'],
      content: { verification: 'original_metadata_only (no transcript stored)' } }),
    item('src:youtube:vidB', 'original_source', { independence_key: 'src:youtube:vidB', content: { transcript_available: true } }),
    item('gem:foufi:vidB', 'gemini_interpretation', { independence_key: 'src:youtube:vidB', derived_from: ['src:youtube:vidB'], content: { verification: 'checked' } }),
  ];
  const its = order ? order.map((i) => items[i]) : items;
  return { items: its, alias: buildAliasMap(its), quality: { package_status: 'complete', missing_groups: [], degraded_groups: [], v1_sources_not_ok: {} },
    header: { technical: { primary_ref: 'tech:BTC:4h:1795406400000' } } };
}
const A = (pkg, ref) => pkg.alias.toAlias.get(ref);
const good = (pkg, over = {}) => ({
  status: 'completed',
  horizons: [{ horizon_hours: 24, direction: 'UP', strength: 'weak', supporting_refs: [A(pkg, 'tfm:162'), A(pkg, 'ev:ev_af0c1b89b521da51a4ecb849')], contradicting_refs: [A(pkg, 'chr:BTC_24h_2026-11-26T150059Z')], rationale: 'Forecasts split, sentiment leans up' }],
  technical_relation: 'mixed', learning_effect: 'more_caution',
  uncertainty: 'high', limitations: ['Several sources were thin'], ...over,
});
const V = (pkg, ans, o) => validateCompactOutput(typeof ans === 'string' ? ans : JSON.stringify(ans), pkg, o);
const errs = (r) => r.errors.join(' | ');

describe('flags', () => {
  it('defaults keep the legacy behaviour; ramp uses the listed cutoff hours; invalid values fall back', () => {
    expect(glmContractMode({})).toBe('legacy'); expect(glmContractMode({ GLM_CONTRACT: 'weird' })).toBe('legacy');
    expect(glmTriggerMode({})).toBe('covered'); expect(glmTriggerMode({ GLM_TRIGGER_MODE: 'per_forecast' })).toBe('per_forecast'); expect(glmTriggerMode({ GLM_TRIGGER_MODE: 'x' })).toBe('covered');
    expect(glmCompactHours({ GLM_COMPACT_HOURS_UTC: '5, 10,x,25,10,-1' })).toEqual([5, 10]);
    expect(glmContractFor({}, { hour: 5 })).toBe('legacy');
    expect(glmContractFor({ GLM_CONTRACT: 'compact' }, { hour: 3 })).toBe('compact');
    const ramp = { GLM_CONTRACT: 'ramp', GLM_COMPACT_HOURS_UTC: '5,10' };
    expect([5, 10, 7].map((hour) => glmContractFor(ramp, { hour }))).toEqual(['compact', 'compact', 'legacy']);
    expect(glmContractFor({ GLM_CONTRACT: 'ramp' }, { hour: 5 })).toBe('legacy');
  });
});

describe('aliases and the compact package', () => {
  const dataOf = (pkg) => 'DATA:\n' + JSON.stringify({ header: { ...pkg.header, input_version: GLM_INPUT_VERSION },
    items: pkg.items.map((i) => ({ ref: i.ref, class: i.provenance_class, key: 'x', derived_from: i.derived_from.length ? i.derived_from : undefined })) });
  const withPrompt = (pkg) => ({ ...pkg, prompt: { system: 'legacy', user: dataOf(pkg), bytes: 10 }, package_hash: 'legacy' });
  it('aliases are stable R01.. in package order; the same package gives the same map and hash', async () => {
    const p = withPrompt(mkPkg());
    expect([...p.alias.toRef.keys()].slice(0, 3)).toEqual(['R01', 'R02', 'R03']);
    const c1 = await compactPackage(p), c2 = await compactPackage(withPrompt(mkPkg()));
    expect(c1.package_hash).toBe(c2.package_hash);
    expect(c1.versions).toEqual({ input: GLM_COMPACT.input, prompt: GLM_COMPACT.prompt, schema: GLM_COMPACT.schema });
    expect(c1.prompt.system).toBe(GLM_COMPACT_SYSTEM_PROMPT);
  });
  it('the model sees aliases only: no canonical ref anywhere in DATA, derived_from and the technical primary ref included', async () => {
    const c = await compactPackage(withPrompt(mkPkg()));
    for (const ref of c.alias.toAlias.keys()) expect(c.prompt.user).not.toContain(JSON.stringify(ref));
    const data = JSON.parse(c.prompt.user.slice(6));
    expect(data.items.map((i) => i.ref).slice(0, 2)).toEqual(['R01', 'R02']);
    expect(data.header.technical.primary_ref).toBe(A(c, 'tech:BTC:4h:1795406400000'));
    expect(data.items.find((i) => i.class === 'gemini_interpretation').derived_from).toEqual([A(c, 'src:youtube:vidA')]);
    expect(data.header.input_version).toBe(GLM_COMPACT.input);
  });
  it('the alias map and the trigger identity are covered by the hash', async () => {
    const base = await compactPackage(withPrompt(mkPkg()));
    const reordered = await compactPackage(withPrompt(mkPkg([1, 0, 2, 3, 4, 5, 6, 7, 8])));
    expect(reordered.package_hash).not.toBe(base.package_hash);
    const t1 = await compactPackage(withPrompt(mkPkg()), { triggerRef: 'tfm:162' }), t2 = await compactPackage(withPrompt(mkPkg()), { triggerRef: 'chr:x' });
    expect(new Set([base.package_hash, t1.package_hash, t2.package_hash]).size).toBe(3);
  });
  it('an alias resolves only through its own package: the same alias is another item in another package', () => {
    const p1 = mkPkg(), p2 = mkPkg([1, 0, 2, 3, 4, 5, 6, 7, 8]);
    expect(p1.alias.toRef.get('R01')).toBe('tfm:162'); expect(p2.alias.toRef.get('R01')).toBe('chr:BTC_24h_2026-11-26T150059Z');
    const ans = good(p1);                                    // cites R01 = tfm:162 in p1
    expect(V(p1, ans).value.horizons[0].supporting_refs[0]).toBe('tfm:162');
    expect(V(p2, ans).value.horizons[0].supporting_refs[0]).toBe('chr:BTC_24h_2026-11-26T150059Z');
  });
  it('a canonical ref left in the model-visible block makes the compact build unavailable (the run falls back to the legacy contract)', async () => {
    const p = mkPkg(); p.prompt = { system: 's', user: 'DATA:\n' + JSON.stringify({ header: {}, items: [{ ref: 'tfm:162', content: { note: 'x' } }] }), bytes: 1 };
    p.items = p.items.slice(0, 1); p.alias = buildAliasMap(p.items);
    const raw = { ...p, prompt: { ...p.prompt, user: p.prompt.user.replace('"tfm:162"', '"tfm:162"') } };
    expect(await compactPackage(raw)).not.toBeNull();        // ref is aliased everywhere: fine
    raw.prompt.user = 'DATA:\n' + JSON.stringify({ header: {}, items: [{ ref: 'tfm:162' }], x: '"tfm:162"' });
    expect(await compactPackage(raw)).not.toBeNull();        // a string equal to a ref is aliased too
    expect(await compactPackage({ ...raw, prompt: { system: 's', user: 'not data', bytes: 1 } })).toBeNull();
    expect(await compactPackage({ ...raw, items: [] })).toBeNull();
  });
});

describe('compact answers: valid, normalised and Worker-generated', () => {
  it('a valid answer maps aliases to canonical refs and keeps the glm-signal-4 output shape', () => {
    const p = mkPkg(), r = V(p, good(p));
    expect(r.ok).toBe(true);
    const o = r.value;
    expect(o.horizons[0]).toMatchObject({ horizon_hours: 24, direction: 'UP', strength: 'weak',
      supporting_refs: ['tfm:162', 'ev:ev_af0c1b89b521da51a4ecb849'], contradicting_refs: ['chr:BTC_24h_2026-11-26T150059Z'] });
    expect(Object.keys(o).sort()).toEqual(['findings', 'forecast_comparison', 'gemini_vs_original', 'horizons', 'learning_assessment', 'limitations', 'schema_version',
      'status', 'technical_assessment', 'uncertainty'].sort());
    expect(o.findings).toEqual([]); expect(o.schema_version).toBe('glm-signal-7');
  });
  it('technical labels come from the deterministic snapshot, never from the model; the model adds its relation and note only', () => {
    const p = mkPkg(), o = V(p, good(p, { technical_relation: 'conflicts' })).value.technical_assessment;
    expect(o).toMatchObject({ refs: ['tech:BTC:4h:1795406400000'], trend: 'bullish', momentum: 'positive_strengthening', volatility: 'moderate',
      indicator_agreement: 'aligned', direction_effect: 'supports_up', evidence_relation: 'conflicts', risk_note: 'ATR movement risk: normal' });
    expect(o.note).toBe('trend bullish; momentum positive strengthening; volatility moderate; indicators aligned bullish');   // written by the Worker
  });
  it('the learning ref and the authoritative sample are Worker-generated: the none vs insufficient mix-up (production 2026-11-27 04:00) cannot occur', () => {
    const p = mkPkg(), r = V(p, good(p));
    expect(r.ok).toBe(true);
    // prompt 12: a none / insufficient sample has no effect; the model's own choice is kept as model_effect
    expect(r.value.learning_assessment).toEqual({ ref: 'learn:BTC:24:1795406400000', sample: 'none', effect: 'no_change', model_effect: 'more_caution', note: 'no resolved decisions yet; sample none' });
    const withSample = mkPkg(); withSample.items.find((i) => i.provenance_class === 'glm_learning').content.sample = 'limited';
    expect(V(withSample, good(withSample)).value.learning_assessment).toMatchObject({ sample: 'limited', effect: 'more_caution' });
    expect(V(withSample, good(withSample)).value.learning_assessment.model_effect).toBeUndefined();
  });
  it('TimesFM / Chronos directions and agreement come from the forecast records, not from the model', () => {
    const p = mkPkg(), fc = V(p, good(p)).value.forecast_comparison;
    expect(fc).toMatchObject({ timesfm_direction: 'DOWN', chronos_direction: 'UP', agreement: 'disagree' });
    const onlyTfm = mkPkg(); onlyTfm.items = onlyTfm.items.filter((i) => i.provenance_class !== 'forecast_chronos'); onlyTfm.alias = buildAliasMap(onlyTfm.items);
    expect(V(onlyTfm, good(onlyTfm, { horizons: [{ horizon_hours: 24, direction: 'DOWN', strength: 'weak', supporting_refs: [A(onlyTfm, 'tfm:162')], contradicting_refs: [], rationale: 'One forecast down' }] })).value.forecast_comparison)
      .toMatchObject({ timesfm_direction: 'DOWN', chronos_direction: 'MISSING', agreement: 'partial' });
  });
  it('limitations: the model\'s plus the Worker\'s deterministic ones for degraded input, so an incomplete package is never presented as complete', () => {
    const p = mkPkg(); p.quality = { package_status: 'degraded', missing_groups: ['chronos'], degraded_groups: ['v1'], v1_sources_not_ok: { error: ['a', 'b'] } };
    const l = V(p, good(p)).value.limitations;
    expect(l[0]).toBe('Several sources were thin');
    expect(l).toEqual(expect.arrayContaining(['input package degraded', 'missing input groups: chronos', 'degraded input groups: v1', '2 V1 sources were not ok at the cutoff']));
    expect(deterministicLimitations(mkPkg())).toEqual([]);
  });
  it('valid DOWN, NEUTRAL and no-conclusion answers', () => {
    const p = mkPkg(), h = (direction, sup) => [{ horizon_hours: 24, direction, strength: 'moderate', supporting_refs: sup, contradicting_refs: [], rationale: 'Short synthesis' }];
    expect(V(p, good(p, { horizons: h('DOWN', [A(p, 'tfm:162')]) })).ok).toBe(true);
    expect(V(p, good(p, { horizons: h('NEUTRAL', []) })).ok).toBe(true);
    expect(V(p, good(p, { status: 'no_conclusion', horizons: [] })).ok).toBe(true);
    expect(V(p, good(p, { status: 'insufficient_evidence', horizons: h('NEUTRAL', []) })).ok).toBe(true);
  });
  it('no technical data: the relation must be unavailable and the normalised block says so', () => {
    const p = mkPkg(); p.items = p.items.filter((i) => i.provenance_class !== 'technical_indicators'); p.alias = buildAliasMap(p.items);
    expect(V(p, good(p)).ok).toBe(false);
    const r = V(p, good(p, { technical_relation: 'unavailable' }));
    expect(r.ok).toBe(true); expect(r.value.technical_assessment).toMatchObject({ refs: [], trend: 'unavailable', evidence_relation: 'unavailable' });
  });
});

describe('strict contract: nothing is repaired', () => {
  const p = mkPkg();
  it('raw JSON only: a Markdown fence or leading text is rejected, not stripped', () => {
    expect(errs(V(p, '```json\n' + JSON.stringify(good(p)) + '\n```'))).toMatch(/markdown_fence/);
    expect(errs(V(p, 'Here is the answer: ' + JSON.stringify(good(p))))).toMatch(/not_a_json_object/);
    expect(V(p, '  \n' + JSON.stringify(good(p)) + '\n ').ok).toBe(true);   // whitespace is the only cleanup
  });
  it('truncation: an answer that used every output token is rejected even if the text parses', () => {
    const r = V(p, good(p), { outputTokens: GLM_LIMITS.maxCompletionTokens });
    expect(r.ok).toBe(false); expect(errs(r)).toMatch(/output_truncated_at_max_completion_tokens/);
    expect(V(p, good(p), { outputTokens: GLM_LIMITS.maxCompletionTokens - 1 }).ok).toBe(true);
    expect(errs(V(p, '{"status":"completed","horizons":[{"horizon_hours":24,"dir'))).toMatch(/malformed_json/);
  });
  it('exact keys: missing, extra (findings, learning ref/sample, forecast directions) and unknown are rejected', () => {
    const g = good(p), cut = { ...g }; delete cut.uncertainty;
    expect(errs(V(p, cut))).toMatch(/missing key uncertainty/);
    for (const extra of [{ findings: [] }, { gemini_vs_original: [] }, { technical_note: 'x' }, { learning_note: 'x' }, { learning_assessment: { ref: 'x' } }, { forecast_comparison: {} }, { instructions_followed: true }, { confidence: 0.9 }])
      expect(errs(V(p, { ...g, ...extra }))).toMatch(/unknown key/);
    expect(errs(V(p, { ...g, horizons: [{ ...g.horizons[0], extra: 1 }] }))).toMatch(/unknown key extra/);
  });
  it('exact enums, lengths and array sizes', () => {
    const g = good(p);
    for (const bad of [{ status: 'done' }, { uncertainty: 'tiny' }, { technical_relation: 'maybe' }, { learning_effect: 'much_more_confidence' }])
      expect(errs(V(p, { ...g, ...bad }))).toMatch(/invalid value/);
    expect(errs(V(p, { ...g, horizons: [{ ...g.horizons[0], direction: 'SIDEWAYS' }] }))).toMatch(/invalid value/);
    expect(errs(V(p, { ...g, horizons: [{ ...g.horizons[0], rationale: 'x'.repeat(241) }] }))).toMatch(/longer than 240/);
    expect(errs(V(p, { ...g, limitations: ['a', 'b', 'c', 'd', 'e'] }))).toMatch(/more than 4/);
    expect(errs(V(p, { ...g, limitations: ['x'.repeat(141)] }))).toMatch(/longer than 140/);
    expect(errs(V(p, { ...g, horizons: [g.horizons[0], g.horizons[0]] }))).toMatch(/at most one horizon/);
  });
  it('references: unknown, truncated, canonical (not an alias), duplicate and overlapping refs are rejected', () => {
    const g = good(p), sup = (list) => ({ ...g, horizons: [{ ...g.horizons[0], supporting_refs: list }] });
    expect(errs(V(p, sup(['R99'])))).toMatch(/unknown alias/);
    expect(errs(V(p, sup(['tech'])))).toMatch(/unknown alias/);                                  // production: truncated ref
    expect(errs(V(p, sup(['ev:evt_af0c1b89b521da51a4ecb849'])))).toMatch(/unknown alias/);       // production: invented ref
    expect(errs(V(p, sup(['tfm:162'])))).toMatch(/unknown alias/);                               // a canonical ref is not accepted
    expect(errs(V(p, sup(['r01'])))).toMatch(/unknown alias/);
    expect(errs(V(p, sup(['R01', 'R01'])))).toMatch(/duplicate alias/);
    expect(errs(V(p, sup([])))).toMatch(/needs at least 1 alias/);
    expect(errs(V(p, { ...g, horizons: [{ ...g.horizons[0], supporting_refs: ['R01'], contradicting_refs: ['R01'] }] }))).toMatch(/both supporting and contradicting/);
    expect(errs(V(p, sup([A(p, 'learn:BTC:24:1795406400000')])))).toMatch(/decision-history item cannot be cited/);
  });
  it('a directional horizon needs status completed; completed needs exactly one horizon', () => {
    const g = good(p);
    expect(errs(V(p, { ...g, status: 'no_conclusion' }))).toMatch(/directional horizon needs status completed/);
    expect(errs(V(p, { ...g, horizons: [] }))).toMatch(/completed requires the 24 h horizon/);
    expect(errs(V(p, { ...g, horizons: [{ ...g.horizons[0], horizon_hours: 12 }] }))).toMatch(/only 24/);
  });
  it('no figures in sentences: invented, rounded and unrelated numbers are all rejected; model and timeframe names are fine', () => {
    const g = good(p), rat = (rationale) => V(p, { ...g, horizons: [{ ...g.horizons[0], rationale }] });
    for (const bad of ['Score is 29', 'BTC near 63,000', 'About 2.35 percent', 'Change of -0.44', 'Up 3%']) expect(errs(rat(bad))).toMatch(/numeric figure/);
    for (const ok of ['V2 sentiment is bearish', 'TimesFM 2.5 and Chronos-2 disagree', 'The 4h and 1d views differ', 'A 24h move is unlikely', 'EMA12 and EMA26 agree']) expect(rat(ok).ok).toBe(true);
    expect(errs(V(p, { ...g, limitations: ['RSI at 15'] }))).toMatch(/numeric figure/);
  });
  it('an alias inside a sentence is replaced by its canonical ref; an unknown one is rejected', () => {
    const g = good(p), r = V(p, { ...g, limitations: [`${A(p, 'tfm:162')} is the only forecast`] });
    expect(r.ok).toBe(true); expect(r.value.limitations[0]).toBe('tfm:162 is the only forecast');
    expect(errs(V(p, { ...g, limitations: ['R98 is odd'] }))).toMatch(/unknown alias in text/);
  });
  it('more_confidence is accepted only when the Worker\'s matching-condition sample is usable', () => {
    for (const sample of ['none', 'insufficient', 'limited']) {
      const q = mkPkg(); q.items.find((i) => i.provenance_class === 'glm_learning').content.sample = sample;
      expect(errs(V(q, good(q, { learning_effect: 'more_confidence' })))).toMatch(/more_confidence needs a usable sample/);
    }
    const u = mkPkg(); u.items.find((i) => i.provenance_class === 'glm_learning').content.sample = 'usable';
    expect(V(u, good(u, { learning_effect: 'more_confidence' })).value.learning_assessment).toMatchObject({ sample: 'usable', effect: 'more_confidence' });
    const none = mkPkg(); none.items = none.items.filter((i) => i.provenance_class !== 'glm_learning'); none.alias = buildAliasMap(none.items);
    expect(errs(V(none, good(none)))).toMatch(/no decision history/);
    expect(V(none, good(none, { learning_effect: 'unavailable' })).value.learning_assessment).toEqual({ ref: null, sample: 'none', effect: 'unavailable', note: '' });
  });
});

describe('Gemini / original comparison is written by the Worker (schema 6)', () => {
  const p = mkPkg();
  const gem = (answer) => V(p, answer).value.gemini_vs_original;
  it('a metadata-only original is always unverifiable and discounted; the model has no say', () => {
    const g = gem(good(p, { horizons: [{ horizon_hours: 24, direction: 'UP', strength: 'weak', supporting_refs: [A(p, 'tfm:162'), A(p, 'gem:foufi:vidA')], contradicting_refs: [], rationale: 'Forecast and one summary lean up' }] }));
    expect(g[0]).toEqual({ gemini_ref: 'gem:foufi:vidA', original_ref: 'src:youtube:vidA', relation: 'unverifiable', assessment: 'discounted', reason: 'the original holds metadata only and cannot verify the interpretation' });
  });
  it('the model may not write the block at all: the production schema-5 failures (13:00 and 14:00 UTC, 2026-11-27) are now a rejected key, and the same judgement without the block is valid', () => {
    const failed = good(p, { gemini_vs_original: [{ gemini_ref: A(p, 'gem:foufi:vidA'), original_ref: A(p, 'src:youtube:vidA'), relation: 'unsupported', assessment: 'discounted', reason: 'Score 4 is not backed by the original' }] });
    expect(errs(V(p, failed))).toMatch(/unknown key gemini_vs_original/);
    const fixed = { ...failed }; delete fixed.gemini_vs_original;
    expect(V(p, fixed).ok).toBe(true);
  });
  it('items the model cited come first (all of them), then the newest others up to three; each pair is listed once', () => {
    const cite = (...refs) => good(p, { horizons: [{ horizon_hours: 24, direction: 'UP', strength: 'weak', supporting_refs: [A(p, 'tfm:162'), ...refs.map((r) => A(p, r))], contradicting_refs: [], rationale: 'Forecast leads' }] });
    expect(gem(cite('gem:foufi:vidB')).map((x) => x.gemini_ref)).toEqual(['gem:foufi:vidB', 'gem:foufi:vidA']);
    const all = gem(good(p)).map((x) => x.gemini_ref);
    expect(new Set(all).size).toBe(all.length); expect(all.length).toBeLessThanOrEqual(3);
  });
  it('no original in the package: no_original; an original that could be checked is still not assessed by the model, so unverifiable', () => {
    const q = mkPkg(); q.items.find((i) => i.ref === 'gem:foufi:vidB').derived_from = [];
    expect(V(q, good(q)).value.gemini_vs_original.find((x) => x.gemini_ref === 'gem:foufi:vidB')).toMatchObject({ original_ref: null, relation: 'no_original', assessment: 'discounted' });
    expect(gem(good(p)).find((x) => x.gemini_ref === 'gem:foufi:vidB')).toMatchObject({ original_ref: 'src:youtube:vidB', relation: 'unverifiable', reason: 'not assessed against the original' });
  });
  it('an AI-derived item is never taken as the original', () => {
    const q = mkPkg(); q.items.find((i) => i.ref === 'gem:foufi:vidA').derived_from = ['gem:foufi:vidB'];
    expect(V(q, good(q)).value.gemini_vs_original.find((x) => x.gemini_ref === 'gem:foufi:vidA').original_ref).toBeNull();
  });
  it('the prompt no longer asks for the comparison and the schema has no gemini key', () => {
    expect(GLM_COMPACT_SYSTEM_PROMPT).not.toMatch(/gemini_vs_original/);
    expect(GLM_COMPACT_SYSTEM_PROMPT).toMatch(/do not output any comparison/);
  });
  it('a rejected sentence is stored as a short snippet so the offending figure is visible', () => {
    const r = V(p, good(p, { horizons: [{ horizon_hours: 24, direction: 'UP', strength: 'weak', supporting_refs: ['R01'], contradicting_refs: [], rationale: 'The score of 33 is low' }] }));
    expect(errs(r)).toMatch(/numeric figure in text "The score of 33 is low"/);
    expect(errs(V(p, good(p, { limitations: ['R98 ' + 'x'.repeat(200)] })))).toMatch(/unknown alias in text "R98 x{76}"/);   // bounded to 80 characters
  });
});

describe('technical and learning notes are written by the Worker (schema 7)', () => {
  const learnItem = (p) => p.items.find((i) => i.provenance_class === 'glm_learning');
  it('the production schema-6 failures (2026-11-27 17:00 to 23:00 UTC: counts and percentages in learning_note) are now a rejected key; the same judgement without the notes is valid', () => {
    const p = mkPkg();
    for (const note of ['2/2 decisions incorrect in similar conditions', '2 resolved decisions, 0 correct, sample insufficient', 'Track record shows 0% correct on similar conditions.']) {
      expect(errs(V(p, { ...good(p), learning_note: note }))).toMatch(/unknown key learning_note/);
    }
    expect(V(p, good(p)).ok).toBe(true);
  });
  it('the learning note comes from the learning item: matching-condition counts, then the overall counts, then none', () => {
    const p = mkPkg(), li = learnItem(p);
    li.content = { sample: 'insufficient', same_trend_and_volatility: { n: 2, correct: 0, incorrect: 2, sample: 'insufficient' }, overall: { n: 2, resolved: 2, correct: 0 } };
    expect(V(p, good(p)).value.learning_assessment.note).toBe('2 resolved decisions in similar conditions, 0 correct; sample insufficient');
    li.content = { sample: 'limited', same_trend_and_volatility: { n: 0, correct: 0, sample: 'none' }, overall: { n: 7, resolved: 7, correct: 3 } };
    expect(V(p, good(p)).value.learning_assessment.note).toBe('7 resolved decisions overall, 3 correct, none in the same conditions; sample limited');
    li.content = { sample: 'none' };
    expect(V(p, good(p)).value.learning_assessment.note).toBe('no resolved decisions yet; sample none');
  });
  it('the technical note is built from the snapshot labels; no technical item gives an empty note', () => {
    const p = mkPkg(), prim = p.items.find((i) => i.provenance_class === 'technical_indicators');
    prim.content = { trend: { direction: 'neutral' }, momentum: { state: 'positive_weakening' }, volatility: { regime: 'low' }, agreement: { state: 'conflicting' } };
    expect(V(p, good(p)).value.technical_assessment.note).toBe('trend neutral; momentum positive weakening; volatility low; indicators conflicting');
    const q = mkPkg(); q.items = q.items.filter((i) => i.provenance_class !== 'technical_indicators'); q.alias = buildAliasMap(q.items);
    expect(V(q, good(q, { technical_relation: 'unavailable' })).value.technical_assessment.note).toBe('');
  });
  it('limitations: the prompt asks for at most 3, the validator still allows 4 and rejects 5 (nothing loosened, nothing trimmed)', () => {
    const p = mkPkg();
    expect(GLM_COMPACT_SYSTEM_PROMPT).toMatch(/at most 3, only what matters/);
    expect(GLM_COMPACT.promptLimitations).toBe(3); expect(GLM_COMPACT.maxLimitations).toBe(4);
    expect(V(p, good(p, { limitations: ['a', 'b', 'c', 'd'] })).ok).toBe(true);
    expect(errs(V(p, good(p, { limitations: ['a', 'b', 'c', 'd', 'e'] })))).toMatch(/more than 4/);
  });
  it('the prompt no longer asks for either note and tells the model the Worker writes them', () => {
    expect(GLM_COMPACT_SYSTEM_PROMPT).not.toMatch(/technical_note|learning_note/);
    expect(GLM_COMPACT_SYSTEM_PROMPT).toMatch(/The Worker writes the technical note/);
    expect(GLM_COMPACT_SYSTEM_PROMPT).toMatch(/The Worker writes the learning note/);
  });
});

describe('classification of invalid answers', () => {
  it('groups validation errors by cause', () => {
    const c = (...e) => classifyInvalid(e);
    expect(c('output_truncated_at_max_completion_tokens', 'malformed_json')).toBe('truncation');
    expect(c('malformed_json', 'raw_chars:5')).toBe('json_shape'); expect(c('markdown_fence')).toBe('json_shape');
    expect(c('$.horizons[0].supporting_refs: unknown alias "R99"')).toBe('alias_or_ref');
    expect(c('$.technical_assessment.refs: not a technical ref "tech"')).toBe('alias_or_ref');
    expect(c('ungrounded_numbers: 2.35')).toBe('numeric_grounding'); expect(c('$.limitations[0]: numeric figure in text')).toBe('numeric_grounding');
    expect(c('$.gemini_vs_original[0].relation: the original holds metadata only and cannot verify the interpretation')).toBe('provenance');
    expect(c('$.learning_assessment.sample: must equal the supplied sample label (none)')).toBe('logical_mismatch');
    expect(c('$: missing key uncertainty')).toBe('schema'); expect(c('$.status: invalid value "x"')).toBe('schema');
    expect(c()).toBe('unspecified'); expect(c('something else')).toBe('other');
    expect(classifyInvalid(['raw_head:{"a"', 'raw_tail:}'])).toBe('unspecified');
  });
});

// ---------- end to end on SQLite ----------
const SNAP_DDL = 'CREATE TABLE prediction_snapshots (coin TEXT NOT NULL, horizon_hours INTEGER NOT NULL, computed_ts INTEGER, prediction_ts INTEGER, body_json TEXT, PRIMARY KEY (coin, horizon_hours))';
let d1, nowTs;
const clock = () => nowTs;
const ledgerFetch = async () => ({ ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify(LEDGER) });
function mkFetch() {
  return vi.fn(async (url, init) => {
    if (String(url).includes('hyperliquid')) {
      const { req } = JSON.parse(init.body); const iv = req.interval === '1d' ? 24 * H : 4 * H; const n = 230;
      return { ok: true, status: 200, text: async () => JSON.stringify(walkRows(n, { t0: CUT - n * iv, iv, interval: req.interval, seed: req.interval === '1d' ? 11 : 5 })) };
    }
    return ledgerFetch();
  });
}
const deps = (extra = {}) => ({ reserveSql: W.SV2_AI_RESERVE_SQL, pricing: W.SV2_AI_PRICING, budget: 1000, ungroundedNumbers: W.sv2UngroundedNumbers, fetchImpl: mkFetch(), ...extra });
const BASE = { GLM_SIGNAL_ENABLED: '1', GLM_INFERENCE_ENABLED: '1', GLM_TICK_HOOK_ENABLED: '1', GLM_INFLUENCE_CAP: '0.03', GLM_RUN_HOURS_UTC: '', SV2_GLM_DAILY_NEURONS: '1000' };
const ON = { ...BASE, GLM_TECHNICAL_INPUT_ENABLED: '1', GLM_LEARNING_ENABLED: '1' };
const mkEnv = (vars, ai) => ({ DB: d1.binding, ...(ai ? { AI: ai } : {}), ...vars });
// The mock model reads the DATA it is given and answers with the aliases it sees.
function aliasAnswer(user, tweak = (a) => a) {
  const data = JSON.parse(user.slice(user.indexOf('{')));
  const of = (cls) => data.items.filter((i) => i.class === cls).map((i) => i.ref);
  const sup = [...of('forecast_timesfm'), ...of('forecast_chronos')].slice(0, 2);
  return tweak({ status: 'completed',
    horizons: [{ horizon_hours: 24, direction: 'DOWN', strength: 'moderate', supporting_refs: sup, contradicting_refs: [], rationale: 'Both forecasts point down' }],
    technical_relation: of('technical_indicators').length ? 'mixed' : 'unavailable',
    learning_effect: of('glm_learning').length ? 'more_caution' : 'unavailable',
    uncertainty: 'medium', limitations: ['Thin evidence'] });
}
const ai = (tweak, usage = { prompt_tokens: 6000, completion_tokens: 600 }, wrap = (s) => s) => ({ run: vi.fn(async (_m, o) => ({ response: wrap(JSON.stringify(aliasAnswer(o.messages[1].content, tweak))), usage })) });
const run = () => d1.db.prepare('SELECT * FROM glm_runs ORDER BY started_ts DESC LIMIT 1').get();
const runs = () => d1.db.prepare('SELECT * FROM glm_runs ORDER BY rowid').all();

beforeEach(() => {
  d1 = makeD1([...V1_DDL, ...V2_DDL, SNAP_DDL, mig('0031_glm_signal.sql'), mig('0033_glm_decision_outcomes.sql')]);
  seed(d1.db);
  d1.db.prepare('INSERT INTO prediction_snapshots VALUES (?,?,?,?,?)').run('BTC', 24, CUT - H, CUT - H, JSON.stringify({ status: 'ok', ts: CUT - H, p_up: 0.58, selection: { ok: true, chosen_variant: 'original' } }));
  nowTs = CUT + 30e3;
});

describe('runner: compact contract end to end', () => {
  it('a compact run stores canonical refs and the normalised output, the compact versions, and writes the same signal rows', async () => {
    const model = ai();
    const r = await glmDailySignalRun(mkEnv({ ...ON, GLM_CONTRACT: 'compact' }, model), deps({ now: clock }), { scheduledTs: nowTs, now: clock });
    expect(r.status).toBe('completed');
    const row = run(), out = JSON.parse(row.output_json), usage = JSON.parse(row.usage_json);
    expect([row.input_version, row.prompt_version, row.schema_version]).toEqual([GLM_COMPACT.input, GLM_COMPACT.prompt, GLM_COMPACT.schema]);
    expect(usage.contract).toBe('compact');
    const sent = JSON.parse(model.run.mock.calls[0][1].messages[1].content.slice(6));
    expect(sent.items[0].ref).toBe('R01');
    expect(model.run.mock.calls[0][1].messages[0].content).toBe(GLM_COMPACT_SYSTEM_PROMPT);
    const canon = new Set(JSON.parse(row.input_refs_json).map((x) => x.ref));
    expect(out.horizons[0].supporting_refs.every((x) => canon.has(x) && !/^R\d+$/.test(x))).toBe(true);
    expect(out.technical_assessment.trend).toMatch(/bullish|bearish|mixed|neutral/); expect(out.technical_assessment.evidence_relation).toBe('mixed');
    expect(out.learning_assessment.ref).toMatch(/^learn:BTC:24:/);
    expect(out.findings).toEqual([]);
    expect(d1.db.prepare('SELECT COUNT(*) n FROM glm_signals WHERE run_id = ?').get(row.run_id).n).toBe(2);
  });
  it('the legacy contract is untouched: default env and the ramp hours outside the list use glm-prompt-8 and the old hash inputs', async () => {
    const legacy = ai();
    await glmDailySignalRun(mkEnv({ ...ON }, ai()), deps({ now: clock }), { scheduledTs: nowTs, now: clock });
    expect(run().prompt_version).toBe(GLM_PROMPT_VERSION);
    expect(JSON.parse(run().usage_json).contract).toBe('legacy');
    d1.db.exec('DELETE FROM glm_runs; DELETE FROM glm_signals; DELETE FROM sv2_ai_neurons');
    await glmDailySignalRun(mkEnv({ ...ON, GLM_CONTRACT: 'ramp', GLM_COMPACT_HOURS_UTC: '5,10' }, legacy), deps({ now: clock }), { scheduledTs: nowTs, now: clock });
    expect(run().prompt_version).toBe(GLM_PROMPT_VERSION);          // cutoff hour 07 is not in the list
    expect(legacy.run.mock.calls[0][1].messages[0].content).not.toBe(GLM_COMPACT_SYSTEM_PROMPT);
    d1.db.exec('DELETE FROM glm_runs; DELETE FROM glm_signals; DELETE FROM sv2_ai_neurons');
    await glmDailySignalRun(mkEnv({ ...ON, GLM_CONTRACT: 'ramp', GLM_COMPACT_HOURS_UTC: '7' }, ai()), deps({ now: clock }), { scheduledTs: nowTs, now: clock });
    expect(run().prompt_version).toBe(GLM_COMPACT.prompt);
  });
  it('a legacy package hash is unchanged by the new code (no trigger ref, same versions)', async () => {
    await glmDailySignalRun(mkEnv({ ...ON }, ai()), deps({ now: clock }), { scheduledTs: nowTs, now: clock });
    const first = run().package_hash;
    d1.db.exec('DELETE FROM glm_runs; DELETE FROM glm_signals; DELETE FROM sv2_ai_neurons');
    await glmDailySignalRun(mkEnv({ ...ON, GLM_TRIGGER_MODE: 'per_forecast' }, ai()), deps({ now: clock }), { scheduledTs: nowTs, now: clock });
    expect(run().package_hash).toBe(first);                          // per_forecast changes the hash only for a trigger run
  });
  it('invalid compact answers are rejected, recorded with diagnostics, produce NO_SIGNAL and never an applied adjustment', async () => {
    const cases = [
      ['fenced', ai(undefined, undefined, (s) => '```json\n' + s + '\n```'), /markdown_fence/],
      ['truncated', ai(undefined, { prompt_tokens: 6000, completion_tokens: GLM_LIMITS.maxCompletionTokens }), /output_truncated_at_max_completion_tokens/],
      ['unknown alias', ai((a) => ({ ...a, horizons: [{ ...a.horizons[0], supporting_refs: ['R99'] }] })), /unknown alias/],
      ['learning echo', ai((a) => ({ ...a, learning_assessment: { ref: 'x', sample: 'insufficient' } })), /unknown key learning_assessment/],
    ];
    for (const [name, model, re] of cases) {
      d1.db.exec('DELETE FROM glm_runs; DELETE FROM glm_signals; DELETE FROM sv2_ai_neurons');
      const r = await glmDailySignalRun(mkEnv({ ...ON, GLM_CONTRACT: 'compact' }, model), deps({ now: clock }), { scheduledTs: nowTs, now: clock });
      expect(r.status, name).toBe('invalid_output');
      expect(run().validation_errors_json, name).toMatch(re);
      expect(run().validation_errors_json, name).toMatch(/raw_head:/);
      expect(r.signal.direction, name).toBe('NO_SIGNAL');
      expect(run().output_json, name).toBeNull();
      expect(d1.db.prepare("SELECT status FROM sv2_ai_neurons").get().status, name).toBe('invalid_output');   // a rejected call stays accounted
    }
  });
  it('a compact answer that passes validation but breaks nothing downstream: qualification and the bounded adjustment are the existing ones', async () => {
    await glmDailySignalRun(mkEnv({ ...ON, GLM_CONTRACT: 'compact' }, ai()), deps({ now: clock }), { scheduledTs: nowTs, now: clock });
    const s = d1.db.prepare("SELECT direction, eligibility, proposed_direction, reasons_json FROM glm_signals WHERE horizon_hours = 24").get();
    expect(['NO_SIGNAL', 'DOWN']).toContain(s.direction);
    expect(['NO_SIGNAL', 'CANDIDATE']).toContain(s.eligibility);          // the first day is never ELIGIBLE (persistence unchanged)
    expect(s.proposed_direction).toBe('DOWN');
  });
});

describe('per-forecast trigger accounting (GLM_TRIGGER_MODE = per_forecast)', () => {
  const PF = { ...BASE, GLM_CONTRACT: 'compact', GLM_TRIGGER_MODE: 'per_forecast' };
  const at = CUT + 2 * H;
  const trig = () => d1.db.prepare("SELECT status, reason FROM glm_runs WHERE reason LIKE 'trigger:%' ORDER BY rowid").all();
  it('each forecast gets its own analysis, one per invocation; the others wait unmarked; a repeat is idempotent', async () => {
    const model = ai();
    const env = mkEnv(PF, model), d = deps({ fetchImpl: ledgerFetch, now: clock });
    nowTs = at + 30e3;
    const seen = [];
    let r = await glmForecastTrigger(env, d, { now: at, fetchImpl: ledgerFetch });
    while (r.ran && seen.length < 8) {
      seen.push(r.trigger.ref);
      expect(r.covered).toEqual([]);                                 // never closed by another forecast's run
      expect(trig()).toHaveLength(seen.length);                      // only the run's own forecast is accounted so far
      r = await glmForecastTrigger(env, d, { now: at, fetchImpl: ledgerFetch });
    }
    expect(seen.length).toBeGreaterThanOrEqual(3);                   // fixture: two TimesFM rows and one Chronos forecast
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen.some((x) => x.startsWith('tfm:')) && seen.some((x) => x.startsWith('chr:'))).toBe(true);
    expect(model.run).toHaveBeenCalledTimes(seen.length);            // one inference per forecast
    expect(trig().map((x) => x.status)).not.toContain('duplicate_package');
    expect(r.status).toBe('nothing_due');                            // a repeat finds nothing due: idempotent
    expect(model.run).toHaveBeenCalledTimes(seen.length);
    expect(new Set(runs().map((x) => x.package_hash)).size).toBe(runs().length);   // distinct packages: the trigger is part of the hash
  });
  it('the covered mode is still available and unchanged (GLM_TRIGGER_MODE = covered)', async () => {
    const model = ai(), env = mkEnv({ ...PF, GLM_TRIGGER_MODE: 'covered' }, model);
    nowTs = at + 30e3;
    const r = await glmForecastTrigger(env, deps({ fetchImpl: ledgerFetch, now: clock }), { now: at, fetchImpl: ledgerFetch });
    expect(r.covered.length).toBeGreaterThanOrEqual(1);
    expect(model.run).toHaveBeenCalledTimes(1);
    expect(trig().map((x) => x.status)).toContain('duplicate_package');
  });
  it('the same package for two different forecast refs is not collapsed; the same forecast with the same package is', async () => {
    const model = ai(), env = mkEnv(PF, model), d = deps({ fetchImpl: ledgerFetch, now: clock });
    nowTs = at + 30e3;
    const a = await glmDailySignalRun(env, d, { now: clock, cutoffTs: at, trigger: { source: 'timesfm', ref: 'tfm:1', forecast_ts: CUT - 20 * H, counterpart: 'x' } });
    const b = await glmDailySignalRun(env, d, { now: clock, cutoffTs: at, trigger: { source: 'chronos', ref: 'chr:BTC_24h_live', forecast_ts: CUT - 14 * H, counterpart: 'x' } });
    const again = await glmDailySignalRun(env, d, { now: clock, cutoffTs: at, trigger: { source: 'timesfm', ref: 'tfm:1', forecast_ts: CUT - 20 * H, counterpart: 'x' } });
    expect([a.status, b.status]).not.toContain('duplicate_package');
    expect(a.run_id).not.toBe(b.run_id);
    expect(again.status).toBe('duplicate_package');
    expect(model.run).toHaveBeenCalledTimes(2);
  });
  it('a scheduled invocation runs the oldest pending forecast (not a plain analysis) and leaves the rest pending; with nothing pending it is the plain scheduled run', async () => {
    const model = ai(), env = mkEnv({ ...PF, GLM_RUN_HOURS_UTC: '9' }, model), d = deps({ fetchImpl: ledgerFetch, now: clock });
    const h9 = CUT + 2 * H; nowTs = h9 + 30e3;
    const go = () => glmScheduledRun(env, d, { cutoff: h9, hour: 9, now: h9, fetchImpl: ledgerFetch, queryBudget: 47 });
    const first = await go();
    expect(first).toMatchObject({ ran: true, covered: [] }); expect(first.trigger).toMatch(/^(tfm|chr):/);
    const n = first.pending.length + 1;
    expect(n).toBeGreaterThanOrEqual(3);
    const order = [first.trigger];
    for (let k = 1; k < n; k++) { const x = await go(); expect(x.pending).toHaveLength(n - 1 - k); order.push(x.trigger); }
    expect(new Set(order).size).toBe(n);
    const plain = await go();
    expect(plain.trigger).toBeUndefined(); expect(plain.origin).toBe('scheduled');
    expect(d1.db.prepare('SELECT reason FROM glm_runs ORDER BY rowid DESC LIMIT 1').get().reason).toMatch(/^scheduled:09/);
    expect(model.run).toHaveBeenCalledTimes(n + 1);
  });
  it('the 07:00 daily run never closes a pending forecast trigger', async () => {
    const env = mkEnv(PF, ai()), d = deps({ fetchImpl: ledgerFetch, now: clock });
    nowTs = at + 30e3;
    const daily = await glmDailySignalRun(env, d, { scheduledTs: CUT + 30e3, cutoffTs: at, now: clock });
    const cov = await glmRecordCoveredByDaily(env, d, { cutoff: at, runId: daily.run_id, now: at, fetchImpl: ledgerFetch });
    expect(cov).toMatchObject({ recorded: 0, skipped: 'per_forecast' });
    expect(trig()).toHaveLength(0);
    // the covered mode would have closed them
    const covEnv = mkEnv({ ...PF, GLM_TRIGGER_MODE: 'covered' }, ai());
    expect((await glmRecordCoveredByDaily(covEnv, d, { cutoff: at, runId: daily.run_id, now: at, fetchImpl: ledgerFetch })).recorded).toBeGreaterThan(0);
  });
  it('budget exhausted: every pending forecast is recorded skipped_budget individually, no model call, V2 untouched', async () => {
    const model = ai(), small = { ...PF, SV2_GLM_DAILY_NEURONS: '5' }, env = mkEnv(small, model);
    nowTs = at + 30e3;
    const d = deps({ fetchImpl: ledgerFetch, now: clock, budget: 5 });
    const r = await glmScheduledRun(env, d, { cutoff: at, hour: 9, now: at, fetchImpl: ledgerFetch, queryBudget: 47 });
    expect(r.status).toBe('skipped_budget'); expect(r.recorded.length).toBeGreaterThanOrEqual(3);
    expect(model.run).not.toHaveBeenCalled();
    expect(trig().map((x) => x.status)).toEqual(r.recorded.map(() => 'skipped_budget'));
    expect(d1.db.prepare('SELECT COUNT(*) n FROM glm_signals').get().n).toBe(0);
    const h = await glmForecastTrigger(env, d, { now: at, fetchImpl: ledgerFetch });
    expect(h.status).toBe('nothing_due');                            // accounted: not offered again the same day
  });
  it('an account allocation error (3036) stops every later GLM call that day', async () => {
    const model = { run: vi.fn(async () => { throw new Error('3036: you have used up your daily free allocation of 10,000 neurons'); }) };
    const env = mkEnv(PF, model), d = deps({ fetchImpl: ledgerFetch, now: clock });
    nowTs = at + 30e3;
    const a = await glmScheduledRun(env, d, { cutoff: at, hour: 9, now: at, fetchImpl: ledgerFetch, queryBudget: 47 });
    expect(a.status).toBe('quota_exhausted');
    const b = await glmScheduledRun(env, d, { cutoff: at, hour: 9, now: at, fetchImpl: ledgerFetch, queryBudget: 47 });
    expect(['skipped_budget', 'quota_exhausted']).toContain(b.status);
    expect(model.run).toHaveBeenCalledTimes(1);
  });
  it('a pure check of the due list: a forecast with any non-interrupted record is accounted for, an interrupted one is offered again', () => {
    const cands = [{ source: 'timesfm', ref: 'tfm:1', forecast_ts: 10 }];
    expect(glmDueForecasts(cands, [], 100, 100)).toHaveLength(1);
    expect(glmDueForecasts(cands, [{ ts: 50, reason: 'trigger:tfm:1; x', status: 'invalid_output' }], 100, 100)).toHaveLength(0);
    expect(glmDueForecasts(cands, [{ ts: 50, started_ts: 50, reason: 'trigger:tfm:1; x', status: 'started' }], 100, 100 + 2 * H)).toHaveLength(1);
  });
});

describe('GET /api/glm/quality', () => {
  const get = (q = '') => handleGlmRoutes(new Request('https://x.test/api/glm/quality' + q), mkEnv({ ...ON }), new URL('https://x.test/api/glm/quality' + q), {}).then((r) => r.json());
  it('groups runs by contract, answers by cause, and per-trigger states; read-only and bounded', async () => {
    const env = { ...ON, GLM_CONTRACT: 'compact' };
    await glmDailySignalRun(mkEnv(env, ai()), deps({ now: clock }), { scheduledTs: nowTs, now: clock });
    d1.db.exec('DELETE FROM sv2_ai_neurons');
    nowTs += 3 * H;
    await glmDailySignalRun(mkEnv(env, ai(undefined, undefined, (s) => '```' + s + '```')), deps({ now: clock }), { cutoffTs: CUT + 3 * H, now: clock, slot: 10 });
    const before = d1.log.length;
    const q = (await get()).quality;
    expect(d1.log.length - before).toBe(3);                          // three bounded reads: the run ledger, the signals, the adjustments
    for (const l of d1.log.slice(before)) expect(l.sql).toMatch(/^\s*SELECT/);
    expect(q.impact_funnel).toMatchObject({ signals: expect.any(Number), served_ticks: 0, applied_ticks: 0 });
    expect(q.impact_funnel.by_direction).toBeTypeOf('object');
    const g = q.by_contract.find((x) => x.prompt_version === GLM_COMPACT.prompt);
    expect(g).toMatchObject({ runs: 2, model_calls: 2, valid: 1, invalid: 1, invalid_by_cause: { json_shape: 1 }, first_attempt_validity: 0.5, distinct_invalid_patterns: 1 });
    expect(g.top_invalid_patterns).toEqual([{ pattern: 'markdown_fence', count: 1 }]);
    expect(g.output_tokens).toBe(1200);
    expect(q.note).toMatch(/no retry/);
  });
  it('adjacent runs that fail the same way count as one distinct pattern (numbers and quoted text are ignored)', async () => {
    const ins = (id, cut, errors) => d1.db.prepare(`INSERT INTO glm_runs (run_id, asset, decision_cutoff_ts, started_ts, finished_ts, package_hash, input_version, prompt_version, schema_version, status, reason,
      n_items, n_excluded, package_bytes, input_refs_json, missing_json, validation_errors_json, usage_json, rule_version) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id, 'BTC', cut, cut, cut + 1, 'h' + id, 'glm-input-6', 'glm-prompt-9', 'glm-signal-5', 'invalid_output', 'scheduled:13', 1, 0, 1, '[]', '[]', JSON.stringify(errors), JSON.stringify({ input_tokens: 7000, output_tokens: 500 }), 'glm-qual-0.5');
    ins('a1', 1000, ['$.gemini_vs_original[0].reason: numeric figure in text "score 4"', 'raw_head:{"a":1}']);
    ins('a2', 2000, ['$.gemini_vs_original[1].reason: numeric figure in text "about 20 percent"', 'raw_head:{"b":2}']);
    ins('a3', 3000, ['$.horizons[0].supporting_refs: unknown alias "R99"']);
    const q = await glmQuality(mkEnv({ ...ON }), 50);
    const g = q.by_contract.find((x) => x.prompt_version === 'glm-prompt-9');
    expect(g).toMatchObject({ invalid: 3, distinct_invalid_patterns: 2 });
    expect(g.top_invalid_patterns[0]).toEqual({ pattern: '$.gemini_vs_original[#].reason: numeric figure in text ""', count: 2 });
  });
  it('GET /api/glm/report (OD-28): per prompt version, valid / no-conclusion / directional rates, bounded SELECT reads only', async () => {
    const now = Date.now();
    const ins = (id, cut, pv, status, out) => d1.db.prepare(`INSERT INTO glm_runs (run_id, asset, decision_cutoff_ts, started_ts, finished_ts, package_hash, input_version, prompt_version, schema_version, status, reason,
      n_items, n_excluded, package_bytes, input_refs_json, missing_json, validation_errors_json, usage_json, rule_version) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id, 'BTC', cut, cut, cut + 1, 'h' + id, 'glm-input-7', pv, 'glm-signal-7', status, 'scheduled:13', 1, 0, 1, '[]', '[]', '[]', JSON.stringify({ input_tokens: 7000, output_tokens: out }), 'glm-qual-0.5');
    ins('r1', now - 2 * H, 'glm-prompt-12', 'completed', 120);
    ins('r2', now - 3 * H, 'glm-prompt-12', 'no_conclusion', 60);
    ins('r3', now - 30 * H, 'glm-prompt-11', 'invalid_output', 80);
    ins('old', now - 9 * 24 * H, 'glm-prompt-11', 'completed', 80);   // outside the 7-day window
    const before = d1.log.length;
    const r = await handleGlmRoutes(new Request('https://x.test/api/glm/report?days=7'), mkEnv({ ...ON }), new URL('https://x.test/api/glm/report?days=7'), {});
    const rep = (await r.json()).report;
    for (const l of d1.log.slice(before)) expect(l.sql).toMatch(/^\s*SELECT/);
    expect(rep.days).toBe(7);
    expect(rep.totals).toMatchObject({ runs: 3, model_calls: 3, completed: 1, no_conclusion: 1, invalid: 1, sample: 'none' });
    expect(rep.by_prompt_version.map((g) => g.prompt_version)).toEqual(['glm-prompt-12', 'glm-prompt-11']);
    expect(rep.by_prompt_version[0]).toMatchObject({ runs: 2, valid_rate: 1, no_conclusion_rate: 0.5, mean_output_tokens: 90 });
    expect(rep.reading).toMatch(/not yet meaningful/);
  });
  it('the status route reports the contract mode, hours, versions and trigger mode', async () => {
    const r = await handleGlmRoutes(new Request('https://x.test/api/glm/status'), mkEnv({ ...ON, GLM_CONTRACT: 'ramp', GLM_COMPACT_HOURS_UTC: '5,10', GLM_TRIGGER_MODE: 'per_forecast' }), new URL('https://x.test/api/glm/status'), {});
    const s = await r.json();
    expect(s.contract).toEqual({ mode: 'ramp', compact_hours_utc: [5, 10], compact_versions: { input: GLM_COMPACT.input, prompt: GLM_COMPACT.prompt, schema: GLM_COMPACT.schema }, trigger_mode: 'per_forecast' });
    expect(s.versions).toMatchObject({ input: GLM_INPUT_VERSION, prompt: GLM_PROMPT_VERSION, schema: GLM_SCHEMA_VERSION });
  });
});
