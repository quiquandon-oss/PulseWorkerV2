// CoinMarketCap Global Market Intelligence (cmc/, migration 0034, /api/cmc/*). Unit, adapter, resilience, budget, security,
// integration (real worker.js entry point over a local D1) and governance tests. No network: every CMC/Hyperliquid call is mocked
// from trimmed, recorded real responses (tests/fixtures/cmc).
import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { makeD1 } from './replay/d1-sqlite.mjs';
import { cmcConfig, cmcRequest, buildCmcUrl, redact, resetCmcClientState, cmcClientState, estimateCredits, CMC_ENDPOINTS, CMC_DEFAULTS, CMC_FREE_PLAN, freePlanHistoryViolation } from '../cmc/client.js';
import { normGlobal, normListings, normFearGreed, normAltcoinSeason, normGlobalHistory, normQuotesHistory, fts } from '../cmc/normalise.js';
import { marketBreadth, marketRegime, globalPulse, assetVsMarket, volatilityTrend, dominanceMonitor, topMovers, concentration, buildMarketIntelligence } from '../cmc/intelligence.js';
import { readUsage, d1Budget, reserveCredits, settleCredits, snapshotAsOf, resetCmcStoreState, utcDay } from '../cmc/store.js';
import { getDataset, handleCmcRoutes, resetCmcApiState, historyParams, cmcContextAsOf, checkRateLimit } from '../cmc/api.js';
import { windowCheck, readKnn } from '../cmc/prediction-context.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const FX = (n) => JSON.parse(readFileSync(join(ROOT, 'tests/fixtures/cmc', n), 'utf8'));
const MIGRATION = readFileSync(join(ROOT, '.ai/migrations/0034_cmc_market_intelligence.sql'), 'utf8');
const KEY = 'test-key-0123456789abcdef';
const NOW = Date.UTC(2026, 10, 22, 15, 0);
const MIN = 60e3, H = 3600e3;

const G = FX('global_latest.json'), L = FX('listings_top14.json'), FG = FX('fng_latest.json'), ALT = FX('altseason.json'), GH = FX('global_hist.json'), QH = FX('quotes_hist_btc.json');
const ERR1006 = FX('error_1006_plan.json');

function res(status, body, headers = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return { status, ok: status >= 200 && status < 300, headers: { get: (k) => headers[k.toLowerCase()] ?? null }, text: async () => text, json: async () => JSON.parse(text) };
}
// Mock CMC: path -> fixture; records every call.
function mockCmc(overrides = {}) {
  const calls = [];
  const byPath = {
    '/v1/global-metrics/quotes/latest': () => res(200, G), '/v1/cryptocurrency/listings/latest': () => res(200, L),
    '/v3/fear-and-greed/latest': () => res(200, FG), '/v1/altcoin-season-index/latest': () => res(200, ALT),
    '/v3/index/cmc100-latest': () => res(200, { status: { error_code: 0, credit_count: 1 }, data: { value: 118.2, value_24h_percentage_change: 0.9, last_update: '2026-11-22T14:55:00.000Z', constituents: [] } }),
    '/v2/cryptocurrency/info': () => res(200, { status: { error_code: 0, credit_count: 1 }, data: { 1: { symbol: 'BTC', name: 'Bitcoin', logo: 'https://s2.coinmarketcap.com/static/img/coins/64x64/1.png' } } }),
    '/v1/global-metrics/quotes/historical': () => res(200, GH), '/v2/cryptocurrency/quotes/historical': () => res(200, QH),
    '/v1/key/info': () => res(200, { status: { error_code: 0, credit_count: 0 }, data: { plan: { credit_limit_monthly: 15000, rate_limit_minute: 50 }, usage: { current_day: { credits_used: 3 }, current_month: { credits_used: 30, credits_left: 14970 } } } }),
    ...overrides,
  };
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    calls.push({ url, path: u.pathname, headers: init.headers || {}, method: init.method || 'GET' });
    if (u.hostname === 'api.hyperliquid.xyz') return res(200, { BTC: '84000.5', ETH: '2900.1', LINK: '13.2' });
    const h = byPath[u.pathname];
    if (!h) return res(404, { status: { error_code: 404, error_message: 'not mocked' } });
    return h(u, init);
  };
  return { fetchImpl, calls, cmcCalls: () => calls.filter((c) => c.url.startsWith('https://pro-api.coinmarketcap.com')) };
}
const allowRL = () => ({ calls: [], async limit(o) { this.calls.push(o); return { success: true }; } });
const env0 = (extra = {}) => ({ CMC_API_KEY: KEY, CMC_ENABLED: '1', CMC_RATE_LIMITER: allowRL(), CMC_GLOBAL_RATE_LIMITER: allowRL(), ...extra });
// Direct client calls need a credit budget (a credit-costing call without one is refused): an always-open in-memory budget.
const openBudget = () => ({ reserved: 0, settled: [], async reserve(est) { this.reserved += est; return { ok: true, token: { day: 'test', est } }; }, async settle(t, ev) { this.settled.push({ t, ev }); } });
const creq = (env, k, p, d = {}) => cmcRequest(env, k, p, { budget: openBudget(), ...d });
const noSleep = async () => {};
const world = () => makeD1([MIGRATION]);

beforeEach(() => { resetCmcClientState(); resetCmcApiState(); resetCmcStoreState(); });

describe('client: enablement and configuration (fails closed)', () => {
  it('disabled without a key, with CMC_ENABLED="0", or with a non-https base URL; enabled with a key by default', () => {
    expect(cmcConfig({}).enabled).toBe(false);
    expect(cmcConfig({}).reason).toMatch(/no CMC_API_KEY/);
    expect(cmcConfig({ CMC_API_KEY: KEY, CMC_ENABLED: '0' })).toMatchObject({ enabled: false, reason: expect.stringMatching(/switched off/) });
    expect(cmcConfig({ CMC_API_KEY: KEY, CMC_BASE_URL: 'http://evil.example' }).enabled).toBe(false);
    expect(cmcConfig({ CMC_API_KEY: KEY, CMC_BASE_URL: 'https://evil.example' }).enabled).toBe(false);
    expect(cmcConfig({ CMC_API_KEY: KEY }).enabled).toBe(true);
    expect(cmcConfig({ CMC_API_KEY: '   ' }).enabled).toBe(false);
  });
  it('clamps numeric settings and never exposes the key in the config object', () => {
    const c = cmcConfig({ CMC_API_KEY: KEY, CMC_TIMEOUT_MS: '999999', CMC_MAX_CALLS_PER_MINUTE: '500', CMC_DAILY_CREDIT_CAP: 'abc' });
    expect(c.timeout_ms).toBe(20000);
    expect(c.max_calls_per_minute).toBe(50);
    expect(c.daily_credit_cap).toBe(CMC_DEFAULTS.dailyCreditCap);
    expect(JSON.stringify(c)).not.toContain(KEY);
  });
  it('builds URLs only for allowlisted endpoints and parameters', () => {
    const cfg = cmcConfig(env0());
    expect(buildCmcUrl(cfg, 'listings_top100')).toBe('https://pro-api.coinmarketcap.com/v1/cryptocurrency/listings/latest?start=1&limit=100&convert=USD&sort=market_cap');
    expect(() => buildCmcUrl(cfg, 'exchange_listings')).toThrow(/not allowlisted/);
    expect(() => buildCmcUrl(cfg, 'global_latest', { limit: '5000' })).toThrow(/not allowed/);
    expect(() => buildCmcUrl(cfg, 'quotes_history', { id: '1&evil=1' })).toThrow(/rejected/);
    expect(buildCmcUrl(cfg, 'quotes_history', { id: '1', time_start: '2026-11-21T15:00:00.000Z', interval: '15m' })).toContain('time_start=2026-11-21T15%3A00%3A00.000Z');
  });
});

describe('client: request construction, authentication and parsing', () => {
  it('sends the key only as the X-CMC_PRO_API_KEY header, never in the URL, and returns data + actual credits', async () => {
    const m = mockCmc();
    const r = await creq(env0(), 'global_latest', {}, { fetchImpl: m.fetchImpl, sleepImpl: noSleep });
    expect(r).toMatchObject({ ok: true, credits: 1, attempts: 1, http: 200, error: null });
    expect(r.data.btc_dominance).toBeGreaterThan(0);
    expect(m.calls[0].headers['X-CMC_PRO_API_KEY']).toBe(KEY);
    expect(m.calls[0].url).not.toContain(KEY);
    expect(r.correlation_id).toMatch(/^cmc-/);
  });
  it('disabled: no request at all', async () => {
    const m = mockCmc();
    const r = await creq({ CMC_ENABLED: '1' }, 'global_latest', {}, { fetchImpl: m.fetchImpl });
    expect(r).toMatchObject({ ok: false, error: 'disabled' });
    expect(m.calls).toHaveLength(0);
  });
});

