// QUI-16 Foufi point-in-time selection (spec: Linear QUI-16 79295115; owner approval bb1953fa).
import { describe, it, expect, beforeEach } from 'vitest';
import { makeD1 } from './replay/d1-sqlite.mjs';
import { CUT, H, V1_DDL, V2_DDL, seed, LEDGER } from './helpers/glm-fixture.js';
import { readGlmInputs, normV1Foufi } from '../glm/adapters.js';
import { GLM_LIMITS } from '../glm/contract.js';
import { buildPackage, buildItems } from '../glm/package.js';

let d1;
const SUM = '{"coins":{"BTC":{"score":1,"note":"n"}}}';
const put = (id, pub, fet) => d1.db.prepare(
  "INSERT INTO foufi_digest (video_id, published_ts, title, url, transcript_status, summary_json, overall_lean, fetched_ts, video_type, special_edition, error_message) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
).run(id, pub, 't ' + id, 'https://www.youtube.com/watch?v=' + id, 'ok', SUM, 'bullish', fet, 'morning', null, null);
const foufiIds = async () => (await readGlmInputs(d1.binding, CUT)).rows.v1_foufi.map((r) => r.video_id);
const keptVideos = (raw) => buildItems(raw, CUT, null).items.filter((i) => i.provenance_class === 'original_source' && i.table === 'foufi_digest').map((i) => i.record_id);

beforeEach(() => { d1 = makeD1([...V1_DDL, ...V2_DDL]); seed(d1.db); d1.db.prepare('DELETE FROM foufi_digest').run(); });

describe('Foufi selection: eligibility before the limit', () => {
  it('a video fetched after the cutoff is not read, even if published before', async () => {
    put('ok1', CUT - 10 * H, CUT - 9 * H); put('late', CUT - 2 * H, CUT + H);
    expect(await foufiIds()).toEqual(['ok1']);
  });
  it('a video with no fetch time is not read (no fallback to publication time)', async () => {
    put('ok1', CUT - 10 * H, CUT - 9 * H); d1.db.prepare("INSERT INTO foufi_digest (video_id, published_ts, fetched_ts, summary_json) VALUES ('nofetch', ?, NULL, ?)").run(CUT - H, SUM);
    expect(await foufiIds()).toEqual(['ok1']);
  });
  it('a video published after the cutoff is not read', async () => {
    put('ok1', CUT - 10 * H, CUT - 9 * H); put('future', CUT + H, CUT + 2 * H);
    expect(await foufiIds()).toEqual(['ok1']);
  });
  it('post-cutoff rows cannot displace eligible rows: 3 eligible videos are kept despite 5 newer ineligible ones', async () => {
    for (let i = 0; i < 3; i++) put('e' + i, CUT - (20 + i) * H, CUT - (19 + i) * H);
    for (let i = 0; i < 5; i++) put('x' + i, CUT + (i + 1) * H, CUT + (i + 2) * H);
    const raw = await readGlmInputs(d1.binding, CUT);
    expect(keptVideos(raw)).toEqual(['e0', 'e1', 'e2']);
  });
  it('more than 10 eligible rows: the bound holds and the newest 3 are kept in order', async () => {
    for (let i = 0; i < 12; i++) put('v' + String(i).padStart(2, '0'), CUT - (i + 2) * H, CUT - (i + 1) * H);
    const raw = await readGlmInputs(d1.binding, CUT);
    expect(raw.rows.v1_foufi).toHaveLength(10);
    expect(keptVideos(raw)).toEqual(['v00', 'v01', 'v02']);
  });
  it('equal publication times: deterministic order by video_id (query and normaliser agree)', async () => {
    put('a', CUT - 5 * H, CUT - 4 * H); put('c', CUT - 5 * H, CUT - 4 * H); put('b', CUT - 5 * H, CUT - 4 * H);
    expect(await foufiIds()).toEqual(['c', 'b', 'a']);
    const rows = [{ video_id: 'a', published_ts: CUT - 5 * H, fetched_ts: CUT - 4 * H }, { video_id: 'c', published_ts: CUT - 5 * H, fetched_ts: CUT - 4 * H }, { video_id: 'b', published_ts: CUT - 5 * H, fetched_ts: CUT - 4 * H }];
    expect(normV1Foufi(rows, CUT).filter((i) => i.provenance_class === 'original_source').map((i) => i.record_id)).toEqual(['c', 'b', 'a']);
  });
});

