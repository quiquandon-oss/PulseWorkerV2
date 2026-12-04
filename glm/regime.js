// QUI-16 regime lane (glm-regime-2; v1 was glm-regime-1). OWNER DECISION 2026-12-04 (Linear QUI-16, comment 61925cfe): go to production with a
// visible trend prior, then learn from data and correct. NOT validated: the prior is a design choice, not evidence.
//
// Pure functions only (no I/O).
//   state  : 1 d technical snapshot direction x volatility band, with the 4 h snapshot as a veto (C6 table below)
//   mapping: logit(pA) = logit(p0) + b[cell]; lane term = clamp(pA - p0, -cap, +cap)
//   b      : two-stage partial pooling (empirical Bayes posterior modes), b[cell] = b_D + u_cell: direction effect with
//            prior N(mu_D, 0.25^2), then the volatility-cell deviation with prior N(0, 0.125^2). Not six independent fits.
//            With no data, b = mu_D (+0.25 bullish, -0.25 bearish): the trend shows from day 1. With data, b moves to the data.
//   v1 contract: ONLY 1 d direction x 1 d volatility band, 4 h as a veto. Trend strength, momentum and ATR are recorded as
//            diagnostics and do not move p_up. Reversal risk is not modelled in v1. Learning rule fixed in code; any change
//            of prior, caps or rule = new GLM_REGIME_VERSION (old rows then stop training the new version).
//
// State table (1 d label, 4 h label -> state):
//   bullish/bearish + same direction        -> directional (b fitted)
//   bullish/bearish + opposite direction    -> transition (term 0)
//   bullish/bearish + neutral/mixed         -> directional (b fitted; h4 recorded as no_trend)
//   bullish/bearish + 4 h not ok            -> conflict_unknown (abstain: a missing 4 h cannot confirm "no conflict")
//   neutral / mixed (any 4 h)               -> neutral / mixed (term 0)
//   1 d not ok, unavailable or unclassified -> ineligible (abstain)
//   1 d label outside GLM_REGIME_TREND_LABELS -> ineligible, reason trend_1d_unknown_label (v2, fail closed)
//   4 h label outside GLM_REGIME_TREND_LABELS -> conflict_unknown, reason trend_4h_unknown_label (v2, fail closed)
//
// v2 (2026-12-04, QUI-16 KPI v4, agreed with ChatGPT 5425aa76 / c3d4a293 / 452e37ab): explicit label allow-list (fail
// closed), and the daily origin is the fixed 09:00 UTC slot (runner.js glmRegimeWrite). v1 rows never train v2.

export const GLM_REGIME_VERSION = 'glm-regime-2';
// The only trend labels technical/snapshot.js emits (contract test: tests/glm-regime.test.js). Anything else fails closed.
export const GLM_REGIME_TREND_LABELS = Object.freeze(['bullish', 'bearish', 'neutral', 'mixed']);
// Fixed daily origin (KPI v4): the first BTC 24 h tick written in [09:00, 10:00) UTC, in any state. Learning uses it only
// when its state is directional.
export const GLM_REGIME_ORIGIN = Object.freeze({ slotStartH: 9, slotEndH: 10 });
export const GLM_REGIME_PRIOR = Object.freeze({ up: 0.25, down: -0.25, tau: 0.25, tauCell: 0.125 });
// Below this many resolved origins in a direction, the coefficient is reported as prior-dominated (operator status).
export const GLM_REGIME_DATA_MIN = 30;
// Per-direction switch-off (OWNER DECISION Olivier 2026-12-04, option B: only the failing direction). A direction is off
// while, over its resolved origins (at least minN), the regime-only Brier is worse than the baseline Brier by more than
// maxWorse. Evaluated at every tick on what the adjustment WOULD have served at each origin (b in force then), so a
// switched-off direction comes back by itself if its would-be record recovers. Manual override: GLM_REGIME_DIRECTIONS.
export const GLM_REGIME_GUARD = Object.freeze({ minN: 30, maxWorse: 0.005 });
export const GLM_REGIME_LIMITS = Object.freeze({ trainRows: 400, newtonIter: 25, pClamp: 1e-6 });
export const GLM_REGIME_CELLS = Object.freeze(['up:low', 'up:moderate', 'up:elevated', 'down:low', 'down:moderate', 'down:elevated']);

const r6 = (x) => Math.round(x * 1e6) / 1e6;
const logit = (p) => Math.log(p / (1 - p));
const sigmoid = (z) => 1 / (1 + Math.exp(-z));
const dirOf = (s) => (s && s.status === 'ok' && s.interpretation && s.interpretation.trend ? s.interpretation.trend.direction : null);

