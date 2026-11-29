// Sentiment V3 (CMC-augmented) engine: pure functions, no I/O (docs/SENTIMENT_V3_CMC.md, owner decision OD-26, 2026-11-27).
//
// V3 is the Sentiment V2 model with CoinMarketCap market data as additional, point-in-time sources. It is computed AT EACH
// STORED V2 DECISION (same decision_ts, same asset), starting from that V2 result: V2's family scores, source states, event
// assessment, regime, analogue signal and forecast-family readings are taken exactly as V2 stored them, the CMC sources are
// added with V2's own rules (fresh / stale / missing, never imputed; every reading is its own independent group, like V2's
// independent evidence sources; equal family weights, H1), and the event adjustment, coverage, confidence, class and
// supporting / contradicting evidence are recomputed with V2's formulas. With no fresh CMC source the V3 score equals the V2
// score (CMC-only families stay empty), and the row says so.
//
// CMC readings are PROPOSED, UNVALIDATED mappings to V2's 0-100 scale (SV3_SOURCES[k].mapping). They are research inputs of a
// pre-registered prospective comparison (docs/SENTIMENT_V3_CMC.md), not validated signals. V1, V2, predictions, selection,
// calibration and the V2 GLM never read anything produced here.

import { marketBreadth, globalPulse, dominanceMonitor, largeVsBroad, concentration, coMovement, volatilityTrend, marketRegime, change7d } from '../cmc/intelligence.js';
import { sv2ForecastResearch, SV2F_GLM_MAX_POINTS, SV2F_STRENGTH_K } from '../sentiment-v2/forecast-family.js';

export const SV3_VERSION = 'sv3-cmc-0.1';
export const SV3_BASE_V2_VERSION = 'sv2-1.1.0';
export const SV3_GLM_VERSION = 'sv3-glm-0.2'; // 0.2: optional plain-language rationale (<= SV3_GLM_MAX_RATIONALE chars), display only; 0.1: direction, strength, cited ids, contradictions
export const SV3_ASSET = 'BTC';

const H = 3600e3;
// Snapshot age limits at decision time. The latest datasets are fetched by the V3 cron run every non-tick hour, so a gap of
// up to 2 h (a tick hour in between) is normal; 3 h leaves one late run of margin. The daily history is refreshed every 12 h.
export const SV3_CMC_DATASETS = Object.freeze([
  Object.freeze({ dataset: 'global_latest', endpoint: 'global_latest', maxAgeMs: 3 * H }),
  Object.freeze({ dataset: 'listings_top100', endpoint: 'listings_top100', maxAgeMs: 3 * H }),
  Object.freeze({ dataset: 'fear_greed', endpoint: 'fear_greed', maxAgeMs: 3 * H }),
  Object.freeze({ dataset: 'altcoin_season', endpoint: 'altcoin_season', maxAgeMs: 3 * H }),
  Object.freeze({ dataset: 'cmc100', endpoint: 'cmc100', maxAgeMs: 3 * H }),
  Object.freeze({ dataset: 'global_history:1M', endpoint: 'global_history', maxAgeMs: 36 * H, range: '1M' }),
]);
const MAX_AGE = Object.fromEntries(SV3_CMC_DATASETS.map((d) => [d.dataset, d.maxAgeMs]));

const tanh50 = (x, scale) => 50 + 50 * Math.tanh(x / scale);
const r2 = (x) => Math.round(x * 100) / 100;
const r3 = (x) => Math.round(x * 1000) / 1000;
const fin = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : null);

