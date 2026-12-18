import { describe, it, expect } from 'vitest';
import { parseTickers, parseSummary, parseWeekly, parseFunds, parseFundFlows, cryptoEtfResearchView, handleCryptoEtfRoute } from '../cryptoetf/api.js';

const now = Date.parse('2026-12-18T12:00:00Z');
const symbols = ['BTC','ETH','SOL','XRP','HYP','DOGE','LINK','AVAX','HBAR','LTC','BNB','DOT','SUI','NEAR','TRX','ZEC','INJ'];
const tickers = symbols.map((symbol) => ({ symbol, asset: symbol.toLowerCase(), name: symbol }));
const summary = { updatedAt: '2026-12-18T06:00:00Z', assets: symbols.map((symbol) => ({ symbol, asset: symbol.toLowerCase(), date: '2026-12-17', netFlowUsdM: symbol === 'BTC' ? -120.5 : 0 })) };
const weekly = { from: '2026-12-12', to: '2026-12-18', assets: symbols.map((symbol) => ({ symbol, netFlowUsdM: 0, avgDailyUsdM: 0, positiveDays: 0, negativeDays: 0 })) };
const funds = { updatedAt: '2026-12-18T06:00:00Z', assets: symbols.map((symbol) => ({ symbol, asset: symbol.toLowerCase(), totalNetAssetsUsdM: 10, date: '2026-12-17', coinsHeld: null, coinsDate: null, supplySharePct: null })), funds: [{ ticker: 'IBIT', name: 'iShares Bitcoin Trust', issuer: 'BlackRock', symbol: 'BTC', asset: 'btc', exchange: 'NASDAQ', listedAt: '2024-01-11', delistedAt: null, netAssetsUsdM: 10, netAssetsDate: '2026-12-17', sponsorFeePct: 0.25, coinsHeld: null, coinsHeldDate: null, netAssetsBasis: 'reported', effectiveFeePct: 0.25, feeWaiver: null, feeRevenueUsdMPerYear: 0.025, supplySharePct: null, staking: { status: 'active', sharePct: 81.74, sharePctDate: '2026-12-17', yieldNetPct: 2.02, yieldBasis: 'disclosed', rewards: 'cash_distribution', providers: ['Figment'], filingUrl: 'https://www.sec.gov/Archives/edgar/data/example/filing.htm' } }] };

