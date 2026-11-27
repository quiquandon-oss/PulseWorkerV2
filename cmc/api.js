// CryptoPulse Global Market Intelligence: dataset service and read-only routes (docs/CMC_INTEGRATION_ARCHITECTURE.md).
//
//   GET /api/cmc/status            configuration (never the key), credit ceilings and usage, cache and provider health
//   GET /api/cmc/market            global regime, BTC dominance, breadth, concentration, top movers, Fear & Greed, Altcoin Season
//   GET /api/cmc/history?range=    total market cap + BTC price series (24H | 7D | 1M | 3M)
//   GET /api/cmc/assets            BTC / ETH / LINK vs the market, vs the venue price CryptoPulse already reads, + model context
//   GET /api/cmc/context?ts=       as-of CMC context for a research record (D1 only, never an upstream call, no look-ahead)
//
// Every dataset goes through getDataset(): isolate memo -> D1 snapshot within its TTL -> ONE allowlisted CMC request (credit
// ceilings checked first) -> on failure the last stored snapshot, labelled stale. The only scheduled caller is Sentiment V3
// (sentiment-v3/cycle.js, OD-26 2026-11-27: CMC is a V3-only model input); nothing here is read by a prediction, selection,
// calibration, V1/V2 sentiment or V2 GLM path. Responses carry only normalised,
// derived fields (CMC licence: integrated use, no redistribution of raw responses).

import { cmcConfig, cmcRequest, cmcClientState, redact, CMC_ENDPOINTS, CMC_ATTRIBUTION, CMC_PROVIDER, CMC_CLIENT_VERSION, CMC_DEFAULTS } from './client.js';
import { CMC_NORM_VERSION, normGlobal, normListings, normFearGreed, normAltcoinSeason, normCmc100, normAssetInfo, normGlobalHistory, normQuotesHistory } from './normalise.js';
import { buildMarketIntelligence, assetVsMarket, topMovers, marketBreadth, globalPulse, dominanceMonitor, CMC_TRACKED_ASSETS, CMC_INTEL_VERSION } from './intelligence.js';
import { latestSnapshot, snapshotAsOf, putSnapshot, pruneSnapshots, d1Budget, readUsage, latestSnapshotTimes } from './store.js';
import { readPredictionContext, windowCheck } from './prediction-context.js';

export const CMC_API_VERSION = 'cmc-api-1';
const MIN = 60e3, H = 60 * MIN;

export const CMC_RANGES = Object.freeze({
  '24H': { ms: 24 * H, interval: '15m', ttlMs: 15 * MIN },
  '7D': { ms: 7 * 24 * H, interval: '2h', ttlMs: 2 * H },
  '1M': { ms: 30 * 24 * H, interval: 'daily', ttlMs: 12 * H },
  '3M': { ms: 90 * 24 * H, interval: 'daily', ttlMs: 12 * H },
});

const NORMALISERS = {
  global_latest: normGlobal, listings_top100: normListings, fear_greed: normFearGreed, altcoin_season: normAltcoinSeason,
  cmc100: normCmc100, asset_info: normAssetInfo, global_history: normGlobalHistory,
};

const memo = new Map();
const inflight = new Map();
const cacheCounters = { memo: 0, d1: 0, miss: 0, stale: 0, unavailable: 0 };
export function resetCmcApiState() { memo.clear(); inflight.clear(); for (const k of Object.keys(cacheCounters)) cacheCounters[k] = 0; venueMemo = null; }

function observedOf(v) { return v && Number.isFinite(v.observed_ts) ? v.observed_ts : (v && Array.isArray(v.points) && v.points.length ? v.points[v.points.length - 1].ts : null); }

function describe(dataset, endpointKey, snap, { cache, now, ttlMs, error = null, message = null }) {
  const ep = CMC_ENDPOINTS[endpointKey];
  if (!snap) { cacheCounters.unavailable++; return { dataset, endpoint: ep.path, provider: CMC_PROVIDER, state: 'unavailable', cache: 'none', error, message, value: null }; }
  const age = now - snap.fetched_ts;
  const fresh = age <= ttlMs;
  const state = !fresh ? 'stale' : ep.kind === 'historical' ? 'historical' : ep.kind === 'reference' ? 'reference' : 'live';
  if (state === 'stale') cacheCounters.stale++;
  return { dataset, endpoint: ep.path, provider: CMC_PROVIDER, state, cache, fetched_ts: snap.fetched_ts, observed_ts: snap.observed_ts ?? observedOf(snap.value),
    age_ms: age, ttl_ms: ttlMs, credits: snap.credits ?? 0, payload_hash: snap.payload_hash || null, issues_count: (snap.issues || []).length,
    error, message, value: snap.value };
}

