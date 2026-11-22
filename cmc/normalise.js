// Normalisation and validation of CoinMarketCap responses (cmc-norm-1). Pure functions, no I/O.
//
// Each function takes the `data` field of a CMC response and returns { value, issues }. A field that is missing, null or
// not a finite number becomes null and is listed in `issues`; it is never replaced by 0 or by an estimate. A record without
// a usable identifier or timestamp is dropped (also listed). Only the fields CryptoPulse displays or derives from are kept
// (CMC licence: integrated, derived use; no bulk re-publication of raw responses).

export const CMC_NORM_VERSION = 'cmc-norm-1';

const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
export function fnum(v) { if (v == null || v === '' || typeof v === 'boolean') return null; const n = Number(v); return Number.isFinite(n) ? n : null; }
export function fts(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'number' || /^\d+$/.test(String(v))) { const n = Number(v); const ms = n < 1e12 ? n * 1000 : n; return Number.isFinite(ms) && ms > 0 ? ms : null; }
  const t = Date.parse(String(v)); return Number.isFinite(t) ? t : null;
}
function pick(src, map, issues, ctx) {
  const out = {};
  for (const [k, path] of Object.entries(map)) {
    let v = src;
    for (const p of path.split('.')) v = isObj(v) ? v[p] : undefined;
    out[k] = fnum(v);
    if (out[k] == null) issues.push(`${ctx}${k}: missing or not numeric`);
  }
  return out;
}

export function normGlobal(data) {
  const issues = [];
  if (!isObj(data) || !isObj(data.quote) || !isObj(data.quote.USD)) return { value: null, issues: ['global: unexpected shape (no quote.USD)'] };
  const observed = fts(data.last_updated) ?? fts(data.quote.USD.last_updated);
  if (observed == null) issues.push('global: last_updated missing');
  const v = {
    observed_ts: observed,
    ...pick(data, { btc_dominance: 'btc_dominance', btc_dominance_yesterday: 'btc_dominance_yesterday', eth_dominance: 'eth_dominance',
      active_cryptocurrencies: 'active_cryptocurrencies', active_exchanges: 'active_exchanges', active_market_pairs: 'active_market_pairs' }, issues, 'global.'),
    ...pick(data.quote.USD, { total_market_cap: 'total_market_cap', total_market_cap_yesterday: 'total_market_cap_yesterday',
      total_market_cap_change_24h_pct: 'total_market_cap_yesterday_percentage_change', total_volume_24h: 'total_volume_24h',
      total_volume_change_24h_pct: 'total_volume_24h_yesterday_percentage_change', altcoin_market_cap: 'altcoin_market_cap',
      stablecoin_market_cap: 'stablecoin_market_cap', defi_market_cap: 'defi_market_cap', derivatives_volume_24h: 'derivatives_volume_24h' }, issues, 'global.USD.'),
  };
  // Derived here, not taken from CMC's *_24h_percentage_change, so the unit is explicit: percentage POINTS.
  v.btc_dominance_change_pp = v.btc_dominance != null && v.btc_dominance_yesterday != null ? round(v.btc_dominance - v.btc_dominance_yesterday, 4) : null;
  if (v.total_market_cap != null && v.total_market_cap <= 0) { issues.push('global: non-positive total_market_cap'); v.total_market_cap = null; }
  return { value: v, issues };
}

export function normListings(data) {
  const issues = [];
  if (!Array.isArray(data)) return { value: null, issues: ['listings: not an array'] };
  const assets = [];
  for (const c of data) {
    if (!isObj(c) || fnum(c.id) == null || typeof c.symbol !== 'string') { issues.push('listings: record without id/symbol dropped'); continue; }
    const q = isObj(c.quote) && isObj(c.quote.USD) ? c.quote.USD : null;
    if (!q) { issues.push(`listings: ${c.id} has no USD quote, dropped`); continue; }
    const iss = [];
    const a = {
      id: Number(c.id), symbol: c.symbol.slice(0, 20), name: String(c.name || '').slice(0, 60), slug: String(c.slug || '').slice(0, 60),
      rank: fnum(c.cmc_rank), stablecoin: Array.isArray(c.tags) && c.tags.includes('stablecoin'),
      ...pick(q, { price: 'price', market_cap: 'market_cap', volume_24h: 'volume_24h', pct_1h: 'percent_change_1h', pct_24h: 'percent_change_24h',
        pct_7d: 'percent_change_7d', pct_30d: 'percent_change_30d', market_cap_dominance: 'market_cap_dominance' }, iss, `listings.${c.symbol}.`),
      circulating_supply: fnum(c.circulating_supply),
      last_updated_ts: fts(q.last_updated) ?? fts(c.last_updated),
    };
    if (a.price == null) { issues.push(`listings: ${c.symbol} without price dropped`); continue; }
    issues.push(...iss);
    assets.push(a);
  }
  const ts = assets.map((a) => a.last_updated_ts).filter((t) => t != null);
  return { value: { observed_ts: ts.length ? Math.max(...ts) : null, n: assets.length, assets }, issues };
}

