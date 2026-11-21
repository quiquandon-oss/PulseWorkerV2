// Ops health / usage for the Settings control panel (OD-20): status rules, usage blocks and the read-only route,
// against real SQLite (node:sqlite) with the production-equivalent schema. Synthetic rows only.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { makeD1 } from './replay/d1-sqlite.mjs';
import { V1_DDL, V2_DDL, mig } from './helpers/glm-fixture.js';
import { opsClassify, glmUsageModel, d1UsageBlock, workerAnalytics, getOpsHealth, OPS_STATUSES } from '../observability/ops-health.js';

const H = 3600e3, D = 24 * H;
const NOW = Date.UTC(2026, 10, 22, 10, 30);

describe('opsClassify: one explicit status per evidence pattern', () => {
  const base = { now: NOW, expectedMs: 2 * H, graceMs: H };
  it('DISABLED only by configuration, never inferred from failures', () => {
    expect(opsClassify({ ...base, enabled: false, lastSuccessTs: NOW }).status).toBe('DISABLED');
    expect(opsClassify({ ...base, lastAttemptOk: false, lastAttemptTs: NOW - H, lastSuccessTs: NOW - 10 * D }).status).toBe('DOWN');
  });
  it('UNKNOWN when evidence is unreadable or absent', () => {
    expect(opsClassify({ ...base, readable: false, lastSuccessTs: NOW }).status).toBe('UNKNOWN');
    expect(opsClassify({ ...base }).status).toBe('UNKNOWN');
    expect(opsClassify({ now: NOW, lastSuccessTs: NOW - 10 * D, lastAttemptTs: NOW - 10 * D }).status).toBe('UNKNOWN');   // on demand, idle
  });
  it('LIVE within expected + grace; DELAYED beyond; DOWN beyond 3 x expected + grace', () => {
    expect(opsClassify({ ...base, lastSuccessTs: NOW - 2.9 * H, lastAttemptTs: NOW - 2.9 * H }).status).toBe('LIVE');
    expect(opsClassify({ ...base, lastSuccessTs: NOW - 3.5 * H, lastAttemptTs: NOW - 3.5 * H }).status).toBe('DELAYED');
    expect(opsClassify({ ...base, lastSuccessTs: NOW - 7.5 * H, lastAttemptTs: NOW - 7.5 * H }).status).toBe('DOWN');
  });
  it('a failed latest attempt: DELAYED while the previous success is in schedule, DOWN after', () => {
    expect(opsClassify({ ...base, lastSuccessTs: NOW - H, lastAttemptTs: NOW - 10 * 60e3, lastAttemptOk: false }).status).toBe('DELAYED');
    expect(opsClassify({ ...base, lastSuccessTs: NOW - 4 * H, lastAttemptTs: NOW - 10 * 60e3, lastAttemptOk: false }).status).toBe('DOWN');
    expect(opsClassify({ ...base, lastSuccessTs: null, lastAttemptTs: NOW - 10 * 60e3, lastAttemptOk: false }).status).toBe('DOWN');
  });
  it('an explicit safety stop makes a behind-schedule function DELAYED (with its reason), not DOWN', () => {
    const c = opsClassify({ ...base, lastSuccessTs: NOW - 9 * H, lastAttemptTs: NOW - H, lastAttemptOk: true, held: 'held by the daily D1 safety stop until 00:00 UTC' });
    expect(c).toEqual({ status: 'DELAYED', why: 'held by the daily D1 safety stop until 00:00 UTC' });
  });
  it('the five statuses are exactly the contract', () => expect(OPS_STATUSES).toEqual(['LIVE', 'DELAYED', 'DOWN', 'DISABLED', 'UNKNOWN']));
});

