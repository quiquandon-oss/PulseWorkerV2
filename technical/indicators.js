// Technical indicators: canonical, deterministic calculations (docs/TECHNICAL_INDICATORS_AND_GLM_LEARNING.md §2).
// Input: closed candles, oldest first: { t, close_ts, open, high, low, close, volume }. No I/O, no randomness, no AI.
// Every series is aligned to the input (same length, null where the indicator is not yet defined): an indicator without
// enough history is null, never extrapolated or filled.
//
// Conventions (validated against CryptoPulseV4/engine/indicators.js; differences are deliberate and documented):
//   EMA      k = 2/(n+1), seeded with the SMA of the first n closes (same as V4); first value at index n-1.
//   MACD     EMA12 - EMA26 (from index 25); signal = EMA9 of the MACD line seeded with the SMA of its first 9 values
//            (first at index 33); histogram = MACD - signal. Same as V4.
//   Bollinger SMA20 middle, +/- 2 x POPULATION standard deviation (divide by n; Bollinger's definition, same as V4).
//   ATR      Wilder smoothing (RMA): seed = mean of the first 14 true ranges, then (prev x 13 + TR) / 14.
//            V4 uses a simple mean of the last 14 TRs; corrected here to the standard Wilder definition.
//   RSI      Wilder (RMA) over 14 changes. V4 uses a simple mean of the last 14 changes (Cutler's RSI); corrected.
//   Momentum classic momentum = close - close[n-10] (price units) and ROC% = (close / close[n-10] - 1) x 100.
//            V4 returns ROC% only.
//   Realised volatility  POPULATION standard deviation of the last 20 log returns, x 100 = % per candle (same as V4);
//            annualised = per-candle x sqrt(candles per 365 days) (crypto trades 24/7).

export const TECH_CALC_VERSION = 'tech-1.0.0';
export const TECH_PARAMS = Object.freeze({
  ema_fast: 12, ema_slow: 26, macd_signal: 9, bb_period: 20, bb_k: 2, atr_period: 14, rsi_period: 14, momentum_period: 10, vol_period: 20,
});

const nulls = (n) => new Array(n).fill(null);

export function emaSeries(values, n) {
  const out = nulls(values.length);
  // seed needs n consecutive defined values; values before the first defined one are skipped (MACD line starts later)
  let start = values.findIndex((v) => v != null);
  if (start < 0 || values.length - start < n) return out;
  const k = 2 / (n + 1);
  let prev = 0;
  for (let i = start; i < start + n; i++) prev += values[i];
  prev /= n;
  out[start + n - 1] = prev;
  for (let i = start + n; i < values.length; i++) { prev = values[i] * k + prev * (1 - k); out[i] = prev; }
  return out;
}

export function smaSeries(values, n) {
  const out = nulls(values.length);
  let s = 0;
  for (let i = 0; i < values.length; i++) {
    s += values[i];
    if (i >= n) s -= values[i - n];
    if (i >= n - 1) out[i] = s / n;
  }
  return out;
}

export function macdSeries(closes, fast = 12, slow = 26, sig = 9) {
  const f = emaSeries(closes, fast), s = emaSeries(closes, slow);
  const line = closes.map((_, i) => (f[i] != null && s[i] != null ? f[i] - s[i] : null));
  const signal = emaSeries(line, sig);
  const hist = line.map((v, i) => (v != null && signal[i] != null ? v - signal[i] : null));
  return { line, signal, hist };
}

export function bollingerSeries(closes, n = 20, k = 2) {
  const mid = smaSeries(closes, n);
  const upper = nulls(closes.length), lower = nulls(closes.length), pos = nulls(closes.length), width = nulls(closes.length);
  for (let i = n - 1; i < closes.length; i++) {
    const m = mid[i];
    let v = 0;
    for (let j = i - n + 1; j <= i; j++) v += (closes[j] - m) ** 2;
    const sd = Math.sqrt(v / n);
    upper[i] = m + k * sd; lower[i] = m - k * sd;
    pos[i] = upper[i] > lower[i] ? (closes[i] - lower[i]) / (upper[i] - lower[i]) : null;   // %B; flat band -> undefined
    width[i] = m > 0 ? (upper[i] - lower[i]) / m : null;                                    // bandwidth as a fraction of the middle
  }
  return { mid, upper, lower, pos, width };
}

