// Bounded candle read from the existing public Hyperliquid source (no key, no new provider, no scheduler, nothing stored).
// One POST per (asset, timeframe), time-capped, size-capped, never retried in a loop; a failure returns an error code and
// the snapshot is marked unavailable. Memoised per isolate for 5 minutes (real fetch only).
import { TECH_TIMEFRAMES, TECH_WINDOW } from './snapshot.js';

export const TECH_FETCH_LIMITS = Object.freeze({ timeoutMs: 8000, maxBytes: 256 * 1024, memoMs: 5 * 60e3 });
const memo = new Map();

export async function fetchCandles(asset, tf, endTs, fetchImpl = fetch) {
  const iv = TECH_TIMEFRAMES[tf];
  if (!iv) return { rows: null, error: 'unsupported_timeframe' };
  // startTime aligned to the interval so the same cutoff always requests the same candles (+2 for the forming candle)
  const end = Math.floor(endTs / iv) * iv;
  const start = end - (TECH_WINDOW + 2) * iv;
  const real = typeof fetch === 'function' && fetchImpl === fetch;
  const key = `${asset}|${tf}|${end}`;
  if (real) { const m = memo.get(key); if (m && Date.now() - m.at < TECH_FETCH_LIMITS.memoMs) return m.result; }
  const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = ctl ? setTimeout(() => ctl.abort(), TECH_FETCH_LIMITS.timeoutMs) : null;
  let result;
  try {
    const r = await fetchImpl('https://api.hyperliquid.xyz/info', { method: 'POST', signal: ctl?.signal, headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'candleSnapshot', req: { coin: asset, interval: tf, startTime: start, endTime: endTs } }) });
    if (!r || !r.ok) result = { rows: null, error: `http_${r ? r.status : 'none'}` };
    else {
      const text = await r.text();
      if (text.length > TECH_FETCH_LIMITS.maxBytes) result = { rows: null, error: 'too_large' };
      else {
        let rows = null;
        try { rows = JSON.parse(text); } catch { rows = null; }
        result = Array.isArray(rows) ? { rows, error: null } : { rows: null, error: 'unexpected_format' };
      }
    }
  } catch (e) {
    result = { rows: null, error: e?.name === 'AbortError' ? 'timeout' : 'fetch_failed' };
  } finally { if (timer) clearTimeout(timer); }
  if (real && result.rows) { memo.set(key, { at: Date.now(), result }); if (memo.size > 30) memo.delete(memo.keys().next().value); }
  return result;
}