describe('client: resilience (timeouts, 5xx, 429, invalid key, plan, malformed)', () => {
  it('network timeout: one retry, then timeout', async () => {
    let n = 0;
    const fetchImpl = async () => { n++; const e = new Error('aborted'); e.name = 'AbortError'; throw e; };
    const r = await creq(env0(), 'global_latest', {}, { fetchImpl, sleepImpl: noSleep });
    expect(r).toMatchObject({ ok: false, error: 'timeout', attempts: 2 });
    expect(n).toBe(2);
  });
  it('real timeout fires through AbortController within the configured limit', async () => {
    const fetchImpl = (url, init) => new Promise((_, rej) => init.signal.addEventListener('abort', () => { const e = new Error('abort'); e.name = 'AbortError'; rej(e); }));
    const t0 = Date.now();
    const r = await creq(env0({ CMC_TIMEOUT_MS: '1000' }), 'fear_greed', {}, { fetchImpl, sleepImpl: noSleep });
    expect(r.error).toBe('timeout');
    expect(Date.now() - t0).toBeLessThan(5000);
  });
  it('HTTP 500 then 200: recovers on the single retry', async () => {
    let n = 0;
    const m = mockCmc({ '/v1/global-metrics/quotes/latest': () => (++n === 1 ? res(500, { status: { error_code: 500, error_message: 'An internal server error occurred.' } }) : res(200, G)) });
    const r = await creq(env0(), 'global_latest', {}, { fetchImpl: m.fetchImpl, sleepImpl: noSleep });
    expect(r).toMatchObject({ ok: true, attempts: 2 });
    expect(cmcClientState().counters.retries).toBe(1);
  });
  it('HTTP 500 twice: http_5xx after exactly two attempts (no retry storm)', async () => {
    const m = mockCmc({ '/v1/global-metrics/quotes/latest': () => res(503, 'upstream down') });
    const r = await creq(env0(), 'global_latest', {}, { fetchImpl: m.fetchImpl, sleepImpl: noSleep });
    expect(r).toMatchObject({ ok: false, error: 'http_5xx', attempts: 2 });
    expect(m.calls).toHaveLength(2);
  });
  it('HTTP 429: no retry, cooldown blocks the next request without any network call', async () => {
    const m = mockCmc({ '/v1/global-metrics/quotes/latest': () => res(429, { status: { error_code: 1008, error_message: "You've exceeded your API Key's HTTP request rate limit." } }) });
    const r = await creq(env0(), 'global_latest', {}, { fetchImpl: m.fetchImpl, sleepImpl: noSleep, now: () => NOW });
    expect(r).toMatchObject({ ok: false, error: 'rate_limited', attempts: 1 });
    const r2 = await creq(env0(), 'listings_top100', {}, { fetchImpl: m.fetchImpl, now: () => NOW + 1000 });
    expect(r2.error).toBe('cooldown');
    expect(m.calls).toHaveLength(1);
    const r3 = await creq(env0(), 'listings_top100', {}, { fetchImpl: m.fetchImpl, now: () => NOW + CMC_DEFAULTS.cooldownMs + 1 });
    expect(r3.ok).toBe(true);
  });
  it('credit-limit error codes (1009/1010) are treated as rate limits even with HTTP 200-class transport', async () => {
    const m = mockCmc({ '/v3/fear-and-greed/latest': () => res(403, { status: { error_code: 1010, error_message: 'monthly credit limit reached' } }) });
    expect((await creq(env0(), 'fear_greed', {}, { fetchImpl: m.fetchImpl })).error).toBe('rate_limited');
  });
  it('invalid key (401 / 1001): unauthorized, no retry', async () => {
    const m = mockCmc({ '/v1/global-metrics/quotes/latest': () => res(401, { status: { error_code: 1001, error_message: 'This API Key is invalid.' } }) });
    const r = await creq(env0(), 'global_latest', {}, { fetchImpl: m.fetchImpl, sleepImpl: noSleep });
    expect(r).toMatchObject({ ok: false, error: 'unauthorized', attempts: 1, error_code: 1001 });
  });
  it('endpoint outside the plan (recorded real 403 / 1006): plan_unsupported, 0 credits', async () => {
    const m = mockCmc({ '/v3/fear-and-greed/latest': () => res(403, ERR1006) });
    const r = await creq(env0(), 'fear_greed', {}, { fetchImpl: m.fetchImpl, sleepImpl: noSleep });
    expect(r).toMatchObject({ ok: false, error: 'plan_unsupported', credits: 0, error_code: 1006, attempts: 1 });
  });
  it('malformed JSON, missing data and oversize bodies are rejected', async () => {
    let m = mockCmc({ '/v3/fear-and-greed/latest': () => res(200, '<html>gateway</html>') });
    expect((await creq(env0(), 'fear_greed', {}, { fetchImpl: m.fetchImpl })).error).toBe('malformed_json');
    resetCmcClientState();
    m = mockCmc({ '/v3/fear-and-greed/latest': () => res(200, { status: { error_code: 0, credit_count: 1 } }) });
    expect((await creq(env0(), 'fear_greed', {}, { fetchImpl: m.fetchImpl })).error).toBe('invalid_response');
    resetCmcClientState();
    m = mockCmc({ '/v3/fear-and-greed/latest': () => res(200, 'x', { 'content-length': String(5 * 1024 * 1024) }) });
    expect((await creq(env0(), 'fear_greed', {}, { fetchImpl: m.fetchImpl })).error).toBe('too_large');
  });
  it('per-isolate throttle caps upstream calls per minute', async () => {
    const m = mockCmc();
    const env = env0({ CMC_MAX_CALLS_PER_MINUTE: '2' });
    await creq(env, 'fear_greed', {}, { fetchImpl: m.fetchImpl, now: () => NOW });
    await creq(env, 'fear_greed', {}, { fetchImpl: m.fetchImpl, now: () => NOW });
    const r = await creq(env, 'fear_greed', {}, { fetchImpl: m.fetchImpl, now: () => NOW });
    expect(r.error).toBe('throttled');
    expect(m.calls).toHaveLength(2);
  });
});

describe('security: the key never leaves the client', () => {
  it('redact() removes the key and key-shaped headers from any text', () => {
    expect(redact(`failed X-CMC_PRO_API_KEY: ${KEY} at ${KEY}`, { CMC_API_KEY: KEY })).toBe('failed X-CMC_PRO_API_KEY: [redacted] at [redacted]');
    expect(redact('url?CMC_PRO_API_KEY=abc123&x=1', {})).toBe('url?CMC_PRO_API_KEY=[redacted]&x=1');
  });
  it('an upstream error message echoing the key is redacted in the result and in the log line', async () => {
    const logs = [];
    const fetchImpl = async () => { throw new Error(`proxy refused key ${KEY}`); };
    const r = await creq(env0(), 'global_latest', {}, { fetchImpl, sleepImpl: noSleep, log: (o) => logs.push(JSON.stringify(o)) });
    expect(JSON.stringify(r)).not.toContain(KEY);
    expect(logs.join('\n')).not.toContain(KEY);
  });
  it('no route response contains the key (enabled, disabled, error and status paths)', async () => {
    const m = mockCmc();
    const d1 = world();
    const env = env0({ DB: d1.binding });
    for (const p of ['/api/cmc/status', '/api/cmc/market', '/api/cmc/assets', '/api/cmc/history?range=7D', '/api/cmc/context?ts=' + NOW, '/api/cmc/nope']) {
      const r = await handleCmcRoutes(new Request('https://w' + p), env, new URL('https://w' + p), {}, { fetchImpl: m.fetchImpl, now: () => NOW, sleepImpl: noSleep });
      expect(await r.text()).not.toContain(KEY);
    }
  });
  it('the key is never in source, config or fixtures', () => {
    // CMC keys are UUID-shaped; no UUID may appear in the CMC module or its fixtures.
    const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
    for (const f of ['cmc/client.js', 'cmc/api.js', 'cmc/store.js', 'cmc/normalise.js', 'cmc/intelligence.js', 'cmc/prediction-context.js', 'scripts/cmc-live-smoke.mjs',
      ...['global_latest', 'listings_top14', 'fng_latest', 'altseason', 'global_hist', 'quotes_hist_btc', 'error_1006_plan'].map((n) => `tests/fixtures/cmc/${n}.json`)]) {
      expect(readFileSync(join(ROOT, f), 'utf8')).not.toMatch(uuid);
    }
    expect(readFileSync(join(ROOT, 'wrangler.toml'), 'utf8')).not.toMatch(/CMC_API_KEY\s*=/);
    expect(readFileSync(join(ROOT, 'wrangler.staging.toml'), 'utf8')).not.toMatch(/CMC_API_KEY\s*=/);
  });
});

