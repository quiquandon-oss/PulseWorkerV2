import { authorizeOwnerRead } from '../learning/learning-session.js';

const BASE = 'https://api.cryptoetf.today/v1';
const ATTRIBUTION = 'https://cryptoetf.today';
const MAX_RESPONSE_CHARS = 2_000_000;
const REQUEST_TIMEOUT_MS = 8_000;
const MAX_FUNDS = 2_000;
const MAX_DAYS = 31;
const KNOWN_SYMBOLS = ['BTC', 'ETH', 'SOL', 'XRP', 'HYP', 'DOGE', 'LINK', 'AVAX', 'HBAR', 'LTC', 'BNB', 'DOT', 'SUI', 'NEAR', 'TRX', 'ZEC', 'INJ'];

function validDate(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value + 'T00:00:00Z')) &&
    new Date(value + 'T00:00:00Z').toISOString().slice(0, 10) === value;
}
function validTimestamp(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value) && Number.isFinite(Date.parse(value));
}
function finiteOrNull(value) { return value === null || (typeof value === 'number' && Number.isFinite(value)); }
function projectSymbol(symbol) { return symbol === 'HYP' ? 'HYPE' : symbol; }
function fail(code, message, status = 503) { return { ok: false, status, code, error: message }; }

export function parseTickers(payload) {
  if (!Array.isArray(payload) || payload.length < 2 || payload.length > 200) return fail('INVALID_TICKERS', 'Provider ticker directory is invalid.');
  const seen = new Set(), assets = [];
  for (const row of payload) {
    if (!row || typeof row.symbol !== 'string' || !/^[A-Z0-9]{2,12}$/.test(row.symbol) ||
        typeof row.asset !== 'string' || !/^[a-z0-9_-]{2,40}$/.test(row.asset) ||
        typeof row.name !== 'string' || !row.name.trim()) return fail('INVALID_TICKERS', 'Provider ticker entry is invalid.');
    if (seen.has(row.symbol)) return fail('DUPLICATE_SYMBOL', 'Provider ticker directory contains duplicate symbols.');
    seen.add(row.symbol);
    assets.push({ symbol: projectSymbol(row.symbol), provider_symbol: row.symbol, asset: row.asset, name: row.name.trim() });
  }
  if (!seen.has('BTC') || !seen.has('ETH')) return fail('REQUIRED_ASSET_MISSING', 'Provider ticker directory must include BTC and ETH.');
  return { ok: true, assets, unknownSymbols: [...seen].filter((s) => !KNOWN_SYMBOLS.includes(s)) };
}