// The CMC sources V3 adds. family: a V2 family or one of the two new V3 families. read(snapshot values) -> 0-100 or null.
// Directions are hypotheses (H-V3-2): broad advances, greed, alt season, falling BTC dominance and a rising total market cap
// read as risk appetite (> 50). Scales (0.5 pp, 5 %, 10 %) are presentation-level choices, fixed before the first result.
export const SV3_SOURCES = Object.freeze({
  cmc_breadth_24h: Object.freeze({ family: 'market_structure_breadth', dataset: 'listings_top100', mapping: '100 x share of CMC top-100 non-stablecoins up over 24 h',
    read: (v) => { const b = v.listings_top100 ? marketBreadth(v.listings_top100) : null; return b && fin(b.value) !== null ? 100 * b.value : null; } }),
  cmc_breadth_7d: Object.freeze({ family: 'market_structure_breadth', dataset: 'listings_top100', mapping: '100 x share of CMC top-100 non-stablecoins up over 7 d',
    read: (v) => { const b = v.listings_top100 ? marketBreadth(v.listings_top100) : null; return b && fin(b.advancers_7d_share) !== null ? 100 * b.advancers_7d_share : null; } }),
  cmc_fear_greed: Object.freeze({ family: 'market_sentiment_news', dataset: 'fear_greed', mapping: 'CMC Fear & Greed index (native 0-100)',
    read: (v) => fin(v.fear_greed && v.fear_greed.value) }),
  cmc_altcoin_season: Object.freeze({ family: 'market_rotation', dataset: 'altcoin_season', mapping: 'CMC Altcoin Season index (native 0-100)',
    read: (v) => { const x = fin(v.altcoin_season && v.altcoin_season.index); return x !== null && x >= 0 && x <= 100 ? x : null; } }),
  cmc_dominance_shift: Object.freeze({ family: 'market_rotation', dataset: 'global_latest', mapping: '50 - 50 x tanh(BTC dominance change in pp / 0.5)',
    read: (v) => { const d = fin(v.global_latest && v.global_latest.btc_dominance_change_pp); return d === null ? null : 100 - tanh50(d, 0.5); } }),
  cmc_mcap_24h: Object.freeze({ family: 'global_market', dataset: 'global_latest', mapping: '50 + 50 x tanh(total market cap 24 h change % / 5)',
    read: (v) => { const p = fin(v.global_latest && v.global_latest.total_market_cap_change_24h_pct); return p === null ? null : tanh50(p, 5); } }),
  cmc_mcap_7d: Object.freeze({ family: 'global_market', dataset: 'global_history:1M', mapping: '50 + 50 x tanh(total market cap 7 d change % / 10), daily history',
    read: (v) => { const c = v['global_history:1M'] ? change7d(v['global_history:1M']) : null; return fin(c) === null ? null : tanh50(c, 10); } }),
});

// V2's nine families plus the two V3 families (H-V3-1: the new families join the equal-weight average).
export const SV3_NEW_FAMILIES = Object.freeze(['market_rotation', 'global_market']);

export function sv3HashShort(h) { return h ? String(h).slice(0, 12) : 'nohash'; }
export function sv3CmcId(key, snap) { return `cmc:${key}@${sv3HashShort(snap && snap.payload_hash)}`; }

// snapshots: { dataset: snapshot (fetched_ts <= t) | null }. Returns per-source readings and per-dataset provenance.
export function sv3CmcReadings(snapshots, t) {
  const snaps = snapshots || {};
  const values = {}, provenance = [];
  for (const d of SV3_CMC_DATASETS) {
    const s = snaps[d.dataset] || null;
    if (s && Number(s.fetched_ts) > t) throw new Error(`look-ahead: ${d.dataset} snapshot fetched after the decision`);
    const age = s ? t - Number(s.fetched_ts) : null;
    const state = !s ? 'missing' : age > d.maxAgeMs ? 'stale' : 'fresh';
    provenance.push({ dataset: d.dataset, state, fetched_ts: s ? Number(s.fetched_ts) : null, observed_ts: s && s.observed_ts != null ? Number(s.observed_ts) : null,
      age_ms: age, max_age_ms: d.maxAgeMs, payload_hash: s ? s.payload_hash || null : null });
    if (s && state === 'fresh') values[d.dataset] = s.value;
  }
  const byDataset = Object.fromEntries(provenance.map((p) => [p.dataset, p]));
  const readings = {};
  for (const [key, src] of Object.entries(SV3_SOURCES)) {
    const p = byDataset[src.dataset];
    const snap = snaps[src.dataset] || null;
    const base = { family: src.family, dataset: src.dataset, mapping: src.mapping, fetched_ts: p.fetched_ts, age_ms: p.age_ms, payload_hash: p.payload_hash };
    if (p.state === 'missing') { readings[key] = { ...base, state: 'missing', reason: 'no_snapshot_at_or_before_decision' }; continue; }
    if (p.state === 'stale') { readings[key] = { ...base, state: 'stale', reason: `snapshot_older_than_${Math.round(MAX_AGE[src.dataset] / H)}h` }; continue; }
    let x = null;
    try { x = src.read(values); } catch { x = null; }
    if (x === null || !Number.isFinite(x)) { readings[key] = { ...base, state: 'insufficient', reason: 'field_missing_in_snapshot' }; continue; }
    readings[key] = { ...base, state: 'fresh', value: r2(Math.max(0, Math.min(100, x))), id: sv3CmcId(key, snap) };
  }
  return { readings, provenance };
}

