// QUI-14 PR 3: /api/qui11/status — read-only, during-test view of the frozen QUI-11 pre-registration.
import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execSync } from 'node:child_process';
import {
  handleQui11StatusRoute, buildStatus, scheduledOrigins, effectiveT0, validateGate, selectInput, dedupePrices, firstRowIn, s5At,
  posS1, posS2, posS3, QUI11, QUI11_READINGS_SQL, QUI11_PRICES_SQL,
} from '../qui11/status.js';
import { buildRecords } from '../comparison/sv2-forecast.js';
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');

const H = 3600 * 1000, DAY = 24 * H, T0 = QUI11.t0;

// btc_data every 3 h at HH:01 (stored twice); Sentiment V2 at 10, 11, 22, 23 UTC (created +50 s).
function world({ days = 6, start = T0 - 20 * DAY, dropTs = new Set(), score = (i) => 30 + ((i * 7) % 40) } = {}) {
  const readings = [], prices = [];
  let k = 0;
  for (let ts = start + 60000; ts < T0 + (days + 2) * DAY; ts += 3 * H) {
    if (dropTs.has(ts)) continue;
    const p = 60000 * (1 + 0.01 * Math.sin(k++));
    prices.push({ ts, btc_price: p }, { ts, btc_price: p });
  }
  let i = 0;
  for (let d = start; d < T0 + (days + 1) * DAY; d += DAY) {
    for (const hh of [10, 11, 22, 23]) {
      const ts = d + hh * H + 12000;
      readings.push({ decision_ts: ts, created_ts: ts + 50000, calc_version: 'sv2-1.1.0', status: 'OK',
        sentiment_score: score(i++), evidence_coverage: 0.6, event_intensity: 0.5 });
    }
  }
  return { readings, prices };
}

