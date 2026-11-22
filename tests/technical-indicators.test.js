// Technical indicators (technical/indicators.js, snapshot.js, candles.js, api.js): canonical formulas against independent
// reference implementations, insufficient-history behaviour, closed-candle rule, freshness, provenance and the read route.
import { describe, it, expect } from 'vitest';
import { emaSeries, macdSeries, bollingerSeries, atrSeries, rsiSeries, momentumSeries, realisedVolSeries, TECH_MIN_CANDLES, computeSeries } from '../technical/indicators.js';
import { normaliseCandles, buildSnapshot, interpret, TECH_WINDOW, TECH_TIMEFRAMES } from '../technical/snapshot.js';
import { fetchCandles } from '../technical/candles.js';
import { handleTechnicalRoute } from '../technical/api.js';

const H = 3600e3;
// deterministic pseudo-random walk
export function walk(n, { start = 60000, t0 = Date.UTC(2026, 9, 1), iv = 4 * H, seed = 7, drift = 0 } = {}) {
  let x = seed, p = start;
  const rnd = () => { x = (x * 1103515245 + 12345) % 2147483648; return x / 2147483648; };
  const rows = [];
  for (let i = 0; i < n; i++) {
    const o = p; const c = Math.max(1, o * (1 + (rnd() - 0.5) * 0.03 + drift));
    const h = Math.max(o, c) * (1 + rnd() * 0.01), l = Math.min(o, c) * (1 - rnd() * 0.01);
    rows.push({ t: t0 + i * iv, T: t0 + (i + 1) * iv - 1, s: 'BTC', i: '4h', o: String(o), c: String(c), h: String(h), l: String(l), v: String(100 + i), n: 10 });
    p = c;
  }
  return rows;
}
const closesOf = (rows) => rows.map((r) => Number(r.c));
const close = (a, b, eps = 1e-9) => expect(Math.abs(a - b)).toBeLessThan(eps * Math.max(1, Math.abs(b)));

// Independent references (textbook definitions, written differently on purpose)
function refEma(v, n) { let e = v.slice(0, n).reduce((a, b) => a + b) / n; for (let i = n; i < v.length; i++) e = e + (2 / (n + 1)) * (v[i] - e); return e; }
function refAtrWilder(c, n) {
  const tr = []; for (let i = 1; i < c.length; i++) tr.push(Math.max(c[i].high - c[i].low, Math.abs(c[i].high - c[i - 1].close), Math.abs(c[i].low - c[i - 1].close)));
  let a = tr.slice(0, n).reduce((x, y) => x + y) / n; for (let i = n; i < tr.length; i++) a = a + (tr[i] - a) / n; return a;
}

describe('canonical formulas', () => {
  const rows = walk(200); const v = closesOf(rows);
  const { candles } = normaliseCandles(rows, '4h', Date.UTC(2030, 0, 1));
  it('EMA: SMA seed, k = 2/(n+1), first value at index n-1', () => {
    const e = emaSeries(v, 12);
    expect(e[10]).toBeNull();
    close(e[11], v.slice(0, 12).reduce((a, b) => a + b) / 12);
    close(e[199], refEma(v, 12));
  });
  it('MACD: line = EMA12-EMA26, signal = EMA9 of the line (SMA seed), histogram = line - signal', () => {
    const m = macdSeries(v);
    expect(m.line[24]).toBeNull(); expect(m.line[25]).not.toBeNull();
    expect(m.signal[32]).toBeNull(); expect(m.signal[33]).not.toBeNull();
    close(m.line[199], refEma(v, 12) - refEma(v, 26));
    close(m.signal[199], refEma(m.line.slice(25), 9));
    close(m.hist[199], m.line[199] - m.signal[199]);
  });
  it('Bollinger: population SD (divide by n), %B and bandwidth', () => {
    const b = bollingerSeries(v);
    const w = v.slice(180, 200); const mean = w.reduce((a, x) => a + x) / 20; const sd = Math.sqrt(w.reduce((a, x) => a + (x - mean) ** 2, 0) / 20);
    close(b.mid[199], mean); close(b.upper[199], mean + 2 * sd); close(b.lower[199], mean - 2 * sd);
    close(b.pos[199], (v[199] - (mean - 2 * sd)) / (4 * sd)); close(b.width[199], (4 * sd) / mean);
    const flat = bollingerSeries(new Array(25).fill(100)); expect(flat.pos[24]).toBeNull();   // zero-width band: undefined, not 0.5
  });
  it('ATR: Wilder smoothing (not the V4 simple mean)', () => {
    const a = atrSeries(candles);
    expect(a[13]).toBeNull(); expect(a[14]).not.toBeNull();
    close(a[199], refAtrWilder(candles, 14));
    const tr = candles.slice(1).map((c, i) => Math.max(c.high - c.low, Math.abs(c.high - candles[i].close), Math.abs(c.low - candles[i].close)));
    const simple = tr.slice(-14).reduce((x, y) => x + y) / 14;
    expect(Math.abs(a[199] - simple)).toBeGreaterThan(0);   // documents the deliberate difference from V4
  });
  it('RSI: Wilder; monotonic rise = 100, flat = 50', () => {
    expect(rsiSeries([...Array(30).keys()].map((i) => 100 + i))[29]).toBe(100);
    expect(rsiSeries(new Array(30).fill(5))[29]).toBe(50);
    const r = rsiSeries(v)[199]; expect(r).toBeGreaterThan(0); expect(r).toBeLessThan(100);
  });
  it('Momentum 10: price difference and ROC%', () => {
    const m = momentumSeries(v);
    expect(m.mom[9]).toBeNull(); close(m.mom[199], v[199] - v[189]); close(m.roc[199], (v[199] / v[189] - 1) * 100);
  });
  it('Realised volatility 20: population SD of 20 log returns x 100', () => {
    const rv = realisedVolSeries(v);
    expect(rv[19]).toBeNull();
    const lr = []; for (let i = 180; i <= 199; i++) lr.push(Math.log(v[i] / v[i - 1]));
    const m = lr.reduce((a, b) => a + b) / 20;
    close(rv[199], Math.sqrt(lr.reduce((a, b) => a + (b - m) ** 2, 0) / 20) * 100);
  });
  it('insufficient history: null, never fabricated; minimums documented', () => {
    const s = computeSeries(normaliseCandles(walk(20), '4h', Date.UTC(2030, 0, 1)).candles);
    expect(s.macd_signal.every((x) => x === null)).toBe(true);
    expect(s.ema26.every((x) => x === null)).toBe(true);
    expect(s.rv20.every((x) => x === null)).toBe(true);
    expect(TECH_MIN_CANDLES).toMatchObject({ ema26: 26, macd_signal: 34, atr14: 15, rv20: 21 });
  });
  it('deterministic: the same candles give identical series', () => {
    expect(JSON.stringify(computeSeries(candles))).toBe(JSON.stringify(computeSeries(candles)));
  });
});