// The single path to a CMC dataset. deps: { db, fetchImpl, now, ctx, log }
export async function getDataset(env, dataset, endpointKey, { params = {}, ttlMs = null, normalise = null } = {}, deps = {}) {
  const now = (deps.now || Date.now)();
  const ep = CMC_ENDPOINTS[endpointKey];
  const ttl = ttlMs ?? ep.ttlMs;
  const m = memo.get(dataset);
  if (m && now - m.fetched_ts <= ttl) { cacheCounters.memo++; return describe(dataset, endpointKey, m, { cache: 'memo', now, ttlMs: ttl }); }
  if (inflight.has(dataset)) return inflight.get(dataset);
  const p = (async () => {
    const db = env.DB;
    let stored = null, storageOk = !!db;
    if (db) { try { stored = await latestSnapshot(db, dataset); } catch { storageOk = false; } }
    if (stored && now - stored.fetched_ts <= ttl) { memo.set(dataset, stored); cacheCounters.d1++; return describe(dataset, endpointKey, stored, { cache: 'd1', now, ttlMs: ttl }); }
    const fallback = stored || m || null;
    if (!storageOk) return describe(dataset, endpointKey, fallback, { cache: fallback ? 'memo' : 'none', now, ttlMs: ttl, error: 'storage_unavailable', message: 'cmc_* tables unreadable (migration 0034); no request sent: the credit ceiling cannot be checked' });
    const r = await cmcRequest(env, endpointKey, params, { fetchImpl: deps.fetchImpl, now: deps.now, budget: d1Budget(db, deps.now), log: deps.log, sleepImpl: deps.sleepImpl });
    if (!r.ok) return describe(dataset, endpointKey, fallback, { cache: fallback ? 'd1' : 'none', now, ttlMs: ttl, error: r.error, message: r.message });
    const norm = (normalise || NORMALISERS[endpointKey])(r.data);
    if (!norm || norm.value == null) return describe(dataset, endpointKey, fallback, { cache: fallback ? 'd1' : 'none', now, ttlMs: ttl, error: 'invalid_response', message: (norm && norm.issues || []).slice(0, 3).join('; ') });
    const snap = { dataset, endpoint: ep.path, fetched_ts: r.fetched_ts, observed_ts: observedOf(norm.value), cmc_timestamp: r.cmc_timestamp, credits: r.credits, issues: norm.issues, value: norm.value, payload_hash: null };
    try {
      snap.payload_hash = await putSnapshot(db, { dataset, endpoint: ep.path, fetchedTs: snap.fetched_ts, observedTs: snap.observed_ts, cmcTimestamp: r.cmc_timestamp, credits: r.credits,
        issues: norm.issues, value: norm.value, normVersion: CMC_NORM_VERSION, clientVersion: CMC_CLIENT_VERSION, gitSha: env.GIT_COMMIT_SHA || null, correlationId: r.correlation_id });
      const pr = pruneSnapshots(db, now).catch(() => null);
      if (deps.ctx && typeof deps.ctx.waitUntil === 'function') deps.ctx.waitUntil(pr); else await pr;
    } catch { /* the response is still served; it is simply not stored */ }
    memo.set(dataset, snap);
    if (memo.size > 64) memo.delete(memo.keys().next().value);
    cacheCounters.miss++;
    return describe(dataset, endpointKey, snap, { cache: 'miss', now, ttlMs: ttl });
  })();
  inflight.set(dataset, p);
  try { return await p; } finally { inflight.delete(dataset); }
}

const prov = (d) => d && ({ dataset: d.dataset, endpoint: d.endpoint, provider: d.provider, state: d.state, cache: d.cache, fetched_ts: d.fetched_ts ?? null,
  observed_ts: d.observed_ts ?? null, age_ms: d.age_ms ?? null, ttl_ms: d.ttl_ms ?? null, credits: d.credits ?? 0, payload_hash: d.payload_hash ?? null,
  issues_count: d.issues_count ?? 0, error: d.error ?? null, message: d.message ?? null });

