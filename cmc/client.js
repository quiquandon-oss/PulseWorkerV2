// CoinMarketCap API client (hackathon integration "CryptoPulse Global Market Intelligence", docs/CMC_INTEGRATION_ARCHITECTURE.md).
//
// One centralised, allowlisted client. Nothing outside CMC_ENDPOINTS can be requested. The key is read ONLY from the Worker
// secret env.CMC_API_KEY, sent ONLY as the X-CMC_PRO_API_KEY header to the configured base URL, and never returned, logged or
// echoed: every string that leaves this module passes through redact().
//
// Request policy (bounded, no retry storms):
//   - timeout per attempt (default 8 s), response size cap (default 1 MB);
//   - at most ONE retry, only for a network error, a timeout or HTTP 5xx (never for 4xx: a 401/402/403 is an entitlement
//     or key problem, and a 429 is a rate limit);
//   - HTTP 429 (or CMC error codes 1008-1011) starts a per-isolate cooldown (default 60 s) during which no request is sent;
//   - a per-isolate token bucket keeps upstream calls under CMC_MAX_CALLS_PER_MINUTE (default 20; the plan allows 50);
//   - CREDIT RESERVATION (atomic, global): before EVERY attempt (retries included) budget.reserve(est) must succeed. In D1 it is a
//     single conditional statement that checks the daily and monthly ceilings and adds the reservation at once, so concurrent
//     isolates can never both pass a check that only one of them fits (cmc/store.js reserveCredits). est is an upper bound
//     computed from the request (estimateCredits). After the attempt budget.settle() replaces the reservation by CMC's reported
//     status.credit_count; when CMC's answer carries no credit count (timeout, network error, non-JSON body) the reservation is
//     KEPT at its estimate (conservative). A call that would cost credits is refused when no budget is supplied (fail closed);
//   - LEDGER FAIL-CLOSED: if the reservation or the settlement cannot be written, no request is sent (reservation) or, after a
//     call, this isolate makes no further CMC request for ledgerFailCooldownMs and the failure is returned and logged.
// Enablement fails closed: no key -> disabled; CMC_ENABLED = "0" -> disabled (production wrangler.toml ships "0").
//
// FREE PLAN ONLY (owner decision 2026-12-13): every request must be servable by CMC's free Basic plan. The hackathon Startup tier
// expired (key/info notice, 2026-12-13), so nothing may depend on it. CMC_FREE_PLAN pins the Basic limits; cmcConfig clamps the
// configured ceilings to them and cmcRequest refuses, before any credit is reserved, a historical request older than Basic's
// history window (intraday intervals: 1 month; daily: 1 year; CMC docs and pricing page, read 2026-12-13).

export const CMC_CLIENT_VERSION = 'cmc-client-1';
export const CMC_PROVIDER = 'CoinMarketCap';
// Wording required by the CoinMarketCap API Commercial Terms ("Data provided by CoinMarketCap.com", with a hyperlink to that website).
export const CMC_ATTRIBUTION_TEXT = 'Data provided by CoinMarketCap.com';
export const CMC_ATTRIBUTION_URL = 'https://coinmarketcap.com';
export const CMC_ATTRIBUTION = 'Data provided by CoinMarketCap.com (https://coinmarketcap.com). Shown inside CryptoPulse only, as derived research indicators; not a standalone data feed and not for redistribution. CryptoPulse is not affiliated with, sponsored by or endorsed by CoinMarketCap.';
// The only host the key may ever be sent to.
export const CMC_ALLOWED_HOST = 'pro-api.coinmarketcap.com';

export const CMC_DEFAULTS = Object.freeze({
  baseUrl: 'https://pro-api.coinmarketcap.com',
  timeoutMs: 8000,
  retries: 1,
  retryDelayMs: 400,
  maxBytes: 1024 * 1024,
  dailyCreditCap: 300,      // hard ceiling per UTC day
  monthlyCreditCap: 9000,   // hard ceiling per calendar month (free Basic plan: 15,000; 6,000 kept as headroom for other use)
  cooldownMs: 60 * 1000,    // after a 429
  maxCallsPerMinute: 20,    // per isolate; the free Basic plan allows 50/min
  ledgerFailCooldownMs: 10 * 60 * 1000,
});

const MIN = 60e3, H = 60 * MIN, DAY = 24 * H;

