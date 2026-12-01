// QUI-11 "V2 Challenger — Sentiment V2" live status (QUI-14 PR 3). READ-ONLY, research only.
//
//   GET /api/qui11/status
//
// Serves what the frozen pre-registration (research/qui11_eval/PREREGISTRATION.md, §15, A22, A23, A27, A28, O1) allows
// DURING the test: the current window, the Sentiment V2 score used, the current S1/S2/S3/S5 position labels, the four
// counts (scheduled, compromised, M, abstentions), the sv2-1.1.0 check, the frozen hash and pinned commit, and the
// Sentiment V2 score series. It NEVER serves an outcome value: no return, P&L, hit rate, price of a window, ranking or
// statistic, and no history of positions (O1: current position only). Compromised windows are counted, not listed (A28).
//
// It does not change the Sentiment V2 calculation, the inputs or any forecast. S5 uses the unchanged SV2F-1 functions
// (outcomeAt, knnPredict) from comparison/sv2-forecast.js. Two bounded SELECTs, cached 5 min, GET only, no writes.

import { outcomeAt, knnPredict, SV2_KNN_VERSION, SV2F_LIMITS } from '../comparison/sv2-forecast.js';

const H = 3600 * 1000, MIN = 60 * 1000, DAY = 24 * H;
function deepFreeze(o) { if (o && typeof o === 'object') { Object.values(o).forEach(deepFreeze); Object.freeze(o); } return o; }
export const QUI11 = Object.freeze({
  protocol: 'QUI-11 v1.5 (frozen 2026-11-30)',
  name: 'V2 Challenger — Sentiment V2 (QUI-11)',
  preregistration_sha256: '42932e940f5b0064a2225e677f70f9fa51f07993aca7f71dfb6a7913b88cc699',
  pinned_commit: '86fdf6a02c1a70b3f61a4c20bd63522cbabdcc4b',
  t0: Date.UTC(2026, 11, 1),          // 2026-12-01T00:00Z
  // §19: a moved T0 is valid only if recorded here with its QUI-11 record (same rule as research/qui11_eval/qui11_protocol.py
  // T0_MOVES). Empty = T0 did not move. Example: { [Date.UTC(2026, 11, 1, 12)]: 'QUI-11 comment <id>: §12 FAIL' }.
  t0Moves: Object.freeze({}),
  // §12 start gate: the owner GO and the complete §12 PASS checkpoint for the effective T0 (same record as
  // research/qui11_eval/qui11_protocol.py T0_GATE; a parity test compares them). Provenance references, not proof.
  // Empty = no record: the screen shows "awaiting_gate" after T0. Validated by validateGate().
  t0Gate: deepFreeze(
// BEGIN T0_GATE
{
    "t0_ms": 1796083200000,
    "t0_move_record": null,
    "preregistration_sha256": "42932e940f5b0064a2225e677f70f9fa51f07993aca7f71dfb6a7913b88cc699",
    "go": {
        "comment_id": "737410c9-f2dd-4d9c-a4df-228f9036bd32",
        "ts_ms": 1796020931525,
        "owner": "Olivier",
        "quote": "Ok go for me",
        "condition": "§12 conditions 4 and 5 PASS at the 23:20 UTC check"
    },
    "checkpoint": {
        "comment_id": "e20e0b24-07aa-4ec5-8565-7654abda30a0",
        "ts_ms": 1796099715745,
        "result": "PASS",
        "conditions": {"1": "PASS", "2": "PASS", "3": "PASS", "4": "PASS", "5": "PASS", "6": "PASS", "7": "PASS"},
        "condition_checks": {
            "4": {
                "evidence_last_ts_ms": 1796079654000,
                "checked_at_ms": 1796080622492,
                "source": "Claude session tool log: read-only D1 query of the 22:00/23:00 sv2-1.1.0 rows, sent 23:16:59.644Z, result 23:17:02.492Z on 30 Nov; quoted on QUI-11 6dfd417e-850e-4093-a928-d26c8fae934c (the 23:17 Linear post failed on a worker restart)"
            },
            "5": {
                "evidence_last_ts_ms": 1796040058472,
                "checked_at_ms": 1796048360385,
                "source": "read-only D1 query of btc_data [00:00,00:10] and [12:00,12:10] on 30 Nov, result 14:19:20.385Z; recorded on QUI-11 49dadb38-c311-4972-957d-6b319763ec9a"
            }
        },
        "owner_timing_acceptance": {
            "comment_id": "bc4d0e10-11a5-45e4-aba3-1ef1d78df33f",
            "owner": "Olivier",
            "text": "Yes: the 23:17 check (planned 23:20) meets the conditional GO; times are recorded as they happened"
        }
    }
}
// END T0_GATE
  ),
  windowMs: 12 * H, slackMs: 10 * MIN, inputMaxAgeMs: 3 * H, days: 30, maxOrigins: 60,
  calcVersion: 'sv2-1.1.0', statuses: ['OK', 'DEGRADED'], followUp: 55, followDown: 45, s5Horizon: 12,
  historyFrom: Date.UTC(2026, 10, 1), maxReadings: 5000, maxPrices: 20000, cacheSeconds: 300,
  banner: 'Pre-registered challenger test — research only, not trading advice. It does not change the current V2 forecast.',
  integration: 'Not integrated — monitored only',
});

