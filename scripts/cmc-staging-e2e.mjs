#!/usr/bin/env node
// End-to-end validation of the DEPLOYED staging CMC integration (live CoinMarketCap data through the real staging Worker).
// Read-only against staging; one read of the production Worker to prove CMC is absent there. Never handles the CMC key.
//
//   node scripts/cmc-staging-e2e.mjs [--out <dir>] [--base https://pulseworker-v2-staging.quiquandon.workers.dev]
//   production smoke (after the release): --base https://pulseworker-v2.quiquandon.workers.dev
//
// Spends a few CMC credits on a cold staging cache (bounded by the Worker's own atomic ceilings). Every check is printed as
// PASS/FAIL; exit code 1 if any fails. Results (bodies included, key-scanned) go to --out.
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const arg = (k, d) => (process.argv.includes(k) ? process.argv[process.argv.indexOf(k) + 1] : d);
const BASE = arg('--base', 'https://pulseworker-v2-staging.quiquandon.workers.dev');
const PROD = 'https://pulseworker-v2.quiquandon.workers.dev';
const OUT = arg('--out', 'cmc-staging-e2e-out');
mkdirSync(OUT, { recursive: true });
const results = [], bodies = {};
const ok = (c, m, extra) => { results.push({ pass: !!c, check: m, ...(extra ? { detail: extra } : {}) }); console.log(`${c ? 'PASS' : 'FAIL'} ${m}${extra ? ' :: ' + JSON.stringify(extra).slice(0, 200) : ''}`); };
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
async function get(path, base = BASE) {
  const t0 = Date.now();
  const r = await fetch(base + path);
  const text = await r.text();
  let j = null; try { j = JSON.parse(text); } catch { /* reported by callers */ }
  bodies[`${base === BASE ? 'staging' : 'prod'} ${path}`] = { status: r.status, ms: Date.now() - t0, edge: r.headers.get('x-cmc-edge-cache'), body: j ?? text.slice(0, 500) };
  ok(!UUID.test(text), `no key-shaped value in ${path}`);
  return { status: r.status, j, headers: r.headers, ms: Date.now() - t0 };
}

// 0. staging run: production must not interfere (before the release it had no CMC routes; since the release it is enabled).
// A production run (--base = the production Worker) skips this separate read: the checks below run against production itself.
if (BASE !== PROD) {
  const pr = await get('/api/cmc/status', PROD);
  ok(pr.status === 404 || (pr.status === 200 && pr.j && pr.j.config && pr.j.config.enabled === true), 'production Worker: CMC routes absent (pre-release) or enabled (released)', { status: pr.status });
}

// 1. status before
const s0 = await get('/api/cmc/status');
const st = s0.j || {};
ok(s0.status === 200 && st.ok, 'status answers');
ok(st.config && st.config.enabled === true && st.config.key_configured === true, `integration enabled on ${BASE === PROD ? 'production' : 'staging'} with the secret configured`, st.config);
ok(st.abuse_protection && st.abuse_protection.per_ip.configured && st.abuse_protection.global.configured, 'both Cloudflare rate-limit bindings active', st.abuse_protection);
ok(st.config && st.config.daily_credit_cap === 300 && st.config.monthly_credit_cap === 9000, 'ceilings 300/day, 9,000/month');
const before = { ledger: st.usage, account: st.cmc_account };