describe('snapshot', () => {
  const t0 = Date.UTC(2026, 9, 1);
  it('uses closed candles only (the forming candle and later ones are never read)', () => {
    const rows = walk(50, { t0 }); const asOf = t0 + 40 * 4 * H + 3 * H;   // inside candle 40
    const { candles } = normaliseCandles(rows, '4h', asOf);
    expect(candles.length).toBe(40);
    expect(candles.at(-1).close_ts).toBeLessThanOrEqual(asOf);
  });
  it('drops invalid rows and duplicates, keeps at most the window', () => {
    const rows = walk(260, { t0 }); rows.push({ ...rows[5] }); rows.push({ t: t0 + 999 * H, o: 'x', h: '1', l: '2', c: '1' });
    const r = normaliseCandles(rows, '4h', Date.UTC(2030, 0, 1));
    expect(r.candles.length).toBe(TECH_WINDOW); expect(r.invalid).toBe(1);
  });
  it('provenance, freshness and labels; same input -> same id and hash', async () => {
    const rows = walk(220, { t0 }); const asOf = t0 + 220 * 4 * H + 60e3;
    const a = await buildSnapshot({ asset: 'BTC', tf: '4h', rows, asOfTs: asOf, nowTs: asOf });
    const b = await buildSnapshot({ asset: 'BTC', tf: '4h', rows, asOfTs: asOf, nowTs: asOf });
    const s = a.snapshot;
    expect(s).toMatchObject({ asset: 'BTC', timeframe: '4h', status: 'ok', calc_version: 'tech-1.0.0', latest_close_ts: t0 + 220 * 4 * H });
    expect(s.source).toMatch(/hyperliquid/);
    expect(s.quality).toMatchObject({ n_candles: 200, freshness: 'fresh', gaps: 0, unavailable_indicators: [] });
    expect(s.hash).toBe(b.snapshot.hash); expect(s.snapshot_id).toBe(b.snapshot.snapshot_id);
    for (const k of ['ema12', 'ema26', 'macd', 'macd_signal', 'macd_hist', 'bb_upper', 'bb_mid', 'bb_lower', 'atr14', 'momentum10', 'rv20_pct']) expect(Number.isFinite(s.values[k])).toBe(true);
    expect(['bullish', 'bearish', 'mixed', 'neutral']).toContain(s.interpretation.trend.direction);
    expect(s.interpretation.agreement.correlated_group).toEqual(['ema_trend', 'macd', 'momentum10']);
    expect(s.interpretation.atr.basis).toMatch(/not direction/);
    expect(s.interpretation.bollinger.note).toMatch(/never an automatic reversal/);
  });
  it('stale and expired relative to the as-of time; no candles -> unavailable with reason', async () => {
    const rows = walk(220, { t0 }); const lastClose = t0 + 220 * 4 * H;
    expect((await buildSnapshot({ asset: 'BTC', tf: '4h', rows, asOfTs: lastClose + 4 * H, nowTs: lastClose + 4 * H })).snapshot.status).toBe('ok');   // one interval old: fresh
    const st = await buildSnapshot({ asset: 'BTC', tf: '4h', rows, asOfTs: lastClose + 9 * H, nowTs: lastClose + 9 * H });
    expect(st.snapshot.status).toBe('stale');
    expect((await buildSnapshot({ asset: 'BTC', tf: '4h', rows, asOfTs: lastClose + 20 * H, nowTs: lastClose + 20 * H })).snapshot.status).toBe('expired');
    const u = await buildSnapshot({ asset: 'BTC', tf: '4h', rows: null, asOfTs: lastClose, fetchError: 'timeout' });
    expect(u.snapshot).toMatchObject({ status: 'unavailable', reason: 'timeout', values: null, snapshot_id: null });
  });
  it('a short history reports the unavailable indicators instead of inventing them', async () => {
    const rows = walk(25, { t0 }); const asOf = t0 + 25 * 4 * H;
    const { snapshot } = await buildSnapshot({ asset: 'ETH', tf: '4h', rows, asOfTs: asOf, nowTs: asOf });
    expect(snapshot.values.ema26).toBeNull(); expect(snapshot.values.macd_signal).toBeNull();
    expect(snapshot.quality.unavailable_indicators).toEqual(['ema26', 'macd', 'macd_signal']);
    expect(snapshot.interpretation.trend.direction).toBe('unavailable');
    expect(snapshot.interpretation.agreement.state).toBe('unavailable');
  });
  it('agreement: aligned only when EMA trend, MACD histogram and momentum share a sign', () => {
    const up = computeSeries(normaliseCandles(walk(200, { drift: 0.004, seed: 3 }), '4h', Date.UTC(2030, 0, 1)).candles);
    const it = interpret(up, 199);
    expect(it.trend.direction).toBe('bullish');
    if (it.agreement.components.macd_hist === 1 && it.agreement.components.momentum10 === 1) expect(it.agreement.state).toBe('aligned_bullish');
    else expect(['mixed', 'conflicting']).toContain(it.agreement.state);
  });
});

