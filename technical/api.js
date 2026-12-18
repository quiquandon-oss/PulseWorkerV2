// GET /api/technical?asset=BTC|ETH|LINK&tf=1h|4h|1d — deterministic technical snapshot + chart series for the dashboard.
// Read-only: one bounded candle read (existing public source), nothing written, edge-cached 5 minutes. Not a GLM call.
import { TECH_ASSETS, TECH_TIMEFRAMES, buildSnapshot, chartSeries, TECH_RULES, TECH_RULES_VERSION } from './snapshot.js';
import { fetchCandles } from './candles.js';
import { TECH_PARAMS, TECH_CALC_VERSION, TECH_MIN_CANDLES } from './indicators.js';
import { handleCryptoEtfRoute } from '../cryptoetf/api.js';

const JSON_HEADERS = { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300' };

export async function technicalView({ asset, tf, nowTs = Date.now(), fetchImpl = fetch, points = 120 }) {
  const r = await fetchCandles(asset, tf, nowTs, fetchImpl);
  const { snapshot, series } = await buildSnapshot({ asset, tf, rows: r.rows, asOfTs: nowTs, nowTs, calcTs: nowTs, fetchError: r.error });
  return { ok: true, snapshot, series: chartSeries(series, points),
    method: { calc_version: TECH_CALC_VERSION, rules_version: TECH_RULES_VERSION, params: TECH_PARAMS, min_candles: TECH_MIN_CANDLES, rules: TECH_RULES,
      doc: 'PulseWorkerV2 docs/TECHNICAL_INDICATORS_AND_GLM_LEARNING.md' } };
}

export async function handleTechnicalRoute(request, env, url, corsHeaders = {}, { fetchImpl = fetch, nowTs = Date.now() } = {}) {
  const cryptoEtfRoute = await handleCryptoEtfRoute(request, env, url, corsHeaders, { fetchImpl, nowTs });
  if (cryptoEtfRoute) return cryptoEtfRoute;
  if (url.pathname !== '/api/technical') return null;
  if (request.method !== 'GET') return new Response(JSON.stringify({ ok: false, error: 'method not allowed' }), { status: 405, headers: { ...corsHeaders, ...JSON_HEADERS } });
  const asset = String(url.searchParams.get('asset') || 'BTC').toUpperCase();
  const tf = String(url.searchParams.get('tf') || '4h').toLowerCase();
  if (!TECH_ASSETS.includes(asset) || !TECH_TIMEFRAMES[tf]) {
    return new Response(JSON.stringify({ ok: false, error: 'asset must be BTC, ETH or LINK; tf must be 1h, 4h or 1d' }), { status: 400, headers: { ...corsHeaders, ...JSON_HEADERS } });
  }
  const key = `${url.origin}/api/technical?asset=${asset}&tf=${tf}`;
  try {
    const edge = typeof caches !== 'undefined' && caches.default ? caches.default : null;
    const cacheKey = new Request(key, { method: 'GET' });
    if (edge) { const hit = await edge.match(cacheKey); if (hit) return new Response(hit.body, { headers: { ...corsHeaders, ...JSON_HEADERS, 'X-Tech-Cache': 'edge' } }); }
    const body = JSON.stringify(await technicalView({ asset, tf, nowTs, fetchImpl }));
    if (edge) { try { await edge.put(cacheKey, new Response(body, { headers: JSON_HEADERS })); } catch (_e) { /* best effort */ } }
    return new Response(body, { headers: { ...corsHeaders, ...JSON_HEADERS } });
  } catch (e) {
    return new Response(JSON.stringify({ ok: false, error: 'technical data unavailable', detail: String((e && e.message) || e).slice(0, 160) }),
      { status: 503, headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
  }
}