export function normFearGreed(data) {
  if (!isObj(data)) return { value: null, issues: ['fear_greed: unexpected shape'] };
  const value = fnum(data.value), ts = fts(data.update_time);
  const issues = [];
  if (value == null || value < 0 || value > 100) issues.push('fear_greed: value missing or outside 0-100');
  if (ts == null) issues.push('fear_greed: update_time missing');
  return { value: { observed_ts: ts, value: value != null && value >= 0 && value <= 100 ? value : null, classification: data.value_classification ? String(data.value_classification).slice(0, 40) : null }, issues };
}

export function normAltcoinSeason(data) {
  if (!isObj(data)) return { value: null, issues: ['altcoin_season: unexpected shape'] };
  const issues = [];
  const idx = fnum(data.altcoin_index);
  if (idx == null) issues.push('altcoin_season: altcoin_index missing');
  return { value: { observed_ts: fts(data.snapshot_time), index: idx, yearly_high: fnum(data.yearly_high), yearly_low: fnum(data.yearly_low),
    altcoin_market_cap: fnum(data.altcoin_marketcap) }, issues };
}

export function normCmc100(data) {
  if (!isObj(data)) return { value: null, issues: ['cmc100: unexpected shape'] };
  const issues = [];
  const v = fnum(data.value);
  if (v == null) issues.push('cmc100: value missing');
  return { value: { observed_ts: fts(data.last_update), value: v, change_24h_pct: fnum(data.value_24h_percentage_change),
    n_constituents: Array.isArray(data.constituents) ? data.constituents.length : null }, issues };
}

export function normAssetInfo(data) {
  if (!isObj(data)) return { value: null, issues: ['asset_info: unexpected shape'] };
  const out = {};
  for (const [id, c] of Object.entries(data)) {
    const rec = Array.isArray(c) ? c[0] : c;
    if (!isObj(rec)) continue;
    const logo = typeof rec.logo === 'string' && /^https:\/\/s2\.coinmarketcap\.com\//.test(rec.logo) ? rec.logo : null;
    out[id] = { id: Number(id), symbol: rec.symbol || null, name: rec.name || null, category: rec.category || null, logo,
      date_added_ts: fts(rec.date_added) };
  }
  return { value: { assets: out }, issues: [] };
}

export function normGlobalHistory(data) {
  if (!isObj(data) || !Array.isArray(data.quotes)) return { value: null, issues: ['global_history: no quotes array'] };
  const issues = [], points = [];
  for (const q of data.quotes) {
    const ts = fts(q && q.timestamp);
    const u = q && isObj(q.quote) && isObj(q.quote.USD) ? q.quote.USD : null;
    if (ts == null || !u) { issues.push('global_history: point without timestamp/USD dropped'); continue; }
    const mc = fnum(u.total_market_cap);
    if (mc == null) { issues.push('global_history: point without total_market_cap dropped'); continue; }
    points.push({ ts, total_market_cap: mc, total_volume_24h: fnum(u.total_volume_24h), btc_dominance: fnum(q.btc_dominance) });
  }
  points.sort((a, b) => a.ts - b.ts);
  return { value: { points }, issues };
}

export function normQuotesHistory(data, id) {
  // v2 historical by id returns { quotes: [...] } (single id) or { "<id>": { quotes } } (several ids)
  const rec = isObj(data) && Array.isArray(data.quotes) ? data : (isObj(data) && isObj(data[String(id)]) ? data[String(id)] : null);
  if (!rec || !Array.isArray(rec.quotes)) return { value: null, issues: [`quotes_history: no quotes for id ${id}`] };
  const issues = [], points = [];
  for (const q of rec.quotes) {
    const u = q && isObj(q.quote) && isObj(q.quote.USD) ? q.quote.USD : null;
    const ts = fts(u && u.timestamp) ?? fts(q && q.timestamp);
    const price = fnum(u && u.price);
    if (ts == null || price == null) { issues.push('quotes_history: point without timestamp/price dropped'); continue; }
    points.push({ ts, price, market_cap: fnum(u.market_cap), volume_24h: fnum(u.volume_24h) });
  }
  points.sort((a, b) => a.ts - b.ts);
  return { value: { id: Number(id), symbol: rec.symbol || null, points }, issues };
}

export function round(v, d = 2) { if (v == null || !Number.isFinite(v)) return null; const f = 10 ** d; return Math.round(v * f) / f; }