export function parseSummary(payload, tickers, nowTs = Date.now()) {
  if (!payload || !Array.isArray(payload.assets) || !validTimestamp(payload.updatedAt)) return fail('INVALID_SUMMARY', 'Provider daily summary is malformed.');
  const rows = new Map(), allowed = new Set(tickers.map((a) => a.provider_symbol));
  for (const row of payload.assets) {
    if (!row || typeof row.symbol !== 'string' || !allowed.has(row.symbol) ||
        (row.date !== null && !validDate(row.date)) ||
        (row.date !== null && (typeof row.netFlowUsdM !== 'number' || !Number.isFinite(row.netFlowUsdM))) ||
        (row.date === null && row.netFlowUsdM !== null)) {
      return fail('INVALID_SUMMARY_ROW', 'Provider daily summary contains an invalid row.');
    }
    if (rows.has(row.symbol)) return fail('DUPLICATE_SUMMARY_SYMBOL', 'Provider daily summary contains duplicate asset rows.');
    if (row.date === null) {
      rows.set(row.symbol, null); // provider has not published a valid observation for this asset yet
    } else {
      const ageDays = Math.floor((Date.UTC(new Date(nowTs).getUTCFullYear(), new Date(nowTs).getUTCMonth(), new Date(nowTs).getUTCDate()) -
        Date.parse(row.date + 'T00:00:00Z')) / 86_400_000);
      if (ageDays < 0) return fail('INVALID_SUMMARY_DATE', 'Provider summary contains a future observation date.');
      rows.set(row.symbol, { symbol: projectSymbol(row.symbol), provider_symbol: row.symbol, asset: row.asset ?? null,
        date: row.date, observation_age_days: ageDays, observation_type: 'latest_flow_observation', net_flow_usd_m: row.netFlowUsdM });
    }
  }
  for (const required of ['BTC', 'ETH']) if (!rows.has(required) || rows.get(required) === null) {
    return fail('REQUIRED_FLOW_MISSING', 'Daily summary has no valid latest flow observation for mandatory BTC or ETH.');
  }
  const ageMs = nowTs - Date.parse(payload.updatedAt);
  if (!Number.isFinite(ageMs) || ageMs < -5 * 60_000) return fail('INVALID_SUMMARY_TIME', 'Provider summary timestamp is invalid or in the future.');
  const missing = tickers.filter((a) => !rows.has(a.provider_symbol) || rows.get(a.provider_symbol) === null).map((a) => a.symbol);
  return { ok: true, updated_at: payload.updatedAt, response_age_hours: Math.round(ageMs / 3_600_000 * 10) / 10,
    response_freshness: ageMs > 96 * 3_600_000 ? 'stale' : 'within_expected_daily_window',
    assets: tickers.filter((a) => rows.has(a.provider_symbol) && rows.get(a.provider_symbol) !== null).map((a) => rows.get(a.provider_symbol)),
    missing_assets: missing, semantics: 'Each row is the latest published net-flow observation for that asset; zero is a valid reported value, null date/value means no valid observation is published yet, and dates can differ.' };
}
export function parseWeekly(payload, tickers, nowTs = Date.now()) {
  const expectedTo = new Date(nowTs).toISOString().slice(0, 10);
  const expectedFrom = new Date(Date.parse(expectedTo + 'T00:00:00Z') - 6 * 86_400_000).toISOString().slice(0, 10);
  if (!payload || !validDate(payload.from) || !validDate(payload.to) || payload.from !== expectedFrom || payload.to !== expectedTo || !Array.isArray(payload.assets)) {
    return fail('INVALID_WEEKLY', 'Provider weekly analytics response is malformed.');
  }
  const allowed = new Set(tickers.map((a) => a.provider_symbol)), rows = new Map();
  for (const row of payload.assets) {
    if (!row || typeof row.symbol !== 'string' || !allowed.has(row.symbol) ||
        typeof row.netFlowUsdM !== 'number' || !Number.isFinite(row.netFlowUsdM) ||
        !finiteOrNull(row.avgDailyUsdM) || (row.avgDailyUsdM !== null && typeof row.avgDailyUsdM !== 'number') ||
        !Number.isInteger(row.positiveDays) || row.positiveDays < 0 ||
        !Number.isInteger(row.negativeDays) || row.negativeDays < 0) return fail('INVALID_WEEKLY_ROW', 'Provider weekly analytics contains an invalid row.');
    if (rows.has(row.symbol)) return fail('DUPLICATE_WEEKLY_SYMBOL', 'Provider weekly analytics contains duplicate symbols.');
    rows.set(row.symbol, { symbol: projectSymbol(row.symbol), provider_symbol: row.symbol, net_flow_usd_m: row.netFlowUsdM,
      average_daily_usd_m: row.avgDailyUsdM, positive_days: row.positiveDays, negative_days: row.negativeDays });
  }
  for (const required of ['BTC', 'ETH']) if (!rows.has(required)) return fail('REQUIRED_WEEKLY_MISSING', 'Weekly analytics is missing mandatory BTC or ETH.');
  return { ok: true, from: payload.from, to: payload.to, assets: tickers.filter((a) => rows.has(a.provider_symbol)).map((a) => rows.get(a.provider_symbol)),
    missing_assets: tickers.filter((a) => !rows.has(a.provider_symbol)).map((a) => a.symbol) };
}