export function trueRanges(c) {
  return c.map((x, i) => (i === 0 ? null : Math.max(x.high - x.low, Math.abs(x.high - c[i - 1].close), Math.abs(x.low - c[i - 1].close))));
}

export function atrSeries(c, n = 14) {
  const tr = trueRanges(c);
  const out = nulls(c.length);
  if (c.length < n + 1) return out;
  let a = 0;
  for (let i = 1; i <= n; i++) a += tr[i];
  a /= n; out[n] = a;
  for (let i = n + 1; i < c.length; i++) { a = (a * (n - 1) + tr[i]) / n; out[i] = a; }
  return out;
}

export function rsiSeries(closes, n = 14) {
  const out = nulls(closes.length);
  if (closes.length < n + 1) return out;
  let g = 0, l = 0;
  for (let i = 1; i <= n; i++) { const d = closes[i] - closes[i - 1]; if (d >= 0) g += d; else l -= d; }
  g /= n; l /= n;
  const val = () => (l === 0 ? (g === 0 ? 50 : 100) : 100 - 100 / (1 + g / l));
  out[n] = val();
  for (let i = n + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    g = (g * (n - 1) + Math.max(d, 0)) / n; l = (l * (n - 1) + Math.max(-d, 0)) / n;
    out[i] = val();
  }
  return out;
}

export function momentumSeries(closes, n = 10) {
  const mom = nulls(closes.length), roc = nulls(closes.length);
  for (let i = n; i < closes.length; i++) {
    mom[i] = closes[i] - closes[i - n];
    roc[i] = closes[i - n] > 0 ? (closes[i] / closes[i - n] - 1) * 100 : null;
  }
  return { mom, roc };
}

export function realisedVolSeries(closes, n = 20) {
  const out = nulls(closes.length);
  const lr = closes.map((c, i) => (i === 0 || !(closes[i - 1] > 0) || !(c > 0) ? null : Math.log(c / closes[i - 1])));
  for (let i = n; i < closes.length; i++) {
    const w = lr.slice(i - n + 1, i + 1);
    if (w.some((x) => x == null)) continue;
    const m = w.reduce((a, b) => a + b, 0) / n;
    out[i] = Math.sqrt(w.reduce((a, b) => a + (b - m) ** 2, 0) / n) * 100;
  }
  return out;
}

// All series for one candle array (aligned to it).
export function computeSeries(candles, p = TECH_PARAMS) {
  const closes = candles.map((c) => c.close);
  const macd = macdSeries(closes, p.ema_fast, p.ema_slow, p.macd_signal);
  const bb = bollingerSeries(closes, p.bb_period, p.bb_k);
  const m = momentumSeries(closes, p.momentum_period);
  return {
    close: closes, ema12: emaSeries(closes, p.ema_fast), ema26: emaSeries(closes, p.ema_slow),
    macd: macd.line, macd_signal: macd.signal, macd_hist: macd.hist,
    bb_upper: bb.upper, bb_mid: bb.mid, bb_lower: bb.lower, bb_pos: bb.pos, bb_width: bb.width,
    atr14: atrSeries(candles, p.atr_period), rsi14: rsiSeries(closes, p.rsi_period),
    mom10: m.mom, roc10: m.roc, rv20: realisedVolSeries(closes, p.vol_period),
  };
}

// Minimum closed candles before each indicator exists (documented, tested).
export const TECH_MIN_CANDLES = Object.freeze({
  ema12: 12, ema26: 26, macd: 26, macd_signal: 34, bb: 20, atr14: 15, rsi14: 15, mom10: 11, rv20: 21,
});
