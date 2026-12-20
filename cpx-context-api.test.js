import { describe, it, expect, vi, afterEach } from "vitest";
import { handleCryptoPredictContextApi, __test } from "./cpx-context-api.js";

const token = "test-token-with-at-least-thirty-two-characters";
const env = { CPX_READ_TOKEN_V1: token, CPX_READ_TOKEN_V2: token, FRED_API_KEY: "test-only", CPX_RATE_LIMITER: { limit: async () => ({ success: true }) } };
const req = (path, auth = "Bearer "+token, method = "GET") => new Request("https://worker.test"+path,{method,headers:auth?{Authorization:auth}:{}});

describe("CryptoPredict X context API", () => {
  afterEach(() => vi.restoreAllMocks());
  it("uses constant-time comparison semantics and validates date bounds", () => {
    expect(__test.safeEqual("abc","abc")).toBe(true);
    expect(__test.safeEqual("abc","abd")).toBe(false);
    expect(__test.validDate("2026-12-19")).toBe(true);
    expect(__test.validDate("2026-13-40")).toBe(false);
    expect(__test.daysBetween("2026-01-01","2026-01-02")).toBe(1);
  });
  it("calls upstream only with fetch options the Workers runtime supports", async () => {
    // Mirrors workerd at compatibility_date 2024-11-01: the `cache` field and redirect:"error" throw.
    const f = vi.fn(async (_u, init) => {
      if ("cache" in init) throw new Error("The 'cache' field on 'RequestInitializerDict' is not implemented.");
      if (init.redirect === "error") throw new TypeError("Invalid redirect value");
      return new Response(JSON.stringify({observations:[{date:"2026-12-18",value:"4.2"}]}),{status:200});
    });
    vi.stubGlobal("fetch",f);
    const r = await handleCryptoPredictContextApi(req("/v1/context/fred/series/DGS10/observations?observation_start=2026-12-01&observation_end=2026-12-19"),env,"pulseworker-v2");
    expect(r.status).toBe(200);
    expect(f.mock.calls[0][1].redirect).toBe("manual");
  });
  it("rejects an upstream redirect as provider_error", async () => {
    vi.stubGlobal("fetch",vi.fn(async () => new Response(null,{status:302,headers:{Location:"http://example.invalid/"}})));
    const r = await handleCryptoPredictContextApi(req("/v1/context/fred/series/DGS10/observations?observation_start=2026-12-01&observation_end=2026-12-19"),env,"pulseworker-v2");
    expect(r.status).toBe(502);
    expect((await r.json()).error).toBe("provider_error");
  });
  it("requires a dedicated bearer token", async () => {
    const r = await handleCryptoPredictContextApi(req("/v1/context/health","Bearer wrong"),env,"pulseworker-v1");
    expect(r.status).toBe(401);
  });
  it("returns only the selected worker catalogue and includes excluded classifications", async () => {
    const r = await handleCryptoPredictContextApi(req("/v1/context/sources"),env,"pulseworker-v1");
    const body = await r.json();
    expect(r.status).toBe(200);
    expect(body.sources.some(x=>x.source_id==="sosovalue" && x.policy==="excluded")).toBe(true);
    expect(body.sources.some(x=>x.source_id==="etfflows" && x.policy==="private_only")).toBe(true);
    expect(body.sources.some(x=>x.source_id==="v1_composite" && x.policy==="derived_excluded")).toBe(true);
    expect(body.sources.every(x=>x.configuration_state==="not_verified")).toBe(true);
    expect(body.sources.every(x=>x.freshness_window==="not_verified")).toBe(true);
    expect(body.sources.some(x=>x.policy==="raw_api_allowed" && x.availability==="api_route")).toBe(true);
  });
  it("applies worker-specific FRED series allowlists", async () => {
    vi.stubGlobal("fetch",vi.fn(async () => new Response(JSON.stringify({observations:[]}),{status:200})));
    const v1 = await handleCryptoPredictContextApi(req("/v1/context/fred/series/DGS2/observations?observation_start=2026-12-18"),env,"pulseworker-v1");
    const v2 = await handleCryptoPredictContextApi(req("/v1/context/fred/series/DGS2/observations?observation_start=2026-12-18"),env,"pulseworker-v2");
    expect(v1.status).toBe(400);
    expect(v2.status).toBe(200);
  });
  it("does not allow arbitrary FRED series or unbounded dates", async () => {
    const a = await handleCryptoPredictContextApi(req("/v1/context/fred/series/UNLISTED/observations?observation_start=2026-01-01"),env,"pulseworker-v1");
    const b = await handleCryptoPredictContextApi(req("/v1/context/fred/series/DGS10/observations?observation_start=2024-01-01&observation_end=2026-12-19"),env,"pulseworker-v1");
    expect(a.status).toBe(400); expect(b.status).toBe(400);
  });
  it("does not expose CoinGecko through V2", async () => {
    const r = await handleCryptoPredictContextApi(req("/v1/context/coingecko/markets"),env,"pulseworker-v2");
    expect(r.status).toBe(403);
  });
  it("does not allow arbitrary CoinGecko IDs or periods", async () => {
    const a = await handleCryptoPredictContextApi(req("/v1/context/coingecko/markets?ids=bitcoin,unknown"),env,"pulseworker-v1");
    const b = await handleCryptoPredictContextApi(req("/v1/context/coingecko/coins/bitcoin/market-chart?days=365"),env,"pulseworker-v1");
    const duplicate = await handleCryptoPredictContextApi(req("/v1/context/coingecko/markets?ids=bitcoin,bitcoin"),env,"pulseworker-v1");
    expect(a.status).toBe(400); expect(b.status).toBe(400); expect(duplicate.status).toBe(400);
  });
  it("enforces the upstream response cap in UTF-8 bytes, not JavaScript characters", async () => {
    vi.stubGlobal("fetch",vi.fn(async () => new Response("🙂".repeat(600_000),{status:200})));
    const r = await handleCryptoPredictContextApi(req("/v1/context/coingecko/markets?ids=bitcoin"),env,"pulseworker-v1");
    expect(r.status).toBe(502);
    expect((await r.json()).error).toBe("response_too_large");
  });
  it("reports worker-specific health capabilities", async () => {
    const v1 = await (await handleCryptoPredictContextApi(req("/v1/context/health"),env,"pulseworker-v1")).json();
    const v2 = await (await handleCryptoPredictContextApi(req("/v1/context/health"),env,"pulseworker-v2")).json();
    expect(v1.datasets).toContain("coingecko_markets");
    expect(v2.datasets).not.toContain("coingecko_markets");
  });
  it("returns V2 catalogue without exposing derived payloads", async () => {
    const r = await handleCryptoPredictContextApi(req("/v1/context/sources"),env,"pulseworker-v2");
    const body = await r.json();
    expect(body.sources.some(x=>x.source_id==="fng" && x.policy==="excluded")).toBe(true);
    expect(body.sources.some(x=>x.source_id==="coinmarketcap" && x.policy==="excluded")).toBe(true);
    expect(body.sources.some(x=>x.source_id==="v2_glm_outputs" && x.policy==="derived_excluded")).toBe(true);
    expect(body.sources.some(x=>x.source_id==="bitcoinmagazine" && x.availability==="disabled")).toBe(true);
    expect(body.sources.every(x=>x.freshness_window==="not_verified")).toBe(true);
    expect(body.sources.some(x=>x.policy==="raw_api_allowed" && x.availability==="api_route")).toBe(true);
  });
  it("maps provider timeouts to HTTP 504", async () => {
    vi.stubGlobal("fetch",vi.fn(async () => { const e = new Error("timeout"); e.name = "AbortError"; throw e; }));
    const r = await handleCryptoPredictContextApi(req("/v1/context/fred/series/DGS10/observations?observation_start=2026-12-18"),env,"pulseworker-v1");
    expect(r.status).toBe(504);
    expect((await r.json()).error).toBe("provider_timeout");
  });
  it("maps provider rate limits to HTTP 429 without returning upstream content", async () => {
    vi.stubGlobal("fetch",vi.fn(async () => new Response("do-not-return",{status:429,headers:{"Retry-After":"30"}})));
    const r = await handleCryptoPredictContextApi(req("/v1/context/fred/series/DGS10/observations?observation_start=2026-12-18"),env,"pulseworker-v1");
    expect(r.status).toBe(429);
    expect(r.headers.get("Retry-After")).toBe("30");
    expect(await r.text()).not.toContain("do-not-return");
  });
  it("preserves raw FRED observations and separates retrieval time", async () => {
    vi.stubGlobal("fetch",vi.fn(async () => new Response(JSON.stringify({observations:[{date:"2026-12-18",value:"."},{date:"2026-12-19",value:"4.2"}]}),{status:200})));
    const r = await handleCryptoPredictContextApi(req("/v1/context/fred/series/DGS10/observations?observation_start=2026-12-18&observation_end=2026-12-19"),env,"pulseworker-v1",Date.parse("2026-12-19T10:00:00Z"));
    const body = await r.json();
    expect(body.observations[0].value).toBe(".");
    expect(body.retrieved_at).toBe("2026-12-19T10:00:00.000Z");
    expect(body.provider_time_semantics).toBe("date_only");
  });
  it("does not expose provider error bodies or secrets", async () => {
    vi.stubGlobal("fetch",vi.fn(async () => new Response("secret=do-not-return",{status:403})));
    const r = await handleCryptoPredictContextApi(req("/v1/context/fred/series/DGS10/observations?observation_start=2026-12-18"),env,"pulseworker-v1");
    const body = await r.text();
    expect(r.status).toBe(502);
    expect(body).not.toContain("do-not-return");
    expect(body).not.toContain("test-only");
  });
  it("rejects write methods", async () => {
    const r = await handleCryptoPredictContextApi(req("/v1/context/health","Bearer "+token,"POST"),env,"pulseworker-v1");
    expect(r.status).toBe(405);
  });

  it("keeps every V2 catalogue entry under an explicit policy and covers non-sentiment event sources", () => {
    const allowed = ["raw_api_allowed","metadata_only","private_only","disabled","excluded","derived_excluded"];
    const ids = __test.V2_CATALOG.map(x => x.source_id);
    expect(__test.V2_CATALOG.every(x => allowed.includes(x.policy))).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain("fng");
    expect(__test.V2_CATALOG.find(x => x.source_id === "fng").policy).toBe("excluded");
    expect(ids).toContain("binance_liquidation_sample");
    expect(ids).toContain("mstr_8k");
    expect(ids).toContain("gdelt_geo_shock");
    expect(ids).toContain("v1_funding");
    expect(ids).toContain("v1_hloi");
    expect(ids).toContain("v1_riskregime");
    expect(ids).toContain("v1_macro_proxies");
    expect(ids).toContain("v1_etfflows");
    expect(ids).toContain("v1_onchain");
    expect(__test.V2_CATALOG.find(x => x.source_id === "coinmarketcap").policy).toBe("excluded");
    expect(__test.V2_CATALOG.find(x => x.source_id === "cryptoetf").policy).toBe("private_only");
    expect(__test.V2_CATALOG.find(x => x.source_id === "fred_dgs2").licence_class).toBe("personal_use_only_attribution_required");
    expect(__test.V2_CATALOG.find(x => x.source_id === "v2_sentiment_evidence").policy).toBe("derived_excluded");
    const expectedSources = ["fng","decrypt","bitcoinmagazine","cryptoslate","sec_press","cftc_press","fed_press","ecb_press","mstr_8k","deribit_dvol","deribit_options_oi","deribit_options","okx_liquidations","binance_liquidation_sample","fred_dgs2","fred_dgs10","fred_release_calendar","macro_fred","fred_release_dates","sec_edgar","defillama_usdt_supply","coinmarketcap","cryptoetf","gdelt_geo_shock","v1_funding","v1_hloi","v1_riskregime","v1_macro_proxies","v1_etfflows","v1_onchain"];
    expect(expectedSources.every(id => ids.includes(id))).toBe(true);
  });

  it("includes the mandatory FRED attribution notice on raw observations", async () => {
    vi.stubGlobal("fetch",vi.fn(async () => new Response(JSON.stringify({observations:[{date:"2026-12-18",value:"4.2"}]}),{status:200})));
    const r = await handleCryptoPredictContextApi(req("/v1/context/fred/series/DGS2/observations?observation_start=2026-12-18"),env,"pulseworker-v2",Date.parse("2026-12-19T10:00:00Z"));
    const body = await r.json();
    expect(r.status).toBe(200);
    expect(body.provenance.attribution_notice).toContain("not endorsed or certified");
    expect(body.provenance.terms_url).toContain("fred.stlouisfed.org");
  });
  it("fails closed without the platform rate-limit binding and honours its verdict", async () => {
    const { CPX_RATE_LIMITER, ...noLimiter } = env;
    const missing = await handleCryptoPredictContextApi(req("/v1/context/health"),noLimiter,"pulseworker-v1");
    expect(missing.status).toBe(503);
    const limited = await handleCryptoPredictContextApi(req("/v1/context/health"),{...env,CPX_RATE_LIMITER:{limit:async()=>({success:false})}},"pulseworker-v1");
    expect(limited.status).toBe(429);
    const broken = await handleCryptoPredictContextApi(req("/v1/context/health"),{...env,CPX_RATE_LIMITER:{limit:async()=>{throw new Error("x");}}},"pulseworker-v1");
    expect(broken.status).toBe(503);
    const unauth = await handleCryptoPredictContextApi(req("/v1/context/health","Bearer wrong"),noLimiter,"pulseworker-v1");
    expect(unauth.status).toBe(401);
  });
  it("excludes Fear & Greed and sentiment from both catalogues", async () => {
    for (const w of ["pulseworker-v1","pulseworker-v2"]) {
      const body = await (await handleCryptoPredictContextApi(req("/v1/context/sources"),env,w)).json();
      const fng = body.sources.find(x=>x.source_id==="fng");
      if (fng) expect(fng.policy).toBe("excluded");
      expect(body.sources.every(x=>x.policy!=="raw_api_allowed" || ["FRED","CoinGecko"].includes(x.provider))).toBe(true);
    }
  });
});