// CMC Basic (free) plan, CMC pricing page and endpoint docs, read 2026-12-13. History limits carry a margin inside CMC's
// "1 month" / "1 year" so a request at the edge is never refused upstream.
export const CMC_FREE_PLAN = Object.freeze({
  name: 'Basic (free)',
  monthlyCredits: 15000,
  rateLimitPerMinute: 50,
  intradayHistoryMs: 28 * DAY,   // CMC: intraday (5m-12h) history, 1 month
  dailyHistoryMs: 360 * DAY,     // CMC: daily history, 1 year
});

// The only requests this integration can make. ttlMs: how long a stored response is served before a new request is allowed.
// estCredits: the credit cost checked against the budget before the call (CMC reports the actual cost in status.credit_count).
export const CMC_ENDPOINTS = Object.freeze({
  global_latest:   { path: '/v1/global-metrics/quotes/latest', ttlMs: 15 * MIN, estCredits: 1, kind: 'latest' },
  listings_top100: { path: '/v1/cryptocurrency/listings/latest', ttlMs: 15 * MIN, estCredits: 1, kind: 'latest',
    fixed: { start: '1', limit: '100', convert: 'USD', sort: 'market_cap' } },
  fear_greed:      { path: '/v3/fear-and-greed/latest', ttlMs: 60 * MIN, estCredits: 1, kind: 'latest' },
  altcoin_season:  { path: '/v1/altcoin-season-index/latest', ttlMs: 60 * MIN, estCredits: 1, kind: 'latest' },
  cmc100:          { path: '/v3/index/cmc100-latest', ttlMs: 60 * MIN, estCredits: 1, kind: 'latest' },
  asset_info:      { path: '/v2/cryptocurrency/info', ttlMs: 7 * 24 * H, estCredits: 1, kind: 'reference', fixed: { id: '1,1027,1975', aux: 'logo' } },
  global_history:  { path: '/v1/global-metrics/quotes/historical', ttlMs: 30 * MIN, estCredits: 2, kind: 'historical',
    allowed: ['time_start', 'time_end', 'interval', 'count'] },
  quotes_history:  { path: '/v2/cryptocurrency/quotes/historical', ttlMs: 30 * MIN, estCredits: 2, kind: 'historical',
    allowed: ['id', 'time_start', 'time_end', 'interval', 'count', 'convert'] },
  key_info:        { path: '/v1/key/info', ttlMs: 5 * MIN, estCredits: 0, kind: 'account' },
});

// Upper bound of the credits one request can cost (CMC: 1 credit per call, plus 1 per 100 data points on historical endpoints
// and per 100/200 records on listings). Historical windows are sized from the request itself, with a margin of 2 points.
const INTERVAL_MS = { '5m': 5 * 60e3, '10m': 10 * 60e3, '15m': 15 * 60e3, '30m': 30 * 60e3, '1h': 3600e3, '2h': 7200e3, '6h': 6 * 3600e3, '12h': 12 * 3600e3, daily: 24 * 3600e3 };
export function estimateCredits(endpointKey, params = {}) {
  const ep = CMC_ENDPOINTS[endpointKey];
  if (!ep) return Infinity;
  if (ep.kind !== 'historical') return ep.estCredits;
  const step = INTERVAL_MS[params.interval];
  const a = Date.parse(params.time_start), b = Date.parse(params.time_end);
  if (!step || !Number.isFinite(a) || !Number.isFinite(b) || b < a) return Math.max(ep.estCredits, 5);
  const points = Math.floor((b - a) / step) + 1;
  const ids = params.id ? String(params.id).split(',').length : 1;
  return Math.max(1, Math.ceil((points + 2) / 100)) * ids;
}

// CMC status.error_code values that mean "rate or credit limit" (documented: 1008 minute, 1009 daily, 1010 monthly, 1011 IP).
const RATE_CODES = new Set([1008, 1009, 1010, 1011]);

const num = (v, d) => (v == null || v === '' || !Number.isFinite(Number(v)) ? d : Number(v));