export function historyParams(range, now) {
  const r = CMC_RANGES[range];
  // Aligned to the interval so every isolate asks for the same window and a stored snapshot can be reused.
  const step = r.interval === 'daily' ? 24 * H : r.interval === '2h' ? 2 * H : 15 * MIN;
  const end = Math.floor(now / step) * step;
  return { time_start: new Date(end - r.ms).toISOString(), time_end: new Date(end).toISOString(), interval: r.interval };
}

export async function cmcMarket(env, deps) {
  const now = (deps.now || Date.now)();
  const [g, l, fg, alt, c100, hist] = await Promise.all([
    getDataset(env, 'global_latest', 'global_latest', {}, deps),
    getDataset(env, 'listings_top100', 'listings_top100', {}, deps),
    getDataset(env, 'fear_greed', 'fear_greed', {}, deps),
    getDataset(env, 'altcoin_season', 'altcoin_season', {}, deps),
    getDataset(env, 'cmc100', 'cmc100', {}, deps),
    getDataset(env, 'global_history:1M', 'global_history', { params: historyParams('1M', now), ttlMs: CMC_RANGES['1M'].ttlMs }, deps),
  ]);
  const intel = buildMarketIntelligence({ global: g.value, listings: l.value, fearGreed: fg.value, altSeason: alt.value, cmc100: c100.value, history: hist.value });
  const gv = g.value;
  return { ok: true, generated_ts: now, versions: versions(),
    overview: gv ? { total_market_cap: gv.total_market_cap, total_market_cap_change_24h_pct: gv.total_market_cap_change_24h_pct, total_volume_24h: gv.total_volume_24h,
      total_volume_change_24h_pct: gv.total_volume_change_24h_pct, btc_dominance: gv.btc_dominance, btc_dominance_change_pp: gv.btc_dominance_change_pp,
      eth_dominance: gv.eth_dominance, altcoin_market_cap: gv.altcoin_market_cap, stablecoin_market_cap: gv.stablecoin_market_cap, defi_market_cap: gv.defi_market_cap,
      derivatives_volume_24h: gv.derivatives_volume_24h, active_cryptocurrencies: gv.active_cryptocurrencies, active_exchanges: gv.active_exchanges, observed_ts: gv.observed_ts } : null,
    intelligence: intel, top_movers: l.value ? topMovers(l.value) : null,
    provenance: [g, l, fg, alt, c100, hist].map(prov), attribution: CMC_ATTRIBUTION };
}

export async function cmcHistory(env, range, deps) {
  const now = (deps.now || Date.now)();
  const r = CMC_RANGES[range];
  const [g, q] = await Promise.all([
    getDataset(env, `global_history:${range}`, 'global_history', { params: historyParams(range, now), ttlMs: r.ttlMs }, deps),
    getDataset(env, `quotes_history:BTC:${range}`, 'quotes_history', { params: { id: '1', convert: 'USD', ...historyParams(range, now) }, ttlMs: r.ttlMs, normalise: (d) => normQuotesHistory(d, 1) }, deps),
  ]);
  return { ok: true, generated_ts: now, range, interval: r.interval, versions: versions(),
    total_market_cap: g.value ? g.value.points.map((p) => ({ ts: p.ts, total_market_cap: p.total_market_cap, total_volume_24h: p.total_volume_24h, btc_dominance: p.btc_dominance })) : [],
    btc_price: q.value ? q.value.points.map((p) => ({ ts: p.ts, price: p.price })) : [],
    provenance: [g, q].map(prov), attribution: CMC_ATTRIBUTION };
}