describe('GLM Neuron usage: ledger semantics', () => {
  const day = '2026-11-22', yday = '2026-11-21';
  const runs = [
    { status: 'timeout', started_ts: Date.UTC(2026, 10, 22, 7), finished_ts: Date.UTC(2026, 10, 22, 7, 2), reason: '' },
    { status: 'skipped_budget', started_ts: Date.UTC(2026, 10, 22, 8), finished_ts: Date.UTC(2026, 10, 22, 8), reason: 'trigger:tfm:1;' },
    { status: 'completed', started_ts: Date.UTC(2026, 10, 21, 7), finished_ts: Date.UTC(2026, 10, 21, 7, 0, 40), reason: '' },
  ];
  it('a timed-out call stays committed at its reservation; actual and reserved are reported separately', () => {
    const m = glmUsageModel([{ day, reserved_neurons: 206.05, actual_neurons: null, status: 'timeout' }, { day: yday, reserved_neurons: 210, actual_neurons: 150, status: 'ok' }], runs, { budget: 300, now: NOW });
    expect(m.neurons).toEqual({ actual: 0, reserved_open: 206.05, committed: 206.05, estimated_reserved: 206.05, remaining: 93.95, pct: 68.7 });
    expect(m.by_status.timeout).toBe(1);
    expect(m.runs_today).toEqual({ model_calls: 1, answered: 0, timeouts: 1, invalid: 0, budget_skipped: 1 });
    expect(m.latency_ms.latest).toBe(120000);
    expect(m.last_success_ts).toBe(Date.UTC(2026, 10, 21, 7, 0, 40));
  });
  it('0 %, warning and 100 % of the budget; the budget itself is never changed', () => {
    expect(glmUsageModel([], [], { budget: 300, now: NOW }).neurons).toMatchObject({ committed: 0, remaining: 300, pct: 0 });
    expect(glmUsageModel([{ day, reserved_neurons: 240, actual_neurons: 240, status: 'ok' }], [], { budget: 300, now: NOW }).neurons.pct).toBe(80);
    expect(glmUsageModel([{ day, reserved_neurons: 214, actual_neurons: 150, status: 'ok' }, { day, reserved_neurons: 214, actual_neurons: null, status: 'timeout' }], [], { budget: 300, now: NOW }).neurons)
      .toMatchObject({ committed: 364, remaining: 0, pct: 121.3 });
  });
  it('daily reset: only today counts, the reset time is the next 00:00 UTC', () => {
    const m = glmUsageModel([{ day: yday, reserved_neurons: 206, actual_neurons: null, status: 'timeout' }], [], { budget: 300, now: NOW });
    expect(m.neurons.committed).toBe(0);
    expect(m.reset_ts).toBe(Date.UTC(2026, 10, 23));
  });
});

describe('D1 usage block', () => {
  const rows = (r) => [{ day: '2026-11-22', kind: 'fetch', key: 'GET /chart-data', rows_read: r, rows_written: 0, invocations: 10, last_ts: NOW },
    { day: '2026-11-22', kind: 'scheduled', key: '0 * * * *', rows_read: 1000, rows_written: 50, invocations: 10, last_ts: NOW },
    { day: '2026-11-21', kind: 'fetch', key: 'GET /chart-data', rows_read: 9e6, rows_written: 0, invocations: 1, last_ts: NOW - D }];
  const chain = [{ started_ts: NOW - 30 * 60e3, chain: { q_total: 38, steps: { detection: { q: 23 }, v2: { q: 36 }, glm: { q: 38 } } } }];
  it('today only, against the 2.5M collector stop: 0 %, warning, 100 %', () => {
    expect(d1UsageBlock(rows(0), [], { now: NOW, readStop: 2.5e6, queryCeiling: 50 }).pct_of_stop).toBe(0);
    const w = d1UsageBlock(rows(1999000), chain, { now: NOW, readStop: 2.5e6, queryCeiling: 50 });
    expect(w).toMatchObject({ rows_read: 2000000, rows_written: 50, pct_of_stop: 80, rows_read_by_kind: { http: 1999000, scheduled: 1000 } });
    expect(w.queries_per_run).toMatchObject({ ceiling: 50, headroom_latest: 12 });
    expect(d1UsageBlock(rows(2499000), [], { now: NOW, readStop: 2.5e6, queryCeiling: 50 }).pct_of_stop).toBe(100);
  });
  it('no record today is unavailable (null), not zero', () => {
    const b = d1UsageBlock([], [], { now: NOW, readStop: 2.5e6, queryCeiling: 50 });
    expect(b.rows_read).toBeNull();
    expect(b.pct_of_stop).toBeNull();
    expect(b.reset_ts).toBe(Date.UTC(2026, 10, 23));
  });
});

