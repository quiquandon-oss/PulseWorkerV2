#!/usr/bin/env node
// Local demo server for the CMC integration: the REAL worker.js entry point over an in-memory D1 (migration 0034 + the latest
// public, read-only prediction rows from the production Worker), making real CoinMarketCap requests within the same ceilings.
// For demos and recordings only; it never writes anywhere but its own memory.
//
//   CMC_API_KEY=<key> node scripts/cmc-demo-server.mjs [port]      (behind an injecting HTTPS proxy: any placeholder + NODE_USE_ENV_PROXY=1)
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeD1 } from '../tests/replay/d1-sqlite.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const port = Number(process.argv[2] || 8787);
if (!process.env.CMC_API_KEY) { console.error('CMC_API_KEY is not set'); process.exit(2); }
const PROD = 'https://pulseworker-v2.quiquandon.workers.dev';
const cols = (p) => `(id INTEGER PRIMARY KEY, ts INTEGER, target_ts INTEGER, horizon_hours INTEGER, p_up REAL, calibrated_p_up REAL, ${p}_price_at_prediction REAL, realized_up INTEGER, realized_return REAL, resolved_ts INTEGER)`;
const d1 = makeD1([readFileSync(join(ROOT, '.ai/migrations/0034_cmc_market_intelligence.sql'), 'utf8'),
  `CREATE TABLE predictions ${cols('btc')}`, `CREATE TABLE eth_predictions ${cols('eth')}`, `CREATE TABLE link_predictions ${cols('link')}`,
  'CREATE TABLE experiment_4_timesfm (id INTEGER PRIMARY KEY, coin TEXT, horizon_hours INTEGER, ts INTEGER, input_end_ts INTEGER, target_ts INTEGER, price_at_prediction REAL, forecast_price REAL, predicted_return_pct REAL, direction TEXT, model_version TEXT, actual_direction TEXT, correct INTEGER, resolved_ts INTEGER)']);
for (const [path, table, c] of [['/chart-data', 'predictions', 'btc'], ['/eth-chart-data', 'eth_predictions', 'eth'], ['/link-chart-data', 'link_predictions', 'link']]) {
  const j = await (await fetch(PROD + path)).json();
  const st = d1.db.prepare(`INSERT INTO ${table} (id, ts, target_ts, horizon_hours, p_up, ${c}_price_at_prediction, realized_up, realized_return, resolved_ts) VALUES (?,?,?,?,?,?,?,?,?)`);
  for (const r of (j.predictions || []).slice(-40)) st.run(r.id, r.ts, r.target_ts, 24, r.p_up, r[`${c}_price_at_prediction`], r.realized_up, r.realized_return, r.realized_up == null ? null : r.target_ts);
}
const t = await (await fetch(PROD + '/research/timesfm-recent?horizon=24')).json();
const ts = d1.db.prepare('INSERT INTO experiment_4_timesfm (id, coin, horizon_hours, ts, target_ts, predicted_return_pct, direction, model_version, correct, resolved_ts) VALUES (?,?,?,?,?,?,?,?,?,?)');
for (const r of t.forecasts || []) ts.run(r.id, r.coin, r.horizon_hours, r.ts, r.target_ts, r.predicted_return_pct, r.direction, r.model_version, r.correct == null ? null : Number(r.correct), r.resolved_ts ?? null);

const env = { DB: d1.binding, CMC_API_KEY: process.env.CMC_API_KEY, CMC_ENABLED: '1', CMC_ALLOW_NO_RATE_LIMITER: '1' /* local only: no Cloudflare rate-limit binding here */, GIT_COMMIT_SHA: 'local-demo' };
const { default: worker } = await import(join(ROOT, 'worker.js'));
http.createServer(async (req, res) => {
  try {
    const r = await worker.fetch(new Request('https://local' + req.url, { method: req.method }), env, { waitUntil() {}, passThroughOnException() {} });
    const body = await r.text();
    res.writeHead(r.status, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(body.split(process.env.CMC_API_KEY).join('[redacted]'));
  } catch (e) { res.writeHead(500); res.end(JSON.stringify({ ok: false, error: String(e && e.message) })); }
}).listen(port, '127.0.0.1', () => console.log(`CMC demo server on http://127.0.0.1:${port}`));