export function parseFunds(payload, tickers) {
  if (!payload || !validTimestamp(payload.updatedAt) || !Array.isArray(payload.funds) || !Array.isArray(payload.assets) ||
      payload.funds.length > MAX_FUNDS || payload.funds.length === 0 || payload.assets.length > 200) {
    return fail('INVALID_FUNDS', 'Provider fund directory is malformed.');
  }
  const byAsset = new Map(tickers.flatMap((a) => [[a.provider_symbol, a], [a.asset.toUpperCase(), a]]));
  const seenAssets = new Set(), assets = [];
  for (const row of payload.assets) {
    if (!row || typeof row.symbol !== 'string' || !byAsset.has(row.symbol) ||
        typeof row.asset !== 'string' || byAsset.get(row.symbol).asset !== row.asset ||
        !finiteOrNull(row.totalNetAssetsUsdM) || !finiteOrNull(row.coinsHeld) || !finiteOrNull(row.supplySharePct) ||
        (row.date != null && !validDate(row.date)) || (row.coinsDate != null && !validDate(row.coinsDate))) {
      return fail('INVALID_FUND_ASSET', 'Provider fund asset aggregate is invalid.');
    }
    if (seenAssets.has(row.symbol)) return fail('DUPLICATE_FUND_ASSET', 'Provider fund directory contains duplicate asset aggregates.');
    seenAssets.add(row.symbol);
    assets.push({ symbol: projectSymbol(row.symbol), provider_symbol: row.symbol, asset: row.asset,
      total_net_assets_usd_m: row.totalNetAssetsUsdM, date: row.date ?? null, coins_held: row.coinsHeld,
      coins_date: row.coinsDate ?? null, supply_share_pct: row.supplySharePct });
  }
  for (const required of ['BTC', 'ETH']) if (!seenAssets.has(required)) return fail('REQUIRED_FUND_ASSET_MISSING', 'Fund directory aggregate is missing BTC or ETH.');
  const seen = new Set(), funds = [];
  const optionalNumber = (value) => value === undefined ? null : finiteOrNull(value) ? value : undefined;
  for (const row of payload.funds) {
    if (!row || typeof row.ticker !== 'string' || !/^[A-Z0-9.-]{1,20}$/.test(row.ticker) ||
        typeof row.name !== 'string' || typeof row.issuer !== 'string' ||
        typeof row.symbol !== 'string' || !byAsset.has(row.symbol) ||
        typeof row.asset !== 'string' || byAsset.get(row.symbol).asset !== row.asset ||
        (row.listedAt != null && !validDate(row.listedAt)) || (row.delistedAt != null && !validDate(row.delistedAt)) ||
        (row.coinsHeldDate != null && !validDate(row.coinsHeldDate)) || (row.netAssetsDate != null && !validDate(row.netAssetsDate)) ||
        ['sponsorFeePct','netAssetsUsdM','coinsHeld','effectiveFeePct','feeRevenueUsdMPerYear','supplySharePct'].some((k) => optionalNumber(row[k]) === undefined)) {
      return fail('INVALID_FUND_ROW', 'Provider fund directory contains an invalid fund.');
    }
    if (seen.has(row.ticker)) return fail('DUPLICATE_FUND', 'Provider fund directory contains duplicate tickers.');
    seen.add(row.ticker);
    const asset = byAsset.get(row.symbol);
    const waiver = row.feeWaiver == null ? null : row.feeWaiver;
    if (waiver && (typeof waiver !== 'object' || typeof waiver.feePct !== 'number' || !Number.isFinite(waiver.feePct) ||
        !finiteOrNull(waiver.aumCapUsdM) || (waiver.until != null && !validDate(waiver.until)))) {
      return fail('INVALID_FUND_WAIVER', 'Provider fund directory contains an invalid fee waiver.');
    }
    const staking = row.staking == null ? null : row.staking;
    if (staking && (typeof staking !== 'object' || typeof staking.status !== 'string' ||
        !finiteOrNull(staking.sharePct) || !finiteOrNull(staking.yieldNetPct) ||
        (staking.sharePctDate != null && !validDate(staking.sharePctDate)) ||
        (staking.yieldBasis != null && !['disclosed', 'computed', 'distributions'].includes(staking.yieldBasis)) ||
        (staking.rewards != null && typeof staking.rewards !== 'string') ||
        (staking.filingUrl != null && (typeof staking.filingUrl !== 'string' || !/^https:\/\//i.test(staking.filingUrl))) ||
        (staking.providers != null && (!Array.isArray(staking.providers) || staking.providers.some((x) => typeof x !== 'string'))))) {
      return fail('INVALID_FUND_STAKING', 'Provider fund directory contains invalid staking metadata.');
    }
    funds.push({ ticker: row.ticker, name: row.name, issuer: row.issuer, symbol: asset.symbol, provider_symbol: row.symbol,
      asset: row.asset, exchange: row.exchange ?? null, listed_at: row.listedAt ?? null, delisted_at: row.delistedAt ?? null,
      sponsor_fee_pct: row.sponsorFeePct ?? null, net_assets_usd_m: row.netAssetsUsdM ?? null,
      coins_held: row.coinsHeld ?? null, coins_held_date: row.coinsHeldDate ?? null, net_assets_date: row.netAssetsDate ?? null,
      net_assets_basis: row.netAssetsBasis ?? null, effective_fee_pct: row.effectiveFeePct ?? null, fee_waiver: waiver,
      fee_revenue_usd_m_per_year: row.feeRevenueUsdMPerYear ?? null, supply_share_pct: row.supplySharePct ?? null, staking: staking ? { status: staking.status, share_pct: staking.sharePct ?? null,
        share_pct_date: staking.sharePctDate ?? null, yield_net_pct: staking.yieldNetPct ?? null,
        yield_basis: staking.yieldBasis ?? null, rewards: staking.rewards ?? null,
        providers: staking.providers ?? [], filing_url: staking.filingUrl ?? null } : null });
  }
  return { ok: true, updated_at: payload.updatedAt,
    assets, missing_asset_aggregates: tickers.filter((a) => !seenAssets.has(a.provider_symbol)).map((a) => a.symbol),
    funds, fund_count: funds.length };
}
export function parseFundFlows(payload, expectedSymbol) {
  if (!payload || typeof payload.symbol !== 'string' || payload.symbol.toUpperCase() !== expectedSymbol ||
      !Array.isArray(payload.days) || payload.days.length > MAX_DAYS || !validTimestamp(payload.updatedAt) ||
      !Number.isInteger(payload.windowDays) || payload.windowDays < 1 || payload.windowDays > MAX_DAYS) {
    return fail('INVALID_FUND_FLOWS', 'Provider fund-level flow response is malformed.');
  }
  const days = [], seenDates = new Set();
  for (const day of payload.days) {
    if (!day || !validDate(day.date) || !Array.isArray(day.funds) || typeof day.totalUsdM !== 'number' || !Number.isFinite(day.totalUsdM)) return fail('INVALID_FUND_FLOW_DAY', 'Provider fund-level flow day is invalid.');
    if (seenDates.has(day.date)) return fail('DUPLICATE_FUND_FLOW_DATE', 'Provider fund-level flow contains duplicate dates.');
    seenDates.add(day.date);
    const funds = [], seenTickers = new Set();
    for (const fund of day.funds) {
      if (!fund || typeof fund.ticker !== 'string' || !finiteOrNull(fund.netFlowUsdM)) return fail('INVALID_FUND_FLOW', 'Provider fund-level flow contains an invalid value.');
      if (seenTickers.has(fund.ticker)) return fail('DUPLICATE_FUND_FLOW_TICKER', 'Provider fund-level flow contains duplicate fund tickers.');
      seenTickers.add(fund.ticker);
      funds.push({ ticker: fund.ticker, issuer: typeof fund.issuer === 'string' ? fund.issuer : null, net_flow_usd_m: fund.netFlowUsdM });
    }
    days.push({ date: day.date, total_usd_m: day.totalUsdM, funds });
  }
  return { ok: true, symbol: projectSymbol(expectedSymbol), provider_symbol: expectedSymbol, updated_at: payload.updatedAt, window_days: payload.windowDays, days };
}

async function providerGet(path, apiKey, fetchImpl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetchImpl(BASE + path, { method: 'GET', headers: { Authorization: 'Bearer ' + apiKey, Accept: 'application/json' }, signal: controller.signal });
    const contentLength = Number(response.headers?.get?.('Content-Length'));
    if (Number.isFinite(contentLength) && contentLength > MAX_RESPONSE_CHARS) {
      try { await response.body?.cancel(); } catch (_e) { /* best effort */ }
      return fail('RESPONSE_TOO_LARGE', 'Provider response exceeded the size limit.', 502);
    }
    let text = '';
    if (response.body?.getReader) {
      const reader = response.body.getReader(), decoder = new TextDecoder();
      let total = 0;
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        total += part.value.byteLength;
        if (total > MAX_RESPONSE_CHARS) {
          try { await reader.cancel(); } catch (_e) { /* best effort */ }
          return fail('RESPONSE_TOO_LARGE', 'Provider response exceeded the size limit.', 502);
        }
        text += decoder.decode(part.value, { stream: true });
      }
      text += decoder.decode();
    } else {
      text = await response.text();
      if (text.length > MAX_RESPONSE_CHARS) return fail('RESPONSE_TOO_LARGE', 'Provider response exceeded the size limit.', 502);
    }
    if (!response.ok) return fail(response.status === 401 ? 'PROVIDER_UNAUTHORIZED' : response.status === 429 ? 'PROVIDER_RATE_LIMIT' : 'PROVIDER_HTTP_ERROR',
      response.status === 401 ? 'Provider rejected the configured API key.' : response.status === 429 ? 'Provider rate limit reached; no retry was attempted.' : 'Provider request failed.', response.status === 429 ? 503 : 502);
    let data;
    try { data = JSON.parse(text); } catch (_e) { return fail('PROVIDER_INVALID_JSON', 'Provider returned invalid JSON.', 502); }
    return { ok: true, data };
  } catch (error) {
    return fail(error?.name === 'AbortError' ? 'PROVIDER_TIMEOUT' : 'PROVIDER_UNAVAILABLE',
      error?.name === 'AbortError' ? 'Provider request timed out.' : 'Provider is temporarily unavailable.', 503);
  } finally { clearTimeout(timer); }
}