// Venue price CryptoPulse already reads (Hyperliquid public info API; no key). One bounded POST, memoised 60 s.
let venueMemo = null;
export async function venuePrices(fetchImpl = fetch, now = Date.now()) {
  if (venueMemo && now - venueMemo.at < MIN) return venueMemo.value;
  const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = ctl ? setTimeout(() => ctl.abort(), 5000) : null;
  let value = { ok: false, prices: {}, observed_ts: null, error: null };
  try {
    const r = await fetchImpl('https://api.hyperliquid.xyz/info', { method: 'POST', signal: ctl?.signal, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type: 'allMids' }) });
    if (!r.ok) value.error = `http_${r.status}`;
    else {
      const t = await r.text();
      if (t.length > 256 * 1024) value.error = 'too_large';
      else { const j = JSON.parse(t); for (const s of ['BTC', 'ETH', 'LINK']) { const p = Number(j && j[s]); if (Number.isFinite(p) && p > 0) value.prices[s] = p; } value.ok = true; value.observed_ts = now; }
    }
  } catch (e) { value.error = e?.name === 'AbortError' ? 'timeout' : 'fetch_failed'; }
  finally { if (timer) clearTimeout(timer); }
  if (value.ok) venueMemo = { at: now, value };
  return value;
}

export async function cmcAssets(env, deps) {
  const now = (deps.now || Date.now)();
  // Asset metadata (logos) is not requested: the dashboard does not display it (data minimisation; no CMC-hosted imagery).
  const [g, l, venue, ledger] = await Promise.all([
    getDataset(env, 'global_latest', 'global_latest', {}, deps),
    getDataset(env, 'listings_top100', 'listings_top100', {}, deps),
    venuePrices(deps.fetchImpl || fetch, now),
    deps.chronosLedger ? deps.chronosLedger() : Promise.resolve(null),
  ]);
  const breadth = l.value ? marketBreadth(l.value) : null;
  let context = null;
  if (env.DB) { try { context = await readPredictionContext(env.DB, { now, chronosLedger: ledger && ledger.ledger }); } catch { context = null; } }
  const assets = [];
  const windowDatasets = [];
  for (const t of CMC_TRACKED_ASSETS) {
    const a = l.value ? l.value.assets.find((x) => x.id === t.id) : null;
    const venueP = venue.prices[t.symbol];
    const row = assetVsMarket(a, g.value, breadth, venueP ? { source: 'Hyperliquid allMids (existing CryptoPulse price source)', price: venueP, observed_ts: venue.observed_ts } : null)
      || { id: t.id, symbol: t.symbol, unavailable: true };
    const ctx = context ? context[t.symbol] : null;
    row.prediction_context = ctx;
    // Cross-source check of the latest RESOLVED k-NN window (immutable history: stored once, never re-requested).
    const res = ctx && ctx.knn && ctx.knn.latest_resolved;
    if (res && Number.isFinite(res.ts) && Number.isFinite(res.target_ts) && res.target_ts <= now) {
      const step = 15 * MIN;
      const ds = `quotes_window:${t.symbol}:${res.id}`;
      const d = await getDataset(env, ds, 'quotes_history', { ttlMs: Number.MAX_SAFE_INTEGER, normalise: (x) => normQuotesHistory(x, t.id),
        params: { id: String(t.id), convert: 'USD', interval: '15m', time_start: new Date(Math.floor(res.ts / step) * step - 2 * step).toISOString(), time_end: new Date(Math.ceil(res.target_ts / step) * step + 2 * step).toISOString() } }, deps);
      windowDatasets.push(d);
      row.window_check = d.value ? windowCheck(res, d.value.points) : { available: false, reason: d.error || 'unavailable' };
    } else row.window_check = { available: false, reason: 'no resolved 24 h forecast' };
    assets.push(row);
  }
  return { ok: true, generated_ts: now, versions: versions(), market: g.value ? { total_market_cap_change_24h_pct: g.value.total_market_cap_change_24h_pct, breadth_median_pct_24h: breadth?.median_pct_24h ?? null, observed_ts: g.value.observed_ts } : null,
    venue: { source: 'Hyperliquid', ok: venue.ok, error: venue.error, observed_ts: venue.observed_ts },
    chronos_ledger: ledger ? { ok: !!(ledger && ledger.ledger), error: ledger.error || null } : { ok: false, error: 'not requested' },
    assets, governance: 'Display only. CMC data is not an input to any CryptoPulse prediction shown here (k-NN, TimesFM, Chronos), selection, calibration or V2 GLM decision; only the separate Sentiment V3 research score uses it (OD-26). Each model keeps its own reading; one resolved window per asset is not evidence of accuracy.',
    provenance: [g, l, ...windowDatasets].map(prov), attribution: CMC_ATTRIBUTION };
}