describe('normalisation (real recorded responses + damaged copies)', () => {
  it('global metrics: values, explicit percentage-point dominance change, timestamps', () => {
    const { value, issues } = normGlobal(G.data);
    expect(issues).toEqual([]);
    expect(value.total_market_cap).toBeCloseTo(2072654156765.59, 0);
    expect(value.btc_dominance_change_pp).toBeCloseTo(G.data.btc_dominance - G.data.btc_dominance_yesterday, 4);
    expect(value.observed_ts).toBe(Date.parse(G.data.last_updated));
  });
  it('missing, null and non-numeric fields become null with an issue (never 0)', () => {
    const d = structuredClone(G.data); delete d.btc_dominance; d.quote.USD.total_volume_24h = null; d.quote.USD.total_market_cap = 'n/a';
    const { value, issues } = normGlobal(d);
    expect(value.btc_dominance).toBeNull(); expect(value.total_volume_24h).toBeNull(); expect(value.total_market_cap).toBeNull();
    expect(value.btc_dominance_change_pp).toBeNull();
    expect(issues.length).toBeGreaterThanOrEqual(3);
    expect(normGlobal({}).value).toBeNull();
    expect(normGlobal(null).value).toBeNull();
  });
  it('listings: keeps ids, ranks and stablecoin tags; drops records without id/price', () => {
    const d = structuredClone(L.data);
    d.push({ symbol: 'NOID', quote: { USD: { price: 1 } } }, { id: 99, symbol: 'NOPRICE', quote: { USD: { price: null } } }, { id: 98, symbol: 'NOQ' });
    const { value, issues } = normListings(d);
    expect(value.n).toBe(14);
    expect(value.assets.find((a) => a.symbol === 'USDT').stablecoin).toBe(true);
    expect(value.assets.find((a) => a.id === 1975).symbol).toBe('LINK');
    expect(issues.filter((i) => /dropped/.test(i))).toHaveLength(3);
    expect(normListings({}).value).toBeNull();
  });
  it('fear & greed outside 0-100 is rejected; timestamps parse (ISO, seconds, ms)', () => {
    expect(normFearGreed(FG.data).value.value).toBe(8);
    expect(normFearGreed({ value: 150, update_time: '2026-11-22T00:00:00Z' }).value.value).toBeNull();
    expect(fts('1795219200')).toBe(1795219200000);
    expect(fts(1795219200000)).toBe(1795219200000);
    expect(fts('not a date')).toBeNull();
    expect(normAltcoinSeason(ALT.data).value.index).toBe(50);
  });
  it('history: sorted, invalid points dropped', () => {
    const d = structuredClone(GH.data); d.quotes.reverse(); d.quotes.push({ timestamp: 'bad', quote: { USD: {} } });
    const { value, issues } = normGlobalHistory(d);
    expect(value.points.map((p) => p.ts)).toEqual([...value.points.map((p) => p.ts)].sort((a, b) => a - b));
    expect(issues).toHaveLength(1);
    const q = normQuotesHistory(QH.data.BTC ? QH.data.BTC[0] : QH.data, 1);
    expect(q.value.points.length).toBeGreaterThan(0);
  });
});

describe('intelligence indicators (descriptive, documented formulas)', () => {
  const g = normGlobal(G.data).value, l = normListings(L.data).value;
  it('breadth excludes stablecoins and counts advancers/decliners', () => {
    const b = marketBreadth(l);
    expect(b.n).toBe(12);
    expect(b.advancers + b.decliners + b.unchanged).toBe(12);
    expect(b.formula).toMatch(/stablecoin/);
    expect(marketBreadth(null)).toMatchObject({ value: null, state: 'unavailable' });
  });
  it('every indicator carries formula, source, observed_ts and version', () => {
    const intel = buildMarketIntelligence({ global: g, listings: l, history: null });
    for (const ind of Object.values(intel.indicators)) {
      expect(ind.formula).toBeTruthy(); expect(ind.source).toBeTruthy(); expect(ind.version).toBe('cmc-intel-0.1'); expect(ind).toHaveProperty('observed_ts');
    }
    expect(intel.bands.status).toMatch(/not validated/);
  });
  it('regime: rule votes, no confidence figure, needs >= 2 votes', () => {
    const up = { state: 'up', observed_ts: 1 }, broad = { value: 0.8, state: 'broad_advance' };
    const hist = { points: Array.from({ length: 10 }, (_, i) => ({ ts: i, total_market_cap: 100 + i * 2 })) };
    expect(marketRegime({ pulse: up, breadth: broad, history: hist }).value).toBe('risk_on');
    expect(marketRegime({ pulse: { state: 'down' }, breadth: { value: 0.2, state: 'broad_decline' }, history: null }).value).toBe('risk_off');
    expect(marketRegime({ pulse: up, breadth: null, history: null }).value).toBe('unavailable');
    expect(marketRegime({ pulse: up, breadth: { value: 0.5, state: 'mixed' }, history: hist }).value).toBe('risk_on'); // +1 +1 0 = 2
    const flat7 = { points: Array.from({ length: 10 }, (_, i) => ({ ts: i, total_market_cap: 100 })) };
    const r = marketRegime({ pulse: up, breadth: { value: 0.5, state: 'mixed' }, history: flat7 });
    expect(r.confidence).toBeNull();
    expect(r.value).toBe('neutral_mixed');
  });
  it('asset vs market: relative pp, divergence when directions oppose, venue spread in bps', () => {
    const a = { id: 1, symbol: 'BTC', price: 100, pct_24h: -2 };
    const r = assetVsMarket(a, { total_market_cap_change_24h_pct: 3 }, { median_pct_24h: 1 }, { source: 'v', price: 100.5, observed_ts: 1 });
    expect(r.relative_to_market_pp).toBe(-5);
    expect(r.relative_state).toBe('underperforming');
    expect(r.divergence).toBe(true);
    expect(r.venue.spread_bps).toBeCloseTo(50, 5);
    expect(r.venue.state).toBe('venue_specific_deviation');
    expect(assetVsMarket(a, null, null, null).relative_to_market_pp).toBeNull();
    expect(assetVsMarket(null)).toBeNull();
  });
  it('dominance leadership, concentration, volatility, movers', () => {
    expect(dominanceMonitor({ btc_dominance: 60, btc_dominance_change_pp: 0.5 }, { assets: [{ id: 1, pct_24h: 3 }, { id: 2, pct_24h: 1 }, { id: 3, pct_24h: 0.5 }] }).leadership).toBe('btc_led');
    expect(concentration(g, l).value).toBeGreaterThan(0.5);
    const v = volatilityTrend({ points: Array.from({ length: 31 }, (_, i) => ({ ts: i, total_market_cap: 100 * (1 + (i % 2 ? 0.01 : -0.01) * (i > 23 ? 3 : 1)) })) });
    expect(v.state).toBe('rising');
    const mv = topMovers(l, 3);
    expect(mv.gainers).toHaveLength(3);
    expect(mv.gainers.every((x) => !['USDT', 'USDC'].includes(x.symbol))).toBe(true);
    expect(globalPulse(g).state).toBe('flat'); // recorded +0.49 % is inside the +-0.5 % flat band
    expect(globalPulse({ total_market_cap_change_24h_pct: 0.8 }).state).toBe('up');
  });
});