async function getJson(path, key, fetchImpl) { return providerGet(path, key, fetchImpl); }

export async function cryptoEtfResearchView(env, { fetchImpl = fetch, nowTs = Date.now(), asset = null } = {}) {
  if (!env?.CRYPTOETF_API_KEY) return fail('NOT_CONFIGURED', 'CryptoETF.today API key is not configured as a Worker secret.', 503);
  const tickersResponse = await getJson('/tickers', env.CRYPTOETF_API_KEY, fetchImpl);
  if (!tickersResponse.ok) return tickersResponse;
  const tickers = parseTickers(tickersResponse.data);
  if (!tickers.ok) return { ...tickers, status: 502 };
  const [summaryResponse, weeklyResponse, fundsResponse] = await Promise.all([
    getJson('/flows/summary', env.CRYPTOETF_API_KEY, fetchImpl),
    getJson('/analytics/weekly', env.CRYPTOETF_API_KEY, fetchImpl),
    getJson('/funds', env.CRYPTOETF_API_KEY, fetchImpl),
  ]);
  for (const response of [summaryResponse, weeklyResponse, fundsResponse]) if (!response.ok) return response;
  const summary = parseSummary(summaryResponse.data, tickers.assets, nowTs);
  const weekly = parseWeekly(weeklyResponse.data, tickers.assets, nowTs);
  const funds = parseFunds(fundsResponse.data, tickers.assets);
  for (const parsed of [summary, weekly, funds]) if (!parsed.ok) return { ...parsed, status: 502 };
  let fundFlows = null;
  if (asset !== null) {
    const match = tickers.assets.find((row) => row.symbol === asset || row.provider_symbol === asset);
    if (!match) return fail('UNSUPPORTED_ASSET', 'Requested asset is not in the live provider ticker directory.', 400);
    const flowResponse = await getJson('/flows/' + encodeURIComponent(match.asset) + '/funds', env.CRYPTOETF_API_KEY, fetchImpl);
    if (!flowResponse.ok) return flowResponse;
    fundFlows = parseFundFlows(flowResponse.data, match.provider_symbol);
    if (!fundFlows.ok) return { ...fundFlows, status: 502 };
  }
  return { ok: true, status: 'research_only', source: { name: 'CryptoETF.today', url: ATTRIBUTION, license: 'Free tier: internal non-commercial research only; attribution required' },
    mandatory_assets: ['BTC', 'ETH'], coverage: { provider_asset_count: tickers.assets.length, summary_asset_count: summary.assets.length,
      weekly_asset_count: weekly.assets.length, missing_assets: [...new Set([...summary.missing_assets, ...weekly.missing_assets, ...funds.missing_asset_aggregates])],
      unknown_provider_symbols: tickers.unknownSymbols },
    provider_updated_at: summary.updated_at, summary, weekly, funds, fund_flows: fundFlows,
    data_semantics: { currency: 'USD millions', daily_publication: 'T+1 UTC; newest date may be revised', calendar_zero_symbols: ['BTC', 'ETH', 'SOL', 'XRP', 'HYPE'],
      calendar_zero_note: 'For BTC, ETH, SOL, XRP and HYP, the daily series uses zero on weekends and unpublished days. In /flows/summary, however, zero is a valid reported net-flow value; a null date/value indicates no valid observation is available.',
      missing_values: 'Null remains null; missing symbols are listed separately, never coerced to zero.' } };
}