export function cmcConfig(env = {}) {
  const hasKey = typeof env.CMC_API_KEY === 'string' && env.CMC_API_KEY.trim().length > 0;
  const flag = env.CMC_ENABLED == null ? null : String(env.CMC_ENABLED);
  let enabled = hasKey && flag !== '0';
  let reason = enabled ? 'enabled' : (flag === '0' ? 'switched off (CMC_ENABLED = "0")' : 'no CMC_API_KEY secret configured');
  const baseUrl = String(env.CMC_BASE_URL || CMC_DEFAULTS.baseUrl).replace(/\/+$/, '');
  if (enabled && !isAllowedCmcBase(baseUrl)) { enabled = false; reason = `CMC_BASE_URL refused: only https://${CMC_ALLOWED_HOST} is allowed`; }
  return {
    enabled, reason, has_key: hasKey, base_url: baseUrl,
    timeout_ms: Math.min(Math.max(num(env.CMC_TIMEOUT_MS, CMC_DEFAULTS.timeoutMs), 1000), 20000),
    daily_credit_cap: Math.max(0, num(env.CMC_DAILY_CREDIT_CAP, CMC_DEFAULTS.dailyCreditCap)),
    monthly_credit_cap: Math.min(CMC_FREE_PLAN.monthlyCredits, Math.max(0, num(env.CMC_MONTHLY_CREDIT_CAP, CMC_DEFAULTS.monthlyCreditCap))),
    max_calls_per_minute: Math.max(1, Math.min(CMC_FREE_PLAN.rateLimitPerMinute, num(env.CMC_MAX_CALLS_PER_MINUTE, CMC_DEFAULTS.maxCallsPerMinute))),
    plan: CMC_FREE_PLAN.name,
  };
}

// Strict host allowlist: exactly https://pro-api.coinmarketcap.com (no other host, port, credentials, path or query). The key is never
// attached to a request for any other URL.
export function isAllowedCmcBase(base) {
  let u;
  try { u = new URL(String(base)); } catch { return false; }
  return u.protocol === 'https:' && u.hostname === CMC_ALLOWED_HOST && u.port === '' && u.username === '' && u.password === ''
    && (u.pathname === '/' || u.pathname === '') && u.search === '' && u.hash === '';
}
export function isAllowedCmcUrl(url) {
  let u;
  try { u = new URL(String(url)); } catch { return false; }
  return u.protocol === 'https:' && u.hostname === CMC_ALLOWED_HOST && u.port === '' && u.username === '' && u.password === '';
}

// Removes the key (and anything shaped like a CMC key header) from any text before it is returned or logged.
export function redact(text, env = {}) {
  let s = String(text == null ? '' : text);
  const k = env && typeof env.CMC_API_KEY === 'string' ? env.CMC_API_KEY.trim() : '';
  if (k.length >= 8) s = s.split(k).join('[redacted]');
  return s.replace(/(X-CMC_PRO_API_KEY\s*[:=]\s*)\S+/gi, '$1[redacted]').replace(/(CMC_PRO_API_KEY=)[^&\s]+/gi, '$1[redacted]');
}

export function correlationId(now = Date.now()) {
  const r = Math.floor(Math.random() * 0xffffffff).toString(16).padStart(8, '0');
  return `cmc-${now.toString(36)}-${r}`;
}

// Per-isolate operational state: cooldown and token bucket. Exposed for /api/cmc/status and for tests (resetCmcClientState).
const state = { cooldownUntil: 0, ledgerFailedUntil: 0, lastLedgerError: null, calls: [],
  counters: { upstream_calls: 0, ok: 0, failed: 0, rate_limited: 0, retries: 0, budget_blocked: 0, ledger_failures: 0, estimate_exceeded: 0 } };
export function cmcClientState() { return { cooldown_until: state.cooldownUntil || null, ledger_failed_until: state.ledgerFailedUntil || null, last_ledger_error: state.lastLedgerError, counters: { ...state.counters } }; }
export function resetCmcClientState() { state.cooldownUntil = 0; state.ledgerFailedUntil = 0; state.lastLedgerError = null; state.calls = []; for (const k of Object.keys(state.counters)) state.counters[k] = 0; }

export function buildCmcUrl(cfg, endpointKey, params = {}) {
  const ep = CMC_ENDPOINTS[endpointKey];
  if (!ep) throw new Error(`endpoint not allowlisted: ${endpointKey}`);
  const u = new URL(cfg.base_url + ep.path);
  for (const [k, v] of Object.entries(ep.fixed || {})) u.searchParams.set(k, v);
  for (const [k, v] of Object.entries(params || {})) {
    if (!(ep.allowed || []).includes(k)) throw new Error(`parameter not allowed for ${endpointKey}: ${k}`);
    if (v == null || v === '') continue;
    const sv = String(v);
    if (!/^[A-Za-z0-9:.,_\-]{1,64}$/.test(sv)) throw new Error(`parameter value rejected for ${k}`);
    u.searchParams.set(k, sv);
  }
  return u.toString();
}