export const QUI11_READINGS_SQL = `SELECT decision_ts, created_ts, calc_version, status, sentiment_score, evidence_coverage, event_intensity
FROM sentiment_v2_results WHERE asset = 'BTC' AND decision_ts >= ?1 AND decision_ts <= ?2 ORDER BY decision_ts ASC LIMIT ?3`;
export const QUI11_PRICES_SQL = `SELECT ts, btc_price FROM btc_data WHERE ts >= ?1 AND ts <= ?2 ORDER BY ts ASC LIMIT ?3`;

// ---- pure rules (mirror research/qui11_eval/qui11_evaluator.py) ------------------------------------------------------
// The effective T0: the frozen T0, or the single recorded §19 move (a later 00:00/12:00 origin). Anything else throws.
export function effectiveT0(moves = QUI11.t0Moves) {
  const keys = Object.keys(moves).map(Number);
  if (!keys.length) return { t0: QUI11.t0, record: 'frozen T0 (§19)' };
  if (keys.length > 1) throw new Error('more than one recorded T0 move');
  const t = keys[0];
  if (!(t > QUI11.t0) || (t - QUI11.t0) % QUI11.windowMs !== 0) throw new Error('a recorded T0 move must be a later 00:00/12:00 UTC origin');
  return { t0: t, record: String(moves[t]) };
}

// §12 start gate (mirror of research/qui11_eval/qui11_gate.py validate_gate). Fail closed.
// Returns { status: 'valid' | 'missing' | 'invalid', reason }.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, SHA_RE = /^[0-9a-f]{64}$/;
const isInt = (x) => Number.isInteger(x);
export function validateGate(gate, t0, moves = QUI11.t0Moves) {
  const bad = (reason) => ({ status: 'invalid', reason });
  if (!gate || (typeof gate === 'object' && !Array.isArray(gate) && !Object.keys(gate).length)) return { status: 'missing', reason: 'no §12/GO gate record' };
  if (typeof gate !== 'object' || Array.isArray(gate)) return bad('gate record is not an object');
  const go = gate.go, cp = gate.checkpoint;
  if (!go || typeof go !== 'object' || !cp || typeof cp !== 'object') return bad('gate record needs both the owner GO and the §12 checkpoint');
  for (const [name, part] of [['GO', go], ['checkpoint', cp]]) {
    if (typeof part.comment_id !== 'string' || !UUID_RE.test(part.comment_id)) return bad(`${name} comment id is not a full Linear comment id`);
    if (!isInt(part.ts_ms)) return bad(`${name} time missing`);
  }
  const sha = gate.preregistration_sha256;
  if (typeof sha !== 'string' || !SHA_RE.test(sha) || sha !== QUI11.preregistration_sha256) return bad('gate record is not bound to the full frozen SHA-256');
  if (gate.t0_ms !== t0) return bad('gate record is for another T0');
  if (t0 !== QUI11.t0) {
    const rec = moves[t0];
    if (!rec || gate.t0_move_record !== rec) return bad('a moved T0 needs its §19 move record in t0Moves and the same text in the gate record');
  } else if (gate.t0_move_record != null) return bad('the frozen T0 cannot carry a move record');
  if (go.owner !== 'Olivier') return bad('the GO is not attributed to the owner');
  if (cp.result !== 'PASS') return bad('the §12 checkpoint result is not PASS');
  const conds = cp.conditions, want = ['1', '2', '3', '4', '5', '6', '7'];
  if (!conds || typeof conds !== 'object' || Object.keys(conds).sort().join() !== want.join()) return bad('the §12 checkpoint does not list exactly conditions 1-7');
  if (Object.values(conds).some((v) => v !== 'PASS')) return bad('a §12 condition is not PASS (failed or unknown)');
  const checks = cp.condition_checks;
  if (!checks || typeof checks !== 'object' || Object.keys(checks).sort().join() !== '4,5') return bad('the §12 checkpoint needs a check time for conditions 4 and 5');
  for (const k of ['4', '5']) {
    const c = checks[k];
    if (!c || typeof c !== 'object') return bad(`condition ${k}: no check record`);
    const ev = c.evidence_last_ts_ms, chk = c.checked_at_ms;
    if (!isInt(ev) || !isInt(chk) || typeof c.source !== 'string' || !c.source.trim()) return bad(`condition ${k}: no evidence-backed check time`);
    if (!(ev < t0)) return bad(`condition ${k}: the evidence is not before T0`);
    if (!(ev <= chk)) return bad(`condition ${k}: the check ran before its last required evidence row`);
    if (!(chk < t0)) return bad(`condition ${k}: the check did not run before T0`);
    if (!(chk <= cp.ts_ms)) return bad(`condition ${k}: the checkpoint record predates the check it reports`);
    if (!(go.ts_ms <= chk)) return bad(`condition ${k}: the GO is after the check that confirms its condition`);
  }
  if (!(go.ts_ms < t0)) return bad('the GO is not before T0');
  const acc = cp.owner_timing_acceptance;
  if (!acc || typeof acc.comment_id !== 'string' || !UUID_RE.test(acc.comment_id) || acc.owner !== 'Olivier') return bad("the owner's acceptance of the actual check times is not recorded");
  return { status: 'valid', reason: null };
}