function d1(w) {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE sentiment_v2_results (asset TEXT, decision_ts INTEGER, created_ts INTEGER, calc_version TEXT, status TEXT,
    sentiment_score REAL, evidence_coverage REAL, event_intensity REAL);
    CREATE TABLE btc_data (ts INTEGER, btc_price REAL);`);
  for (const r of w.readings) db.prepare('INSERT INTO sentiment_v2_results VALUES (?,?,?,?,?,?,?,?)')
    .run('BTC', r.decision_ts, r.created_ts, r.calc_version, r.status, r.sentiment_score, r.evidence_coverage, r.event_intensity);
  for (const p of w.prices) db.prepare('INSERT INTO btc_data VALUES (?,?)').run(p.ts, p.btc_price);
  const log = [];
  return { log, prepare(sql) { const st = { sql, args: [] }; return {
    bind(...a) { st.args = a; return this; },
    async all() { log.push(st.sql); return { results: db.prepare(st.sql).all(...st.args) }; },
    async run() { throw new Error('write attempted'); } }; } };
}

describe('QUI-11 status: frozen rules', () => {
  it('schedules 60 origins at 00:00 and 12:00 UTC from T0 = 2026-12-01', () => {
    const o = scheduledOrigins();
    expect(T0).toBe(Date.parse('2026-12-01T00:00:00Z'));
    expect(o.length).toBe(60); expect(o[0]).toBe(T0); expect(o[59]).toBe(T0 + 30 * DAY - 12 * H);
  });
  it('input cutoff: created_ts and decision_ts <= t (inclusive), 3 h age, status and version', () => {
    const r = (d, c, extra = {}) => ({ decision_ts: d, created_ts: c, calc_version: 'sv2-1.1.0', status: 'OK', sentiment_score: 50, ...extra });
    expect(selectInput([r(T0, T0)], T0).row).not.toBeNull();
    expect(selectInput([r(T0 - H, T0 + 1)], T0).row).toBeNull();
    expect(selectInput([r(T0 - 3 * H, T0 - 3 * H)], T0).row).not.toBeNull();
    expect(selectInput([r(T0 - 3 * H - 1, T0 - 3 * H)], T0).row).toBeNull();
    expect(selectInput([r(T0 - H, T0 - H, { status: 'FAILED' })], T0).row).toBeNull();
    expect(selectInput([r(T0 - H, T0 - H, { calc_version: 'sv2-1.0.0' })], T0).row).toBeNull();
    expect(selectInput([r(T0 - H, T0 - H), r(T0 - H, T0 - H)], T0).duplicate).toBe(true);
  });
  it('price dedupe, conflicts and the first row in an interval', () => {
    const { clean, conflicts } = dedupePrices([{ ts: 1, btc_price: 5 }, { ts: 1, btc_price: 5 }, { ts: 2, btc_price: 5 }, { ts: 2, btc_price: 6 }]);
    expect(clean).toEqual([{ ts: 1, btc_price: 5 }]); expect([...conflicts]).toEqual([2]);
    expect(firstRowIn(clean, conflicts, 1, 3).row.ts).toBe(1);
    expect(firstRowIn(clean, conflicts, 2, 3).reason).toBe('conflicting_prices');
    expect(firstRowIn(clean, conflicts, 3, 4).reason).toBe('missing');
  });
  it('position mappings S1/S2/S3', () => {
    expect([55, 55.01, 45, 44.99, null].map(posS1)).toEqual([0, 1, 0, -1, 0]);
    expect([30, 50, 70].map(posS2)).toEqual([1, 0, -1]);
    expect([44.99, 45, null].map(posS3)).toEqual([1, 0, 0]);
  });
  it('S5 equals SV2F-1 buildRecords v2_knn at horizon 12 for the input row (unchanged code path)', () => {
    const w = world();
    const { clean } = dedupePrices(w.prices);
    for (const t of scheduledOrigins().slice(0, 6)) {
      const { row } = selectInput(w.readings, t);
      const mine = s5At(w.readings, clean, t, row);
      const avail = w.readings.filter((r) => r.created_ts <= t && r.decision_ts <= t);
      const { records } = buildRecords(avail, clean, [], 12, t);
      const ref = records[records.length - 1].v2_knn;
      expect(records[records.length - 1].decision_ts).toBe(row.decision_ts);
      expect(mine.status).toBe(ref.status); expect(mine.p_up).toBe(ref.p_up); expect(mine.n_train).toBe(ref.n_train);
    }
  });
});

describe('QUI-11 status: cached outcomes give the same S5', () => {
  it('s5At with the outcome cache equals s5At without it, at every origin', async () => {
    const { outcomeAt } = await import('../comparison/sv2-forecast.js');
    const w = world({ days: 8 });
    const { clean } = dedupePrices(w.prices);
    const now = T0 + 8 * DAY;
    const cache = new Map(w.readings.map((r) => [r, outcomeAt(clean, r.decision_ts, 12, now)]));
    for (const t of scheduledOrigins().slice(0, 16)) {
      const { row } = selectInput(w.readings, t);
      expect(s5At(w.readings, clean, t, row, cache)).toEqual(s5At(w.readings, clean, t, row));
    }
  });
});

describe('QUI-11 status: states and counts', () => {
  it('not started before T0', () => {
    const s = buildStatus(world().readings, world().prices, T0 - H);
    expect(s.state).toBe('not_started'); expect(s.current).toBeNull(); expect(s.counts.scheduled_elapsed).toBe(0);
  });
  it('running: current window, four position labels, four counts', () => {
    const w = world();
    const s = buildStatus(w.readings, w.prices, T0 + 3 * DAY + 5 * H);
    expect(s.state).toBe('running');
    expect(s.current.origin).toBe(T0 + 3 * DAY);
    expect(Object.keys(s.current.positions).sort()).toEqual(['S1', 'S2', 'S3', 'S5']);
    for (const v of Object.values(s.current.positions)) expect(['LONG', 'SHORT', 'FLAT']).toContain(v);
    expect(s.counts.scheduled_elapsed).toBe(7); expect(s.counts.pending).toBe(1);
    expect(s.counts.M + s.counts.compromised + s.counts.pending).toBe(s.counts.scheduled_elapsed);
    expect(s.day).toBe(4);
  });
  it('a missing snapshot is counted as compromised, without its date (A28)', () => {
    const w = world({ dropTs: new Set([T0 + DAY + 60000]) });
    const s = buildStatus(w.readings, w.prices, T0 + 3 * DAY + 5 * H);
    expect(s.counts.compromised).toBe(2);                         // window 1 exit and window 2 entry
    expect(JSON.stringify(s)).not.toContain(String(T0 + DAY + 60000));
  });
  it('a calc_version change after T0 ends the test (A12)', () => {
    const w = world();
    w.readings.push({ decision_ts: T0 + DAY + 13 * H, created_ts: T0 + DAY + 13 * H, calc_version: 'sv2-1.2.0', status: 'OK', sentiment_score: 50 });
    w.readings.sort((a, b) => a.decision_ts - b.decision_ts);
    const s = buildStatus(w.readings, w.prices, T0 + 3 * DAY);
    expect(s.state).toBe('ended_a12'); expect(s.current).toBeNull();
  });
});

describe('QUI-11 status: no outcome values (A22, A27, A28, O1)', () => {
  it('the body has no price, return, P&L, hit rate or position history', () => {
    const w = world();
    const s = buildStatus(w.readings, w.prices, T0 + 4 * DAY + 2 * H);
    const text = JSON.stringify(s);
    for (const bad of ['btc_price', 'realized', 'return', 'pnl', 'hit', '"r"', 'p_up', 'entry', 'exit', 'brier']) expect(text).not.toContain(bad);
    expect(Object.keys(s.current.positions).length).toBe(4);
    expect(s).not.toHaveProperty('positions_history');
    for (const p of w.prices.slice(-20)) expect(text).not.toContain(String(p.btc_price));
  });
});

describe('QUI-11 status: route', () => {
  const url = new URL('https://x.test/api/qui11/status');
  it('other paths are not handled', async () => {
    expect(await handleQui11StatusRoute(new Request('https://x.test/api/other'), {}, new URL('https://x.test/api/other'))).toBeNull();
  });
  it('GET only', async () => {
    const r = await handleQui11StatusRoute(new Request(url, { method: 'POST' }), { DB: d1(world()) }, url);
    expect(r.status).toBe(405);
  });
  it('GET reads with two bounded SELECTs and returns the status', async () => {
    const db = d1(world());
    const r = await handleQui11StatusRoute(new Request(url), { DB: db }, url, {}, () => T0 + 2 * DAY + H);
    expect(r.status).toBe(200);
    const body = await r.json();
    expect(body.ok).toBe(true); expect(body.state).toBe('running');
    expect(body.preregistration_sha256).toBe('42932e940f5b0064a2225e677f70f9fa51f07993aca7f71dfb6a7913b88cc699');
    expect(body.banner).toMatch(/research only, not trading advice/);
    expect(body.integration).toBe('Not integrated — monitored only');
    expect(db.log).toEqual([QUI11_READINGS_SQL, QUI11_PRICES_SQL]);
    for (const sql of db.log) { expect(sql.trim().startsWith('SELECT')).toBe(true); expect(sql).toMatch(/LIMIT \?3/); }
  });
  it('fails closed (503 truncated) when a SELECT returns the row cap', async () => {
    for (const which of ['readings', 'prices']) {
      const db = { prepare(sql) { return { bind() { return this; }, async all() {
        const isReadings = sql === QUI11_READINGS_SQL;
        const cap = isReadings ? QUI11.maxReadings : QUI11.maxPrices;
        const n = (which === 'readings') === isReadings ? cap : 1;
        return { results: Array.from({ length: n }, (_, i) => (isReadings
          ? { decision_ts: T0 - DAY + i, created_ts: T0 - DAY + i, calc_version: 'sv2-1.1.0', status: 'OK', sentiment_score: 50 }
          : { ts: T0 - DAY + i, btc_price: 60000 })) };
      } }; } };
      const r = await handleQui11StatusRoute(new Request(url), { DB: db }, url, {}, () => T0 + DAY);
      expect(r.status).toBe(503);
      expect((await r.json()).reason).toBe('truncated');
    }
  });
  it('503 without a database', async () => {
    expect((await handleQui11StatusRoute(new Request(url), {}, url)).status).toBe(503);
  });
  it('is wired into worker.js and its folder is in the deploy path filter', () => {
    const worker = readFileSync(new URL('../worker.js', import.meta.url), 'utf8');
    expect(worker).toContain("import { handleQui11StatusRoute } from './qui11/status.js';");
    expect(worker).toContain('await handleQui11StatusRoute(request, env, url, corsHeaders)');
    expect(readFileSync(new URL('../.github/workflows/deploy.yml', import.meta.url), 'utf8')).toContain("- 'qui11/**'");
  });
});

describe('QUI-11 A27: the pinned Sentiment V2 code is unchanged during the test', () => {
  it('comparison/sv2-forecast.js and sentiment-v2/ match the pinned commit 86fdf6a', () => {
    const sha = (p) => createHash('sha256').update(readFileSync(new URL(`../${p}`, import.meta.url))).digest('hex');
    expect(sha('comparison/sv2-forecast.js')).toBe('10b16d9735916ead7b8388e0392d8198cf667164476c81847e373706db486362');
    const files = execSync('git ls-files sentiment-v2', { cwd: new URL('..', import.meta.url) }).toString().trim().split('\n').sort();
    const combined = createHash('sha256').update(files.map((f) => `${sha(f)}  ${f}\n`).join('')).digest('hex');
    expect(combined, 'A27: do not change the Sentiment V2 calculation during the QUI-11 test (until the reading)').toBe(
      'f0bd4a2ab68719e81b7221e039c612ca92fafb77641d7e6080c69b7ed09ceaeb');
  });
});

describe('QUI-11 status: T0 is the frozen T0 or the exact recorded §19 move', () => {
  it('no recorded move at the freeze: the frozen T0', () => {
    expect(QUI11.t0Moves).toEqual({});
    expect(effectiveT0()).toEqual({ t0: T0, record: 'frozen T0 (§19)' });
  });
  it('a recorded move to a later 00:00/12:00 origin is used, with its record', () => {
    const moved = T0 + 12 * H;
    expect(effectiveT0({ [moved]: 'QUI-11 comment x: condition 5 FAIL' })).toEqual({ t0: moved, record: 'QUI-11 comment x: condition 5 FAIL' });
    const w = world();
    const s = buildStatus(w.readings, w.prices, moved + DAY, moved, 'QUI-11 comment x');
    expect(s.t0).toBe(moved); expect(s.t0_record).toBe('QUI-11 comment x'); expect(s.counts.scheduled_total).toBe(60);
  });
  it('rejects a backward, off-grid or multiple move', () => {
    expect(() => effectiveT0({ [T0 - 12 * H]: 'x' })).toThrow();
    expect(() => effectiveT0({ [T0 + 3 * H]: 'x' })).toThrow();
    expect(() => effectiveT0({ [T0 + 12 * H]: 'a', [T0 + 24 * H]: 'b' })).toThrow();
  });
  it('mirrors the evaluator: the same T0 and the same empty move record', () => {
    const py = readFileSync(new URL('../research/qui11_eval/qui11_protocol.py', import.meta.url), 'utf8');
    expect(py).toContain('T0_MS = ' + T0); expect(py).toMatch(/T0_MOVES: dict\[int, str\] = \{\}/);
  });
});

describe('QUI-11 status: §12 start gate (owner GO + complete §12 PASS checkpoint)', () => {
  const G = QUI11.t0Gate;
  const clone = () => JSON.parse(JSON.stringify(G));
  const withPath = (path, value) => { const g = clone(); let c = g; for (const k of path.slice(0, -1)) c = c[k];
    if (value === undefined) delete c[path[path.length - 1]]; else c[path[path.length - 1]] = value; return g; };
  it('the pinned record is valid for the frozen T0 and names both QUI-11 comments', () => {
    expect(validateGate(G, T0)).toEqual({ status: 'valid', reason: null });
    expect(G.go.comment_id.startsWith('737410c9')).toBe(true); expect(G.checkpoint.comment_id.startsWith('e20e0b24')).toBe(true);
    expect(Object.isFrozen(G.checkpoint.conditions)).toBe(true);
  });
  it('missing record', () => { expect(validateGate({}, T0).status).toBe('missing'); expect(validateGate(null, T0).status).toBe('missing'); });
  it.each([
    [['go'], undefined], [['checkpoint'], undefined], [['go', 'comment_id'], '737410c9'], [['checkpoint', 'comment_id'], undefined],
    [['go', 'owner'], 'ChatGPT'], [['checkpoint', 'result'], 'FAIL'], [['checkpoint', 'conditions', '4'], 'FAIL'],
    [['checkpoint', 'conditions', '5'], 'UNKNOWN'], [['checkpoint', 'conditions', '7'], undefined], [['checkpoint', 'conditions', '3'], 'FAIL'],
    [['preregistration_sha256'], '42932e94'], [['preregistration_sha256'], '0'.repeat(64)], [['t0_ms'], T0 + 12 * H],
    [['t0_move_record'], 'x'], [['checkpoint', 'condition_checks', '4', 'evidence_last_ts_ms'], T0 + 1], [['checkpoint', 'ts_ms'], 1796080622492 - 1],
    [['checkpoint', 'condition_checks'], undefined], [['checkpoint', 'condition_checks', '5'], undefined],
    [['checkpoint', 'condition_checks', '4', 'checked_at_ms'], undefined], [['checkpoint', 'condition_checks', '4', 'source'], ''],
    [['checkpoint', 'condition_checks', '4', 'checked_at_ms'], 1796079654000 - 1], [['checkpoint', 'condition_checks', '5', 'checked_at_ms'], 1796040058472 - 1],
    [['checkpoint', 'condition_checks', '4', 'checked_at_ms'], T0], [['checkpoint', 'condition_checks', '5', 'checked_at_ms'], T0 + H],
    [['checkpoint', 'owner_timing_acceptance'], undefined], [['checkpoint', 'owner_timing_acceptance', 'owner'], 'ChatGPT'],
    [['checkpoint', 'owner_timing_acceptance', 'comment_id'], 'bc4d0e10'],
    [['go', 'ts_ms'], T0 + H], [['go', 'ts_ms'], 1796048360385 + 1],
  ])('invalid: %j = %j', (path, value) => {
    const r = validateGate(withPath(path, value), T0); expect(r.status).toBe('invalid'); expect(r.reason).toBeTruthy();
  });
  it('a moved T0 needs its move record in t0Moves and in the gate record', () => {
    const moved = T0 + 12 * H, rec = 'QUI-11 comment m: condition 5 FAIL';
    const g = { ...clone(), t0_ms: moved, t0_move_record: rec };
    expect(validateGate(g, moved, { [moved]: rec }).status).toBe('valid');
    expect(validateGate(g, moved, {}).status).toBe('invalid');
    expect(validateGate({ ...g, t0_move_record: null }, moved, { [moved]: rec }).status).toBe('invalid');
  });
  it('after T0: running only with a valid gate; awaiting_gate / gate_invalid otherwise, with no position shown', () => {
    const w = world(), now = T0 + 3 * DAY + 5 * H;
    const ok = buildStatus(w.readings, w.prices, now);
    expect(ok.state).toBe('running'); expect(ok.gate).toEqual({ status: 'valid', reason: null,
      go_comment_id: G.go.comment_id, checkpoint_comment_id: G.checkpoint.comment_id });
    const miss = buildStatus(w.readings, w.prices, now, T0, 'frozen T0 (§19)', {});
    expect(miss.state).toBe('awaiting_gate'); expect(miss.current).toBeNull(); expect(miss.gate.status).toBe('missing');
    const bad = buildStatus(w.readings, w.prices, now, T0, 'frozen T0 (§19)', withPath(['checkpoint', 'conditions', '4'], 'FAIL'));
    expect(bad.state).toBe('gate_invalid'); expect(bad.current).toBeNull(); expect(bad.gate.go_comment_id).toBeNull();
    expect(buildStatus(w.readings, w.prices, T0 - H, T0, 'frozen T0 (§19)', {}).state).toBe('not_started');
  });
  it('mirrors the evaluator: the same gate record as qui11_protocol.py T0_GATE', () => {
    const py = readFileSync(new URL('../research/qui11_eval/qui11_protocol.py', import.meta.url), 'utf8');
    const m = py.match(/# BEGIN T0_GATE\nT0_GATE = ([\s\S]*?)# END T0_GATE/);
    expect(m).not.toBeNull();
    expect(JSON.parse(m[1].replace(/\bNone\b/g, 'null'))).toEqual(clone());
  });
  it('the route stays GET-only and read-only (no evaluator call)', () => {
    const src = readFileSync(new URL('../qui11/status.js', import.meta.url), 'utf8');
    expect(src).not.toMatch(/qui11_run|INSERT|UPDATE |DELETE /);
  });
});
