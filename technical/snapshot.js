// Technical evidence snapshot: closed-candle normalisation, data quality, deterministic interpretation and provenance
// (docs/TECHNICAL_INDICATORS_AND_GLM_LEARNING.md §3). Pure apart from crypto.subtle hashing.
import { computeSeries, TECH_CALC_VERSION, TECH_PARAMS, TECH_MIN_CANDLES } from './indicators.js';

export const TECH_ASSETS = Object.freeze(['BTC', 'ETH', 'LINK']);
export const TECH_TIMEFRAMES = Object.freeze({ '1h': 3600e3, '4h': 4 * 3600e3, '1d': 24 * 3600e3 });
export const TECH_WINDOW = 200;                 // closed candles per snapshot (EMA26/MACD warm-up + 120-candle regime window)
export const TECH_REGIME_WINDOW = 120;          // candles used for the volatility / bandwidth / ATR percentiles
export const TECH_SOURCE = 'hyperliquid candleSnapshot (public, no key; the source already used by worker.js backfills)';

// Interpretation thresholds: PROVISIONAL engineering defaults, self-referenced (percentiles of the asset's own window or
// ATR units), so the same rule works for every asset and timeframe. Not calibrated; changing one bumps TECH_RULES_VERSION.
export const TECH_RULES_VERSION = 'tech-rules-1';
export const TECH_RULES = Object.freeze({
  trend_neutral_atr: 0.1,           // |EMA12 - EMA26| below 0.1 ATR = no trend
  trend_strength_atr: [0.5, 1.5],   // < 0.5 ATR weak, < 1.5 moderate, else strong
  momentum_flat_atr: 0.02,          // |MACD histogram| below 0.02 ATR = flat
  cross_lookback: 3,                // a histogram sign change within the last 3 candles = recent crossover
  pct_low: 33, pct_high: 67,        // realised-volatility / ATR percentile bands
  squeeze_pct: 20, expansion_pct: 80, // Bollinger bandwidth percentile: compression / expansion
  min_regime_points: 30,            // fewer defined values -> regime 'unclassified'
  fresh_grace_ms: 15 * 60e3,        // latest closed candle may be one interval + 15 min old and still be fresh
  stale_intervals: 3,               // older than 3 intervals -> 'expired' (not usable as evidence)
});

const r6 = (x) => (x == null || !Number.isFinite(x) ? null : Number(x.toPrecision(6)));
const r4 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 1e4) / 1e4);
const last = (a) => (a.length ? a[a.length - 1] : null);

// Hyperliquid rows -> closed candles, oldest first. A candle is closed when open + interval <= asOf; the forming candle
// is never used (determinism and no look-ahead). Invalid rows are dropped and counted.
export function normaliseCandles(rows, tf, asOfTs) {
  const iv = TECH_TIMEFRAMES[tf];
  const out = [];
  let invalid = 0;
  const seen = new Set();
  for (const r of Array.isArray(rows) ? rows : []) {
    const t = Number(r && r.t);
    const c = { t, close_ts: t + iv, open: Number(r && r.o), high: Number(r && r.h), low: Number(r && r.l), close: Number(r && r.c), volume: Number(r && r.v) };
    const ok = Number.isFinite(t) && [c.open, c.high, c.low, c.close].every((x) => Number.isFinite(x) && x > 0) && c.high >= c.low;
    if (!ok) { invalid += 1; continue; }
    if (c.close_ts > asOfTs || seen.has(t)) continue;
    seen.add(t); out.push(c);
  }
  out.sort((a, b) => a.t - b.t);
  return { candles: out.slice(-TECH_WINDOW), invalid };
}

function pctRank(series, i, win) {
  const vals = series.slice(Math.max(0, i - win + 1), i + 1).filter((x) => x != null);
  if (vals.length < TECH_RULES.min_regime_points || series[i] == null) return null;
  const v = series[i];
  return Math.round((vals.filter((x) => x <= v).length / vals.length) * 100);
}
const band = (p) => (p == null ? 'unclassified' : p < TECH_RULES.pct_low ? 'low' : p < TECH_RULES.pct_high ? 'moderate' : 'elevated');
const sgn = (x, eps = 0) => (x == null ? 0 : x > eps ? 1 : x < -eps ? -1 : 0);

