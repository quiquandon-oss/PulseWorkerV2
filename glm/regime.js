// QUI-16 regime lane (glm-regime-1). OWNER DECISION 2026-12-04 (Linear QUI-16, comment 61925cfe): go to production with a
// visible trend prior, then learn from data and correct. NOT validated: the prior is a design choice, not evidence.
//
// Pure functions only (no I/O).
//   state  : 1 d technical snapshot direction x volatility band, with the 4 h snapshot as a veto (C6 table below)
//   mapping: logit(pA) = logit(p0) + b[cell]; lane term = clamp(pA - p0, -cap, +cap)
//   b      : posterior mode of a 1-parameter logistic regression per cell, offset logit(p0), prior N(mu_D, tau^2).
//            With no data, b = mu_D (+0.25 bullish, -0.25 bearish): the trend shows from day 1. With data, b moves to the data.
//
// State table (1 d label, 4 h label -> state):
//   bullish/bearish + same direction        -> directional (b fitted)
//   bullish/bearish + opposite direction    -> transition (term 0)
//   bullish/bearish + neutral/mixed         -> directional (b fitted; h4 recorded as no_trend)
//   bullish/bearish + 4 h not ok            -> conflict_unknown (abstain: a missing 4 h cannot confirm "no conflict")
//   neutral / mixed (any 4 h)               -> neutral / mixed (term 0)
//   1 d not ok, unavailable or unclassified -> ineligible (abstain)

export const GLM_REGIME_VERSION = 'glm-regime-1';
export const GLM_REGIME_PRIOR = Object.freeze({ up: 0.25, down: -0.25, tau: 0.25 });
export const GLM_REGIME_LIMITS = Object.freeze({ trainRows: 400, newtonIter: 25, pClamp: 1e-6 });
export const GLM_REGIME_CELLS = Object.freeze(['up:low', 'up:moderate', 'up:elevated', 'down:low', 'down:moderate', 'down:elevated']);

const r6 = (x) => Math.round(x * 1e6) / 1e6;
const logit = (p) => Math.log(p / (1 - p));
const sigmoid = (z) => 1 / (1 + Math.exp(-z));
const dirOf = (s) => (s && s.status === 'ok' && s.interpretation && s.interpretation.trend ? s.interpretation.trend.direction : null);

// Point-in-time state from the two snapshots built at the tick (closed candles only).
export function regimeState(s1d, s4h) {
  const out = { state: 'ineligible', cell: null, d: null, v: null, d1: dirOf(s1d), h4: dirOf(s4h) ?? 'not_ok',
    snap_1d: s1d ? s1d.hash ?? null : null, snap_4h: s4h ? s4h.hash ?? null : null, reason: null };
  if (!s1d || s1d.status !== 'ok') return { ...out, reason: 'snapshot_1d_' + (s1d ? s1d.status : 'missing') };
  const d1 = out.d1;
  const v = s1d.interpretation && s1d.interpretation.volatility ? s1d.interpretation.volatility.regime : null;
  if (!d1 || d1 === 'unavailable') return { ...out, reason: 'trend_1d_unavailable' };
  if (!['low', 'moderate', 'elevated'].includes(v)) return { ...out, reason: 'volatility_unclassified' };
  if (d1 === 'neutral' || d1 === 'mixed') return { ...out, state: d1, v };
  const d = d1 === 'bullish' ? 'up' : 'down';
  const h4 = out.h4;
  if (h4 === 'not_ok' || h4 === 'unavailable' || h4 == null) return { ...out, state: 'conflict_unknown', d, v, reason: 'snapshot_4h_not_ok' };
  if ((d === 'up' && h4 === 'bearish') || (d === 'down' && h4 === 'bullish')) return { ...out, state: 'transition', d, v };
  return { ...out, state: 'directional', d, v, cell: `${d}:${v}`, h4: h4 === 'neutral' || h4 === 'mixed' ? 'no_trend' : h4 };
}

// Posterior mode per cell. rows: [{ cell, p0, y }] (daily origins resolved before the tick). Newton on one parameter per
// cell; the prior keeps it finite with any data, including none.
export function fitRegime(rows, prior = GLM_REGIME_PRIOR) {
  const out = {};
  for (const cell of GLM_REGIME_CELLS) {
    const mu = cell.startsWith('up') ? prior.up : prior.down;
    const prec = 1 / (prior.tau * prior.tau);
    const data = (rows || []).filter((r) => r && r.cell === cell && (r.y === 0 || r.y === 1) && r.p0 > 0 && r.p0 < 1);
    const off = data.map((r) => logit(Math.min(1 - GLM_REGIME_LIMITS.pClamp, Math.max(GLM_REGIME_LIMITS.pClamp, r.p0))));
    let b = mu;
    for (let it = 0; it < GLM_REGIME_LIMITS.newtonIter; it++) {
      let g = -(b - mu) * prec, h = -prec;
      for (let i = 0; i < data.length; i++) { const p = sigmoid(off[i] + b); g += data[i].y - p; h -= p * (1 - p); }
      const step = g / h;
      b -= step;
      if (Math.abs(step) < 1e-9) break;
    }
    out[cell] = { b: r6(b), n: data.length, prior: mu };
  }
  return out;
}

// Lane record in the glm/lanes.js shape. Only a directional state with a fitted cell moves p_up.
export function regimeLane(st, p0, fit, cap) {
  const base = { lane: 'regime', source_id: 'technical_1d_4h', record_id: st ? st.snap_1d : null, observed_ts: null,
    first_available_ts: null, age_h: null, freshness_limit_h: null, raw_score: null, direction: 'NONE', term: 0,
    version: GLM_REGIME_VERSION, state: st ? st.state : null, cell: st ? st.cell : null, d1: st ? st.d1 : null, h4: st ? st.h4 : null };
  if (!(cap > 0)) return { ...base, validity: 'missing', abstain_reason: 'lane_off' };
  if (!st || st.state === 'ineligible' || st.state === 'conflict_unknown') return { ...base, validity: 'invalid', abstain_reason: st ? (st.reason || st.state) : 'no_state' };
  if (!Number.isFinite(p0) || p0 <= 0 || p0 >= 1) return { ...base, validity: 'invalid', abstain_reason: 'no_baseline' };
  if (st.state !== 'directional') return { ...base, validity: 'valid', abstain_reason: st.state };
  const f = fit && fit[st.cell];
  if (!f) return { ...base, validity: 'invalid', abstain_reason: 'no_fit' };
  const pA = sigmoid(logit(p0) + f.b);
  const term = r6(Math.max(-cap, Math.min(cap, pA - p0)));
  return { ...base, validity: 'valid', direction: term > 0 ? 'UP' : term < 0 ? 'DOWN' : 'NONE', term, abstain_reason: term ? null : 'zero_term',
    b: f.b, train_n: f.n, p_a: r6(pA) };
}