// As-of context for a research record at time ts: only snapshots fetched at or before ts (no look-ahead), D1 only.
export async function cmcContextAsOf(env, ts) {
  const [g, l, fg] = await Promise.all(['global_latest', 'listings_top100', 'fear_greed'].map((d) => snapshotAsOf(env.DB, d, ts)));
  const gv = g && g.value, lv = l && l.value;
  return { ok: true, as_of_ts: ts, versions: versions(),
    global: gv ? { snapshot_fetched_ts: g.fetched_ts, observed_ts: gv.observed_ts, payload_hash: g.payload_hash, total_market_cap: gv.total_market_cap,
      total_market_cap_change_24h_pct: gv.total_market_cap_change_24h_pct, btc_dominance: gv.btc_dominance, btc_dominance_change_pp: gv.btc_dominance_change_pp } : null,
    pulse: gv ? globalPulse(gv) : null, dominance: gv && lv ? dominanceMonitor(gv, lv) : null, breadth: lv ? { ...marketBreadth(lv), snapshot_fetched_ts: l.fetched_ts, payload_hash: l.payload_hash } : null,
    fear_greed: fg ? { ...fg.value, snapshot_fetched_ts: fg.fetched_ts } : null,
    note: 'Only snapshots fetched at or before as_of_ts are used. Missing snapshots stay missing (never interpolated).', attribution: CMC_ATTRIBUTION };
}

let keyInfoMemo = null;
export async function cmcStatus(env, deps) {
  const now = (deps.now || Date.now)();
  const cfg = cmcConfig(env);
  if (!cfg.enabled) {
    // Disabled (production): answer from configuration only. No D1 read, no CMC request, whatever the traffic.
    return { ok: true, generated_ts: now, versions: versions(), health: 'DISABLED',
      config: { enabled: false, reason: cfg.reason, key_configured: cfg.has_key }, attribution: CMC_ATTRIBUTION };
  }
  let usage = null, usageError = null, snaps = [];
  if (env.DB) {
    try { usage = await readUsage(env.DB, now); } catch { usageError = 'cmc_usage_daily unreadable (migration 0034 not applied?)'; }
    try { snaps = await latestSnapshotTimes(env.DB); } catch { snaps = []; }
  }
  let account = null;
  if (cfg.enabled) {
    if (keyInfoMemo && now - keyInfoMemo.at < 5 * MIN) account = keyInfoMemo.value;
    else {
      const r = await cmcRequest(env, 'key_info', {}, { fetchImpl: deps.fetchImpl, now: deps.now, log: deps.log, sleepImpl: deps.sleepImpl });
      account = r.ok && r.data ? { ok: true, plan: { credit_limit_monthly: r.data.plan?.credit_limit_monthly ?? null, rate_limit_minute: r.data.plan?.rate_limit_minute ?? null,
        credit_limit_monthly_reset_timestamp: r.data.plan?.credit_limit_monthly_reset_timestamp ?? null },
        usage: { credits_used_today: r.data.usage?.current_day?.credits_used ?? null, credits_used_month: r.data.usage?.current_month?.credits_used ?? null,
          credits_left_month: r.data.usage?.current_month?.credits_left ?? null }, fetched_ts: r.fetched_ts, credits: 0 } : { ok: false, error: r.error, message: r.message };
      if (account.ok) keyInfoMemo = { at: now, value: account };
    }
  }
  const client = cmcClientState();
  const health = usageError || (client.ledger_failed_until && client.ledger_failed_until > now) ? 'DEGRADED' : 'OK';
  return { ok: true, generated_ts: now, versions: versions(), health,
    config: { enabled: cfg.enabled, reason: cfg.reason, key_configured: cfg.has_key, base_url: cfg.base_url, timeout_ms: cfg.timeout_ms,
      daily_credit_cap: cfg.daily_credit_cap, monthly_credit_cap: cfg.monthly_credit_cap, max_calls_per_minute: cfg.max_calls_per_minute,
      retries: CMC_DEFAULTS.retries, cooldown_ms_after_429: CMC_DEFAULTS.cooldownMs },
    usage, usage_error: usageError, cmc_account: account,
    isolate: { client, cache: { ...cacheCounters } },
    abuse_protection: rateLimitInfo(env),
    datasets: snaps, endpoints: Object.fromEntries(Object.entries(CMC_ENDPOINTS).map(([k, v]) => [k, { path: v.path, ttl_ms: v.ttlMs, est_credits: v.estCredits, kind: v.kind }])),
    attribution: CMC_ATTRIBUTION };
}