// Descriptive CMC context at decision time (the Market Intelligence indicators, reported, never scored).
export function sv3CmcContext(snapshots, t) {
  const v = {};
  for (const d of SV3_CMC_DATASETS) { const s = snapshots && snapshots[d.dataset]; if (s && t - Number(s.fetched_ts) <= d.maxAgeMs) v[d.dataset] = s.value; }
  const g = v.global_latest || null, l = v.listings_top100 || null, hist = v['global_history:1M'] || null;
  const pulse = g ? globalPulse(g) : null, breadth = l ? marketBreadth(l) : null, vol = hist ? volatilityTrend(hist) : null;
  const pick = (x) => (x ? { value: x.value ?? null, state: x.state ?? null } : null);
  const reg = (g || l || hist) ? marketRegime({ pulse, breadth, volatility: vol, fearGreed: v.fear_greed || null, history: hist }) : null;
  return {
    global_pulse: pick(pulse), btc_dominance: g && l ? { ...pick(dominanceMonitor(g, l)), leadership: dominanceMonitor(g, l).leadership } : null,
    market_breadth: pick(breadth), large_vs_broad: l ? pick(largeVsBroad(l)) : null, concentration: g && l ? pick(concentration(g, l)) : null,
    co_movement: l ? pick(coMovement(l)) : null, volatility_trend: pick(vol),
    market_regime: reg ? { state: reg.value, votes: reg.votes } : null,
    fear_greed: v.fear_greed ? { value: v.fear_greed.value ?? null, classification: v.fear_greed.classification ?? null } : null,
    altcoin_season: v.altcoin_season ? { index: v.altcoin_season.index ?? null } : null,
    cmc100: v.cmc100 ? { value: v.cmc100.value ?? null, change_24h_pct: v.cmc100.change_24h_pct ?? null } : null,
  };
}

function classify(score) {
  if (score === null || score === undefined) return null;
  if (score < 25) return 'strongly_bearish';
  if (score < 45) return 'bearish';
  if (score <= 55) return 'neutral';
  if (score <= 75) return 'bullish';
  return 'strongly_bullish';
}

const arr = (x) => (Array.isArray(x) ? x : []);
function emptyFamily() {
  return { score: null, sources_fresh: [], sources_stale: [], sources_missing: [], sources_insufficient: [], sources_never_observed: [], independent_groups: 0 };
}