export function scheduledOrigins(t0 = QUI11.t0) {
  const out = [];
  for (let t = t0; t < t0 + QUI11.days * DAY && out.length < QUI11.maxOrigins; t += QUI11.windowMs) out.push(t);
  return out;
}

export function dedupePrices(rows) {
  const byTs = new Map();
  for (const r of rows) {
    const p = Number(r.btc_price);
    if (r.ts == null || !Number.isFinite(p)) continue;
    if (!byTs.has(r.ts)) byTs.set(r.ts, new Set());
    byTs.get(r.ts).add(p);
  }
  const conflicts = new Set([...byTs].filter(([, s]) => s.size > 1).map(([ts]) => ts));
  const clean = [...byTs].filter(([ts]) => !conflicts.has(ts)).map(([ts, s]) => ({ ts, btc_price: [...s][0] })).sort((a, b) => a.ts - b.ts);
  return { clean, conflicts };
}

export function firstRowIn(clean, conflicts, lo, hi) {
  const c = [...[...conflicts].filter((ts) => ts >= lo && ts <= hi), ...clean.filter((p) => p.ts >= lo && p.ts <= hi).map((p) => p.ts)].sort((a, b) => a - b);
  if (!c.length) return { row: null, reason: 'missing' };
  if (conflicts.has(c[0])) return { row: null, reason: 'conflicting_prices' };
  return { row: clean.find((p) => p.ts === c[0]), reason: null };
}

const eligible = (rs) => rs.filter((r) => r.calc_version === QUI11.calcVersion && QUI11.statuses.includes(r.status));

export function selectInput(readings, t) {
  const avail = eligible(readings).filter((r) => r.created_ts <= t && r.decision_ts <= t);
  if (!avail.length) return { row: null, duplicate: false };
  const latest = Math.max(...avail.map((r) => r.decision_ts));
  if (latest < t - QUI11.inputMaxAgeMs) return { row: null, duplicate: false };
  const same = avail.filter((r) => r.decision_ts === latest);
  return { row: same[same.length - 1], duplicate: same.length > 1 };
}

const num = (x) => (x == null || x === '' ? null : Number.isFinite(Number(x)) ? Number(x) : null);
export const posS1 = (s) => (s == null ? 0 : s > QUI11.followUp ? 1 : s < QUI11.followDown ? -1 : 0);
export const posS2 = (s) => -posS1(s) || 0;
export const posS3 = (s) => (s != null && s < QUI11.followDown ? 1 : 0);
export const posS5 = (k) => (!k || k.status !== 'ok' || k.p_up == null ? 0 : k.p_up > 0.5 ? 1 : k.p_up < 0.5 ? -1 : 0);
export const LABEL = { 1: 'LONG', 0: 'FLAT', '-1': 'SHORT' };

