#!/usr/bin/env node
// Live end-to-end run of the CMC integration through the REAL Worker entry point (worker.js default export), with a local
// in-memory D1 (node:sqlite, migration 0034 applied) and real CoinMarketCap requests. Evidence tool for the hackathon report;
// never part of CI (it spends real credits: a cold run costs ~13 credits, a warm repeat 0).
//
//   CMC_API_KEY=<key> node scripts/cmc-live-smoke.mjs --out <dir> [--seed-production]
//
// The key is read from the environment only, never printed, and every output file is checked not to contain it. In a sandbox
// whose HTTPS proxy injects the key, set CMC_API_KEY to any placeholder and NODE_USE_ENV_PROXY=1.
// --seed-production copies the latest public, read-only prediction rows (GET /chart-data, /eth-chart-data, /link-chart-data,
// /research/timesfm-recent on the production Worker) into the LOCAL database so the prediction context shows real rows. Nothing
// is written anywhere but the local in-memory database and the --out directory.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { makeD1 } from '../tests/replay/d1-sqlite.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const out = args.includes('--out') ? args[args.indexOf('--out') + 1] : join(ROOT, 'cmc-live-out');
const seed = args.includes('--seed-production');
const key = process.env.CMC_API_KEY;
if (!key) { console.error('CMC_API_KEY is not set'); process.exit(2); }
mkdirSync(out, { recursive: true });

const PROD = 'https://pulseworker-v2.quiquandon.workers.dev';
const DDL = [
  readFileSync(join(ROOT, '.ai/migrations/0034_cmc_market_intelligence.sql'), 'utf8'),
  'CREATE TABLE predictions (id INTEGER PRIMARY KEY, ts INTEGER, target_ts INTEGER, horizon_hours INTEGER, p_up REAL, calibrated_p_up REAL, btc_price_at_prediction REAL, realized_up INTEGER, realized_return REAL, resolved_ts INTEGER)',
  'CREATE TABLE eth_predictions (id INTEGER PRIMARY KEY, ts INTEGER, target_ts INTEGER, horizon_hours INTEGER, p_up REAL, calibrated_p_up REAL, eth_price_at_prediction REAL, realized_up INTEGER, realized_return REAL, resolved_ts INTEGER)',
  'CREATE TABLE link_predictions (id INTEGER PRIMARY KEY, ts INTEGER, target_ts INTEGER, horizon_hours INTEGER, p_up REAL, calibrated_p_up REAL, link_price_at_prediction REAL, realized_up INTEGER, realized_return REAL, resolved_ts INTEGER)',
  'CREATE TABLE experiment_4_timesfm (id INTEGER PRIMARY KEY, coin TEXT, horizon_hours INTEGER, ts INTEGER, input_end_ts INTEGER, target_ts INTEGER, price_at_prediction REAL, forecast_price REAL, predicted_return_pct REAL, direction TEXT, model_version TEXT, actual_direction TEXT, correct INTEGER, resolved_ts INTEGER)',
];
const d1 = makeD1(DDL);