function versions() { return { api: CMC_API_VERSION, client: CMC_CLIENT_VERSION, norm: CMC_NORM_VERSION, intel: CMC_INTEL_VERSION }; }

const JSON_H = { 'Content-Type': 'application/json' };

// ---- Abuse protection for the public /api/cmc/* routes ----
// Two Cloudflare Workers Rate Limiting bindings (wrangler [[ratelimits]]): CMC_RATE_LIMITER keyed by client IP and
// CMC_GLOBAL_RATE_LIMITER with one shared key. Cloudflare documents these limits as approximate and per location: they curb
// abuse (D1 reads, Worker requests); the HARD credit guarantee is the atomic D1 reservation, which no traffic can exceed.
// When the integration is enabled and a binding is missing, every route fails closed (503) unless CMC_ALLOW_NO_RATE_LIMITER = "1"
// (local tools and tests only; config tests forbid it in wrangler files). Origin/Referer are NOT checked: they are not
// authentication and anyone can send any value.
export const CMC_RATE_LIMITS = Object.freeze({ per_ip: { binding: 'CMC_RATE_LIMITER', limit: 30, period_s: 60 }, global: { binding: 'CMC_GLOBAL_RATE_LIMITER', limit: 300, period_s: 60 } });
export function rateLimitInfo(env) {
  return { per_ip: { ...CMC_RATE_LIMITS.per_ip, configured: !!(env && env.CMC_RATE_LIMITER && typeof env.CMC_RATE_LIMITER.limit === 'function') },
    global: { ...CMC_RATE_LIMITS.global, configured: !!(env && env.CMC_GLOBAL_RATE_LIMITER && typeof env.CMC_GLOBAL_RATE_LIMITER.limit === 'function') },
    note: 'Cloudflare rate limits are approximate and per location; the credit ceiling is enforced separately by the atomic D1 reservation. No authentication: the routes are public by design (OD-06).' };
}
export async function checkRateLimit(request, env, cfg) {
  const rl = env && env.CMC_RATE_LIMITER, gl = env && env.CMC_GLOBAL_RATE_LIMITER;
  const have = rl && typeof rl.limit === 'function' && gl && typeof gl.limit === 'function';
  if (!have) {
    if (!cfg.enabled || String(env && env.CMC_ALLOW_NO_RATE_LIMITER) === '1') return { ok: true, limited: false, skipped: true };
    return { ok: false, status: 503, error: 'rate limiter not configured: CMC routes are closed (fail closed)' };
  }
  const ip = (request.headers.get('CF-Connecting-IP') || 'unknown').slice(0, 64);
  try {
    const [a, b] = await Promise.all([rl.limit({ key: `cmc:ip:${ip}` }), gl.limit({ key: 'cmc:all' })]);
    if (!a || !a.success || !b || !b.success) return { ok: false, status: 429, error: 'rate limit exceeded' };
    return { ok: true, limited: true };
  } catch {
    return { ok: false, status: 503, error: 'rate limiter unavailable (fail closed)' };
  }
}

// Shared edge cache (Cache API) for the GET routes whose result does not depend on who asks: absorbs bursts before any D1 read.
const EDGE_TTL_S = { status: 30, market: 60, history: 60, assets: 60, context: 300 };
// The edge copy must never outlive the freshest-expiring dataset in it: otherwise a body built just before a TTL boundary would be
// served (and shown as STALE by the page) for up to a minute while fresh data is one cache miss away. 0 = do not edge-cache.
export function edgeTtlFor(body, route, now = Date.now()) {
  const base = EDGE_TTL_S[route];
  const prov = body && Array.isArray(body.provenance) ? body.provenance : [];
  let ttl = base;
  for (const p of prov) {
    if (!p || p.fetched_ts == null || p.ttl_ms == null || p.state === 'unavailable' || p.state === 'stale') continue;
    const left = Math.floor((p.fetched_ts + p.ttl_ms - now) / 1000);
    if (left < ttl) ttl = left;
  }
  return Math.max(0, Math.min(base, ttl));
}
function edgeCache(deps) { if (deps && deps.edge !== undefined) return deps.edge; return typeof caches !== 'undefined' && caches.default ? caches.default : null; }
function edgeKey(url, route) {
  const u = new URL(url.origin + url.pathname);
  if (route === 'history') u.searchParams.set('range', String(url.searchParams.get('range') || '24H').toUpperCase());
  if (route === 'context') u.searchParams.set('ts', String(Math.floor(Number(url.searchParams.get('ts')))));
  return new Request(u.toString(), { method: 'GET' });
}