// 2. data routes (cold then warm)
const m1 = await get('/api/cmc/market');
const mk = m1.j || {};
ok(m1.status === 200 && mk.ok, 'market answers');
ok(mk.overview && mk.overview.total_market_cap > 1e11 && mk.overview.btc_dominance > 20 && mk.overview.btc_dominance < 90, 'market: plausible live total cap and BTC dominance', mk.overview && { cap: mk.overview.total_market_cap, dom: mk.overview.btc_dominance });
const inds = mk.intelligence ? Object.values(mk.intelligence.indicators) : [];
ok(inds.length === 8 && inds.every((i) => i.formula && i.source && 'observed_ts' in i), 'eight indicators, each with formula, source and timestamp');
ok(Array.isArray(mk.provenance) && mk.provenance.length === 6 && mk.provenance.every((p) => p.provider === 'CoinMarketCap' && p.fetched_ts), 'provenance for six datasets', mk.provenance && mk.provenance.map((p) => `${p.dataset}:${p.state}/${p.cache}`));
ok(/CoinMarketCap/.test(mk.attribution || ''), 'attribution present');
const gl = mk.overview ? Date.now() - mk.overview.observed_ts : null;
ok(gl != null && gl < 30 * 60e3, 'global metrics observed within 30 min', { age_min: gl && Math.round(gl / 60e3) });
for (const r of ['24H', '7D', '1M', '3M']) {
  const h = await get(`/api/cmc/history?range=${r}`);
  ok(h.status === 200 && h.j && h.j.total_market_cap.length > 5 && h.j.btc_price.length > 5, `history ${r}: market cap and BTC series`, h.j && { n: h.j.total_market_cap.length, interval: h.j.interval });
}
const a1 = await get('/api/cmc/assets');
const as = (a1.j && a1.j.assets) || [];
ok(as.map((x) => x.symbol).join() === 'BTC,ETH,LINK', 'assets: BTC, ETH, LINK');
for (const x of as) {
  ok(x.price > 0 && x.venue && x.venue.spread_bps != null, `${x.symbol}: CMC aggregate vs venue spread`, { price: x.price, spread_bps: x.venue && x.venue.spread_bps });
  ok(x.window_check && (x.window_check.available || x.window_check.reason), `${x.symbol}: latest resolved 24 h k-NN window cross-check reported`, x.window_check);
}
const c1 = await get(`/api/cmc/context?ts=${Date.now()}`);
ok(c1.status === 200 && c1.j && c1.j.ok, 'context (as-of, D1 only) answers', c1.j && { global: !!c1.j.global });
const cf = await get(`/api/cmc/context?ts=${Date.now() + 3600e3}`);
ok(cf.status === 400, 'context rejects a future timestamp');
const m2 = await get('/api/cmc/market');
ok(m2.status === 200 && (m2.headers.get('x-cmc-edge-cache') === 'hit' || m2.j.provenance.every((p) => p.cache !== 'miss')), 'warm market request served from cache (no new CMC call)', { edge: m2.headers.get('x-cmc-edge-cache'), ms: m2.ms });

// 3. abuse protection. Cloudflare's limiter is approximate (local counts, background sync), so a parallel burst can pass;
// a sustained sequential burst (90 requests, ~1 min, limit 30/min per IP) must produce 429s with Retry-After.
const par = await Promise.all(Array.from({ length: 45 }, () => fetch(`${BASE}/api/cmc/context?ts=${Date.now() - 1000}`).then((r) => r.status)));
const seq = []; let retryAfter = null; const tb = Date.now();
for (let i = 0; i < 90; i++) { const r = await fetch(`${BASE}/api/cmc/context?ts=${Date.now() - 1000}`); seq.push(r.status); if (r.status === 429 && !retryAfter) retryAfter = r.headers.get('retry-after'); await r.arrayBuffer(); }
const n429 = seq.filter((x) => x === 429).length, first429 = seq.indexOf(429);
ok(n429 > 0 && retryAfter === '60', 'sustained burst from one IP is rate limited (429 + Retry-After: 60)', { parallel_45: { n429: par.filter((x) => x === 429).length }, sequential_90: { n429, first_429_at_request: first429 + 1, seconds: Math.round((Date.now() - tb) / 1000) }, retryAfter });

// 4. credit accounting after (status is edge-cached for 30 s: wait it out so the ledger read is current)
await new Promise((r) => setTimeout(r, 32000));
const s1 = await get('/api/cmc/status');
const after = { ledger: s1.j && s1.j.usage, account: s1.j && s1.j.cmc_account };
const b = after.ledger && after.ledger.budget && after.ledger.budget.month;
ok(b && b.reserved > 0 && b.reserved === b.actual + b.unknown, 'ledger invariant: reserved = actual + unknown, non-empty (no open reservation left)', b);
const acct = s1.j && s1.j.cmc_account;
ok(acct && acct.ok, 'CMC account counter readable through the Worker (key/info, 0 credits)', acct && acct.usage);
ok(b && b.reserved <= 9000 && after.ledger.budget.today.reserved <= 300, 'within the daily and monthly ceilings', after.ledger && after.ledger.budget);
const summary = { run_ts: new Date().toISOString(), base: BASE, before, after, passed: results.filter((r) => r.pass).length, failed: results.filter((r) => !r.pass).length, results };
writeFileSync(join(OUT, 'staging-e2e-summary.json'), JSON.stringify(summary, null, 2));
writeFileSync(join(OUT, 'staging-e2e-bodies.json'), JSON.stringify(bodies, null, 1));
console.log(`\n${summary.passed}/${results.length} passed`);
process.exit(summary.failed ? 1 : 0);