async function getJson(path) { const r = await fetch(PROD + path); if (!r.ok) throw new Error(`${path} ${r.status}`); return r.json(); }
const seeded = {};
if (seed) {
  for (const [path, table, col] of [['/chart-data', 'predictions', 'btc_price_at_prediction'], ['/eth-chart-data', 'eth_predictions', 'eth_price_at_prediction'], ['/link-chart-data', 'link_predictions', 'link_price_at_prediction']]) {
    const j = await getJson(path);
    const rows = (j.predictions || []).slice(-40);
    const st = d1.db.prepare(`INSERT INTO ${table} (id, ts, target_ts, horizon_hours, p_up, ${col}, realized_up, realized_return, resolved_ts) VALUES (?,?,?,?,?,?,?,?,?)`);
    for (const r of rows) st.run(r.id, r.ts, r.target_ts, 24, r.p_up, r[col], r.realized_up, r.realized_return, r.realized_up == null ? null : r.target_ts);
    seeded[table] = { rows: rows.length, source: `GET ${PROD}${path} (read-only), last 40 rows; resolved_ts approximated by target_ts (not exposed by the route)` };
  }
  const t = await getJson('/research/timesfm-recent?horizon=24');
  const st = d1.db.prepare('INSERT INTO experiment_4_timesfm (id, coin, horizon_hours, ts, input_end_ts, target_ts, price_at_prediction, forecast_price, predicted_return_pct, direction, model_version, actual_direction, correct, resolved_ts) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
  for (const r of t.forecasts || []) st.run(r.id, r.coin, r.horizon_hours, r.ts, r.input_end_ts ?? null, r.target_ts, r.price_at_prediction, r.forecast_price, r.predicted_return_pct, r.direction, r.model_version, r.actual_direction ?? null, r.correct == null ? null : Number(r.correct), r.resolved_ts ?? null);
  seeded.experiment_4_timesfm = { rows: (t.forecasts || []).length, source: `GET ${PROD}/research/timesfm-recent?horizon=24 (read-only)` };
}

let sha = 'unknown';
try { sha = execFileSync('git', ['-C', ROOT, 'rev-parse', 'HEAD']).toString().trim(); } catch { /* not a checkout */ }
const env = { DB: d1.binding, CMC_API_KEY: key, CMC_ENABLED: '1', CMC_ALLOW_NO_RATE_LIMITER: '1' /* local only: no Cloudflare rate-limit binding here */, GIT_COMMIT_SHA: sha, CMC_DAILY_CREDIT_CAP: '300', CMC_MONTHLY_CREDIT_CAP: '9000' };
const { default: worker } = await import(join(ROOT, 'worker.js'));
const waits = [];
const ctx = { waitUntil: (p) => waits.push(p), passThroughOnException() {} };

const results = [];
async function call(name, path) {
  const t0 = Date.now();
  const r = await worker.fetch(new Request('https://pulseworker-v2.local' + path), env, ctx);
  const text = await r.text();
  await Promise.allSettled(waits.splice(0));
  if (key.length >= 8 && text.includes(key)) throw new Error(`KEY LEAK in ${path}`);
  writeFileSync(join(out, `${name}.json`), text);
  const usage = d1.db.prepare('SELECT COALESCE(SUM(credits),0) AS credits, COALESCE(SUM(calls),0) AS calls FROM cmc_usage_daily').get();
  let j = null; try { j = JSON.parse(text); } catch { /* reported below */ }
  const row = { name, path, http: r.status, ok: j ? j.ok : null, ms: Date.now() - t0, ledger_credits_total: usage.credits, ledger_calls_total: usage.calls,
    datasets: j && Array.isArray(j.provenance) ? j.provenance.map((p) => `${p.dataset}:${p.state}/${p.cache}${p.error ? '!' + p.error : ''}`) : undefined };
  results.push(row);
  console.log(JSON.stringify(row));
  return j;
}

await call('01-status-cold', '/api/cmc/status');
await call('02-market-cold', '/api/cmc/market');
await call('03-history-24h', '/api/cmc/history?range=24H');
await call('04-history-7d', '/api/cmc/history?range=7D');
await call('05-assets', '/api/cmc/assets');
await call('06-market-warm', '/api/cmc/market');
await call('07-assets-warm', '/api/cmc/assets');
await call('08-context-now', `/api/cmc/context?ts=${Date.now()}`);
await call('09-context-before', `/api/cmc/context?ts=${Date.now() - 24 * 3600e3}`);
await call('10-status-after', '/api/cmc/status');
const snaps = d1.db.prepare('SELECT dataset, endpoint, fetched_ts, observed_ts, credits, payload_hash, norm_version, client_version, git_sha, correlation_id FROM cmc_snapshots ORDER BY id').all();
const usage = d1.db.prepare('SELECT * FROM cmc_usage_daily ORDER BY endpoint').all();
const budget = d1.db.prepare('SELECT * FROM cmc_credit_budget ORDER BY day').all();
const summary = { run_ts: Date.now(), git_sha: sha, seeded, calls: results, snapshots: snaps, credit_budget: budget, usage_ledger: usage };
writeFileSync(join(out, 'summary.json'), JSON.stringify(summary, null, 2));
console.log(`credits spent by this run (usage ledger): ${usage.reduce((s, u) => s + u.credits, 0)}; budget ledger: ${JSON.stringify(budget)}; snapshots stored: ${snaps.length}`);