// S5 for the input row at origin t: exactly SV2F-1 buildRecords' v2_knn for that row at horizon 12 (unchanged functions).
// `outcomes` (optional) caches outcomeAt(prices, decision_ts, 12, now) per reading. A label is used only if it resolved at or
// before the input row's decision time, which gives the same training set as outcomeAt(..., t) (resolved_ts <= decision <= t).
const featuresOf = (r) => ({ score: num(r.sentiment_score), coverage: num(r.evidence_coverage), intensity: num(r.event_intensity) });
function trainingAt(readings, prices, t, row, outcomes) {
  return readings.filter((r) => r.calc_version === QUI11.calcVersion && r.status !== 'FAILED' && r.created_ts <= t && r.decision_ts < row.decision_ts)
    .sort((a, b) => a.decision_ts - b.decision_ts)
    .map((o) => ({ o, out: outcomes ? outcomes.get(o) : outcomeAt(prices, o.decision_ts, QUI11.s5Horizon, t) }))
    .filter(({ out }) => out.status === 'resolved' && out.resolved_ts <= row.decision_ts)
    .slice(-SV2F_LIMITS.maxTrain).map(({ o, out }) => ({ x: featuresOf(o), up: out.realized_up }));
}
export function s5At(readings, prices, t, row, outcomes = null) {
  if (!row) return { status: 'no_input', p_up: null, n_train: 0 };
  const k = knnPredict(trainingAt(readings, prices, t, row, outcomes), featuresOf(row));
  return { status: k.status, p_up: k.p_up, n_train: k.n_train };
}
// Status only (ok vs warm-up), with the same rule as knnPredict, without computing distances: used for the counts.
function s5StatusAt(readings, prices, t, row, outcomes) {
  if (!row) return 'no_input';
  const x = featuresOf(row);
  const n = trainingAt(readings, prices, t, row, outcomes).filter((r) => r.x.score != null && r.x.coverage != null && r.x.intensity != null).length;
  return n < SV2F_LIMITS.minTrain || x.score == null || x.coverage == null || x.intensity == null ? 'insufficient_history' : 'ok';
}

// Builds the during-test status. No outcome value is computed into the body.
export function buildStatus(readings, priceRows, nowMs, t0 = QUI11.t0, t0Record = 'frozen T0 (§19)', gate = QUI11.t0Gate) {
  const g = validateGate(gate, t0);
  const { clean, conflicts } = dedupePrices(priceRows);
  const all = scheduledOrigins(t0);
  const changes = readings.filter((r) => r.calc_version !== QUI11.calcVersion && r.decision_ts >= t0).map((r) => r.decision_ts).sort((a, b) => a - b);
  const a12End = changes.length ? changes[0] : null;
  const sched = all.filter((t) => (a12End == null || t < a12End));
  const elapsed = sched.filter((t) => t <= nowMs);
  const counts = { scheduled_total: sched.length, scheduled_elapsed: elapsed.length, pending: 0, compromised: 0, M: 0,
    abstentions: { S1: 0, S2: 0, S3: 0, S5: 0 } };
  const outcomes = new Map(readings.map((r) => [r, outcomeAt(clean, r.decision_ts, QUI11.s5Horizon, nowMs)]));
  for (const t of elapsed) {
    if (t + QUI11.windowMs + QUI11.slackMs > nowMs) { counts.pending++; continue; }
    const e = firstRowIn(clean, conflicts, t, t + QUI11.slackMs);
    const x = firstRowIn(clean, conflicts, t + QUI11.windowMs, t + QUI11.windowMs + QUI11.slackMs);
    const inp = selectInput(readings, t);
    if (e.reason || x.reason || inp.duplicate) { counts.compromised++; continue; }
    counts.M++;
    const s = inp.row ? num(inp.row.sentiment_score) : null;
    if (s == null) { counts.abstentions.S1++; counts.abstentions.S2++; counts.abstentions.S3++; }
    if (s5StatusAt(readings, clean, t, inp.row, outcomes) !== 'ok') counts.abstentions.S5++;
  }
  let state = 'not_started';
  if (nowMs >= t0 && g.status === 'missing') state = 'awaiting_gate';
  else if (nowMs >= t0 && g.status !== 'valid') state = 'gate_invalid';
  else if (nowMs >= t0) state = a12End != null && nowMs >= a12End ? 'ended_a12' : elapsed.length >= sched.length && counts.pending === 0 ? 'ended' : 'running';
  const origin = elapsed.length ? elapsed[elapsed.length - 1] : null;
  let current = null;
  if (origin != null && state === 'running') {
    const inp = selectInput(readings, origin);
    const s = inp.row ? num(inp.row.sentiment_score) : null;
    const k = s5At(readings, clean, origin, inp.row, outcomes);
    const pos = { S1: posS1(s), S2: posS2(s), S3: posS3(s), S5: posS5(k) };
    current = { origin, window_end: origin + QUI11.windowMs,
      input: inp.row ? { decision_ts: inp.row.decision_ts, status: inp.row.status, score: s } : null,
      positions: Object.fromEntries(Object.entries(pos).map(([c, p]) => [c, LABEL[p]])),
      s5: { status: k.status, n_train: k.n_train, model_version: SV2_KNN_VERSION } };
  }
  const dayIndex = nowMs < t0 ? 0 : Math.min(QUI11.days, Math.floor((nowMs - t0) / DAY) + 1);
  const scoreSeries = eligible(readings).filter((r) => r.decision_ts >= t0 - DAY && r.created_ts <= nowMs)
    .map((r) => ({ decision_ts: r.decision_ts, score: num(r.sentiment_score) }));
  const latest = readings.length ? readings[readings.length - 1] : null;
  return {
    ok: true, name: QUI11.name, protocol: QUI11.protocol, banner: QUI11.banner, integration: QUI11.integration,
    preregistration_sha256: QUI11.preregistration_sha256, pinned_commit: QUI11.pinned_commit,
    t0, t0_record: t0Record, state,
    gate: { status: g.status, reason: g.reason,
      go_comment_id: g.status === 'valid' ? gate.go.comment_id : null,
      checkpoint_comment_id: g.status === 'valid' ? gate.checkpoint.comment_id : null }, day: dayIndex, days: QUI11.days, a12_end: a12End, generated_ts: nowMs,
    version_check: { expected: QUI11.calcVersion, latest: latest ? latest.calc_version : null, ok: !!latest && latest.calc_version === QUI11.calcVersion },
    thresholds: { follow_up: QUI11.followUp, follow_down: QUI11.followDown },
    current, counts, score_series: scoreSeries,
  };
}