// Deterministic labels from the last candle. Each label states its basis; directional and risk qualifiers are separate.
export function interpret(s, i) {
  const close = s.close[i], e12 = s.ema12[i], e26 = s.ema26[i], atr = s.atr14[i];
  const out = {};
  if (e12 != null && e26 != null && atr) {
    const spreadAtr = (e12 - e26) / atr;
    const dir = Math.abs(spreadAtr) < TECH_RULES.trend_neutral_atr ? 'neutral'
      : e12 > e26 && close > e26 ? 'bullish' : e12 < e26 && close < e26 ? 'bearish' : 'mixed';
    const a = Math.abs(spreadAtr);
    out.trend = { direction: dir, strength: dir === 'neutral' || dir === 'mixed' ? null : a < TECH_RULES.trend_strength_atr[0] ? 'weak' : a < TECH_RULES.trend_strength_atr[1] ? 'moderate' : 'strong',
      ema_spread_atr: r4(spreadAtr), basis: 'EMA12 vs EMA26 and close vs EMA26; strength = |EMA12-EMA26| in ATR14 units' };
  } else out.trend = { direction: 'unavailable', strength: null, basis: 'insufficient history for EMA26/ATR14' };

  const h = s.macd_hist[i], hp = s.macd_hist[i - 1];
  if (h != null && hp != null && atr) {
    const flat = Math.abs(h) < TECH_RULES.momentum_flat_atr * atr;
    const state = flat ? 'flat' : (h > 0 ? 'positive' : 'negative') + (Math.abs(h) >= Math.abs(hp) ? '_strengthening' : '_weakening');
    let cross = null;
    for (let k = 0; k < TECH_RULES.cross_lookback; k++) {
      const a = s.macd_hist[i - k], b = s.macd_hist[i - k - 1];
      if (a == null || b == null) break;
      if (a > 0 && b <= 0) { cross = { type: 'bullish', candles_ago: k }; break; }
      if (a < 0 && b >= 0) { cross = { type: 'bearish', candles_ago: k }; break; }
    }
    out.momentum = { state, macd_vs_signal: s.macd[i] > s.macd_signal[i] ? 'above' : 'below', recent_cross: cross,
      momentum10_sign: sgn(s.mom10[i]) > 0 ? 'positive' : sgn(s.mom10[i]) < 0 ? 'negative' : 'zero',
      basis: 'MACD histogram sign and change vs the previous candle; momentum10 sign' };
  } else out.momentum = { state: 'unavailable', basis: 'insufficient history for the MACD signal line' };

  const rvP = pctRank(s.rv20, i, TECH_REGIME_WINDOW), atrPct = atr && close ? (atr / close) * 100 : null;
  const atrSeriesPct = s.atr14.map((a, j) => (a != null ? (a / s.close[j]) * 100 : null));
  const atrP = pctRank(atrSeriesPct, i, TECH_REGIME_WINDOW), bwP = pctRank(s.bb_width, i, TECH_REGIME_WINDOW);
  out.volatility = { regime: band(rvP), rv20_percentile: rvP, basis: `realised volatility 20 percentile within the last ${TECH_REGIME_WINDOW} candles; risk qualifier, not direction` };
  out.atr = { movement_risk: { low: 'reduced', moderate: 'normal', elevated: 'elevated', unclassified: 'unclassified' }[band(atrP)],
    atr_pct_of_price: r4(atrPct), atr_percentile: atrP, basis: 'ATR14 as % of price, percentile within the window; magnitude only, not direction' };
  const pos = s.bb_pos[i];
  out.bollinger = { position: pos == null ? 'unavailable' : pos > 1 ? 'above_upper' : pos >= 0.8 ? 'upper_zone' : pos > 0.2 ? 'middle' : pos >= 0 ? 'lower_zone' : 'below_lower',
    width_state: bwP == null ? 'unclassified' : bwP <= TECH_RULES.squeeze_pct ? 'compression' : bwP >= TECH_RULES.expansion_pct ? 'expansion' : 'normal',
    bandwidth_percentile: bwP, note: 'a band touch is context, never an automatic reversal signal' };

  // Directional indicators that are strongly correlated (EMA trend, MACD, momentum10) form ONE evidence group.
  const dirs = [out.trend.direction === 'bullish' ? 1 : out.trend.direction === 'bearish' ? -1 : 0, sgn(h), sgn(s.mom10[i])];
  const avail = out.trend.direction !== 'unavailable' && h != null && s.mom10[i] != null;
  out.agreement = { state: !avail ? 'unavailable' : dirs.every((d) => d === 1) ? 'aligned_bullish' : dirs.every((d) => d === -1) ? 'aligned_bearish'
      : dirs.includes(1) && dirs.includes(-1) ? 'conflicting' : 'mixed',
    components: { ema_trend: dirs[0], macd_hist: dirs[1], momentum10: dirs[2] },
    correlated_group: ['ema_trend', 'macd', 'momentum10'],
    note: 'EMA, MACD and momentum are derived from the same closes: agreement is one piece of evidence, not three' };
  return out;
}

