// CryptoPulse Global Market Intelligence: explainable indicators built from normalised CMC data (cmc-intel-0.1).
//
// DESCRIPTIVE ONLY. These indicators explain the current market environment. They are not predictions, they are not inputs to
// any CryptoPulse model, selection, calibration or V2 GLM decision (Sentiment V3 reads a few of them as proposed sources, OD-26:
// sentiment-v3/engine.js), and none has been validated as predictive. Every label band
// below is a PRESENTATION CONVENTION (CMC_INTEL_BANDS, versioned) chosen for readability, not a tested threshold; each indicator
// returns its formula, inputs, source and observation timestamp so the reading can be audited and recomputed.

import { round } from './normalise.js';

export const CMC_INTEL_VERSION = 'cmc-intel-0.1';
export const CMC_TRACKED_ASSETS = Object.freeze([{ id: 1, symbol: 'BTC' }, { id: 1027, symbol: 'ETH' }, { id: 1975, symbol: 'LINK' }]);
export const CMC_INTEL_BANDS = Object.freeze({
  status: 'presentation convention, not validated',
  flat_pct: 0.5,             // |24 h change| below this (percent) reads "flat"
  dominance_flat_pp: 0.1,    // |BTC dominance change| below this (percentage points) reads "stable"
  breadth_broad: 0.65,       // share of advancers (or decliners) at or above this reads "broad"
  relative_inline_pp: 1.0,   // asset minus market within +-1 pp reads "in line"
  spread_consistent_bps: 25, // CMC aggregate vs single-venue price within 25 bps reads "consistent"
  vol_change_ratio: 1.25,    // 7 d realised vol / 30 d realised vol above (below 1/x) reads rising (falling)
});

