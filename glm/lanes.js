// QUI-16 direct lanes (glm-lanes-1). Design: Linear doc d8753b798dd7, Revision 3 (agreed by Claude and ChatGPT, comment
// 0575d1a6). Weights are OWNER-SELECTED (Olivier, 2026-12-03, comment c0e33e09), NOT evidence-derived or validated:
// RT-2/RT-3 did not show Foufi value beyond V2, RT-5 did not pass any V1 source. Prospective monitoring and stop rules
// apply (design R3.5).
//
// Pure functions only (no I/O). Each lane returns one audit record; a lane that is not valid contributes 0 (fail-closed).
//
// Composition (R3.1), once per BTC 24 h prediction tick:
//   raw   = g + f + m + p
//   total = clamp(raw, -totalCap, +totalCap)                      (hard clamp, never above GLM_ADJUST.hardMaxCap)
//   final = clamp(baseline + total, min(0.02, baseline), max(0.98, baseline))
//   no-flip against the unchanged baseline: if final is on the other side of 0.5, final = 0.5 (unless allowFlip)
import { GLM_ADJUST } from './contract.js';

export const GLM_LANES_VERSION = 'glm-lanes-1';
const H = 3600e3;

export const GLM_LANE_LIMITS = Object.freeze({
  foufiMaxAgeMs: 30 * H,            // digest published at most 30 h before the tick
  sourceMaxAgeMs: 2 * H,            // V1 server observation slot at most 2 h before the tick
  foufiHorizons: Object.freeze(['hours', 'days', 'unstated']),   // "stated horizon <= 1 week or none"
  bullishAt: 55, bearishAt: 45,     // V1 0-100 score thresholds (|score - 50| >= 5)
});

const r6 = (x) => Math.round(x * 1e6) / 1e6;
const num = (v) => (v === null || v === undefined || v === '' ? NaN : Number(v));

function record(lane, o) {
  return {
    lane, source_id: o.source_id ?? null, record_id: o.record_id ?? null, observed_ts: o.observed_ts ?? null,
    first_available_ts: o.first_available_ts ?? null, age_h: o.age_h ?? null, freshness_limit_h: o.freshness_limit_h ?? null,
    raw_score: o.raw_score ?? null, direction: o.direction || 'NONE', term: r6(o.term || 0),
    validity: o.validity || 'missing', abstain_reason: o.abstain_reason ?? null, ...(o.extra || {}),
  };
}

// Caps from env. Lanes are off unless their cap is > 0; the total cap never exceeds the code hard maximum.
export function glmLaneFlags(env) {
  const cap = (k) => { const n = num(env[k]); return Number.isFinite(n) && n > 0 ? Math.min(n, GLM_ADJUST.hardMaxCap) : 0; };
  const foufiCap = cap('GLM_FOUFI_LANE_CAP');
  const sourceCap = cap('GLM_SOURCE_LANE_CAP');
  const totalCap = cap('GLM_TOTAL_CAP');
  const regimeCap = cap('GLM_REGIME_LANE_CAP');   // QUI-16 regime lane (glm/regime.js), owner decision 2026-12-04
  // Manual per-direction switch for the regime lane: "up,down" (default), "up", "down" or "" (both off).
  const rd = env.GLM_REGIME_DIRECTIONS;
  const regimeDirections = rd === undefined || rd === null ? ['up', 'down'] : String(rd).split(',').map((x) => x.trim()).filter((x) => x === 'up' || x === 'down');
  return { foufiCap, sourceCap, regimeCap, regimeDirections, totalCap, enabled: totalCap > 0 && (foufiCap > 0 || sourceCap > 0 || regimeCap > 0) };
}