describe('Worker analytics (Account Analytics token)', () => {
  it('without the token: NOT AVAILABLE with the reason, and no request is made', async () => {
    let called = false;
    const r = await workerAnalytics({}, { now: NOW, fetchImpl: async () => { called = true; } });
    expect(r.available).toBe(false);
    expect(r.reason).toMatch(/not configured/);
    expect(called).toBe(false);
  });
  it('with the token: requests, errors, CPU p50/p99 and exceededCpu from GraphQL; the token stays server-side', async () => {
    let sent;
    const fetchImpl = async (url, init) => { sent = { url, init }; return { ok: true, status: 200, json: async () => ({ data: { viewer: { accounts: [{ workersInvocationsAdaptive: [
      { sum: { requests: 900, errors: 2 }, quantiles: { cpuTimeP50: 3100, cpuTimeP99: 9800 }, dimensions: { status: 'success' } },
      { sum: { requests: 3, errors: 3 }, quantiles: { cpuTimeP50: 10200, cpuTimeP99: 11000 }, dimensions: { status: 'exceededCpu' } }] }] } } }) }; };
    const r = await workerAnalytics({ CF_ANALYTICS_TOKEN: 'tok', CF_ACCOUNT_ID: 'acc' }, { now: NOW, fetchImpl });
    expect(r).toMatchObject({ available: true, requests: 903, errors: 5, exceeded_cpu: 3, cpu_ms: { p50: 10.2, p99: 11 } });
    expect(sent.url).toBe('https://api.cloudflare.com/client/v4/graphql');
    expect(JSON.stringify(r)).not.toMatch(/tok/);
  });
  it('API error or unreachable: NOT AVAILABLE, never zero usage', async () => {
    expect((await workerAnalytics({ CF_ANALYTICS_TOKEN: 't', CF_ACCOUNT_ID: 'a' }, { now: NOW, fetchImpl: async () => ({ ok: false, status: 403, json: async () => ({}) }) })).available).toBe(false);
    expect((await workerAnalytics({ CF_ANALYTICS_TOKEN: 't', CF_ACCOUNT_ID: 'a' }, { now: NOW, fetchImpl: async () => { throw new Error('down'); } })).available).toBe(false);
  });
});