export async function handleCmcRoutes(request, env, url, corsHeaders = {}, deps = {}) {
  if (!url.pathname.startsWith('/api/cmc/')) return null;
  const send = (obj, status = 200, cache = 'public, max-age=60', extra = {}) => new Response(JSON.stringify(obj), { status, headers: { ...corsHeaders, ...JSON_H, 'Cache-Control': cache, 'X-CMC-Integration': CMC_API_VERSION, ...extra } });
  const route = url.pathname.slice('/api/cmc/'.length);
  if (!['status', 'market', 'history', 'assets', 'context'].includes(route)) return send({ ok: false, error: 'unknown CMC route' }, 404, 'no-store');
  if (request.method !== 'GET') return send({ ok: false, error: 'method not allowed' }, 405, 'no-store');
  const cfg = cmcConfig(env);
  if (!cfg.enabled) return send(route === 'status' ? await cmcStatus(env, deps) : { ok: false, enabled: false, state: 'disabled', reason: cfg.reason, attribution: CMC_ATTRIBUTION }, 200, 'public, max-age=60');
  const lim = await checkRateLimit(request, env, cfg);
  if (!lim.ok) return send({ ok: false, error: lim.error }, lim.status, 'no-store', lim.status === 429 ? { 'Retry-After': '60' } : {});
  // input validation before any cache or D1 access
  let range = null, ts = null;
  if (route === 'history') { range = String(url.searchParams.get('range') || '24H').toUpperCase(); if (!CMC_RANGES[range]) return send({ ok: false, error: 'range must be 24H, 7D, 1M or 3M' }, 400, 'no-store'); }
  if (route === 'context') { ts = Number(url.searchParams.get('ts')); if (!Number.isFinite(ts) || ts <= 0 || ts > (deps.now || Date.now)() + 60e3) return send({ ok: false, error: 'ts (UTC ms, not in the future) required' }, 400, 'no-store'); if (!env.DB) return send({ ok: false, error: 'storage unavailable' }, 503, 'no-store'); }
  const edge = edgeCache(deps);
  const key = edge ? edgeKey(url, route) : null;
  if (edge) { try { const hit = await edge.match(key); if (hit) return new Response(hit.body, { status: 200, headers: { ...corsHeaders, ...JSON_H, 'Cache-Control': `public, max-age=${EDGE_TTL_S[route]}`, 'X-CMC-Integration': CMC_API_VERSION, 'X-CMC-Edge-Cache': 'hit' } }); } catch { /* cache is best effort */ } }
  try {
    let body;
    if (route === 'status') body = await cmcStatus(env, deps);
    else if (route === 'context') body = await cmcContextAsOf(env, Math.floor(ts));
    else if (route === 'market') body = await cmcMarket(env, deps);
    else if (route === 'assets') body = await cmcAssets(env, deps);
    else body = await cmcHistory(env, range, deps);
    const text = JSON.stringify(body);
    const ttl = edgeTtlFor(body, route, (deps.now || Date.now)());
    if (edge && ttl > 0) { try { const put = edge.put(key, new Response(text, { headers: { ...JSON_H, 'Cache-Control': `public, max-age=${ttl}` } })); if (deps.ctx && deps.ctx.waitUntil) deps.ctx.waitUntil(put.catch(() => {})); else await put; } catch { /* best effort */ } }
    return new Response(text, { status: 200, headers: { ...corsHeaders, ...JSON_H, 'Cache-Control': ttl > 0 ? `public, max-age=${ttl}` : 'no-store', 'X-CMC-Integration': CMC_API_VERSION } });
  } catch (e) {
    return send({ ok: false, error: 'cmc integration error', detail: redact(String((e && e.message) || e), env).slice(0, 160) }, 503, 'no-store');
  }
}