describe('Foufi tie order: SQLite BINARY parity (review 6184324789)', () => {
  it('mixed-case IDs with equal publication time: query order and normalised order match', async () => {
    const ids = ['a', 'A', 'b', 'B', '_', '-', '0', 'Z'];
    for (const id of ids) put(id, CUT - 5 * H, CUT - 4 * H);
    const raw = await readGlmInputs(d1.binding, CUT);
    const sqlOrder = raw.rows.v1_foufi.map((r) => r.video_id);
    const normOrder = normV1Foufi(raw.rows.v1_foufi, CUT, { keep: ids.length }).filter((i) => i.provenance_class === 'original_source').map((i) => i.record_id);
    expect(normOrder).toEqual(sqlOrder);
    expect(sqlOrder).toEqual(['b', 'a', '_', 'Z', 'B', 'A', '0', '-']);   // byte order, descending
    // shuffled input gives the same normalised order (the normaliser does not rely on the query order)
    const shuffled = [...raw.rows.v1_foufi].reverse();
    expect(normV1Foufi(shuffled, CUT, { keep: ids.length }).filter((i) => i.provenance_class === 'original_source').map((i) => i.record_id)).toEqual(sqlOrder);
    // the default top 3 match the first 3 of the query
    expect(keptVideos(raw)).toEqual(sqlOrder.slice(0, 3));
  });
});

describe('invalid timestamps cannot take a slot (review 6184389168)', () => {
  const LOW = GLM_LIMITS.minTs - 1;
  const valid3 = () => { for (let i = 0; i < 3; i++) put('e' + i, CUT - (20 + i) * H, CUT - (19 + i) * H); };
  it.each([
    ['invalid-low publication time', (id) => put(id, LOW, CUT - H)],
    ['invalid-low fetch time', (id) => put(id, CUT - H, LOW)],
    ['zero fetch time', (id) => put(id, CUT - H, 0)],
    ['negative publication time', (id) => put(id, -5, CUT - H)],
  ])('%s: not read, valid rows kept', async (_n, add) => {
    valid3(); for (let i = 0; i < 8; i++) add('bad' + i);
    const raw = await readGlmInputs(d1.binding, CUT);
    expect(raw.rows.v1_foufi.map((r) => r.video_id)).toEqual(['e0', 'e1', 'e2']);
    expect(keptVideos(raw)).toEqual(['e0', 'e1', 'e2']);
  });
  it('invalid-high timestamps with a cutoff beyond maxTs: not read (upper bound is min(cutoff, maxTs))', async () => {
    const FAR = GLM_LIMITS.maxTs + 10 * H;
    put('ok', CUT - 2 * H, CUT - H); put('hiPub', GLM_LIMITS.maxTs + H, CUT - H); put('hiFetch', CUT - H, GLM_LIMITS.maxTs + H);
    const rows = (await readGlmInputs(d1.binding, FAR)).rows.v1_foufi.map((r) => r.video_id);
    expect(rows).toEqual(['ok']);
  });
  it('normaliser also rejects an invalid fetch time before the top 3 (rows given directly, bypassing SQL)', () => {
    const rows = [
      { video_id: 'bad', published_ts: CUT - H, fetched_ts: LOW },
      { video_id: 'nul', published_ts: CUT - H, fetched_ts: null },
      ...[0, 1, 2].map((i) => ({ video_id: 'e' + i, published_ts: CUT - (20 + i) * H, fetched_ts: CUT - (19 + i) * H })),
    ];
    expect(normV1Foufi(rows, CUT).filter((i) => i.provenance_class === 'original_source').map((i) => i.record_id)).toEqual(['e0', 'e1', 'e2']);
  });
});

describe('Foufi selection accounting in the package header', () => {
  it('3 eligible videos: no underfill', async () => {
    for (let i = 0; i < 4; i++) put('e' + i, CUT - (20 + i) * H, CUT - (19 + i) * H);
    const pkg = await buildPackage({ raw: await readGlmInputs(d1.binding, CUT), cutoffTs: CUT, chronosLedger: LEDGER, baseline: null });
    expect(pkg.header.v1_foufi_selection).toEqual({ eligible_read: 4, kept: 3, underfill: false });
  });
  it('fewer than 3 eligible videos: underfill is reported', async () => {
    put('e0', CUT - 20 * H, CUT - 19 * H); put('late', CUT - 2 * H, CUT + H);
    const pkg = await buildPackage({ raw: await readGlmInputs(d1.binding, CUT), cutoffTs: CUT, chronosLedger: LEDGER, baseline: null });
    expect(pkg.header.v1_foufi_selection).toEqual({ eligible_read: 1, kept: 1, underfill: true });
  });
});