// Origin-time diagnostics (review T2). RECORDED ONLY, never used in the v1 mapping: strength, momentum and ATR come from
// the same closes as the trend direction (one evidence group, not separate votes). No reversal label uses data after the tick.
const diag = (s) => {
  const i = s && s.interpretation;
  if (!i) return null;
  return { trend_strength: i.trend ? i.trend.strength ?? null : null, ema_spread_atr: i.trend ? i.trend.ema_spread_atr ?? null : null,
    momentum: i.momentum ? i.momentum.state ?? null : null, momentum10_sign: i.momentum ? i.momentum.momentum10_sign ?? null : null,
    rv20_percentile: i.volatility ? i.volatility.rv20_percentile ?? null : null, atr_movement_risk: i.atr ? i.atr.movement_risk ?? null : null };
};

// Point-in-time state from the two snapshots built at the tick (closed candles only).
export function regimeState(s1d, s4h) {
  const prov = (s) => (s ? { hash: s.hash ?? null, status: s.status ?? null, latest_close_ts: s.latest_close_ts ?? null,
    calculated_ts: s.calculated_ts ?? null, freshness: s.quality ? s.quality.freshness ?? null : null, age_ms: s.quality ? s.quality.latest_close_age_ms ?? null : null,
    calc_version: s.calc_version ?? null, rules_version: s.rules_version ?? null } : null);
  const out = { state: 'ineligible', cell: null, d: null, v: null, d1: dirOf(s1d), h4: dirOf(s4h) ?? 'not_ok',
    snap_1d: s1d ? s1d.hash ?? null : null, snap_4h: s4h ? s4h.hash ?? null : null, prov_1d: prov(s1d), prov_4h: prov(s4h),
    diagnostics: { d1: diag(s1d), h4: diag(s4h) }, reason: null };
  if (!s1d || s1d.status !== 'ok') return { ...out, reason: 'snapshot_1d_' + (s1d ? s1d.status : 'missing') };
  const d1 = out.d1;
  const v = s1d.interpretation && s1d.interpretation.volatility ? s1d.interpretation.volatility.regime : null;
  if (!d1 || d1 === 'unavailable') return { ...out, reason: 'trend_1d_unavailable' };
  if (!GLM_REGIME_TREND_LABELS.includes(d1)) return { ...out, reason: 'trend_1d_unknown_label' };
  if (!['low', 'moderate', 'elevated'].includes(v)) return { ...out, reason: 'volatility_unclassified' };
  if (d1 === 'neutral' || d1 === 'mixed') return { ...out, state: d1, v };
  const d = d1 === 'bullish' ? 'up' : 'down';
  const h4 = out.h4;
  if (h4 === 'not_ok' || h4 === 'unavailable' || h4 == null) return { ...out, state: 'conflict_unknown', d, v, reason: 'snapshot_4h_not_ok' };
  if (!GLM_REGIME_TREND_LABELS.includes(h4)) return { ...out, state: 'conflict_unknown', d, v, reason: 'trend_4h_unknown_label' };
  if ((d === 'up' && h4 === 'bearish') || (d === 'down' && h4 === 'bullish')) return { ...out, state: 'transition', d, v };
  return { ...out, state: 'directional', d, v, cell: `${d}:${v}`, h4: h4 === 'neutral' || h4 === 'mixed' ? 'no_trend' : h4 };
}

// Two-level partial pooling (review R2): b[cell] = b_D + u_cell.
//   b_D   : direction effect, fitted on all origins of that direction, prior N(mu_D, tau^2)
//   u_cell: volatility deviation, fitted with offset logit(p0) + b_D, prior N(0, tauCell^2)
// A sparse cell therefore follows its direction; it moves away only with its own evidence. With no data, b = mu_D.
// rows: [{ cell, p0, y }] (daily origins resolved before the tick).
const P_EPS = GLM_REGIME_LIMITS.pClamp;
function mode1(data, extraOff, mu, tau) {
  const prec = 1 / (tau * tau);
  let b = mu;
  for (let it = 0; it < GLM_REGIME_LIMITS.newtonIter; it++) {
    let g = -(b - mu) * prec, h = -prec;
    for (let i = 0; i < data.length; i++) { const p = sigmoid(data[i].off + extraOff + b); g += data[i].y - p; h -= p * (1 - p); }
    const step = g / h;
    b -= step;
    if (Math.abs(step) < 1e-9) break;
  }
  return b;
}
export function fitRegime(rows, prior = GLM_REGIME_PRIOR) {
  const clean = (rows || []).filter((r) => r && GLM_REGIME_CELLS.includes(r.cell) && (r.y === 0 || r.y === 1) && r.p0 > 0 && r.p0 < 1)
    .map((r) => ({ cell: r.cell, y: r.y, off: logit(Math.min(1 - P_EPS, Math.max(P_EPS, r.p0))) }));
  const out = {};
  for (const d of ['up', 'down']) {
    const mu = d === 'up' ? prior.up : prior.down;
    const dd = clean.filter((r) => r.cell.startsWith(d + ':'));
    const bD = mode1(dd, 0, mu, prior.tau);
    for (const cell of GLM_REGIME_CELLS.filter((c) => c.startsWith(d + ':'))) {
      const dc = dd.filter((r) => r.cell === cell);
      const u = dc.length ? mode1(dc, bD, 0, prior.tauCell) : 0;
      out[cell] = { b: r6(bD + u), b_dir: r6(bD), u: r6(u), n: dc.length, n_dir: dd.length, prior: mu,
        basis: dd.length >= GLM_REGIME_DATA_MIN ? 'data' : 'prior_dominated' };
    }
  }
  return out;
}