// Foufi lane: BTC score +-1 -> +-cap/2, +-2 -> +-cap. Needs WP1 evidence (at least one verbatim quote with timestamp).
export function foufiLane(row, tickTs, cap) {
  const L = GLM_LANE_LIMITS;
  const base = { source_id: 'foufi', freshness_limit_h: L.foufiMaxAgeMs / H };
  if (!(cap > 0)) return record('foufi', { ...base, validity: 'missing', abstain_reason: 'lane_off' });
  if (!row) return record('foufi', { ...base, validity: 'missing', abstain_reason: 'no_digest' });
  const pub = num(row.published_ts), fetched = num(row.fetched_ts);
  // First availability = when V1 stored the summary (fetched_ts), never earlier than the video. No fetched_ts -> no proof
  // the summary existed at the tick -> the lane abstains (strict point-in-time).
  const firstAvail = Number.isFinite(fetched) && Number.isFinite(pub) ? Math.max(pub, fetched) : NaN;
  const o = { ...base, record_id: row.video_id ?? null, observed_ts: Number.isFinite(pub) ? pub : null,
    first_available_ts: Number.isFinite(firstAvail) ? firstAvail : null,
    age_h: Number.isFinite(pub) ? r6((tickTs - pub) / H) : null };
  if (!Number.isFinite(pub)) return record('foufi', { ...o, validity: 'invalid', abstain_reason: 'no_published_ts' });
  if (!Number.isFinite(fetched)) return record('foufi', { ...o, validity: 'invalid', abstain_reason: 'no_first_available_ts' });
  if (firstAvail > tickTs) return record('foufi', { ...o, validity: 'invalid', abstain_reason: 'not_available_at_tick' });
  if (tickTs - pub > L.foufiMaxAgeMs) return record('foufi', { ...o, validity: 'stale', abstain_reason: 'older_than_30h' });
  if (row.transcript_status !== 'ok') return record('foufi', { ...o, validity: 'invalid', abstain_reason: 'status_' + String(row.transcript_status) });
  let s = null;
  try { s = JSON.parse(row.summary_json); } catch (_e) { s = null; }
  if (!s || typeof s !== 'object') return record('foufi', { ...o, validity: 'invalid', abstain_reason: 'summary_unparsable' });
  const score = s.coins && s.coins.BTC ? s.coins.BTC.score : undefined;
  if (score === null || score === undefined) return record('foufi', { ...o, validity: 'invalid', abstain_reason: 'btc_not_addressed' });
  if (!Number.isInteger(score) || score < -2 || score > 2) return record('foufi', { ...o, raw_score: score ?? null, validity: 'invalid', abstain_reason: 'btc_score_invalid' });
  const ev = s.evidence;
  const evidence = ev && typeof ev === 'object' ? { status: ev.status ?? null, version: ev.version ?? null, quotes: Array.isArray(ev.quotes) ? ev.quotes.length : 0, horizon: ev.horizon ?? null } : null;
  const withEv = { ...o, raw_score: score, extra: { evidence } };
  if (!evidence || evidence.status !== 'ok' || evidence.quotes < 1) return record('foufi', { ...withEv, validity: 'invalid', abstain_reason: 'no_verified_quote' });
  if (!L.foufiHorizons.includes(evidence.horizon)) return record('foufi', { ...withEv, validity: 'invalid', abstain_reason: 'horizon_' + String(evidence.horizon) });
  if (score === 0) return record('foufi', { ...withEv, validity: 'valid', direction: 'NONE', term: 0, abstain_reason: 'neutral' });
  const term = Math.sign(score) * (Math.abs(score) === 2 ? cap : cap / 2);
  return record('foufi', { ...withEv, validity: 'valid', direction: score > 0 ? 'UP' : 'DOWN', term });
}

// One V1 server observation -> lean (+1 / -1 / 0) with its own validity. invert = contrarian reading (funding).
export function sourceLean(obs, sourceId, tickTs, { invert = false } = {}) {
  const L = GLM_LANE_LIMITS;
  const base = { source_id: sourceId, freshness_limit_h: L.sourceMaxAgeMs / H, extra: { inverted: invert } };
  if (!obs) return { lean: 0, rec: record(sourceId, { ...base, validity: 'missing', abstain_reason: 'no_observation' }) };
  const slot = num(obs.slot_ts), fetched = num(obs.fetched_at), score = num(obs.score);
  const o = { ...base, record_id: `${obs.slot_ts}:${sourceId}`, observed_ts: Number.isFinite(slot) ? slot : null,
    first_available_ts: Number.isFinite(fetched) ? fetched : null,   // no slot-time fallback: availability must be recorded
    age_h: Number.isFinite(slot) ? r6((tickTs - slot) / H) : null, raw_score: Number.isFinite(score) ? score : null };
  if (obs.status !== 'ok') return { lean: 0, rec: record(sourceId, { ...o, validity: 'invalid', abstain_reason: 'status_' + String(obs.status) }) };
  if (!Number.isFinite(fetched)) return { lean: 0, rec: record(sourceId, { ...o, validity: 'invalid', abstain_reason: 'no_first_available_ts' }) };
  if (!Number.isFinite(slot) || slot > tickTs || fetched > tickTs) return { lean: 0, rec: record(sourceId, { ...o, validity: 'invalid', abstain_reason: 'not_available_at_tick' }) };
  if (tickTs - slot > L.sourceMaxAgeMs) return { lean: 0, rec: record(sourceId, { ...o, validity: 'stale', abstain_reason: 'older_than_2h' }) };
  if (!Number.isFinite(score) || score < 0 || score > 100) return { lean: 0, rec: record(sourceId, { ...o, validity: 'invalid', abstain_reason: 'score_out_of_range' }) };
  let lean = score >= L.bullishAt ? 1 : score <= L.bearishAt ? -1 : 0;
  if (invert) lean = -lean;
  return { lean, rec: record(sourceId, { ...o, validity: 'valid', direction: lean > 0 ? 'UP' : lean < 0 ? 'DOWN' : 'NONE', abstain_reason: lean ? null : 'neutral_band' }) };
}