export function quality(candles, tf, nowTs, invalid = 0) {
  const iv = TECH_TIMEFRAMES[tf];
  let gaps = 0;
  for (let i = 1; i < candles.length; i++) gaps += Math.max(0, Math.round((candles[i].t - candles[i - 1].t) / iv) - 1);
  const lastClose = candles.length ? last(candles).close_ts : null;
  const age = lastClose == null ? null : nowTs - lastClose;
  const freshness = age == null ? 'missing' : age <= iv + TECH_RULES.fresh_grace_ms ? 'fresh' : age <= TECH_RULES.stale_intervals * iv ? 'stale' : 'expired';
  const unavailable = Object.entries(TECH_MIN_CANDLES).filter(([, n]) => candles.length < n).map(([k]) => k);
  return { n_candles: candles.length, window: TECH_WINDOW, coverage: Math.round((candles.length / TECH_WINDOW) * 1e4) / 1e4, gaps, invalid_rows: invalid,
    latest_close_age_ms: age, freshness, unavailable_indicators: unavailable };
}

async function sha256Hex(s) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(s)));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Snapshot of the last closed candle. Values of indicators without enough history are null (listed in
// quality.unavailable_indicators). Returns { snapshot, series } (series only for display).
export async function buildSnapshot({ asset, tf, rows, asOfTs, nowTs = asOfTs, calcTs = nowTs, fetchError = null }) {
  const { candles, invalid } = normaliseCandles(rows, tf, asOfTs);
  const q = quality(candles, tf, nowTs, invalid);
  const base = { asset, timeframe: tf, source: TECH_SOURCE, calc_version: TECH_CALC_VERSION, rules_version: TECH_RULES_VERSION,
    params: TECH_PARAMS, as_of_ts: asOfTs, calculated_ts: calcTs };
  if (!candles.length) {
    return { snapshot: { ...base, snapshot_id: null, hash: null, status: 'unavailable', reason: fetchError || 'no_closed_candles', latest_candle_ts: null,
      latest_close_ts: null, quality: q, values: null, interpretation: null }, series: null };
  }
  const s = computeSeries(candles);
  const i = candles.length - 1;
  const c = candles[i];
  const values = {
    close: r6(c.close), ema12: r6(s.ema12[i]), ema26: r6(s.ema26[i]),
    macd: r6(s.macd[i]), macd_signal: r6(s.macd_signal[i]), macd_hist: r6(s.macd_hist[i]), macd_hist_prev: r6(s.macd_hist[i - 1]),
    bb_upper: r6(s.bb_upper[i]), bb_mid: r6(s.bb_mid[i]), bb_lower: r6(s.bb_lower[i]), bb_position: r4(s.bb_pos[i]), bb_bandwidth_pct: r4(s.bb_width[i] == null ? null : s.bb_width[i] * 100),
    atr14: r6(s.atr14[i]), momentum10: r6(s.mom10[i]), roc10_pct: r4(s.roc10[i]),
    rv20_pct: r4(s.rv20[i]), rv20_annualised_pct: r4(s.rv20[i] == null ? null : s.rv20[i] * Math.sqrt((365 * 24 * 3600e3) / TECH_TIMEFRAMES[tf])),
    rsi14: r4(s.rsi14[i]),
  };
  const interpretation = interpret(s, i);
  const status = q.freshness === 'fresh' ? 'ok' : q.freshness === 'stale' ? 'stale' : 'expired';
  const snapshot_id = `tech:${asset}:${tf}:${c.close_ts}:${TECH_CALC_VERSION}`;
  const hash = await sha256Hex(JSON.stringify({ snapshot_id, values, rules: TECH_RULES_VERSION, n: candles.length, first: candles[0].t }));
  return { snapshot: { ...base, snapshot_id, hash, status, latest_candle_ts: c.t, latest_close_ts: c.close_ts, quality: q, values, interpretation },
    series: { candles, s } };
}

// Compact chart series (last n candles), rounded. Display only.
export function chartSeries(series, n = 120) {
  if (!series) return null;
  const { candles, s } = series;
  const from = Math.max(0, candles.length - n);
  const pick = (a, f = r6) => a.slice(from).map(f);
  return { t: candles.slice(from).map((c) => c.t), open: candles.slice(from).map((c) => r6(c.open)), high: candles.slice(from).map((c) => r6(c.high)),
    low: candles.slice(from).map((c) => r6(c.low)), close: pick(s.close), ema12: pick(s.ema12), ema26: pick(s.ema26),
    bb_upper: pick(s.bb_upper), bb_mid: pick(s.bb_mid), bb_lower: pick(s.bb_lower), bb_pos: pick(s.bb_pos, r4),
    macd: pick(s.macd), macd_signal: pick(s.macd_signal), macd_hist: pick(s.macd_hist), mom10: pick(s.mom10), rv20: pick(s.rv20, r4), rsi14: pick(s.rsi14, r4),
    volume: candles.slice(from).map((c) => r6(c.volume)) };
}