describe('storage, cache and credit budget (local D1 with migration 0034)', () => {
  it('cold request: one CMC call, snapshot + usage recorded with provenance; second request served from memo', async () => {
    const d1 = world(); const m = mockCmc();
    const env = env0({ DB: d1.binding, GIT_COMMIT_SHA: 'abc123' });
    const a = await getDataset(env, 'global_latest', 'global_latest', {}, { fetchImpl: m.fetchImpl, now: () => NOW });
    expect(a).toMatchObject({ state: 'live', cache: 'miss', credits: 1 });
    const row = d1.db.prepare('SELECT * FROM cmc_snapshots').get();
    expect(row).toMatchObject({ dataset: 'global_latest', credits: 1, norm_version: 'cmc-norm-1', client_version: 'cmc-client-1', git_sha: 'abc123' });
    expect(row.payload_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(row.payload_json).not.toContain('"quote"');
    expect(d1.db.prepare('SELECT * FROM cmc_usage_daily').get()).toMatchObject({ day: utcDay(NOW), endpoint: 'global_latest', calls: 1, credits: 1 });
    const b = await getDataset(env, 'global_latest', 'global_latest', {}, { fetchImpl: m.fetchImpl, now: () => NOW + MIN });
    expect(b.cache).toBe('memo');
    expect(m.cmcCalls()).toHaveLength(1);
  });
  it('a new isolate (empty memo) is served from D1 within the TTL with no CMC call; after the TTL a new call is made', async () => {
    const d1 = world(); const m = mockCmc(); const env = env0({ DB: d1.binding });
    await getDataset(env, 'fear_greed', 'fear_greed', {}, { fetchImpl: m.fetchImpl, now: () => NOW });
    resetCmcApiState();
    const b = await getDataset(env, 'fear_greed', 'fear_greed', {}, { fetchImpl: m.fetchImpl, now: () => NOW + 30 * MIN });
    expect(b.cache).toBe('d1');
    expect(m.cmcCalls()).toHaveLength(1);
    resetCmcApiState();
    const c = await getDataset(env, 'fear_greed', 'fear_greed', {}, { fetchImpl: m.fetchImpl, now: () => NOW + 61 * MIN });
    expect(c.cache).toBe('miss');
    expect(m.cmcCalls()).toHaveLength(2);
  });
  it('concurrent requests for one dataset are deduplicated into one CMC call', async () => {
    const d1 = world(); const m = mockCmc(); const env = env0({ DB: d1.binding });
    const rs = await Promise.all([1, 2, 3, 4].map(() => getDataset(env, 'cmc100', 'cmc100', {}, { fetchImpl: m.fetchImpl, now: () => NOW })));
    expect(m.cmcCalls()).toHaveLength(1);
    expect(rs.every((r) => r.state === 'live')).toBe(true);
  });
  it('provider down after a success: the last snapshot is served labelled STALE (never live) with the error', async () => {
    const d1 = world(); let down = false;
    const m = mockCmc({ '/v3/fear-and-greed/latest': () => (down ? res(503, 'x') : res(200, FG)) });
    const env = env0({ DB: d1.binding });
    await getDataset(env, 'fear_greed', 'fear_greed', {}, { fetchImpl: m.fetchImpl, now: () => NOW, sleepImpl: noSleep });
    down = true; resetCmcApiState();
    const r = await getDataset(env, 'fear_greed', 'fear_greed', {}, { fetchImpl: m.fetchImpl, now: () => NOW + 2 * H, sleepImpl: noSleep });
    expect(r).toMatchObject({ state: 'stale', error: 'http_5xx' });
    expect(r.value.value).toBe(8);
  });
  it('provider down with nothing stored: unavailable (no invented value)', async () => {
    const m = mockCmc({ '/v3/fear-and-greed/latest': () => res(500, 'x') });
    const r = await getDataset(env0({ DB: world().binding }), 'fear_greed', 'fear_greed', {}, { fetchImpl: m.fetchImpl, now: () => NOW, sleepImpl: noSleep });
    expect(r).toMatchObject({ state: 'unavailable', value: null, error: 'http_5xx' });
  });
  it('daily credit ceiling: blocks the request before any network call', async () => {
    const d1 = world(); const m = mockCmc();
    d1.db.prepare('INSERT INTO cmc_credit_budget (day, month, reserved, updated_ts) VALUES (?,?,?,?)').run(utcDay(NOW), '2026-11', 300, NOW);
    const r = await getDataset(env0({ DB: d1.binding }), 'global_latest', 'global_latest', {}, { fetchImpl: m.fetchImpl, now: () => NOW });
    expect(r).toMatchObject({ state: 'unavailable', error: 'budget_exhausted' });
    expect(m.cmcCalls()).toHaveLength(0);
  });
  it('monthly credit ceiling counts every day of the month', async () => {
    const d1 = world(); const m = mockCmc();
    const ins = d1.db.prepare('INSERT INTO cmc_credit_budget (day, month, reserved, updated_ts) VALUES (?,?,?,?)');
    ins.run('2026-11-01', '2026-11', 50, NOW); ins.run('2026-11-10', '2026-11', 50, NOW); ins.run('2026-10-31', '2026-10', 9999, NOW);
    const r = await getDataset(env0({ DB: d1.binding, CMC_MONTHLY_CREDIT_CAP: '100' }), 'global_latest', 'global_latest', {}, { fetchImpl: m.fetchImpl, now: () => NOW });
    expect(r.error).toBe('budget_exhausted');
    const u = await readUsage(d1.binding, NOW);
    expect(u.month.credits).toBe(100);
  });
  it('tables missing (migration not applied): fails closed, no CMC request', async () => {
    const m = mockCmc();
    const r = await getDataset(env0({ DB: makeD1([]).binding }), 'global_latest', 'global_latest', {}, { fetchImpl: m.fetchImpl, now: () => NOW });
    expect(r).toMatchObject({ state: 'unavailable', error: 'storage_unavailable' });
    expect(m.cmcCalls()).toHaveLength(0);
  });
  it('reservation fails closed when the ledger is unreadable: the reservation throws and no request is sent', async () => {
    const b = d1Budget(makeD1([]).binding, () => NOW);
    await expect(b.reserve(1, cmcConfig(env0()))).rejects.toThrow();
    const m = mockCmc();
    const r = await cmcRequest(env0(), 'global_latest', {}, { fetchImpl: m.fetchImpl, budget: b });
    expect(r.error).toBe('budget_unavailable');
    expect(m.calls).toHaveLength(0);
  });
  it('429 is recorded in the usage ledger', async () => {
    const d1 = world();
    const m = mockCmc({ '/v1/global-metrics/quotes/latest': () => res(429, { status: { error_code: 1008, credit_count: 0 } }) });
    await getDataset(env0({ DB: d1.binding }), 'global_latest', 'global_latest', {}, { fetchImpl: m.fetchImpl, now: () => NOW });
    expect(d1.db.prepare('SELECT rate_limited, errors FROM cmc_usage_daily').get()).toEqual({ rate_limited: 1, errors: 1 });
  });
  it('retention prune deletes only cmc_snapshots rows older than 30 days, bounded', async () => {
    const d1 = world(); const m = mockCmc(); const env = env0({ DB: d1.binding });
    d1.db.prepare("INSERT INTO cmc_snapshots (dataset, endpoint, fetched_ts, credits, status, payload_json, payload_hash, norm_version, client_version) VALUES ('old','/x',?,0,'ok','{}','h','n','c')").run(NOW - 40 * 24 * H);
    await getDataset(env, 'global_latest', 'global_latest', {}, { fetchImpl: m.fetchImpl, now: () => NOW });
    expect(d1.db.prepare("SELECT COUNT(*) AS n FROM cmc_snapshots WHERE dataset = 'old'").get().n).toBe(0);
    expect(d1.db.prepare("SELECT COUNT(*) AS n FROM cmc_snapshots").get().n).toBe(1);
    expect(d1.log.filter((l) => /^DELETE/.test(l.sql)).every((l) => /FROM cmc_snapshots/.test(l.sql) && /LIMIT 500/.test(l.sql))).toBe(true);
  });
  it('as-of context never uses a snapshot fetched after ts (no look-ahead)', async () => {
    const d1 = world(); const m = mockCmc(); const env = env0({ DB: d1.binding });
    await getDataset(env, 'global_latest', 'global_latest', {}, { fetchImpl: m.fetchImpl, now: () => NOW });
    expect(await snapshotAsOf(d1.binding, 'global_latest', NOW - 1)).toBeNull();
    const ctx = await cmcContextAsOf(env, NOW - 1);
    expect(ctx.global).toBeNull();
    const ctx2 = await cmcContextAsOf(env, NOW + 1);
    expect(ctx2.global.snapshot_fetched_ts).toBeLessThanOrEqual(NOW + 1);
  });
  it('history params are aligned to the interval (stable cache keys across isolates)', () => {
    expect(historyParams('24H', NOW + 7 * MIN)).toEqual(historyParams('24H', NOW + 14 * MIN));
    expect(historyParams('1M', NOW).interval).toBe('daily');
  });
});

describe('prediction context (read-only, isolated) and cross-source window check', () => {
  it('window check: hit/miss from CryptoPulse outcome, CMC window return and source gap; NEUTRAL is neither', () => {
    const pts = [{ ts: 0, price: 100 }, { ts: 24 * H, price: 103 }];
    const r = windowCheck({ ts: 60e3, target_ts: 24 * H + 60e3, direction: 'UP', realized_up: 1, realized_return_pct: 3.2 }, pts);
    expect(r).toMatchObject({ available: true, cmc_return_pct: 3, cryptopulse_return_pct: 3.2, source_gap_pp: 0.2, outcome_cryptopulse: 'hit', sources_agree_on_direction: true });
    expect(windowCheck({ ts: 0, target_ts: 24 * H, direction: 'DOWN', realized_up: 1, realized_return_pct: 3 }, pts).outcome_cryptopulse).toBe('miss');
    expect(windowCheck({ ts: 0, target_ts: 24 * H, direction: 'NEUTRAL', realized_up: 1, realized_return_pct: 3 }, pts).outcome_cryptopulse).toBeNull();
    expect(windowCheck({ ts: 0, target_ts: 48 * H, direction: 'UP' }, pts).available).toBe(false);
  });
  it('a missing predictions table makes only that model unavailable, with one bounded SELECT', async () => {
    const d1 = makeD1([]);
    const r = await readKnn(d1.binding, 'BTC');
    expect(r.available).toBe(false);
    expect(d1.log.every((l) => /^SELECT/.test(l.sql) && /LIMIT 16/.test(l.sql))).toBe(true);
  });
});

describe('routes (handleCmcRoutes)', () => {
  const call = async (path, env, m, method = 'GET') => {
    const r = await handleCmcRoutes(new Request('https://w' + path, { method }), env, new URL('https://w' + path), { 'Access-Control-Allow-Origin': '*' }, { fetchImpl: m.fetchImpl, now: () => NOW, sleepImpl: noSleep });
    return { status: r.status, body: JSON.parse(await r.text()), headers: r.headers };
  };
  it('ignores other paths; GET only; unknown route 404; bad range 400', async () => {
    const m = mockCmc(); const env = env0({ DB: world().binding });
    expect(await handleCmcRoutes(new Request('https://w/api/technical'), env, new URL('https://w/api/technical'))).toBeNull();
    expect((await call('/api/cmc/market', env, m, 'POST')).status).toBe(405);
    expect((await call('/api/cmc/xyz', env, m)).status).toBe(404);
    expect((await call('/api/cmc/history?range=5Y', env, m)).status).toBe(400);
    expect((await call('/api/cmc/context', env, m)).status).toBe(400);
  });
  it('disabled integration: explicit disabled state, no CMC request, status still answers', async () => {
    const m = mockCmc(); const env = { DB: world().binding, CMC_ENABLED: '0', CMC_API_KEY: KEY };
    const r = await call('/api/cmc/market', env, m);
    expect(r.body).toMatchObject({ ok: false, enabled: false, state: 'disabled' });
    const s = await call('/api/cmc/status', env, m);
    expect(s.body).toMatchObject({ ok: true, health: 'DISABLED', config: { enabled: false, key_configured: true } });
    expect(m.cmcCalls()).toHaveLength(0);
  });
  it('market: overview, 8 indicators, movers, provenance per dataset, attribution', async () => {
    const m = mockCmc(); const env = env0({ DB: world().binding });
    const { status, body } = await call('/api/cmc/market', env, m);
    expect(status).toBe(200);
    expect(body.overview.btc_dominance).toBeGreaterThan(50);
    expect(Object.keys(body.intelligence.indicators)).toHaveLength(8);
    expect(body.provenance.map((p) => p.dataset)).toEqual(['global_latest', 'listings_top100', 'fear_greed', 'altcoin_season', 'cmc100', 'global_history:1M']);
    expect(body.provenance.every((p) => p.provider === 'CoinMarketCap' && p.fetched_ts === NOW)).toBe(true);
    expect(body.attribution).toMatch(/CoinMarketCap/);
    expect(m.cmcCalls()).toHaveLength(6);
  });
  it('market with every CMC endpoint failing: 200 with unavailable datasets (dashboard keeps working)', async () => {
    const fail = () => res(500, 'x');
    const m = mockCmc(Object.fromEntries(Object.values(CMC_ENDPOINTS).map((e) => [e.path, fail])));
    const { status, body } = await call('/api/cmc/market', env0({ DB: world().binding }), m);
    expect(status).toBe(200);
    expect(body.overview).toBeNull();
    expect(body.provenance.every((p) => p.state === 'unavailable')).toBe(true);
    expect(body.intelligence.indicators.market_regime.value).toBe('unavailable');
  });
  it('assets: three tracked assets with relative performance, venue spread and prediction context', async () => {
    const d1 = world();
    d1.db.exec('CREATE TABLE predictions (id INTEGER PRIMARY KEY, ts INTEGER, target_ts INTEGER, horizon_hours INTEGER, p_up REAL, calibrated_p_up REAL, btc_price_at_prediction REAL, realized_up INTEGER, realized_return REAL, resolved_ts INTEGER)');
    d1.db.prepare('INSERT INTO predictions VALUES (1, ?, ?, 24, 0.6, NULL, 84000, NULL, NULL, NULL)').run(NOW - H, NOW + 23 * H);
    const m = mockCmc();
    const { body } = await call('/api/cmc/assets', env0({ DB: d1.binding }), m);
    expect(body.assets.map((a) => a.symbol)).toEqual(['BTC', 'ETH', 'LINK']);
    const btc = body.assets[0];
    expect(btc.venue.source).toMatch(/Hyperliquid/);
    expect(btc.prediction_context.knn.latest).toMatchObject({ id: 1, direction: 'UP' });
    expect(body.assets[1].prediction_context.knn.available).toBe(false);
    expect(body.governance).toMatch(/not an input/);
  });
  it('status: usage, ceilings and CMC account counters (0-credit key/info), never the key', async () => {
    const m = mockCmc(); const env = env0({ DB: world().binding });
    const { body } = await call('/api/cmc/status', env, m);
    expect(body).toMatchObject({ health: 'OK', config: { enabled: true, key_configured: true, daily_credit_cap: 300, monthly_credit_cap: 9000 } });
    expect(body.cmc_account).toMatchObject({ ok: true, plan: { credit_limit_monthly: 15000 } });
    expect(JSON.stringify(body)).not.toContain(KEY);
  });
});

describe('worker.js wiring and governance', () => {
  const SRC = readFileSync(join(ROOT, 'worker.js'), 'utf8');
  it('routes are dispatched from the fetch handler only; scheduled() reaches CMC only through Sentiment V3 (OD-26)', () => {
    expect(SRC.match(/handleCmcRoutes\(/g)).toHaveLength(1);
    const sched = SRC.slice(SRC.indexOf('async scheduled(event, env, ctx)'));
    // OD-26 (2026-11-27): the only scheduled path to cmc/ is runSentimentV3Cycle, in the GLM_SCHEDULE_CRON invocation only.
    expect(sched).not.toMatch(/handleCmcRoutes|getDataset|cmcRequest|cmcMarket|cmcAssets|cmc\/api|cmc\/client/);
    const glmBranch = sched.slice(sched.indexOf('if (event.cron === GLM_SCHEDULE_CRON)'), sched.indexOf("if (event.cron === '0 7 * * *')"));
    expect(glmBranch.match(/runSentimentV3Cycle\(/g)).toHaveLength(1);
    expect(sched.match(/runSentimentV3Cycle\(/g)).toHaveLength(1);   // not in the hourly V2 chain, not in the prediction tick, not at 07:00
  });
  it('OD-26: only sentiment-v3/ imports cmc/; V1/V2, prediction, GLM, learning and research modules never do', () => {
    const dirs = ['glm', 'sentiment-v2', 'learning', 'technical', 'comparison', 'events', 'observability', 'ops', 'research', 'dispatcher'];
    for (const d of dirs) {
      let files = [];
      try { files = readdirSync(join(ROOT, d)).filter((f) => f.endsWith('.js') || f.endsWith('.mjs')); } catch { files = []; }
      for (const f of files) expect(readFileSync(join(ROOT, d, f), 'utf8'), `${d}/${f}`).not.toMatch(/from ['"][./]*cmc\//);
    }
    expect(readFileSync(join(ROOT, 'sentiment-v3', 'cycle.js'), 'utf8')).toMatch(/from '\.\.\/cmc\/api\.js'/);
  });
  it('no prediction, selection, calibration, GLM or Sentiment V2 module imports the CMC module', () => {
    for (const f of ['glm/runner.js', 'glm/adapters.js', 'glm/package.js', 'glm/signal.js', 'glm/learning.js', 'sentiment-v2/collector.js', 'sentiment-v2/evidence-score.js', 'sentiment-v2/forecast-family.js', 'technical/snapshot.js']) {
      expect(readFileSync(join(ROOT, f), 'utf8')).not.toMatch(/cmc\//);
    }
    const imports = SRC.split('\n').filter((l) => /^import .*cmc\//.test(l));
    expect(imports).toEqual(["import { handleCmcRoutes } from './cmc/api.js';"]);
  });
  it('production and staging enable the integration with the default ceilings and no rate-limiter bypass', () => {
    const prod = readFileSync(join(ROOT, 'wrangler.toml'), 'utf8');
    expect(prod).toMatch(/^CMC_ENABLED = "1"$/m);
    expect(prod).not.toMatch(/^CMC_(DAILY|MONTHLY)_CREDIT_CAP|^CMC_BASE_URL|^CMC_ALLOW_NO_RATE_LIMITER|^CMC_API_KEY/m);   // defaults 300/9000, CMC host only, key = secret
    const st = readFileSync(join(ROOT, 'wrangler.staging.toml'), 'utf8');
    expect(st).toMatch(/^CMC_ENABLED = "1"$/m);
    expect(st).toMatch(/^CMC_DAILY_CREDIT_CAP = "300"$/m);
  });
  it('migration 0034 is additive and only creates cmc_* objects', () => {
    const body = MIGRATION.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n');
    expect(body).not.toMatch(/\b(ALTER|DROP|DELETE|UPDATE|INSERT)\b/i);
    const created = [...body.matchAll(/CREATE (?:TABLE|INDEX) IF NOT EXISTS (\w+)/g)].map((x) => x[1]);
    expect(created).toEqual(['cmc_snapshots', 'idx_cmc_snapshots_dataset_fetched', 'cmc_credit_budget', 'idx_cmc_credit_budget_month', 'cmc_usage_daily']);
  });
  it('the real worker.js entry point serves /api/cmc/status (disabled by default config) without touching other tables', async () => {
    const { default: worker } = await import('../worker.js');
    const d1 = world();
    const r = await worker.fetch(new Request('https://w/api/cmc/status'), { DB: d1.binding, CMC_ENABLED: '0' }, { waitUntil() {} });
    const j = await r.json();
    expect(j).toMatchObject({ ok: true, health: 'DISABLED' });
    expect(d1.log.every((l) => /cmc_|d1_usage/.test(l.sql))).toBe(true);
  });
});

// ---- Audit remediation (2026-11-22): atomic credit reservation, ledger fail-closed, abuse protection, migration rollback ----
const budgetRow = (d1, day = utcDay(NOW)) => d1.db.prepare('SELECT reserved, actual, unknown, attempts FROM cmc_credit_budget WHERE day = ?').get(day);
const CFG = (daily = 300, monthly = 9000) => ({ daily_credit_cap: daily, monthly_credit_cap: monthly });

describe('atomic credit reservation (cmc_credit_budget)', () => {
  it('reserveCredits is one conditional statement: allowed up to the daily ceiling, refused beyond it', async () => {
    const d1 = world();
    for (let i = 0; i < 3; i++) expect((await reserveCredits(d1.binding, 1, CFG(3), NOW)).ok).toBe(true);
    const r = await reserveCredits(d1.binding, 1, CFG(3), NOW);
    expect(r).toMatchObject({ ok: false, error: 'budget_exhausted' });
    expect(budgetRow(d1).reserved).toBe(3);
    expect(d1.log.filter((l) => /cmc_credit_budget/.test(l.sql) && /^INSERT/.test(l.sql))).toHaveLength(4);
  });
  it('monthly ceiling counts every day of the month and ignores other months', async () => {
    const d1 = world();
    d1.db.prepare("INSERT INTO cmc_credit_budget (day, month, reserved, updated_ts) VALUES ('2026-11-01','2026-11',8,0), ('2026-10-31','2026-10',500,0)").run();
    expect((await reserveCredits(d1.binding, 2, CFG(300, 10), NOW)).ok).toBe(true);
    expect((await reserveCredits(d1.binding, 1, CFG(300, 10), NOW)).ok).toBe(false);
  });
  it('CONCURRENCY: 40 simultaneous requests (any isolate) against a ceiling of 10 send exactly 10 upstream calls', async () => {
    const d1 = world(); const m = mockCmc();
    const env = env0({ DB: d1.binding, CMC_DAILY_CREDIT_CAP: '10', CMC_MAX_CALLS_PER_MINUTE: '50' });
    // a separate budget object per request models separate isolates sharing only the D1 database
    const rs = await Promise.all(Array.from({ length: 40 }, () => cmcRequest(env, 'fear_greed', {}, { fetchImpl: m.fetchImpl, budget: d1Budget(d1.binding, () => NOW), now: () => NOW })));
    expect(m.cmcCalls()).toHaveLength(10);
    expect(rs.filter((r) => r.ok)).toHaveLength(10);
    expect(rs.filter((r) => r.error === 'budget_exhausted')).toHaveLength(30);
    expect(budgetRow(d1)).toMatchObject({ reserved: 10, actual: 10, attempts: 10 });
  });
  it('CONCURRENCY with mixed costs never exceeds the ceiling (reserved total <= cap at every point)', async () => {
    const d1 = world();
    const results = await Promise.all(Array.from({ length: 60 }, (_, i) => reserveCredits(d1.binding, 1 + (i % 3), CFG(25), NOW)));
    const granted = results.filter((r) => r.ok).reduce((s, r) => s + r.token.est, 0);
    expect(granted).toBeLessThanOrEqual(25);
    expect(budgetRow(d1).reserved).toBe(granted);
  });
  it('settlement replaces the estimate by CMC\'s reported credit_count (lower and higher)', async () => {
    const d1 = world();
    const t = (await reserveCredits(d1.binding, 3, CFG(), NOW)).token;
    await settleCredits(d1.binding, t, { endpoint: 'quotes_history', credits: 2, known: true, ts: NOW });
    expect(budgetRow(d1)).toMatchObject({ reserved: 2, actual: 2, unknown: 0, attempts: 1 });
    const t2 = (await reserveCredits(d1.binding, 1, CFG(), NOW)).token;
    await settleCredits(d1.binding, t2, { endpoint: 'quotes_history', credits: 4, known: true, ts: NOW });
    expect(budgetRow(d1)).toMatchObject({ reserved: 6, actual: 6 });
  });
  it('unknown cost (timeout / non-JSON): the estimate stays reserved and is counted as unknown', async () => {
    const d1 = world();
    const fetchImpl = async () => { const e = new Error('x'); e.name = 'AbortError'; throw e; };
    const r = await cmcRequest(env0(), 'global_latest', {}, { fetchImpl, budget: d1Budget(d1.binding, () => NOW), sleepImpl: noSleep, now: () => NOW });
    expect(r).toMatchObject({ ok: false, error: 'timeout', attempts: 2 });
    expect(budgetRow(d1)).toMatchObject({ reserved: 2, actual: 0, unknown: 2, attempts: 2 });
  });
  it('RETRIES: every attempt is reserved and settled separately; known 5xx cost of 0 is released', async () => {
    const d1 = world(); let n = 0;
    const m = mockCmc({ '/v1/global-metrics/quotes/latest': () => (++n === 1 ? res(500, { status: { error_code: 500, credit_count: 0 } }) : res(200, G)) });
    const r = await cmcRequest(env0(), 'global_latest', {}, { fetchImpl: m.fetchImpl, budget: d1Budget(d1.binding, () => NOW), sleepImpl: noSleep, now: () => NOW });
    expect(r).toMatchObject({ ok: true, attempts: 2 });
    expect(budgetRow(d1)).toMatchObject({ reserved: 1, actual: 1, attempts: 2 });
    expect(d1.db.prepare('SELECT calls, credits, errors FROM cmc_usage_daily').get()).toEqual({ calls: 2, credits: 1, errors: 1 });
  });
  it('RETRY without budget: the retry is not sent when it cannot be reserved', async () => {
    const d1 = world(); const m = mockCmc({ '/v1/global-metrics/quotes/latest': () => res(503, 'down') });
    const r = await cmcRequest(env0({ CMC_DAILY_CREDIT_CAP: '1' }), 'global_latest', {}, { fetchImpl: m.fetchImpl, budget: d1Budget(d1.binding, () => NOW), sleepImpl: noSleep, now: () => NOW });
    expect(m.calls).toHaveLength(1);
    expect(r).toMatchObject({ ok: false, error: 'http_5xx', attempts: 1 });
    expect(r.message).toMatch(/retry not sent/);
  });
  it('a credit-costing request without any budget is refused (fail closed); key/info (0 credits) needs none', async () => {
    const m = mockCmc();
    expect((await cmcRequest(env0(), 'global_latest', {}, { fetchImpl: m.fetchImpl })).error).toBe('budget_unavailable');
    expect((await cmcRequest(env0(), 'key_info', {}, { fetchImpl: m.fetchImpl })).ok).toBe(true);
    expect(m.cmcCalls().map((c) => c.path)).toEqual(['/v1/key/info']);
  });
  it('credit estimates are upper bounds sized from the request', () => {
    expect(estimateCredits('global_latest')).toBe(1);
    expect(estimateCredits('global_history', historyParams('24H', NOW))).toBe(1);
    expect(estimateCredits('global_history', historyParams('3M', NOW))).toBe(1);
    expect(estimateCredits('quotes_history', { id: '1', interval: '15m', time_start: '2026-11-21T00:00:00Z', time_end: '2026-11-22T01:00:00Z' })).toBe(2);
    expect(estimateCredits('quotes_history', { id: '1' })).toBe(5);
    expect(estimateCredits('key_info')).toBe(0);
  });
});

describe('ledger write failures fail closed (no silent swallow)', () => {
  const failingSettle = (d1) => ({ reserve: (est, cfg) => reserveCredits(d1.binding, est, cfg, NOW), settle: async () => { throw new Error('D1_ERROR: write failed'); } });
  it('settlement failure: data already received is returned with ledger_error, then this isolate pauses CMC requests', async () => {
    const d1 = world(); const m = mockCmc(); const logs = [];
    const r = await cmcRequest(env0(), 'global_latest', {}, { fetchImpl: m.fetchImpl, budget: failingSettle(d1), now: () => NOW, log: (o) => logs.push(o) });
    expect(r.ok).toBe(true);
    expect(r.ledger_error).toMatch(/write failed/);
    expect(logs.some((l) => l.msg === 'cmc_ledger_write_failed')).toBe(true);
    const r2 = await cmcRequest(env0(), 'listings_top100', {}, { fetchImpl: m.fetchImpl, budget: d1Budget(d1.binding, () => NOW), now: () => NOW + 60e3 });
    expect(r2.error).toBe('ledger_unavailable');
    expect(m.cmcCalls()).toHaveLength(1);
    expect(cmcClientState().counters.ledger_failures).toBe(1);
    // the reservation of the failed settlement stays counted at its estimate (conservative)
    expect(budgetRow(d1).reserved).toBe(1);
    const r3 = await cmcRequest(env0(), 'listings_top100', {}, { fetchImpl: m.fetchImpl, budget: d1Budget(d1.binding, () => NOW), now: () => NOW + CMC_DEFAULTS.ledgerFailCooldownMs + 1 });
    expect(r3.ok).toBe(true);
  });
  it('usage-statistics write failure rolls back the settlement too (one transaction) and fails closed', async () => {
    const d1 = world();
    d1.db.exec('DROP TABLE cmc_usage_daily');
    const m = mockCmc();
    const r = await cmcRequest(env0(), 'fear_greed', {}, { fetchImpl: m.fetchImpl, budget: d1Budget(d1.binding, () => NOW), now: () => NOW });
    expect(r.ledger_error).toBeTruthy();
    expect(budgetRow(d1)).toMatchObject({ reserved: 1, actual: 0, attempts: 0 });   // settlement rolled back; estimate kept
    expect((await cmcRequest(env0(), 'fear_greed', {}, { fetchImpl: m.fetchImpl, budget: d1Budget(d1.binding, () => NOW), now: () => NOW + 1 })).error).toBe('ledger_unavailable');
  });
  it('status reports DEGRADED while the ledger pause is active', async () => {
    const d1 = world(); const m = mockCmc();
    await cmcRequest(env0(), 'global_latest', {}, { fetchImpl: m.fetchImpl, budget: failingSettle(d1), now: () => NOW });
    const r = await handleCmcRoutes(new Request('https://w/api/cmc/status'), env0({ DB: d1.binding }), new URL('https://w/api/cmc/status'), {}, { fetchImpl: m.fetchImpl, now: () => NOW + 1000 });
    const j = await r.json();
    expect(j.health).toBe('DEGRADED');
    expect(j.isolate.client.last_ledger_error).toMatch(/write failed/);
  });
});

describe('public exposure and abuse protection of /api/cmc/*', () => {
  const route = (path, env, extra = {}) => handleCmcRoutes(new Request('https://w' + path, { headers: { 'CF-Connecting-IP': '203.0.113.7' } }), env, new URL('https://w' + path), {}, { fetchImpl: mockCmc().fetchImpl, now: () => NOW, sleepImpl: noSleep, ...extra });
  it('enabled without rate-limit bindings: every route fails closed (503), no D1 read, no CMC call', async () => {
    const d1 = world(); const m = mockCmc();
    for (const p of ['/api/cmc/status', '/api/cmc/market', '/api/cmc/history?range=7D', '/api/cmc/assets', '/api/cmc/context?ts=' + NOW]) {
      const r = await handleCmcRoutes(new Request('https://w' + p), { CMC_API_KEY: KEY, CMC_ENABLED: '1', DB: d1.binding }, new URL('https://w' + p), {}, { fetchImpl: m.fetchImpl, now: () => NOW });
      expect(r.status).toBe(503);
    }
    expect(m.calls).toHaveLength(0);
    expect(d1.log).toHaveLength(0);
  });
  it('per-IP and global limiters are both consulted with the client IP; a refusal returns 429 + Retry-After before any work', async () => {
    const d1 = world();
    const deny = { async limit() { return { success: false }; } };
    const ip = allowRL(), gl = allowRL();
    await route('/api/cmc/context?ts=' + NOW, env0({ DB: d1.binding, CMC_RATE_LIMITER: ip, CMC_GLOBAL_RATE_LIMITER: gl }));
    expect(ip.calls[0]).toEqual({ key: 'cmc:ip:203.0.113.7' });
    expect(gl.calls[0]).toEqual({ key: 'cmc:all' });
    d1.log.length = 0;
    const r = await route('/api/cmc/market', env0({ DB: d1.binding, CMC_RATE_LIMITER: deny }));
    expect(r.status).toBe(429);
    expect(r.headers.get('Retry-After')).toBe('60');
    expect(d1.log).toHaveLength(0);
    const r2 = await route('/api/cmc/market', env0({ DB: d1.binding, CMC_GLOBAL_RATE_LIMITER: deny }));
    expect(r2.status).toBe(429);
  });
  it('a throwing rate limiter fails closed (503)', async () => {
    const boom = { async limit() { throw new Error('rl down'); } };
    expect((await route('/api/cmc/market', env0({ DB: world().binding, CMC_RATE_LIMITER: boom }))).status).toBe(503);
  });
  it('disabled (production): every route answers from configuration only, with no D1 read and no CMC call', async () => {
    const d1 = world(); const m = mockCmc();
    for (const p of ['/api/cmc/status', '/api/cmc/market', '/api/cmc/history', '/api/cmc/assets', '/api/cmc/context?ts=1']) {
      const r = await handleCmcRoutes(new Request('https://w' + p), { CMC_ENABLED: '0', DB: d1.binding }, new URL('https://w' + p), {}, { fetchImpl: m.fetchImpl, now: () => NOW });
      expect(r.status).toBe(200);
      const j = await r.json();
      expect(j.ok === false || j.health === 'DISABLED').toBe(true);
    }
    expect(d1.log).toHaveLength(0);
    expect(m.calls).toHaveLength(0);
  });
  it('edge cache absorbs repeated requests: the second identical request reads nothing from D1', async () => {
    const store = new Map();
    const edge = { async match(k) { const v = store.get(k.url); return v ? new Response(v) : undefined; }, async put(k, r) { store.set(k.url, await r.text()); } };
    const d1 = world();
    const env = env0({ DB: d1.binding });
    const a = await route('/api/cmc/history?range=7d&junk=1', env, { edge });
    expect(a.status).toBe(200);
    d1.log.length = 0; resetCmcApiState();
    const b = await route('/api/cmc/history?range=7D', env, { edge });
    expect(b.headers.get('X-CMC-Edge-Cache')).toBe('hit');
    expect(d1.log).toHaveLength(0);
    expect([...store.keys()]).toEqual(['https://w/api/cmc/history?range=7D']);   // normalised key: unknown params ignored
  });
  it('context rejects future timestamps (no look-ahead, no cache poisoning with future keys)', async () => {
    expect((await route('/api/cmc/context?ts=' + (NOW + 3600e3), env0({ DB: world().binding }))).status).toBe(400);
  });
  it('checkRateLimit: local opt-out flag only works when explicitly set, and wrangler files never set it', async () => {
    const cfg = cmcConfig(env0());
    expect((await checkRateLimit(new Request('https://w'), { CMC_ALLOW_NO_RATE_LIMITER: '1' }, cfg)).ok).toBe(true);
    expect((await checkRateLimit(new Request('https://w'), {}, cfg)).status).toBe(503);
    for (const f of ['wrangler.toml', 'wrangler.staging.toml']) expect(readFileSync(join(ROOT, f), 'utf8')).not.toMatch(/CMC_ALLOW_NO_RATE_LIMITER/);
  });
  it('staging and production declare both rate-limit bindings in separate namespaces; production enabled', () => {
    const st = readFileSync(join(ROOT, 'wrangler.staging.toml'), 'utf8');
    expect(st).toMatch(/name = "CMC_RATE_LIMITER"/);
    expect(st).toMatch(/name = "CMC_GLOBAL_RATE_LIMITER"/);
    const pr = readFileSync(join(ROOT, 'wrangler.toml'), 'utf8');
    // Production is deployed by cloudflare/wrangler-action@v3 (wrangler 3.90.0), which silently drops a top-level [[ratelimits]]
    // table; the bindings must use the [[unsafe.bindings]] type "ratelimit" form there (deploy run 45250352934 shipped without them).
    expect(pr).toMatch(/\[\[unsafe\.bindings\]\]\nname = "CMC_RATE_LIMITER"\ntype = "ratelimit"\nnamespace_id = "7311"\nsimple = \{ limit = 30, period = 60 \}/);
    expect(pr).toMatch(/\[\[unsafe\.bindings\]\]\nname = "CMC_GLOBAL_RATE_LIMITER"\ntype = "ratelimit"\nnamespace_id = "7312"\nsimple = \{ limit = 300, period = 60 \}/);
    expect(pr).not.toMatch(/^\[\[ratelimits\]\]/m);
    expect(readFileSync(join(ROOT, '.github/workflows/deploy.yml'), 'utf8')).toMatch(/cloudflare\/wrangler-action@v3/);
    expect(st).toMatch(/namespace_id = "7301"/);
    expect(pr).toMatch(/^CMC_ENABLED = "1"$/m);
    expect(readFileSync(join(ROOT, '.github/workflows/deploy-sv2-staging.yml'), 'utf8')).toMatch(/'workers_dev', 'ratelimits'\}/);
  });
});

describe('migration 0034 and its rollback', () => {
  it('applies, rolls back completely, and re-applies cleanly (idempotent)', async () => {
    const down = readFileSync(join(ROOT, '.ai/rollback/0034_cmc_market_intelligence.down.sql'), 'utf8');
    const d1 = makeD1([MIGRATION]);
    const objs = () => d1.db.prepare("SELECT name FROM sqlite_master WHERE name LIKE '%cmc%' ORDER BY name").all().map((r) => r.name);
    expect(objs()).toEqual(['cmc_credit_budget', 'cmc_snapshots', 'cmc_usage_daily', 'idx_cmc_credit_budget_month', 'idx_cmc_snapshots_dataset_fetched',
      'sqlite_autoindex_cmc_credit_budget_1', 'sqlite_autoindex_cmc_usage_daily_1']);
    d1.db.exec(MIGRATION);   // IF NOT EXISTS: re-running is harmless
    d1.db.exec(down);
    expect(objs()).toEqual([]);
    d1.db.exec(MIGRATION);
    expect(objs()).toHaveLength(7);
  });
  it('passes the staging runner\'s additive-SQL validator and is in its plan', async () => {
    const sm = await import('../scripts/staging-migrations.mjs');
    expect(() => sm.assertAdditive('0034_cmc_market_intelligence.sql', MIGRATION)).not.toThrow();
    expect(sm.PLAN.map((p) => p.file)).toContain('0034_cmc_market_intelligence.sql');
  });
  it('the rollback only touches cmc_* objects', () => {
    const down = readFileSync(join(ROOT, '.ai/rollback/0034_cmc_market_intelligence.down.sql'), 'utf8').split('\n').filter((l) => !l.trim().startsWith('--')).join('\n');
    const targets = [...down.matchAll(/DROP (?:TABLE|INDEX) IF EXISTS (\w+)/g)].map((m) => m[1]);
    expect(targets.length).toBe(5);
    expect(targets.every((t) => /cmc_/.test(t))).toBe(true);
  });
});

// ---- Licensing / production readiness (2026-11-22): strict host allowlist and the attribution required by the Commercial Terms ----
describe('CMC host allowlist (the key is only ever sent to https://pro-api.coinmarketcap.com)', () => {
  it('accepts only the exact CMC Pro API origin', async () => {
    const { isAllowedCmcBase, isAllowedCmcUrl } = await import('../cmc/client.js');
    expect(isAllowedCmcBase('https://pro-api.coinmarketcap.com')).toBe(true);
    expect(isAllowedCmcBase('https://pro-api.coinmarketcap.com/')).toBe(true);
    for (const bad of ['http://pro-api.coinmarketcap.com', 'https://pro-api.coinmarketcap.com.evil.example', 'https://evil.example/pro-api.coinmarketcap.com',
      'https://sandbox-api.coinmarketcap.com', 'https://pro-api.coinmarketcap.com:8443', 'https://user:pw@pro-api.coinmarketcap.com', 'https://pro-api.coinmarketcap.com/v1',
      'https://pro-api.coinmarketcap.com/?x=1', 'https://pulseworker-v2-staging.quiquandon.workers.dev', 'not a url', '']) {
      expect(isAllowedCmcBase(bad), bad).toBe(false);
    }
    expect(isAllowedCmcUrl('https://pro-api.coinmarketcap.com/v1/key/info')).toBe(true);
    expect(isAllowedCmcUrl('https://pro-api.coinmarketcap.com.evil.example/v1/key/info')).toBe(false);
  });
  it('a non-allowlisted CMC_BASE_URL disables the integration: no request is sent and the key is never attached', async () => {
    const calls = [];
    const fetchImpl = async (u, init) => { calls.push({ u, key: init && init.headers && init.headers['X-CMC_PRO_API_KEY'] }); return res(200, G); };
    for (const base of ['https://evil.example', 'https://pro-api.coinmarketcap.com.evil.example', 'http://pro-api.coinmarketcap.com']) {
      const env = env0({ CMC_BASE_URL: base });
      expect(cmcConfig(env)).toMatchObject({ enabled: false, reason: expect.stringMatching(/only https:\/\/pro-api\.coinmarketcap\.com/) });
      const r = await creq(env, 'global_latest', {}, { fetchImpl });
      expect(r.error).toBe('disabled');
    }
    expect(calls).toHaveLength(0);
  });
});

describe('CMC attribution (Commercial Terms wording)', () => {
  it('every data route carries "Data provided by CoinMarketCap.com" with the hyperlink target and a non-endorsement note', async () => {
    const m = mockCmc(); const env = env0({ DB: world().binding });
    for (const p of ['/api/cmc/market', '/api/cmc/history?range=24H', '/api/cmc/assets', `/api/cmc/context?ts=${NOW}`, '/api/cmc/status']) {
      const r = await handleCmcRoutes(new Request('https://w' + p), env, new URL('https://w' + p), {}, { fetchImpl: m.fetchImpl, now: () => NOW, sleepImpl: noSleep });
      const j = await r.json();
      expect(j.attribution, p).toMatch(/^Data provided by CoinMarketCap\.com \(https:\/\/coinmarketcap\.com\)/);
      expect(j.attribution).toMatch(/not affiliated with, sponsored by or endorsed by CoinMarketCap/);
    }
  });
});

describe('public routes publish derived, application-level fields only (no raw CMC response structures)', () => {
  it('no raw CMC envelope or listing fields appear in any data route', async () => {
    const m = mockCmc(); const env = env0({ DB: world().binding });
    for (const p of ['/api/cmc/market', '/api/cmc/history?range=7D', '/api/cmc/assets', `/api/cmc/context?ts=${NOW}`]) {
      const r = await handleCmcRoutes(new Request('https://w' + p), env, new URL('https://w' + p), {}, { fetchImpl: m.fetchImpl, now: () => NOW, sleepImpl: noSleep });
      const t = await r.text();
      for (const raw of ['"quote"', '"USD"', '"cmc_rank"', '"credit_count"', '"error_code"', '"self_reported', '"num_market_pairs"', '"tags"', '"platform"', '"circulating_supply"', '"max_supply"', '"logo"', 's2.coinmarketcap.com']) {
        expect(t.includes(raw), `${p} contains ${raw}`).toBe(false);
      }
    }
    expect(m.cmcCalls().some((c) => c.path === '/v2/cryptocurrency/info')).toBe(false);   // unused metadata is not even requested
  });
});

describe('edge cache never outlives the data it holds', () => {
  it('edge TTL = min(route TTL, seconds left before the earliest dataset TTL); 0 means not cached', async () => {
    const { edgeTtlFor } = await import('../cmc/api.js');
    const body = (leftS) => ({ provenance: [{ state: 'live', fetched_ts: NOW - (900 - leftS) * 1000, ttl_ms: 900e3 }, { state: 'historical', fetched_ts: NOW, ttl_ms: 43200e3 }] });
    expect(edgeTtlFor(body(600), 'market', NOW)).toBe(60);
    expect(edgeTtlFor(body(20), 'market', NOW)).toBe(20);
    expect(edgeTtlFor(body(0), 'market', NOW)).toBe(0);
    expect(edgeTtlFor({ provenance: [{ state: 'stale', fetched_ts: NOW - 3600e3, ttl_ms: 900e3 }] }, 'market', NOW)).toBe(60);   // stale copy: no refresh possible now anyway
    expect(edgeTtlFor({ ok: true }, 'context', NOW)).toBe(300);
  });
  it('a body built 5 s before a TTL boundary is edge-cached for at most 5 s', async () => {
    const store = new Map();
    const edge = { async match(k) { return store.has(k.url) ? new Response(store.get(k.url).body) : undefined; }, async put(k, r) { store.set(k.url, { body: await r.text(), cc: r.headers.get('Cache-Control') }); } };
    const d1 = world(); const m = mockCmc(); const env = env0({ DB: d1.binding });
    await getDataset(env, 'global_latest', 'global_latest', {}, { fetchImpl: m.fetchImpl, now: () => NOW - 895e3 });   // 5 s of TTL left at NOW
    const r = await handleCmcRoutes(new Request('https://w/api/cmc/market'), env, new URL('https://w/api/cmc/market'), {}, { fetchImpl: m.fetchImpl, now: () => NOW, sleepImpl: noSleep, edge });
    expect(r.headers.get('Cache-Control')).toBe('public, max-age=5');
    expect(store.get('https://w/api/cmc/market').cc).toBe('public, max-age=5');
  });
});

describe('free Basic plan only (owner decision 2026-12-13)', () => {
  const DAY = 24 * H;
  const iso = (ms) => new Date(ms).toISOString();
  it('configured ceilings are clamped to the free plan (15,000 credits/month, 50 calls/minute)', () => {
    const c = cmcConfig(env0({ CMC_MONTHLY_CREDIT_CAP: '450000', CMC_MAX_CALLS_PER_MINUTE: '600' }));
    expect(c).toMatchObject({ monthly_credit_cap: CMC_FREE_PLAN.monthlyCredits, max_calls_per_minute: CMC_FREE_PLAN.rateLimitPerMinute, plan: 'Basic (free)' });
    expect(cmcConfig(env0()).monthly_credit_cap).toBe(9000);
  });
  it('every dashboard and V3 history range fits the free plan window', () => {
    for (const range of ['24H', '7D', '1M', '3M']) {
      const p = historyParams(range, NOW);
      expect(freePlanHistoryViolation('global_history', p, NOW)).toBeNull();
      expect(freePlanHistoryViolation('quotes_history', { id: '1', convert: 'USD', ...p }, NOW)).toBeNull();
    }
  });
  it('history outside the free window is refused before any credit is reserved or request sent', async () => {
    const m = mockCmc();
    const budget = openBudget();
    const old15m = { id: '1', convert: 'USD', interval: '15m', time_start: iso(NOW - 40 * DAY), time_end: iso(NOW - 39 * DAY) };
    const r = await cmcRequest(env0(), 'quotes_history', old15m, { fetchImpl: m.fetchImpl, budget, now: () => NOW });
    expect(r).toMatchObject({ ok: false, error: 'plan_unsupported', credits: 0, attempts: 0 });
    expect(r.message).toMatch(/outside the free plan \(1 month\)/);
    expect(budget.reserved).toBe(0);
    expect(m.cmcCalls()).toHaveLength(0);
    const oldDaily = { interval: 'daily', time_start: iso(NOW - 400 * DAY), time_end: iso(NOW) };
    expect(freePlanHistoryViolation('global_history', oldDaily, NOW)).toMatch(/1 year/);
    expect(freePlanHistoryViolation('global_history', { interval: 'daily' }, NOW)).toMatch(/time_start is required/);
  });
  it('latest endpoints are not affected by the history guard', () => {
    for (const k of ['global_latest', 'listings_top100', 'fear_greed', 'altcoin_season', 'cmc100', 'asset_info', 'key_info']) {
      expect(freePlanHistoryViolation(k, {}, NOW)).toBeNull();
    }
  });
});