describe('CryptoETF.today parsers', () => {
  it('discovers and retains all current assets and maps HYP only at presentation boundary', () => {
    const parsed = parseTickers(tickers);
    expect(parsed.ok).toBe(true);
    expect(parsed.assets).toHaveLength(17);
    expect(parsed.assets.find((a) => a.provider_symbol === 'HYP').symbol).toBe('HYPE');
  });
  it('requires BTC and ETH, preserves unknown future symbols', () => {
    expect(parseTickers(tickers.filter((x) => x.symbol !== 'ETH')).code).toBe('REQUIRED_ASSET_MISSING');
    const future = parseTickers([...tickers, { symbol: 'NEW1', asset: 'new1', name: 'New asset' }]);
    expect(future.ok).toBe(true); expect(future.unknownSymbols).toContain('NEW1');
  });
  it('rejects duplicate tickers and invalid symbols', () => {
    expect(parseTickers([...tickers, tickers[0]]).code).toBe('DUPLICATE_SYMBOL');
    expect(parseTickers([{ symbol: 'bad ticker', asset: 'btc', name: 'Bitcoin' }]).ok).toBe(false);
  });
  it('parses all 17 latest flows, signed values, and flags missing optional assets', () => {
    const parsed = parseSummary(summary, parseTickers(tickers).assets, now);
    expect(parsed.ok).toBe(true); expect(parsed.assets).toHaveLength(17);
    expect(parsed.assets.find((a) => a.symbol === 'BTC').net_flow_usd_m).toBe(-120.5);
    expect(parsed.assets.find((a) => a.symbol === 'ETH').net_flow_usd_m).toBe(0);
    expect(parsed.semantics).toContain('zero is a valid reported value');
    const missing = parseSummary({ ...summary, assets: summary.assets.filter((a) => a.symbol !== 'LINK') }, parseTickers(tickers).assets, now);
    expect(missing.ok).toBe(true); expect(missing.missing_assets).toContain('LINK');
    const noOptionalFlow = parseSummary({ ...summary, assets: summary.assets.map((a) => a.symbol === 'DOGE' ? { ...a, date: null, netFlowUsdM: null } : a) }, parseTickers(tickers).assets, now);
    expect(noOptionalFlow.ok).toBe(true); expect(noOptionalFlow.missing_assets).toContain('DOGE');
    const noEthFlow = parseSummary({ ...summary, assets: summary.assets.map((a) => a.symbol === 'ETH' ? { ...a, date: null, netFlowUsdM: null } : a) }, parseTickers(tickers).assets, now);
    expect(noEthFlow.code).toBe('REQUIRED_FLOW_MISSING');
    expect(parseSummary({ ...summary, assets: summary.assets.filter((a) => a.symbol !== 'ETH') }, parseTickers(tickers).assets, now).code).toBe('REQUIRED_FLOW_MISSING');
  });
  it('rejects duplicate rows, invalid dates and non-finite flows', () => {
    const t = parseTickers(tickers).assets;
    expect(parseSummary({ ...summary, assets: [...summary.assets, summary.assets[0]] }, t, now).code).toBe('DUPLICATE_SUMMARY_SYMBOL');
    expect(parseSummary({ ...summary, assets: [{ ...summary.assets[0], date: '2026-02-31' }, ...summary.assets.slice(1)] }, t, now).ok).toBe(false);
    expect(parseSummary({ ...summary, assets: [{ ...summary.assets[0], netFlowUsdM: Infinity }, ...summary.assets.slice(1)] }, t, now).ok).toBe(false);
  });
  it('marks stale timestamps and rejects future timestamps', () => {
    const t = parseTickers(tickers).assets;
    expect(parseSummary({ ...summary, updatedAt: '2026-12-01T00:00:00Z' }, t, now).response_freshness).toBe('stale');
    expect(parseSummary({ ...summary, updatedAt: '2026-12-19T00:00:00Z' }, t, now).code).toBe('INVALID_SUMMARY_TIME');
  });
  it('parses weekly windows and requires BTC/ETH', () => {
    const t = parseTickers(tickers).assets;
    expect(parseWeekly(weekly, t, now).assets).toHaveLength(17);
    expect(parseWeekly({ ...weekly, from: '2026-12-11' }, t, now).code).toBe('INVALID_WEEKLY');
    expect(parseWeekly({ ...weekly, to: '2026-12-19' }, t, now).code).toBe('INVALID_WEEKLY');
    expect(parseWeekly({ ...weekly, assets: weekly.assets.filter((x) => x.symbol !== 'BTC') }, t, now).code).toBe('REQUIRED_WEEKLY_MISSING');
    expect(parseWeekly({ ...weekly, from: '2026-12-32' }, t, now).ok).toBe(false);
  });
  it('parses all funds and retains the provider count without hardcoding it', () => {
    const parsed = parseFunds(funds, parseTickers(tickers).assets);
    expect(parsed.ok).toBe(true); expect(parsed.fund_count).toBe(1); expect(parsed.funds[0].ticker).toBe('IBIT');
    expect(parsed.funds[0].staking.yield_basis).toBe('disclosed');
    expect(parsed.funds[0].staking.rewards).toBe('cash_distribution');
    expect(parsed.funds[0].staking.filing_url).toContain('sec.gov');
    const missing = parseFunds({ ...funds, assets: funds.assets.filter((a) => a.symbol !== 'LINK') }, parseTickers(tickers).assets);
    expect(missing.ok).toBe(true); expect(missing.missing_asset_aggregates).toContain('LINK');
    expect(parseFunds({ ...funds, funds: [...funds.funds, funds.funds[0]] }, parseTickers(tickers).assets).code).toBe('DUPLICATE_FUND');
  });
  it('preserves null fund flows and rejects duplicate dates', () => {
    const payload = { symbol: 'BTC', updatedAt: '2026-12-18T06:00:00Z', windowDays: 30, days: [
      { date: '2026-12-17', totalUsdM: 0, funds: [{ ticker: 'IBIT', issuer: 'BlackRock', netFlowUsdM: null }] },
    ] };
    const parsed = parseFundFlows(payload, 'BTC');
    expect(parsed.ok).toBe(true); expect(parsed.days[0].funds[0].net_flow_usd_m).toBeNull();
    expect(parseFundFlows({ ...payload, days: [...payload.days, payload.days[0]] }, 'BTC').code).toBe('DUPLICATE_FUND_FLOW_DATE');
  });
  it('makes exactly four aggregate GET calls, plus one selected asset fund-history call, and never writes', async () => {
    const calls = [];
    const responses = {
      '/tickers': tickers, '/flows/summary': summary, '/analytics/weekly': weekly, '/funds': funds,
      '/flows/btc/funds': { symbol: 'BTC', updatedAt: '2026-12-18T06:00:00Z', windowDays: 30, days: [] },
    };
    const fetchImpl = async (url, init) => { calls.push({ url, init }); return new Response(JSON.stringify(responses[new URL(url).pathname.replace('/v1','')]), { status: 200 }); };
    const result = await cryptoEtfResearchView({ CRYPTOETF_API_KEY: 'test-secret' }, { fetchImpl, nowTs: now, asset: 'BTC' });
    expect(result.ok).toBe(true); expect(calls).toHaveLength(5);
    expect(calls.every((c) => c.init.method === 'GET')).toBe(true);
    expect(calls.every((c) => c.init.headers.Authorization === 'Bearer test-secret')).toBe(true);
    expect(JSON.stringify(result)).not.toContain('test-secret');
  });
  it('does not make provider calls when the API key is missing', async () => {
    let count = 0;
    const result = await cryptoEtfResearchView({}, { fetchImpl: async () => { count++; } });
    expect(result.code).toBe('NOT_CONFIGURED'); expect(count).toBe(0);
  });
  it('owner-only route rejects anonymous and invalid bearer calls before provider access', async () => {
    let count = 0;
    const req = new Request('https://worker.example/api/research/cryptoetf');
    const res = await handleCryptoEtfRoute(req, {}, new URL(req.url), {}, { fetchImpl: async () => { count++; } });
    expect(res.status).toBe(503); expect(count).toBe(0);
    const badReq = new Request('https://worker.example/api/research/cryptoetf', { headers: { Authorization: 'Bearer wrong' } });
    const badRes = await handleCryptoEtfRoute(badReq, { OPS_ADMIN_TOKEN: 'right' }, new URL(badReq.url), {}, { fetchImpl: async () => { count++; } });
    expect(badRes.status).toBe(401); expect(count).toBe(0);
  });
  it('owner bearer token is accepted and provider key is still independently required', async () => {
    const req = new Request('https://worker.example/api/research/cryptoetf', { headers: { Authorization: 'Bearer right' } });
    const res = await handleCryptoEtfRoute(req, { OPS_ADMIN_TOKEN: 'right' }, new URL(req.url), {});
    expect(res.status).toBe(503); expect((await res.json()).code).toBe('NOT_CONFIGURED');
  });
});