const EXTRA_DDL = [
  'CREATE TABLE challenger_predictions (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER, coin TEXT, horizon_hours INTEGER)',
  'CREATE TABLE calibration_curve (id INTEGER PRIMARY KEY AUTOINCREMENT, coin TEXT, horizon_hours INTEGER, computed_ts INTEGER)',
  'CREATE TABLE research_sentiment_archive (archive_id INTEGER PRIMARY KEY AUTOINCREMENT, observation_ts INTEGER, archived_ts INTEGER)',
  'CREATE TABLE learning_candidates (candidate_id INTEGER PRIMARY KEY AUTOINCREMENT, created_ts INTEGER, updated_ts INTEGER)',
  'CREATE TABLE research_events (event_id INTEGER PRIMARY KEY AUTOINCREMENT, detection_ts INTEGER)',
  mig('0026_d1_usage_daily.sql'), mig('0031_glm_signal.sql'),
];
function seeded() {
  const d1 = makeD1([...V1_DDL, ...V2_DDL, ...EXTRA_DDL]);
  const x = (sql, ...a) => d1.db.prepare(sql).run(...a);
  x('INSERT INTO btc_data (ts, btc_price) VALUES (?, 60000)', NOW - 1.5 * H);
  x('INSERT INTO predictions (ts, horizon_hours, resolved_ts) VALUES (?, 24, ?)', NOW - 1.5 * H, NOW - 1.5 * H);
  x("INSERT INTO server_composite_readings (slot_ts, computed_ts, completeness, below_floor) VALUES (?, ?, 0.9, 0)", NOW - 30 * 60e3, NOW - 29 * 60e3);
  const chain = (q, collector) => JSON.stringify({ q_total: q, steps: { detection: { ok: true, q: 23 }, sync: { ok: true, q: 25 }, v2: { ok: true, written: 1, deferred: false, q: 36 }, collector: { ...collector, q: 37 }, glm: { status: 'nothing_due', ran: false, q } } });
  x("INSERT INTO event_runs (run_id, started_ts, finished_ts, trigger, summary_json) VALUES ('r2', ?, ?, 'cron', json_object('chain', json(?)))", NOW - 30 * 60e3, NOW - 29 * 60e3,
    chain(38, { ok: true, skipped: true, reason: 'collector stopped: daily D1 usage ...', auto_stop: 'd1_daily_budget' }));
  x('INSERT INTO sv2_collection_runs (run_ts, collector_version, sources_json, items_seen, items_new, items_duplicate, subrequests, bytes, errors_json) VALUES (?, ?, ?, 1, 1, 0, 3, 100, ?)', NOW - 9 * H, 'v', '[]', '[]');
  x("INSERT INTO d1_usage_daily (day, kind, key, invocations, statements, rows_read, rows_written, max_rows_read, last_ts) VALUES ('2026-11-22', 'scheduled', '0 * * * *', 10, 100, 5000, 50, 900, ?)", NOW - 29 * 60e3);
  x("INSERT INTO d1_usage_daily (day, kind, key, invocations, statements, rows_read, rows_written, max_rows_read, last_ts) VALUES ('2026-11-22', 'scheduled', '0 7 * * *', 1, 10, 500, 5, 100, ?)", Date.UTC(2026, 10, 22, 7, 2));
  x("INSERT INTO glm_runs (run_id, asset, decision_cutoff_ts, started_ts, finished_ts, package_hash, input_version, prompt_version, schema_version, status, reason, n_items, n_excluded, package_bytes, input_refs_json, rule_version) VALUES ('glm_x', 'BTC', ?, ?, ?, 'h1', 'i', 'p', 's', 'timeout', 'no answer within the time limit', 40, 2, 6000, '[]', 'r')",
    Date.UTC(2026, 10, 22, 7), Date.UTC(2026, 10, 22, 7), Date.UTC(2026, 10, 22, 7, 2));
  x("INSERT INTO sv2_ai_neurons (day, slot, reserved_ts, model, reserved_neurons, status) VALUES ('2026-11-22', 1, ?, 'glm', 206.05, 'timeout')", Date.UTC(2026, 10, 22, 7));
  return d1;
}
const ENV = { SENTIMENT_V2_ENABLED: '1', SV2_COLLECTOR_ENABLED: '1', GLM_SIGNAL_ENABLED: '1', GLM_INFERENCE_ENABLED: '1', GLM_TICK_HOOK_ENABLED: '1', GLM_INFLUENCE_CAP: '0.03',
  KNN_V2_SHADOW_ENABLED: '0', GEMINI_DAILY_CRON_ENABLED: '0', EXP002_CRON_ENABLED: '0', EXP003_CRON_ENABLED: '0', CHALLENGER_ENABLED: '1' };

describe('frontend fixture', () => {
  it('writes the CryptoPulseV2 smoke fixture when OPS_FIXTURE_OUT is set', async () => {
    if (!process.env.OPS_FIXTURE_OUT) return;
    const d1 = seeded();
    d1.db.prepare("INSERT INTO d1_usage_daily (day, kind, key, invocations, statements, rows_read, rows_written, max_rows_read, last_ts) VALUES ('2026-11-22', 'fetch', 'GET /chart-data', 200, 600, 1995000, 0, 4000, ?)").run(NOW - H);
    const r = await getOpsHealth({ ...ENV, DB: d1.binding }, { now: NOW, glmBudget: 300 });
    (await import('node:fs')).writeFileSync(process.env.OPS_FIXTURE_OUT, JSON.stringify(r, null, 1));
  });
});

