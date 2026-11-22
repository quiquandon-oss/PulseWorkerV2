// GET /api/market-pulse/bottom (Market Pulse, 2026-11-22): V1's own bottom score, read-only, bounded, no recomputation.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { makeD1 } from './replay/d1-sqlite.mjs';
import { extractFunctions, extractConstants, evalInScope } from './helpers/extract.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = readFileSync(join(ROOT, 'worker.js'), 'utf8');
const S = evalInScope(extractConstants('MARKET_PULSE_BOTTOM_STALE_MS') + '\n' + extractFunctions('getMarketPulseBottom'));
const H = 3600e3, NOW = Date.UTC(2026, 10, 22, 9, 0);
const DDL = 'CREATE TABLE history (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER, score REAL, bottom_score REAL)';
const world = (rows) => { const d1 = makeD1([DDL]); for (const r of rows) d1.db.prepare('INSERT INTO history (ts, score, bottom_score) VALUES (?,?,?)').run(r[0], r[1], r[2]); return d1; };

describe('Market Pulse bottom score', () => {
  it('returns the newest logged bottom score with its timestamp, V1 stages and freshness', async () => {
    const d1 = world([[NOW - 30 * H, 29, 77], [NOW - 2 * H, 32, 82]]);
    const r = await S.getMarketPulseBottom({ DB: d1.binding }, NOW);
    expect(r).toMatchObject({ ok: true, available: true, score: 82, ts: NOW - 2 * H, stale: false, v1_score: 32 });
    expect(r.stages.map((x) => x.label)).toEqual(['Extreme Capitulation', 'High Bottom Probability', 'Early Bottom Setup', 'No Bottom Signal Detected']);
    expect(r.source).toMatch(/V1 history\.bottom_score/);
  });
  it('stale after 36 h; a missing bottom score is unavailable, never 0 or 50', async () => {
    expect((await S.getMarketPulseBottom({ DB: world([[NOW - 40 * H, 30, 70]]).binding }, NOW)).stale).toBe(true);
    const none = await S.getMarketPulseBottom({ DB: world([[NOW - H, 30, null]]).binding }, NOW);
    expect(none).toMatchObject({ ok: true, available: false });
    expect(none.score).toBeUndefined();
    expect((await S.getMarketPulseBottom({ DB: world([]).binding }, NOW)).available).toBe(false);
  });
  it('reads at most 5 rows by rowid and writes nothing', async () => {
    const d1 = world(Array.from({ length: 50 }, (_, i) => [NOW - (50 - i) * H, 30, 60 + (i % 10)]));
    d1.log.length = 0;
    await S.getMarketPulseBottom({ DB: d1.binding }, NOW);
    expect(d1.log).toHaveLength(1);
    expect(d1.log[0].sql).toMatch(/ORDER BY rowid DESC LIMIT 5/);
    expect(d1.log[0].sql).toMatch(/^SELECT/);
  });
  it('route: GET only, edge-cached 5 min, read-only', () => {
    const block = SRC.slice(SRC.indexOf("if (url.pathname === '/api/market-pulse/bottom'"), SRC.indexOf("if (url.pathname === '/prediction-freshness'"));
    expect(block).toMatch(/request\.method === 'GET'/);
    expect(block).toMatch(/max-age=300/);
    expect(block).not.toMatch(/INSERT|UPDATE|DELETE/);
  });
});