describe('candle read and route', () => {
  const t0 = Date.UTC(2026, 9, 1);
  const okFetch = (rows) => async (url, init) => { okFetch.last = { url, body: JSON.parse(init.body) }; return { ok: true, status: 200, text: async () => JSON.stringify(rows) }; };
  it('requests an interval-aligned window from the existing public source; errors are codes, never throws', async () => {
    const f = okFetch(walk(10, { t0 }));
    const end = t0 + 300 * 4 * H + 123;
    const r = await fetchCandles('BTC', '4h', end, f);
    expect(r.error).toBeNull();
    expect(okFetch.last.url).toBe('https://api.hyperliquid.xyz/info');
    expect(okFetch.last.body).toEqual({ type: 'candleSnapshot', req: { coin: 'BTC', interval: '4h', startTime: t0 + 300 * 4 * H - 202 * 4 * H, endTime: end } });
    expect((await fetchCandles('BTC', '4h', end, async () => ({ ok: false, status: 429 }))).error).toBe('http_429');
    expect((await fetchCandles('BTC', '4h', end, async () => { throw new Error('x'); })).error).toBe('fetch_failed');
    expect((await fetchCandles('BTC', '4h', end, async () => ({ ok: true, text: async () => '{"a":1}' }))).error).toBe('unexpected_format');
    expect((await fetchCandles('BTC', '2h', end, f)).error).toBe('unsupported_timeframe');
  });
  it('GET /api/technical validates input and returns snapshot + chart series; other methods 405', async () => {
    const now = t0 + 220 * 4 * H + 60e3;
    const res = await handleTechnicalRoute(new Request('https://w/api/technical?asset=eth&tf=4h'), {}, new URL('https://w/api/technical?asset=eth&tf=4h'), {}, { fetchImpl: okFetch(walk(220, { t0 })), nowTs: now });
    const b = await res.json();
    expect(b.ok).toBe(true); expect(b.snapshot.asset).toBe('ETH'); expect(b.series.t.length).toBe(120); expect(b.series.macd_hist.length).toBe(120);
    expect(b.method.params).toMatchObject({ ema_fast: 12, ema_slow: 26, macd_signal: 9, bb_period: 20, bb_k: 2, atr_period: 14, momentum_period: 10, vol_period: 20 });
    expect((await handleTechnicalRoute(new Request('https://w/api/technical?asset=DOGE'), {}, new URL('https://w/api/technical?asset=DOGE'), {})).status).toBe(400);
    expect((await handleTechnicalRoute(new Request('https://w/api/technical', { method: 'POST' }), {}, new URL('https://w/api/technical'), {})).status).toBe(405);
    expect(await handleTechnicalRoute(new Request('https://w/api/other'), {}, new URL('https://w/api/other'), {})).toBeNull();
    expect(Object.keys(TECH_TIMEFRAMES)).toEqual(['1h', '4h', '1d']);
  });
});