// Free-plan history window. Returns null when the request is servable on Basic, otherwise the reason it is not. A historical request
// must name its window (time_start); intraday intervals may reach back 1 month, daily 1 year.
export function freePlanHistoryViolation(endpointKey, params = {}, nowMs = Date.now()) {
  const ep = CMC_ENDPOINTS[endpointKey];
  if (!ep || ep.kind !== 'historical') return null;
  const start = Date.parse(params.time_start);
  if (!Number.isFinite(start)) return `${endpointKey}: time_start is required on the free plan`;
  const daily = params.interval === 'daily';
  const limit = daily ? CMC_FREE_PLAN.dailyHistoryMs : CMC_FREE_PLAN.intradayHistoryMs;
  if (start < nowMs - limit) {
    return `${endpointKey}: ${daily ? 'daily' : 'intraday'} history before ${new Date(nowMs - limit).toISOString().slice(0, 10)} is outside the free plan (${daily ? '1 year' : '1 month'})`;
  }
  return null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One allowlisted request. Never throws: returns
//   { ok, endpoint, http, error, error_code, message, data, credits, cmc_timestamp, attempts, correlation_id, fetched_ts }
// error is one of: disabled, cooldown, throttled, ledger_unavailable, budget_exhausted, budget_unavailable, timeout, network, http_5xx,
//   rate_limited, unauthorized, plan_unsupported, bad_request, too_large, malformed_json, invalid_response, api_error.
export async function cmcRequest(env, endpointKey, params = {}, deps = {}) {
  const { fetchImpl = fetch, now = () => Date.now(), budget = null, log = null, sleepImpl = sleep } = deps;
  const cfg = cmcConfig(env);
  const cid = correlationId(now());
  const base = { endpoint: endpointKey, correlation_id: cid, attempts: 0, credits: 0, http: null, data: null };
  const done = (o) => {
    const r = { ...base, ...o, fetched_ts: now() };
    if (r.message) r.message = redact(r.message, env).slice(0, 200);
    if (log) { try { log({ msg: 'cmc_request', endpoint: endpointKey, ok: !!r.ok, error: r.error || null, http: r.http, credits: r.credits, attempts: r.attempts, correlation_id: cid }); } catch { /* logging never breaks a request */ } }
    return r;
  };
  if (!cfg.enabled) return done({ ok: false, error: 'disabled', message: cfg.reason });
  const ep = CMC_ENDPOINTS[endpointKey];
  let url;
  try { url = buildCmcUrl(cfg, endpointKey, params); } catch (e) { return done({ ok: false, error: 'bad_request', message: e.message }); }
  if (!isAllowedCmcUrl(url)) return done({ ok: false, error: 'bad_request', message: `refused: request URL is not on ${CMC_ALLOWED_HOST}` });
  const t0 = now();
  const outside = freePlanHistoryViolation(endpointKey, params, t0);
  if (outside) return done({ ok: false, error: 'plan_unsupported', message: outside });
  if (state.ledgerFailedUntil > t0) return done({ ok: false, error: 'ledger_unavailable', message: `credit ledger write failed (${state.lastLedgerError || 'unknown'}); CMC requests paused until ${new Date(state.ledgerFailedUntil).toISOString()}` });
  if (state.cooldownUntil > t0) return done({ ok: false, error: 'cooldown', message: `rate-limit cooldown until ${new Date(state.cooldownUntil).toISOString()}` });
  state.calls = state.calls.filter((t) => t > t0 - MIN);
  if (state.calls.length >= cfg.max_calls_per_minute) return done({ ok: false, error: 'throttled', message: `per-isolate limit of ${cfg.max_calls_per_minute} calls/minute reached` });
  const est = estimateCredits(endpointKey, params);
  const maxAttempts = 1 + CMC_DEFAULTS.retries;
  let last = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    // 1) reserve before EVERY attempt (retries included); fail closed on any doubt
    let token = null;
    if (est > 0) {
      if (!budget) { state.counters.budget_blocked++; return done(last ? { ...last, attempts: attempt - 1 } : { ok: false, error: 'budget_unavailable', message: 'no credit budget supplied: request refused' }); }
      let rsv;
      try { rsv = await budget.reserve(est, cfg); } catch (e) { rsv = { ok: false, error: 'budget_unavailable', message: `credit reservation failed: ${String(e && e.message || e)}` }; }
      if (!rsv || !rsv.ok) {
        state.counters.budget_blocked++;
        const err = { ok: false, error: (rsv && rsv.error) || 'budget_exhausted', message: (rsv && rsv.message) || 'credit ceiling reached' };
        if (last) { state.counters.failed++; return done({ ...last, message: `${last.error}; retry not sent: ${err.message}` }); }
        return done(err);
      }
      token = rsv.token;
    }
    // 2) one attempt
    state.calls.push(now()); state.counters.upstream_calls++;
    if (attempt > 1) state.counters.retries++;
    last = await attemptOnce(url, cfg, env, fetchImpl);
    last.attempts = attempt;
    last.est_credits = est;
    if (last.credits_known && last.credits > est) state.counters.estimate_exceeded++;
    // 3) settle against CMC's reported cost, in one transaction with the usage statistics; failure -> fail closed
    if (budget && (token || est === 0)) {
      try {
        await budget.settle(token, { endpoint: endpointKey, credits: last.credits || 0, known: !!last.credits_known, ok: !!last.ok, rate_limited: last.error === 'rate_limited', ts: now() });
      } catch (e) {
        state.counters.ledger_failures++;
        state.ledgerFailedUntil = now() + CMC_DEFAULTS.ledgerFailCooldownMs;
        state.lastLedgerError = redact(String(e && e.message || e), env).slice(0, 120);
        last.ledger_error = state.lastLedgerError;
        if (log) { try { log({ msg: 'cmc_ledger_write_failed', endpoint: endpointKey, error: state.lastLedgerError, paused_until: new Date(state.ledgerFailedUntil).toISOString(), correlation_id: cid }); } catch { /* never breaks */ } }
        // data already received is returned (its reservation stays counted at the estimate); no further CMC request from this isolate
        if (last.ok) state.counters.ok++; else state.counters.failed++;
        return done(last);
      }
    }
    if (last.ok) { state.counters.ok++; return done(last); }
    if (last.error === 'rate_limited') { state.counters.rate_limited++; state.cooldownUntil = now() + CMC_DEFAULTS.cooldownMs; break; }
    if (!['timeout', 'network', 'http_5xx'].includes(last.error)) break;
    if (attempt < maxAttempts) await sleepImpl(CMC_DEFAULTS.retryDelayMs);
  }
  state.counters.failed++;
  return done(last);
}