// v2: a parsed sentiment_v2_results row (sv3ParseV2Row). cmc: { snapshots }. Returns the V3 result (same shape as sv2Compute's).
export function sv3Compute(v2, cmc) {
  const t = Number(v2.decision_ts);
  const { readings, provenance } = sv3CmcReadings(cmc && cmc.snapshots, t);
  const context = sv3CmcContext(cmc && cmc.snapshots, t);
  const fam2 = (v2.family && v2.family.families) || {};
  const families = {};
  for (const [k, f] of Object.entries(fam2)) families[k] = { ...emptyFamily(), ...f, sources_fresh: arr(f.sources_fresh).slice(), sources_stale: arr(f.sources_stale).slice(),
    sources_missing: arr(f.sources_missing).slice(), sources_insufficient: arr(f.sources_insufficient).slice() };
  for (const k of SV3_NEW_FAMILIES) if (!families[k]) families[k] = emptyFamily();
  // --- CMC sources join their family (each reading is one independent group) ---
  const added = {};
  for (const [key, r] of Object.entries(readings)) {
    const f = families[r.family] || (families[r.family] = emptyFamily());
    if (r.state === 'fresh') { f.sources_fresh.push(key); (added[r.family] = added[r.family] || []).push(r.value); }
    else if (r.state === 'stale') f.sources_stale.push(key);
    else if (r.state === 'insufficient') f.sources_insufficient.push(key);
    else f.sources_never_observed.push(key);
  }
  // --- composite: V2's exact composite (before events) with the changed families replaced (H1 equal family weights) ---
  const v2Scored = Object.entries(fam2).filter(([, f]) => f && f.score !== null && f.score !== undefined);
  const nV2 = v2Scored.length;
  const v2Comp = Number.isFinite(Number(v2.family && v2.family.composite_before_events)) ? Number(v2.family.composite_before_events)
    : nV2 ? v2Scored.reduce((s, [, f]) => s + Number(f.score), 0) / nV2 : 0;
  let sum = v2Comp * nV2;
  for (const [fam, xs] of Object.entries(added)) {
    const f = families[fam];
    const old = f.score === null || f.score === undefined ? null : Number(f.score);
    const g = old === null ? 0 : Math.max(1, Number(f.independent_groups) || 1);
    const next = old === null ? xs.reduce((s, x) => s + x, 0) / xs.length : (old * g + xs.reduce((s, x) => s + x, 0)) / (g + xs.length);
    if (old !== null) sum -= old;
    sum += next;
    f.score = next;
    f.independent_groups = g + xs.length;
    f.cmc_sources = xs.length;
  }
  const scored = Object.entries(families).filter(([, f]) => f.score !== null && f.score !== undefined);
  const nV3 = scored.length;
  const cmcFresh = Object.values(readings).filter((r) => r.state === 'fresh').length;
  const freshFamilies = new Set(scored.map(([k]) => k));
  // --- events: V2's assessment, overlap re-evaluated against V3's fresh families (H6), V2's formula ---
  const ev2 = v2.events || {};
  const events = arr(ev2.events);
  const intensity = Number.isFinite(Number(v2.event_intensity)) ? Number(v2.event_intensity) : 0;
  let adjustment = Number(ev2.adjustment) || 0, balance = Number(ev2.direction_balance) || 0, overlapChanged = [];
  for (const e of events) if (!!e.overlaps_fresh_family !== freshFamilies.has(e.family)) overlapChanged.push(e.id);
  if (overlapChanged.length) {
    let wsum = 0, dsum = 0;
    for (const e of events) {
      const w = Number(e.weight) || 0, dir = e.direction === 'UP' ? 1 : e.direction === 'DOWN' ? -1 : 0;
      wsum += w; dsum += dir * w * (freshFamilies.has(e.family) ? 0.5 : 1);
    }
    balance = wsum > 0 ? dsum / wsum : 0;
    adjustment = r2(10 * intensity * balance);
  }
  const eventsOut = { ...ev2, adjustment, direction_balance: r3(balance), overlap_reevaluated: overlapChanged,
    events: events.map((e) => ({ ...e, overlaps_fresh_family: freshFamilies.has(e.family) })) };
  // --- coverage and confidence (V2 formulas) ---
  const miss = v2.missing || {};
  const freshV2 = Object.values(fam2).reduce((s, f) => s + arr(f && f.sources_fresh).length, 0);
  const notFresh = new Set([...arr(miss.missing), ...arr(miss.stale), ...arr(miss.insufficient)]);
  const unmappedFresh = arr(miss.unmapped).filter((k) => !notFresh.has(k)).length;
  const knownV2 = freshV2 + unmappedFresh + notFresh.size;
  const cmcKnown = Object.values(readings).filter((r) => r.state !== 'missing').length;
  const known = knownV2 + cmcKnown;
  const coverage = known ? (freshV2 + unmappedFresh + cmcFresh) / known : 0;
  const cmcMissing = { missing: Object.entries(readings).filter(([, r]) => r.state === 'missing').map(([k]) => k),
    stale: Object.entries(readings).filter(([, r]) => r.state === 'stale').map(([k]) => k),
    insufficient: Object.entries(readings).filter(([, r]) => r.state === 'insufficient').map(([k]) => k) };
  const missing = { ...miss, cmc: cmcMissing,
    families_without_fresh_sources: Object.entries(families).filter(([, f]) => f.score === null || f.score === undefined).map(([k]) => k) };
  const base = { asset: SV3_ASSET, decision_ts: t, calc_version: SV3_VERSION, base_calc_version: v2.calc_version || SV3_BASE_V2_VERSION,
    v2_sentiment_score: v2.sentiment_score ?? null, v2_status: v2.status, evidence_coverage: r3(coverage),
    market_regime: v2.market_regime ?? null, event_intensity: Number.isFinite(Number(v2.event_intensity)) ? Number(v2.event_intensity) : null,
    events: eventsOut, missing, cmc: { readings, provenance, context, fresh_sources: cmcFresh },
    regime: { ...(v2.regime || {}), cmc: context.market_regime },
    predictive: { ...(v2.predictive || {}), source: 'V2 analogue signal at the same decision (V1 family profile); CMC sources are not part of the analogue profile in ' + SV3_VERSION } };
  if (!nV3) {
    return { ...base, status: 'FAILED', degraded_reason: 'no_fresh_sources', sentiment_score: null, sentiment_class: null, confidence: 0,
      composite_before_events: null, families: {}, supporting_ids: [], contradicting_ids: [] };
  }
  const composite = sum / nV3;
  const score = Math.max(0, Math.min(100, composite + adjustment));
  const famScores = scored.map(([, f]) => Number(f.score));
  const mean = famScores.reduce((s, x) => s + x, 0) / nV3;
  const sd = nV3 > 1 ? Math.sqrt(famScores.reduce((s, x) => s + (x - mean) ** 2, 0) / (nV3 - 1)) : 0;
  const agreement = Math.max(0, 1 - sd / 25);
  const confidence = r3(Math.min(1, 0.6 * coverage + 0.4 * agreement));
  const famOut = {};
  for (const [k, f] of Object.entries(families)) {
    famOut[k] = { ...f, score: f.score === null || f.score === undefined ? null : r2(Number(f.score)),
      contribution: f.score === null || f.score === undefined ? 0 : r2((Number(f.score) - 50) / nV3), origin: !f.cmc_sources ? 'v2' : fam2[k] && fam2[k].score !== null && fam2[k].score !== undefined ? 'v2+cmc' : 'cmc' };
  }
  // supporting / contradicting: V2's lists re-signed against the V3 score, plus the CMC readings.
  const s3 = Math.sign(score - 50), s2 = Math.sign(Number(v2.sentiment_score) - 50);
  let supporting = [], contradicting = [];
  if (s3 !== 0 && s2 !== 0 && Number.isFinite(s2)) {
    if (s3 === s2) { supporting = arr(v2.supporting_ids).slice(); contradicting = arr(v2.contradicting_ids).slice(); }
    else { supporting = arr(v2.contradicting_ids).slice(); contradicting = arr(v2.supporting_ids).slice(); }
  }
  for (const r of Object.values(readings)) {
    if (r.state !== 'fresh' || s3 === 0) continue;
    const s = Math.sign(r.value - 50);
    if (s === 0) continue;
    (s === s3 ? supporting : contradicting).unshift(r.id);
  }
  let status = 'OK', reason = null;
  if (coverage < 0.5) { status = 'DEGRADED'; reason = 'low_evidence_coverage'; }
  else if (!cmcFresh) { status = 'DEGRADED'; reason = 'cmc_unavailable'; }
  else if (v2.status === 'DEGRADED') { status = 'DEGRADED'; reason = `v2_${v2.degraded_reason || 'degraded'}`; }
  return { ...base, status, degraded_reason: reason, sentiment_score: r2(score), sentiment_class: classify(score), confidence,
    composite_before_events: r2(composite), families: famOut, agreement: r3(agreement),
    supporting_ids: supporting.slice(0, 24), contradicting_ids: contradicting.slice(0, 24) };
}