const median = (xs) => { const s = xs.filter(Number.isFinite).sort((a, b) => a - b); if (!s.length) return null; const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const stdev = (xs) => { const s = xs.filter(Number.isFinite); if (s.length < 2) return null; const mu = s.reduce((a, b) => a + b, 0) / s.length; return Math.sqrt(s.reduce((a, b) => a + (b - mu) ** 2, 0) / (s.length - 1)); };
const dirLabel = (v, flat) => (v == null ? 'unavailable' : v > flat ? 'up' : v < -flat ? 'down' : 'flat');
const B = CMC_INTEL_BANDS;

function ind(id, label, value, extra) {
  return { id, label, value, ...extra, version: CMC_INTEL_VERSION };
}

// Universe for breadth: top 100 by market cap, stablecoins excluded (their ~0 % moves would dilute breadth).
export function breadthUniverse(listings) {
  return (listings && Array.isArray(listings.assets) ? listings.assets : []).filter((a) => !a.stablecoin && a.pct_24h != null);
}

export function globalPulse(g) {
  const v = g ? g.total_market_cap_change_24h_pct : null;
  return ind('global_pulse', 'Global market pulse (24 h)', round(v, 2), {
    state: dirLabel(v, B.flat_pct), unit: '%',
    formula: 'total_market_cap vs total_market_cap 24 h earlier, in percent (CMC field total_market_cap_yesterday_percentage_change)',
    inputs: { total_market_cap: g?.total_market_cap ?? null, total_market_cap_yesterday: g?.total_market_cap_yesterday ?? null },
    source: 'CMC /v1/global-metrics/quotes/latest', observed_ts: g?.observed_ts ?? null });
}

export function dominanceMonitor(g, listings) {
  const uni = breadthUniverse(listings);
  const btc = uni.find((a) => a.id === 1);
  const altMed = median(uni.filter((a) => a.id !== 1).map((a) => a.pct_24h));
  const dpp = g ? g.btc_dominance_change_pp : null;
  let leadership = 'unavailable';
  if (dpp != null && btc && altMed != null) {
    if (dpp > B.dominance_flat_pp && btc.pct_24h > altMed) leadership = 'btc_led';
    else if (dpp < -B.dominance_flat_pp && btc.pct_24h < altMed) leadership = 'alt_led';
    else leadership = 'mixed';
  }
  return ind('btc_dominance', 'BTC dominance', round(g?.btc_dominance ?? null, 2), {
    unit: '%', change_pp: round(dpp, 2), state: dpp == null ? 'unavailable' : dpp > B.dominance_flat_pp ? 'rising' : dpp < -B.dominance_flat_pp ? 'falling' : 'stable',
    leadership, btc_pct_24h: round(btc?.pct_24h ?? null, 2), alt_median_pct_24h: round(altMed, 2),
    formula: 'change_pp = btc_dominance - btc_dominance_yesterday; leadership = btc_led if change_pp > band AND BTC 24 h % > median 24 h % of the other top-100 non-stablecoins; alt_led if the reverse; else mixed',
    source: 'CMC /v1/global-metrics/quotes/latest + /v1/cryptocurrency/listings/latest', observed_ts: g?.observed_ts ?? null });
}

export function marketBreadth(listings) {
  const uni = breadthUniverse(listings);
  const n = uni.length;
  const up = uni.filter((a) => a.pct_24h > 0).length, down = uni.filter((a) => a.pct_24h < 0).length;
  const up7 = uni.filter((a) => a.pct_7d != null && a.pct_7d > 0).length, n7 = uni.filter((a) => a.pct_7d != null).length;
  const share = n ? up / n : null;
  const state = share == null ? 'unavailable' : share >= B.breadth_broad ? 'broad_advance' : (n ? down / n : 0) >= B.breadth_broad ? 'broad_decline' : 'mixed';
  return ind('market_breadth', 'Market breadth (top 100 ex-stablecoins, 24 h)', share == null ? null : round(share, 3), {
    unit: 'share of advancers', state, n, advancers: up, decliners: down, unchanged: n - up - down,
    median_pct_24h: round(median(uni.map((a) => a.pct_24h)), 2),
    advancers_7d_share: n7 ? round(up7 / n7, 3) : null,
    formula: 'advancers = count(percent_change_24h > 0) / n over CMC top 100 by market cap excluding assets tagged stablecoin',
    source: 'CMC /v1/cryptocurrency/listings/latest (limit 100)', observed_ts: listings?.observed_ts ?? null });
}

export function largeVsBroad(listings) {
  const uni = breadthUniverse(listings).filter((a) => a.rank != null).sort((a, b) => a.rank - b.rank);
  const large = uni.slice(0, 10), broad = uni.slice(10);
  const ml = median(large.map((a) => a.pct_24h)), mb = median(broad.map((a) => a.pct_24h));
  const spread = ml != null && mb != null ? ml - mb : null;
  return ind('large_vs_broad', 'Large caps vs broader market (24 h)', round(spread, 2), {
    unit: 'pp', state: spread == null ? 'unavailable' : spread > B.relative_inline_pp ? 'large_caps_lead' : spread < -B.relative_inline_pp ? 'broad_market_leads' : 'in_line',
    large_median_pct_24h: round(ml, 2), broad_median_pct_24h: round(mb, 2), n_large: large.length, n_broad: broad.length,
    formula: 'median 24 h % of the 10 largest non-stablecoins minus median 24 h % of the next ones in the top 100',
    source: 'CMC /v1/cryptocurrency/listings/latest', observed_ts: listings?.observed_ts ?? null });
}

export function concentration(g, listings) {
  const top = (listings?.assets || []).filter((a) => a.rank != null && a.market_cap != null).sort((a, b) => a.rank - b.rank).slice(0, 10);
  const total = g?.total_market_cap ?? null;
  const share = total && top.length === 10 ? top.reduce((s, a) => s + a.market_cap, 0) / total : null;
  return ind('concentration', 'Market concentration (top 10 share)', round(share, 4), {
    unit: 'share of total market cap', top10: top.map((a) => a.symbol),
    formula: 'sum(market_cap of CMC ranks 1-10) / total_market_cap (stablecoins included, as in the CMC total)',
    source: 'CMC listings + global metrics', observed_ts: g?.observed_ts ?? null });
}

export function coMovement(listings) {
  const xs = breadthUniverse(listings).map((a) => a.pct_24h);
  const sd = stdev(xs);
  const up = xs.filter((x) => x > 0).length, n = xs.length;
  const sameSide = n ? Math.max(up, n - up) / n : null;
  return ind('co_movement', 'Are assets moving together? (24 h)', round(sameSide, 3), {
    unit: 'share on the majority side', dispersion_pp: round(sd, 2),
    state: sameSide == null ? 'unavailable' : sameSide >= B.breadth_broad ? 'moving_together' : 'diverging',
    formula: 'share of top-100 non-stablecoins whose 24 h change has the majority sign; dispersion = cross-sectional standard deviation of 24 h % changes',
    source: 'CMC /v1/cryptocurrency/listings/latest', observed_ts: listings?.observed_ts ?? null });
}

// Realised volatility of total market cap from daily history (log returns): last 7 d vs the 30 d window.
export function volatilityTrend(history) {
  const pts = (history?.points || []).filter((p) => p.total_market_cap > 0);
  const rets = [];
  for (let i = 1; i < pts.length; i++) rets.push(Math.log(pts[i].total_market_cap / pts[i - 1].total_market_cap) * 100);
  const v30 = stdev(rets.slice(-30)), v7 = stdev(rets.slice(-7));
  const ratio = v30 && v7 != null ? v7 / v30 : null;
  return ind('volatility_trend', 'Market volatility trend', round(ratio, 2), {
    unit: '7 d / 30 d realised vol ratio', vol_7d_pct: round(v7, 2), vol_30d_pct: round(v30, 2), n_returns: rets.length,
    state: ratio == null ? 'unavailable' : ratio > B.vol_change_ratio ? 'rising' : ratio < 1 / B.vol_change_ratio ? 'falling' : 'stable',
    formula: 'stdev of daily log changes of total market cap: last 7 vs last 30 (percent)',
    source: 'CMC /v1/global-metrics/quotes/historical (daily)', observed_ts: pts.length ? pts[pts.length - 1].ts : null });
}

export function change7d(history) {
  const pts = (history?.points || []).filter((p) => p.total_market_cap > 0);
  if (pts.length < 8) return null;
  const last = pts[pts.length - 1], prev = pts[pts.length - 8];
  return (last.total_market_cap / prev.total_market_cap - 1) * 100;
}

// Rule-based description of the market regime. No probability and no confidence figure exists: the rule is shown instead.
export function marketRegime({ pulse, breadth, volatility, fearGreed, history }) {
  const c7 = change7d(history);
  const s = breadth?.value;
  const votes = [];
  if (pulse?.state === 'up') votes.push(1); else if (pulse?.state === 'down') votes.push(-1); else if (pulse?.state === 'flat') votes.push(0);
  if (c7 != null) votes.push(c7 > B.flat_pct ? 1 : c7 < -B.flat_pct ? -1 : 0);
  if (s != null) votes.push(breadth.state === 'broad_advance' ? 1 : breadth.state === 'broad_decline' ? -1 : 0);
  const score = votes.length ? votes.reduce((a, b) => a + b, 0) : null;
  let state = 'unavailable';
  if (votes.length >= 2) state = score >= 2 ? 'risk_on' : score <= -2 ? 'risk_off' : 'neutral_mixed';
  return ind('market_regime', 'Market regime (rule-based description)', state, {
    votes: { pulse_24h: pulse?.state ?? 'unavailable', change_7d_pct: round(c7, 2), breadth: breadth?.state ?? 'unavailable' },
    context: { fear_greed: fearGreed?.value ?? null, fear_greed_class: fearGreed?.classification ?? null, volatility: volatility?.state ?? 'unavailable' },
    confidence: null, confidence_note: 'No confidence figure is produced: the regime is a deterministic description, not a model output.',
    formula: 'three votes (+1/0/-1): 24 h market-cap direction, 7 d market-cap direction (daily history), 24 h breadth state; sum >= 2 risk_on, <= -2 risk_off, else neutral_mixed; at least 2 votes required. Fear & Greed and volatility are shown as context and do not vote.',
    source: 'CMC global metrics (latest + historical) and listings', observed_ts: pulse?.observed_ts ?? null });
}

// Cross-market confirmation for one tracked asset: its 24 h move vs the global market and vs the breadth median, and its
// CMC aggregate price vs the single-venue price CryptoPulse already reads (Hyperliquid).
export function assetVsMarket(asset, g, breadth, venue) {
  if (!asset) return null;
  const mkt = g?.total_market_cap_change_24h_pct ?? null;
  const rel = asset.pct_24h != null && mkt != null ? asset.pct_24h - mkt : null;
  const relMed = asset.pct_24h != null && breadth?.median_pct_24h != null ? asset.pct_24h - breadth.median_pct_24h : null;
  const aDir = dirLabel(asset.pct_24h, B.flat_pct), mDir = dirLabel(mkt, B.flat_pct);
  const spreadBps = venue && venue.price > 0 && asset.price > 0 ? (venue.price / asset.price - 1) * 1e4 : null;
  return {
    id: asset.id, symbol: asset.symbol, name: asset.name, rank: asset.rank, price: asset.price, market_cap: asset.market_cap,
    volume_24h: asset.volume_24h, pct_1h: round(asset.pct_1h, 2), pct_24h: round(asset.pct_24h, 2), pct_7d: round(asset.pct_7d, 2),
    observed_ts: asset.last_updated_ts,   // only fields the dashboard uses are published (no circulating supply etc.)
    relative_to_market_pp: round(rel, 2), relative_to_breadth_median_pp: round(relMed, 2),
    relative_state: rel == null ? 'unavailable' : rel > B.relative_inline_pp ? 'outperforming' : rel < -B.relative_inline_pp ? 'underperforming' : 'in_line',
    divergence: aDir !== 'unavailable' && mDir !== 'unavailable' && aDir !== 'flat' && mDir !== 'flat' && aDir !== mDir,
    venue: venue ? { source: venue.source, price: venue.price, observed_ts: venue.observed_ts, spread_bps: round(spreadBps, 1),
      state: spreadBps == null ? 'unavailable' : Math.abs(spreadBps) <= B.spread_consistent_bps ? 'consistent' : 'venue_specific_deviation' } : null,
    formula: 'relative_to_market_pp = asset 24 h % - total market cap 24 h %; divergence = asset and market moved in opposite directions (both beyond the flat band); spread_bps = (venue price / CMC aggregate price - 1) x 10,000',
  };
}

export function topMovers(listings, n = 5) {
  const uni = breadthUniverse(listings);
  const slim = (a) => ({ id: a.id, symbol: a.symbol, name: a.name, rank: a.rank, price: a.price, pct_24h: round(a.pct_24h, 2), market_cap: a.market_cap });
  const sorted = [...uni].sort((a, b) => b.pct_24h - a.pct_24h);
  return { universe: 'CMC top 100 by market cap, stablecoins excluded', n_universe: uni.length,
    gainers: sorted.slice(0, n).map(slim), losers: sorted.slice(-n).reverse().map(slim),
    note: 'Computed from the top-100 listing already fetched (no extra credits). The dedicated gainers/losers endpoint is not available on this API plan.' };
}

export function buildMarketIntelligence({ global, listings, fearGreed, altSeason, cmc100, history }) {
  const pulse = globalPulse(global);
  const breadth = marketBreadth(listings);
  const volatility = volatilityTrend(history);
  return {
    version: CMC_INTEL_VERSION, bands: CMC_INTEL_BANDS,
    indicators: {
      global_pulse: pulse, btc_dominance: dominanceMonitor(global, listings), market_breadth: breadth, large_vs_broad: largeVsBroad(listings),
      concentration: concentration(global, listings), co_movement: coMovement(listings), volatility_trend: volatility,
      market_regime: marketRegime({ pulse, breadth, volatility, fearGreed, history }),
    },
    sentiment: { fear_greed: fearGreed || null, altcoin_season: altSeason || null, cmc100: cmc100 || null },
  };
}