// ---- route --------------------------------------------------------------------------------------------------------------
export async function handleQui11StatusRoute(request, env, url, corsHeaders = {}, nowFn = Date.now) {
  if (url.pathname !== '/api/qui11/status') return null;
  const noStore = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
  const okHeaders = { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${QUI11.cacheSeconds}` };
  const json = (o, s, h) => new Response(JSON.stringify(o), { status: s, headers: { ...corsHeaders, ...h } });
  if (request.method !== 'GET') return json({ ok: false, error: 'method not allowed (read-only route)' }, 405, noStore);
  const edge = typeof caches !== 'undefined' && caches && caches.default ? caches.default : null;
  const cacheKey = edge ? new Request(`${url.origin}/api/qui11/status`, { method: 'GET' }) : null;
  try {
    if (edge) { const hit = await edge.match(cacheKey); if (hit) return new Response(hit.body, { headers: { ...corsHeaders, ...okHeaders, 'X-Qui11-Cache': 'edge' } }); }
    if (!env || !env.DB) return json({ ok: false, error: 'qui11 status unavailable' }, 503, noStore);
    const nowMs = nowFn();
    const rd = await env.DB.prepare(QUI11_READINGS_SQL).bind(QUI11.historyFrom, nowMs, QUI11.maxReadings).all();
    const pr = await env.DB.prepare(QUI11_PRICES_SQL).bind(QUI11.historyFrom - 2 * DAY, nowMs, QUI11.maxPrices).all();
    const rawReadings = (rd && rd.results) || [], rawPrices = (pr && pr.results) || [];
    // Fail closed: a result at the row cap may be truncated, so counts and S5 training could be incomplete.
    if (rawReadings.length >= QUI11.maxReadings || rawPrices.length >= QUI11.maxPrices)
      return json({ ok: false, error: 'qui11 status unavailable', reason: 'truncated' }, 503, noStore);
    const readings = rawReadings.map((r) => ({ ...r, decision_ts: Number(r.decision_ts), created_ts: Number(r.created_ts) }));
    const { t0, record } = effectiveT0();
    const body = buildStatus(readings, rawPrices, nowMs, t0, record);
    const text = JSON.stringify(body);
    if (edge) { try { await edge.put(cacheKey, new Response(text, { headers: okHeaders })); } catch (_e) { /* best effort */ } }
    return new Response(text, { headers: { ...corsHeaders, ...okHeaders } });
  } catch (e) {
    const msg = String((e && e.message) || e);
    return json({ ok: false, error: 'qui11 status unavailable', reason: /no such table|no such column/i.test(msg) ? 'schema_mismatch' : 'transient' }, 503, noStore);
  }
}