async function attemptOnce(url, cfg, env, fetchImpl) {
  if (!isAllowedCmcUrl(url)) return { ok: false, http: null, credits: 0, credits_known: true, error: 'bad_request', message: 'refused: host not allowlisted' };   // defence in depth: the key is attached only below
  const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = ctl ? setTimeout(() => ctl.abort(), cfg.timeout_ms) : null;
  try {
    const r = await fetchImpl(url, { method: 'GET', signal: ctl?.signal,
      headers: { 'X-CMC_PRO_API_KEY': env.CMC_API_KEY, Accept: 'application/json' } });
    const http = r && typeof r.status === 'number' ? r.status : null;
    const len = Number(r?.headers?.get?.('content-length'));
    if (Number.isFinite(len) && len > CMC_DEFAULTS.maxBytes) return { ok: false, http, error: 'too_large', message: `content-length ${len}` };
    const text = await r.text();
    if (text.length > CMC_DEFAULTS.maxBytes) return { ok: false, http, error: 'too_large', message: `${text.length} bytes` };
    let j = null;
    try { j = JSON.parse(text); } catch { /* handled below */ }
    const st = j && typeof j === 'object' && j.status && typeof j.status === 'object' ? j.status : null;
    const code = st ? Number(st.error_code) : null;
    const known = !!st && st.credit_count != null && Number.isFinite(Number(st.credit_count));
    const credits = known ? Number(st.credit_count) : 0;
    const meta = { http, credits, credits_known: known, error_code: Number.isFinite(code) ? code : null, message: st && st.error_message ? String(st.error_message) : null,
      cmc_timestamp: st && st.timestamp ? String(st.timestamp) : null };
    if (http === 429 || RATE_CODES.has(code)) return { ok: false, ...meta, error: 'rate_limited' };
    if (http >= 500) return { ok: false, ...meta, error: 'http_5xx' };
    if (http === 401 || [1001, 1002].includes(code)) return { ok: false, ...meta, error: 'unauthorized' };
    if (http === 402 || http === 403 || [1005, 1006, 1007].includes(code)) return { ok: false, ...meta, error: 'plan_unsupported' };
    if (j == null) return { ok: false, ...meta, error: 'malformed_json', message: 'response is not JSON' };
    if (http >= 400) return { ok: false, ...meta, error: 'api_error' };
    if (!st || (code !== 0 && code != null)) return { ok: false, ...meta, error: 'api_error' };
    if (!('data' in j) || j.data == null) return { ok: false, ...meta, error: 'invalid_response', message: 'no data field' };
    return { ok: true, ...meta, error: null, data: j.data };
  } catch (e) {
    return { ok: false, http: null, credits: 0, credits_known: false, error: e?.name === 'AbortError' ? 'timeout' : 'network', message: String(e?.message || e) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