// Per-direction guard. rows: [{ cell, p0, b, y }] resolved origins (b = coefficient used at that origin). Returns
// { up: { n, brier_baseline, brier_regime, diff, off }, down: {...} }.
export function directionGuard(rows, cap, guard = GLM_REGIME_GUARD) {
  const out = {};
  for (const d of ['up', 'down']) {
    const rs = (rows || []).filter((r) => r && typeof r.cell === 'string' && r.cell.startsWith(d + ':') && Number.isFinite(r.b)
      && r.p0 > 0 && r.p0 < 1 && (r.y === 0 || r.y === 1));
    let sb = 0, sr = 0;
    for (const r of rs) {
      const t = Math.max(-cap, Math.min(cap, sigmoid(logit(r.p0) + r.b) - r.p0));
      const pr = Math.min(0.98, Math.max(0.02, r.p0 + t));
      sb += (r.p0 - r.y) ** 2; sr += (pr - r.y) ** 2;
    }
    const n = rs.length;
    const diff = n ? (sr - sb) / n : null;
    out[d] = { n, brier_baseline: n ? r6(sb / n) : null, brier_regime: n ? r6(sr / n) : null, diff: diff == null ? null : r6(diff),
      off: n >= guard.minN && diff > guard.maxWorse };
  }
  return out;
}

// Lane record in the glm/lanes.js shape. Only a directional state with a fitted cell moves p_up.
export function regimeLane(st, p0, fit, cap, tickTs = null, { guard = null, enabled = ['up', 'down'] } = {}) {
  // observed_ts = close of the latest closed 1 d candle (market time of the feature). first_available_ts = when this Worker
  // calculated the snapshot from the fetched candles (system availability, review T1); never earlier than the close.
  const close1d = st && st.prov_1d ? st.prov_1d.latest_close_ts : null;
  const calc1d = st && st.prov_1d ? st.prov_1d.calculated_ts : null;
  const base = { lane: 'regime', source_id: 'technical_1d_4h', record_id: st ? st.snap_1d : null, observed_ts: close1d,
    first_available_ts: calc1d, age_h: null, freshness_limit_h: 24.25, raw_score: null, direction: 'NONE', term: 0,
    diagnostics: st ? st.diagnostics ?? null : null,
    prov_1d: st ? st.prov_1d ?? null : null, prov_4h: st ? st.prov_4h ?? null : null,
    version: GLM_REGIME_VERSION, state: st ? st.state : null, cell: st ? st.cell : null, d1: st ? st.d1 : null, h4: st ? st.h4 : null };
  if (Number.isFinite(tickTs) && Number.isFinite(close1d)) base.age_h = r6((tickTs - close1d) / 3600e3);
  if (!(cap > 0)) return { ...base, validity: 'missing', abstain_reason: 'lane_off' };
  if (!st || st.state === 'ineligible' || st.state === 'conflict_unknown') return { ...base, validity: 'invalid', abstain_reason: st ? (st.reason || st.state) : 'no_state' };
  if (!Number.isFinite(p0) || p0 <= 0 || p0 >= 1) return { ...base, validity: 'invalid', abstain_reason: 'no_baseline' };
  if (st.state !== 'directional') return { ...base, validity: 'valid', abstain_reason: st.state };
  const f = fit && fit[st.cell];
  if (!f) return { ...base, validity: 'invalid', abstain_reason: 'no_fit' };
  const pA = sigmoid(logit(p0) + f.b);
  const would = r6(Math.max(-cap, Math.min(cap, pA - p0)));
  const fitInfo = { b: f.b, b_dir: f.b_dir, train_n: f.n, train_n_dir: f.n_dir, basis: f.basis, p_a: r6(pA), would_term: would,
    guard: guard ? guard[st.d] ?? null : null };
  // Direction switched off: valid record, term 0, b kept (the guard keeps scoring what it would have done).
  if (!enabled.includes(st.d)) return { ...base, ...fitInfo, validity: 'valid', term: 0, abstain_reason: 'direction_disabled_config' };
  if (guard && guard[st.d] && guard[st.d].off) return { ...base, ...fitInfo, validity: 'valid', term: 0, abstain_reason: 'direction_switched_off' };
  return { ...base, ...fitInfo, validity: 'valid', direction: would > 0 ? 'UP' : would < 0 ? 'DOWN' : 'NONE', term: would,
    abstain_reason: would ? null : 'zero_term' };
}