describe('GET /api/ops/health model (real SQLite)', () => {
  it('every function has one of the five statuses, a source, and the evidence timestamps; summary adds up', async () => {
    const d1 = seeded();
    const r = await getOpsHealth({ ...ENV, DB: d1.binding }, { now: NOW, glmBudget: 300 });
    expect(r.functions.length).toBeGreaterThan(25);
    for (const f of r.functions) { expect(OPS_STATUSES).toContain(f.status); expect(f.source).toBeTruthy(); expect(['core', 'data', 'research', 'infra']).toContain(f.category); }
    expect(OPS_STATUSES.reduce((s, k) => s + r.summary[k], 0)).toBe(r.summary.total);
    const by = Object.fromEntries(r.functions.map((f) => [f.id, f]));
    expect(by.v1.status).toBe('LIVE');
    expect(by.knn_shadow.status).toBe('DISABLED');
    expect(by.gemini_daily.status).toBe('DISABLED');
    expect(by.collector).toMatchObject({ status: 'DELAYED', why: 'held by the daily D1 safety stop until 00:00 UTC' });
    expect(by.glm_daily.status).toBe('DOWN');                       // only a timed-out attempt, never an answer
    expect(by.glm_provider.why).toMatch(/timeout/);
    expect(by.timesfm.status).toBe('UNKNOWN');                      // nothing recorded
    expect(by.cron_hourly.status).toBe('LIVE');
    expect(r.usage.glm.neurons).toMatchObject({ reserved_open: 206.05, committed: 206.05, remaining: 93.95 });
    expect(r.usage.d1.queries_per_run.headroom_latest).toBe(12);
    expect(r.usage.worker.available).toBe(false);
  });
  it('read-only and bounded: only SELECTs, each with LIMIT or a single-row aggregate; no write ever', async () => {
    const d1 = seeded();
    const before = d1.log.length;
    await getOpsHealth({ ...ENV, DB: d1.binding }, { now: NOW, glmBudget: 300 });
    const sqls = d1.log.slice(before).map((e) => e.sql || String(e));
    expect(sqls.length).toBeGreaterThan(10);
    for (const s of sqls) { expect(s).toMatch(/^\s*SELECT/i); expect(s).toMatch(/LIMIT \d+/); }
  });
  it('partial failure: a missing table makes only its functions UNKNOWN; D1 reports which reads failed', async () => {
    const d1 = seeded();
    d1.db.exec('DROP TABLE glm_adjustments');
    const r = await getOpsHealth({ ...ENV, DB: d1.binding }, { now: NOW, glmBudget: 300 });
    const by = Object.fromEntries(r.functions.map((f) => [f.id, f]));
    expect(by.glm_adjust.status).toBe('UNKNOWN');
    expect(by.v1.status).toBe('LIVE');
    expect(by.d1).toMatchObject({ status: 'DELAYED' });
    expect(r.read_errors).toEqual([expect.stringMatching(/glm_adjustments/)]);
  });
  it('a configuration switch is DISABLED, not DOWN', async () => {
    const d1 = seeded();
    const r = await getOpsHealth({ ...ENV, SV2_COLLECTOR_ENABLED: '0', DB: d1.binding }, { now: NOW, glmBudget: 300 });
    expect(r.functions.find((f) => f.id === 'collector').status).toBe('DISABLED');
  });
  it('the route is wired read-only, GET only, edge-cached 5 min', () => {
    const W = readFileSync(new URL('../worker.js', import.meta.url), 'utf8');
    expect(W).toMatch(/url\.pathname === '\/api\/ops\/health' && request\.method === 'GET'/);
    const block = W.slice(W.indexOf("url.pathname === '/api/ops/health'"), W.indexOf("url.pathname === '/api/ops/health'") + 2200);
    expect(block).toMatch(/max-age=300/);
    expect(block).not.toMatch(/INSERT|UPDATE|DELETE/);
  });
});