// ---- V3 GLM judgement (sv3-glm-0.2): bounded, research-stage adjustment of the V3 enhanced score only ----
// The model returns a direction and a strength for BTC over 24 h, citing package ids; it never returns a number. Applied
// (+/- SV2F_GLM_MAX_POINTS x 1/3, 2/3, 1) only when CORROBORATED (cites >= 1 CMC reading and >= 1 non-CMC item), only to the
// research-stage enhanced score, never across 50 (no-flip, as the V2 GLM), and for at most SV3_GLM_VALID_MS after its decision.
export const SV3_GLM_VALID_MS = 6 * H;
export const SV3_GLM_OUTPUT_KEYS = Object.freeze(['direction', 'strength', 'cited_ids', 'contradictions', 'rationale']);
export const SV3_GLM_MAX_RATIONALE = 300;
// The rationale is shown to the reader as the model's own words; it never changes the direction, the strength, the
// corroboration rule or the adjustment. It is optional so a model that omits it still yields a valid judgement.
export const SV3_GLM_SYSTEM = 'You assess a compact, timestamped crypto evidence package for BTC over the next 24 hours. Return ONLY a JSON ' +
  'object with exactly the keys direction (UP, DOWN or NONE), strength (weak, moderate or strong; null when direction is NONE), ' +
  'cited_ids (one or more identifiers copied exactly from citable_ids: the items your judgement rests on), contradictions ' +
  '(array of {ids}: two or more citable ids that point in opposite directions) and rationale (one or two plain sentences, at most ' +
  SV3_GLM_MAX_RATIONALE + ' characters: why the cited items lead to this direction and what argues against it; when NONE, why the ' +
  'evidence is mixed or thin). Answer NONE when the evidence is mixed or thin. Write no score, probability, price or any other key. ' +
  'Use only the package; add no outside facts.';

