// QUI-16 option (b): the hourly Worker cron starts exp004-timesfm.yml at 03-06 UTC until today's BTC 24 h forecast exists.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { extractFunctions, extractConstants, evalInScope } from './helpers/extract.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = readFileSync(join(ROOT, 'worker.js'), 'utf8');
const scope = evalInScope(
  extractConstants('RESEARCH_DISPATCH', 'TIMESFM_DISPATCH_URL', 'TIMESFM_DISPATCH_HOURS') + '\n' +
  extractFunctions('dispatchResearchCollection', 'scheduledResearchEnabled', 'timesfmDispatchDue', 'dispatchTimesfmIfMissing',
    'newD1Usage', 'd1Sig', 'noteD1Sig', 'noteD1Result', 'instrumentD1Statement', 'instrumentD1', 'withD1Usage'), {});
const quiet = () => { const l = console.log, e = console.error; console.log = () => {}; console.error = () => {}; return () => { console.log = l; console.error = e; }; };
const T = Date.UTC(2026, 11, 5, 3, 0, 0);
const DAY = Date.UTC(2026, 11, 5);
// Mock D1: all() returns { results, meta } like the real binding.
const db = (row, seen = {}) => ({ prepare(sql) { seen.sql = sql; return { bind(...a) { seen.args = a; return { all: async () => { if (row instanceof Error) throw row; return { results: row ? [row] : [], meta: { rows_read: 1, rows_written: 0 } }; } }; } }; } });

describe('timesfmDispatchDue', () => {
  it('is due at 03, 04, 05 and 06 UTC only', () => {
    const due = [];
    for (let h = 0; h < 24; h++) if (scope.timesfmDispatchDue(Date.UTC(2026, 11, 5, h, 0, 0))) due.push(h);
    expect(due).toEqual([3, 4, 5, 6]);
    expect(scope.timesfmDispatchDue(undefined)).toBe(false);
  });
});

describe('dispatchTimesfmIfMissing', () => {
  it('dispatches exp004-timesfm.yml on main when today has no BTC 24 h forecast', async () => {
    const restore = quiet(); const seen = {}; let call = null;
    try {
      const r = await scope.dispatchTimesfmIfMissing({ RESEARCH_DISPATCH_TOKEN: 't0k', DB: db(null, seen) }, T, async (url, init) => { call = { url, init }; return { status: 204 }; });
      expect(r).toEqual({ dispatched: true, status: 204, check: 'missing' });
    } finally { restore(); }
    expect(seen.sql).toMatch(/FROM experiment_4_timesfm WHERE coin = \? AND horizon_hours = \? AND ts >= \? LIMIT 1/);
    expect(seen.args).toEqual(['BTC', 24, DAY]);
    expect(call.url).toBe('https://api.github.com/repos/quiquandon-oss/PulseWorkerV2/actions/workflows/exp004-timesfm.yml/dispatches');
    expect(JSON.parse(call.init.body)).toEqual({ ref: 'main', inputs: { only_if_missing: true } });
    expect(call.init.headers.Authorization).toBe('Bearer t0k');
  });
  it('does not dispatch when today already has a forecast', async () => {
    const r = await scope.dispatchTimesfmIfMissing({ RESEARCH_DISPATCH_TOKEN: 't', DB: db({ x: 1 }) }, T, async () => { throw new Error('must not be called'); });
    expect(r).toEqual({ dispatched: false, reason: 'forecast_exists' });
  });
  it('dispatches anyway when the D1 check fails, and says so', async () => {
    const restore = quiet();
    try {
      const r = await scope.dispatchTimesfmIfMissing({ RESEARCH_DISPATCH_TOKEN: 't', DB: db(new Error('d1 down')) }, T, async () => ({ status: 204 }));
      expect(r).toEqual({ dispatched: true, status: 204, check: 'check_failed' });
    } finally { restore(); }
  });
  it('does nothing without a token or when switched off', async () => {
    const no = async () => { throw new Error('must not be called'); };
    expect(await scope.dispatchTimesfmIfMissing({ DB: db(null) }, T, no)).toEqual({ dispatched: false, reason: 'no_token' });
    expect(await scope.dispatchTimesfmIfMissing({ TIMESFM_DISPATCH_ENABLED: '0', RESEARCH_DISPATCH_TOKEN: 't', DB: db(null) }, T, no)).toEqual({ dispatched: false, reason: 'disabled' });
  });
  it('never throws when GitHub refuses or is down', async () => {
    const restore = quiet();
    try {
      expect(await scope.dispatchTimesfmIfMissing({ RESEARCH_DISPATCH_TOKEN: 't', DB: db(null) }, T, async () => ({ status: 403 }))).toEqual({ dispatched: false, status: 403, check: 'missing' });
      expect(await scope.dispatchTimesfmIfMissing({ RESEARCH_DISPATCH_TOKEN: 't', DB: db(null) }, T, async () => { throw new Error('down'); })).toEqual({ dispatched: false, reason: 'error', check: 'missing' });
    } finally { restore(); }
  });
  it('the existence read is counted in scheduled D1 usage (metered DB)', async () => {
    const usage = scope.newD1Usage();
    const env = scope.withD1Usage({ RESEARCH_DISPATCH_TOKEN: 't', DB: db({ x: 1 }) }, usage);
    const r = await scope.dispatchTimesfmIfMissing(env, T, async () => { throw new Error('must not be called'); });
    expect(r).toEqual({ dispatched: false, reason: 'forecast_exists' });
    expect(usage.statements).toBe(1);
    expect(usage.rows_read).toBe(1);
    expect(usage.without_meta).toBe(0);
    expect([...usage.bySig.keys()][0]).toMatch(/^SELECT 1 AS x FROM experiment_4_timesfm/);
  });
  it('production ships it on, wired to the hourly cron with the metered env and the tracked context', () => {
    expect(readFileSync(join(ROOT, 'wrangler.toml'), 'utf8')).toMatch(/^TIMESFM_DISPATCH_ENABLED = "1"$/m);
    const start = SRC.indexOf('async scheduled(event, env, ctx) {', SRC.indexOf('export default {'));
    const body = SRC.slice(start, SRC.indexOf('\n  },\n', start));
    const call = "trackingCtx.waitUntil(dispatchTimesfmIfMissing(scheduledEnv, event.scheduledTime))";
    expect(body).toContain("if (event && event.cron === '0 * * * *' && timesfmDispatchDue(event.scheduledTime)) " + call);
    // after the metered env exists, before the tick runs, and before the usage report waits on `pending`
    expect(body.indexOf('let scheduledEnv = withD1Usage(env, usage);')).toBeLessThan(body.indexOf(call));
    expect(body.indexOf(call)).toBeLessThan(body.indexOf('Promise.allSettled(pending)'));
    expect(body).not.toContain('dispatchTimesfmIfMissing(env,');   // never the raw, unmetered env
    expect(body.split('dispatchTimesfmIfMissing(').length - 1).toBe(1);   // one call site only
  });
});