// macrogeo lane: lean * cap.
export function macrogeoLane(obs, tickTs, cap) {
  if (!(cap > 0)) return record('macrogeo', { source_id: 'macrogeo', validity: 'missing', abstain_reason: 'lane_off' });
  const { lean, rec } = sourceLean(obs, 'macrogeo', tickTs);
  return { ...rec, term: r6(lean * cap) };
}

// positioning lane: hypefunding and funding (contrarian) transformed separately; both agree -> +-cap, one alone -> +-cap/2,
// opposite -> 0. Both come from one Hyperliquid call, so for qualification they are one family (see adapters).
export function positioningLane(hypeObs, fundObs, tickTs, cap) {
  if (!(cap > 0)) return record('positioning', { source_id: 'hypefunding+funding', validity: 'missing', abstain_reason: 'lane_off' });
  const h = sourceLean(hypeObs, 'hypefunding', tickTs);
  const f = sourceLean(fundObs, 'funding', tickTs, { invert: true });
  const parts = { hypefunding: h.rec, funding: f.rec };
  const anyValid = h.rec.validity === 'valid' || f.rec.validity === 'valid';
  let term = 0, reason = null;
  if (h.lean && f.lean) { if (h.lean === f.lean) term = h.lean * cap; else reason = 'components_opposite'; }
  else if (h.lean || f.lean) term = (h.lean || f.lean) * cap / 2;
  else reason = anyValid ? 'neutral_band' : 'no_valid_component';
  return record('positioning', { source_id: 'hypefunding+funding', validity: anyValid ? 'valid' : (h.rec.validity === 'stale' || f.rec.validity === 'stale' ? 'stale' : 'invalid'),
    direction: term > 0 ? 'UP' : term < 0 ? 'DOWN' : 'NONE', term, abstain_reason: term ? null : reason, extra: { components: parts } });
}

// Single composition step. g = the GLM signal term before any clamp (computeAdjustment raw_term).
export function composeLanes({ baseline_p_up, g = 0, lanes = [], totalCap, allowFlip = false }) {
  const capT = Math.min(Number(totalCap) > 0 ? Number(totalCap) : 0, GLM_ADJUST.hardMaxCap);
  const terms = { g: r6(g || 0) };
  for (const l of lanes) terms[l.lane] = r6(l.validity === 'valid' ? l.term : 0);
  const raw = Object.values(terms).reduce((a, b) => a + b, 0);
  const total = Math.max(-capT, Math.min(capT, raw));
  const lo = Math.min(GLM_ADJUST.clampLo, baseline_p_up), hi = Math.max(GLM_ADJUST.clampHi, baseline_p_up);
  let final = Math.min(hi, Math.max(lo, baseline_p_up + total));
  const mid = GLM_ADJUST.neutralPoint;
  let flipCapped = false;
  if (!allowFlip && baseline_p_up !== mid && (baseline_p_up - mid) * (final - mid) < 0) { final = mid; flipCapped = true; }
  const totalCapped = Math.abs(raw) > capT + 1e-12;
  const reason = r6(raw) === 0 && lanes.every((l) => l.validity !== 'valid' || l.term === 0) && terms.g === 0
    ? 'no_lane_input' : flipCapped ? 'applied_no_flip_capped' : totalCapped ? 'applied_total_capped' : 'applied';
  return { terms, raw: r6(raw), total: r6(total), total_cap: capT, final_p_up: r6(final), applied: r6(final - baseline_p_up),
    flip_capped: flipCapped, total_capped: totalCapped, reason };
}