export function sv3GlmPackage(result, forecast) {
  const ids = [];
  const fams = {};
  for (const [k, f] of Object.entries(result.families || {})) {
    if (f.score === null || f.score === undefined) continue;
    const id = `family:${k}`; ids.push(id);
    fams[k] = { id, score: f.score, origin: f.origin, fresh_sources: (f.sources_fresh || []).length };
  }
  const cmc = Object.entries((result.cmc && result.cmc.readings) || {}).filter(([, r]) => r.state === 'fresh')
    .map(([k, r]) => { ids.push(r.id); return { id: r.id, source: k, family: r.family, reading_0_100: r.value, mapping: r.mapping }; });
  const fc = Object.entries((forecast && forecast.sources) || {}).filter(([, s]) => s && s.state === 'fresh')
    .map(([k, s]) => { const id = `forecast:${k}`; ids.push(id); return { id, direction: s.direction, adjusted_hit_rate: s.adjusted_hit_rate ?? null, resolved_n: s.resolved_n ?? null }; });
  const events = arr(result.events && result.events.events).slice(0, 8).map((e) => { const id = `event:${e.id}`; ids.push(id); return { id, type: e.type, severity: e.severity, direction: e.direction, family: e.family }; });
  const citable = [...new Set(ids)];
  return { pkg: { decision_ts: result.decision_ts, asset: SV3_ASSET, horizon_h: 24, citable_ids: citable,
    sentiment: { v3_score: result.sentiment_score, v3_class: result.sentiment_class }, regime_btc: result.market_regime,
    regime_market: result.regime && result.regime.cmc ? result.regime.cmc.state : null, families: fams, cmc, forecasts: fc, events,
    market_context: result.cmc ? result.cmc.context : null }, allowedIds: citable };
}

export function sv3ValidateGlm(obj, allowedIds) {
  const allowed = new Set(allowedIds || []);
  const errors = [];
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { ok: false, errors: ['not an object'] };
  const extra = Object.keys(obj).filter((k) => !SV3_GLM_OUTPUT_KEYS.includes(k));
  if (extra.length) errors.push(`unexpected fields: ${extra.join(',')}`);
  if (!['UP', 'DOWN', 'NONE'].includes(obj.direction)) errors.push('direction must be UP, DOWN or NONE');
  if (obj.direction === 'NONE') { if (obj.strength !== null && obj.strength !== undefined) errors.push('strength must be null when direction is NONE'); }
  else if (!['weak', 'moderate', 'strong'].includes(obj.strength)) errors.push('strength must be weak, moderate or strong');
  if (!Array.isArray(obj.cited_ids) || !obj.cited_ids.length) errors.push('cited_ids must be a non-empty array');
  else {
    if (new Set(obj.cited_ids).size !== obj.cited_ids.length) errors.push('cited_ids must be unique');
    for (const id of obj.cited_ids) if (!allowed.has(id)) { errors.push(`cited id not in the package: ${String(id).slice(0, 60)}`); break; }
  }
  if (!Array.isArray(obj.contradictions)) errors.push('contradictions must be an array');
  else for (const c of obj.contradictions) {
    if (!c || typeof c !== 'object' || Object.keys(c).some((k) => k !== 'ids') || !Array.isArray(c.ids) || c.ids.length < 2
      || new Set(c.ids).size !== c.ids.length || !c.ids.every((id) => allowed.has(id))) { errors.push('invalid contradiction entry'); break; }
  }
  if (obj.rationale !== undefined && obj.rationale !== null && typeof obj.rationale !== 'string') errors.push('rationale must be a string');
  if (errors.length) return { ok: false, errors };
  const cited = [...obj.cited_ids];
  // Plain text only: control characters and markup brackets removed, whitespace collapsed, trimmed to the maximum.
  const rationale = typeof obj.rationale === 'string'
    ? obj.rationale.replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, SV3_GLM_MAX_RATIONALE) || null : null;
  const corroborated = obj.direction !== 'NONE' && cited.some((id) => id.startsWith('cmc:')) && cited.some((id) => !id.startsWith('cmc:'));
  return { ok: true, value: { direction: obj.direction, strength: obj.direction === 'NONE' ? null : obj.strength, cited_ids: cited,
    contradictions: obj.contradictions.map((c) => ({ ids: [...c.ids] })), corroborated, rationale } };
}

