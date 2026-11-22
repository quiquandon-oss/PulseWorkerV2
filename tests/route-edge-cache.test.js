// Read-route cache, second layer: the Cache API, shared by every isolate in a location (2026-11-22 D1 free-tier alert).
// A fake caches.default stands in for the Cache API. "Another isolate" is simulated by evicting the in-isolate LRU
// (64 entries) with other requests.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { makeWorld, summarise, H } from './replay/world.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const T0 = Date.UTC(2026, 10, 1, 0, 0, 0);

function fakeCache() {
  const store = new Map();
  return { store, puts: [],
    async match(req) { const e = store.get(req.url); return e ? new Response(e.body, { status: e.status, headers: e.headers }) : undefined; },
    async put(req, res) { this.puts.push({ url: req.url, cc: res.headers.get('Cache-Control'), status: res.status }); store.set(req.url, { body: await res.text(), status: res.status, headers: [...res.headers.entries()] }); } };
}

describe('read-route cache: edge layer', () => {
  let w, edge, prev;
  beforeAll(async () => {
    w = await makeWorld({ root: ROOT, t0: T0, warmupTicks: 48 });
    prev = globalThis.caches; edge = fakeCache(); globalThis.caches = { default: edge };
  }, 120000);
  afterAll(() => { if (prev === undefined) delete globalThis.caches; else globalThis.caches = prev; if (w) w.close(); });

  const call = async (path, ts) => {
    w.clock.now = ts;
    const waits = [];
    const res = await w.worker.fetch(new Request('https://pulseworker-v2.replay' + path), w.env, { waitUntil: (p) => waits.push(p) });
    await Promise.all(waits);
    return { status: res.status, cache: res.headers.get('X-Route-Cache'), cc: res.headers.get('Cache-Control'), cors: res.headers.get('Access-Control-Allow-Origin'), body: await res.text() };
  };
  const evictIsolate = async (ts) => { for (let i = 1; i <= 70; i++) await call(`/challenger-recent?limit=${i}`, ts); };

  it('a miss is stored at the edge (key = URL + epoch, TTL 1 h); another isolate is served from it with no table scan', async () => {
    const t = T0 - 2 * H;
    const first = await call('/calibration-history?horizon=24', t);
    expect(first.cache).toBe('miss');
    const put = edge.puts.find((p) => p.url.includes('/__route-cache/calibration-history'));
    expect(put).toMatchObject({ cc: 'public, max-age=3600', status: 200 });
    expect(decodeURIComponent(put.url)).toMatch(/\/calibration-history\?horizon=24#/);
    await evictIsolate(t);
    w.d1.log.length = 0;
    const second = await call('/calibration-history?horizon=24', t + 60000);
    expect(second.cache).toBe('edge');
    expect(second.body).toBe(first.body);
    expect(second.cors).toBe(first.cors);
    expect(second.cc).toBeNull();                       // the storage TTL is never sent to the browser
    expect(summarise(w.d1.log)).toMatchObject({ statements: 1, full_scans: 0, writes: 0 }); // only the epoch read
    expect((await call('/calibration-history?horizon=24', t + 90000)).cache).toBe('hit'); // refilled in-isolate
  });

  it('a tick changes the epoch: the edge entry is not reused', async () => {
    const before = await call('/chart-data?horizon=24', T0 - 2 * H);
    await w.cronTick(T0);
    const after = await call('/chart-data?horizon=24', T0 + 60000);
    expect(after.cache).toBe('miss');
    expect(after.body).not.toBe(before.body);
  });

  it('ROUTE_EDGE_CACHE = "0" disables only the edge layer; ROUTE_CACHE = "0" bypasses both', async () => {
    let n = edge.puts.length;
    w.env.ROUTE_EDGE_CACHE = '0';
    try { expect((await call('/calibration?horizon=12', T0 + 2 * H)).cache).toBe('miss'); } finally { delete w.env.ROUTE_EDGE_CACHE; }
    expect(edge.puts.length).toBe(n);
    w.env.ROUTE_CACHE = '0';
    try { expect((await call('/calibration?horizon=24', T0 + 2 * H)).cache).toBeNull(); } finally { delete w.env.ROUTE_CACHE; }
    expect(edge.puts.length).toBe(n);
  });

  it('only 200 responses are stored', () => {
    expect(edge.puts.every((p) => p.status === 200)).toBe(true);
  });
});