export async function handleCryptoEtfRoute(request, env, url, corsHeaders = {}, { fetchImpl = fetch, nowTs = Date.now() } = {}) {
  if (url.pathname !== '/api/research/cryptoetf') return null;
  const headers = { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'private, no-store' };
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers });
  if (request.method !== 'GET') return json(fail('METHOD_NOT_ALLOWED', 'Only GET is supported.', 405), 405);
  // Owner gate (QUI-53): Bearer token as before, or the Research Lab session from this Worker's own owner page.
  // Every refusal happens here, before any provider call.
  const gate = await authorizeOwnerRead(env, request, nowTs);
  if (!gate.ok) return json(fail(gate.code, gate.error, gate.status), gate.status);
  // A session-authorized response is same-origin only: it never carries Access-Control-* headers.
  if (gate.via === 'session') for (const k of Object.keys(headers)) if (/^access-control-/i.test(k)) delete headers[k];
  const assetParam = url.searchParams.get('asset');
  const asset = assetParam ? assetParam.toUpperCase() : null;
  if (asset && !/^[A-Z0-9]{2,12}$/.test(asset)) return json(fail('INVALID_ASSET', 'Asset symbol is invalid.', 400), 400);
  const result = await cryptoEtfResearchView(env, { fetchImpl, nowTs, asset });
  const status = result.ok ? 200 : (result.status || 503);
  return json(result, status);
}