// signal: { decision_ts, valid_until_ts, direction, strength, corroborated, ... } from a V3 GLM call (this or an earlier decision).
export function sv3GlmFor(signal, t) {
  if (!signal) return { state: 'missing', reason: 'no_v3_glm_signal', adjustment: 0 };
  const base = { version: SV3_GLM_VERSION, signal_decision_ts: Number(signal.decision_ts), direction: signal.direction, strength: signal.strength ?? null };
  if (t < Number(signal.decision_ts)) return { state: 'not_yet_valid', ...base, adjustment: 0 };
  if (t >= Number(signal.valid_until_ts)) return { state: 'expired', ...base, adjustment: 0 };
  if (signal.direction !== 'UP' && signal.direction !== 'DOWN') return { state: 'no_signal', ...base, adjustment: 0 };
  if (!signal.corroborated) return { state: 'not_eligible', ...base, reason: 'not corroborated by a CMC and a non-CMC item', adjustment: 0 };
  const k = SV2F_STRENGTH_K[signal.strength] ?? 0;
  return { state: 'applied', ...base, adjustment: r2((signal.direction === 'UP' ? 1 : -1) * k * SV2F_GLM_MAX_POINTS) };
}

// Research-stage enhanced V3 score: V2's forecast-family method (k-NN, TimesFM 2.5, Chronos-2 readings stored by V2 at the same
// decision) on the V3 baseline, plus the V3 GLM adjustment, which can never move the score across 50.
export function sv3ForecastResearch(result, v2Forecast, glm) {
  const sources = (v2Forecast && v2Forecast.sources) || {};
  if (!v2Forecast || !v2Forecast.sources) {
    return { version: SV3_VERSION, status: 'unavailable', reason: v2Forecast ? (v2Forecast.error || v2Forecast.status || 'no sources') : 'no V2 forecast research',
      baseline_score: result.sentiment_score ?? null, enhanced_score: null, glm: glm || null };
  }
  const pre = sv2ForecastResearch(result, sources, null);
  const out = { ...pre, version: SV3_VERSION, forecast_family_version: pre.version, glm: glm || null };
  if (!glm || glm.state !== 'applied' || pre.enhanced_score === null) return out;
  const p = Number(pre.enhanced_score);
  let adj = glm.adjustment, clipped = false;
  if (p > 50 && p + adj < 50) { adj = 50 - p; clipped = true; }
  if (p < 50 && p + adj > 50) { adj = 50 - p; clipped = true; }
  if (p === 50) { adj = 0; clipped = glm.adjustment !== 0; }
  const enhanced = r2(Math.max(0, Math.min(100, p + adj)));
  return { ...out, status: 'ok', enhanced_score: enhanced, delta: r2(enhanced - Number(result.sentiment_score)),
    glm: { ...glm, applied_adjustment: r2(adj), clipped_no_flip: clipped }, contributions: { ...(pre.contributions || {}), glm: r2(adj) } };
}

// A stored sentiment_v2_results row -> the parsed object sv3Compute reads.
export function sv3ParseV2Row(row) {
  const j = (s, d) => { try { return s ? JSON.parse(s) : d; } catch { return d; } };
  return { decision_ts: Number(row.decision_ts), calc_version: row.calc_version, status: row.status, degraded_reason: row.degraded_reason ?? null,
    sentiment_score: row.sentiment_score === null || row.sentiment_score === undefined ? null : Number(row.sentiment_score),
    confidence: row.confidence, evidence_coverage: row.evidence_coverage, market_regime: row.market_regime ?? null, regime: j(row.regime_json, {}),
    event_intensity: row.event_intensity, events: j(row.event_json, {}), predictive: j(row.predictive_json, {}), family: j(row.family_json, {}),
    supporting_ids: j(row.supporting_ids_json, []), contradicting_ids: j(row.contradicting_ids_json, []), missing: j(row.missing_json, {}) };
}
