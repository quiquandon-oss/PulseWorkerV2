// Operational health and usage for the Settings control panel (owner request 2026-11-21, OD-20). READ-ONLY.
//
// GET /api/ops/health returns, for every Worker-side function, an explicit status (LIVE / DELAYED / DOWN / DISABLED /
// UNKNOWN) derived ONLY from recorded evidence (latest rows of the tables each function writes, the hourly chain record,
// configuration flags), plus three usage blocks (D1, Worker, GLM Neurons). Nothing is hardcoded as "operational": a
// function with no readable evidence is UNKNOWN, a function switched off by configuration is DISABLED (never DOWN).
//
// Cost: one Promise.all of independent bounded reads (latest row by rowid or a <= 60-row window, never a table scan),
// each isolated so a failing read only makes its own functions UNKNOWN; the route is edge-cached for 5 minutes and
// writes nothing. GitHub workflows are read by the browser from the public GitHub API (no token anywhere).

export const OPS_HEALTH_VERSION = 'ops-health-1';
export const OPS_STATUSES = Object.freeze(['LIVE', 'DELAYED', 'DOWN', 'DISABLED', 'UNKNOWN']);
const H = 3600e3, D = 24 * H;

// Status from evidence. expectedMs: the function's schedule (null = on demand / event driven).
//  DISABLED  enabled === false (configuration), whatever the evidence says.
//  UNKNOWN   evidence unreadable, or no success and no attempt recorded, or an on-demand function idle for > idleMs.
//  DOWN      the latest attempt failed and there is no success inside expected + grace; or no success for
//            3 x expected + grace (the function is not producing its output).
//  DELAYED   the latest success is older than expected + grace, or an explicit safety stop is holding it back.
//  LIVE      a success inside expected + grace (on demand: a success within idleMs).
export function opsClassify({ enabled = true, readable = true, lastSuccessTs = null, lastAttemptTs = null, lastAttemptOk = null,
  expectedMs = null, graceMs = null, idleMs = 7 * D, held = null, now }) {
  if (enabled === false) return { status: 'DISABLED', why: 'switched off by configuration' };
  if (!readable) return { status: 'UNKNOWN', why: 'its evidence could not be read' };
  if (lastSuccessTs == null && lastAttemptTs == null) return { status: 'UNKNOWN', why: 'no run recorded' };
  const age = lastSuccessTs == null ? Infinity : now - lastSuccessTs;
  if (expectedMs == null) {
    if (lastAttemptOk === false && age > idleMs) return { status: 'DOWN', why: 'latest attempt failed' };
    if (age <= idleMs) return { status: 'LIVE', why: 'produced output recently' };
    return { status: 'UNKNOWN', why: lastSuccessTs == null ? 'no successful output recorded' : 'on demand; no output in the last 7 days' };
  }
  const grace = graceMs == null ? Math.max(30 * 60e3, expectedMs * 0.5) : graceMs;
  if (age <= expectedMs + grace) {
    if (lastAttemptOk === false && lastAttemptTs != null && lastAttemptTs > lastSuccessTs) return { status: 'DELAYED', why: 'latest attempt failed; previous success still within schedule' };
    return { status: 'LIVE', why: 'on schedule' };
  }
  if (held) return { status: 'DELAYED', why: held };
  if (lastAttemptOk === false && lastAttemptTs != null && (lastSuccessTs == null || lastAttemptTs > lastSuccessTs)) return { status: 'DOWN', why: 'latest attempt failed and no success within schedule' };
  if (age > 3 * expectedMs + grace) return { status: 'DOWN', why: lastSuccessTs == null ? 'never succeeded' : 'no successful output for more than three scheduled intervals' };
  return { status: 'DELAYED', why: 'behind its schedule' };
}

const flag = (env, k, dflt = '0') => String(env?.[k] ?? dflt) === '1';
const n = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const utcDay = (ts) => new Date(ts).toISOString().slice(0, 10);
const nextUtcMidnight = (ts) => Date.UTC(new Date(ts).getUTCFullYear(), new Date(ts).getUTCMonth(), new Date(ts).getUTCDate() + 1);

// Every read: { ok, rows, error }. Isolated so one failure never hides the others.
async function q(db, sql, binds = []) {
  try { const r = await db.prepare(sql).bind(...binds).all(); return { ok: true, rows: (r && r.results) || [] }; }
  catch (e) { return { ok: false, rows: [], error: String((e && e.message) || e).slice(0, 160) }; }
}

const GLM_ANSWERED = new Set(['completed', 'no_conclusion', 'insufficient_evidence']);
const GLM_MODEL_CALL = new Set(['completed', 'no_conclusion', 'insufficient_evidence', 'timeout', 'invalid_output', 'model_unavailable', 'quota_exhausted', 'failed']);

export function glmUsageModel(ledger, runs, { budget, now }) {
  const day = utcDay(now), dayStart = Date.parse(day + 'T00:00:00Z');
  const rows = ledger.filter((r) => r.day === day);
  let actual = 0, reservedOpen = 0, estimated = 0;
  const by = { ok: 0, timeout: 0, invalid_output: 0, rate_limited: 0, account_limited: 0, error: 0, pending: 0 };
  for (const r of rows) {
    estimated += n(r.reserved_neurons) || 0;
    if (n(r.actual_neurons) != null) actual += n(r.actual_neurons);
    else reservedOpen += n(r.reserved_neurons) || 0;   // pending or timed out: the reservation stays counted (ledger rule)
    const s = r.status == null ? 'pending' : r.status;
    by[s] = (by[s] || 0) + 1;
  }
  const committed = actual + reservedOpen;   // exactly what the budget gate sums: COALESCE(actual, reserved)
  const today = runs.filter((r) => n(r.started_ts) >= dayStart);
  const calls = today.filter((r) => GLM_MODEL_CALL.has(r.status));
  const lat = calls.filter((r) => n(r.finished_ts) != null).map((r) => ({ ms: r.finished_ts - r.started_ts, ts: r.started_ts }));
  const lastOk = runs.filter((r) => GLM_ANSWERED.has(r.status)).sort((a, b) => b.started_ts - a.started_ts)[0];
  return {
    day, reset_ts: nextUtcMidnight(now), budget,
    neurons: { actual: round2(actual), reserved_open: round2(reservedOpen), committed: round2(committed), estimated_reserved: round2(estimated),
      remaining: budget > 0 ? round2(Math.max(0, budget - committed)) : null, pct: budget > 0 ? round1(committed / budget * 100) : null },
    ledger_calls: rows.length, by_status: by,
    runs_today: { model_calls: calls.length, answered: calls.filter((r) => GLM_ANSWERED.has(r.status)).length,
      timeouts: calls.filter((r) => r.status === 'timeout').length, invalid: calls.filter((r) => r.status === 'invalid_output').length,
      budget_skipped: today.filter((r) => r.status === 'skipped_budget').length },
    latency_ms: lat.length ? { latest: lat.sort((a, b) => b.ts - a.ts)[0].ms, average: Math.round(lat.reduce((s, x) => s + x.ms, 0) / lat.length), n: lat.length,
      note: 'run duration (started to finished), includes building the package; a timeout counts as its full wait' } : null,
    last_success_ts: lastOk ? n(lastOk.finished_ts) || n(lastOk.started_ts) : null,
  };
}
const round2 = (v) => Math.round(v * 100) / 100, round1 = (v) => Math.round(v * 10) / 10;

export function d1UsageBlock(usageRows, chainRuns, { now, readStop, queryCeiling }) {
  const day = utcDay(now);
  const today = usageRows.filter((r) => r.day === day && r.kind !== 'stmt');
  const sum = (k, f = () => true) => today.filter(f).reduce((s, r) => s + (n(r[k]) || 0), 0);
  const recorded = today.length > 0;
  const per = chainRuns.filter((r) => r.chain).slice(0, 12).map((r) => ({ run_ts: r.started_ts, q_total: n(r.chain.q_total),
    q_after: Object.fromEntries(['detection', 'sync', 'v2', 'collector', 'glm'].map((k) => [k, n(r.chain.steps?.[k]?.q)])) }));
  return {
    day, reset_ts: nextUtcMidnight(now),
    rows_read: recorded ? sum('rows_read') : null, rows_written: recorded ? sum('rows_written') : null,
    rows_read_by_kind: recorded ? { http: sum('rows_read', (r) => r.kind === 'fetch'), scheduled: sum('rows_read', (r) => r.kind === 'scheduled') } : null,
    collector_read_stop: readStop, pct_of_stop: recorded ? round1(sum('rows_read') / readStop * 100) : null,
    note: 'Lower bound recorded by this Worker: requests reading fewer than 50 rows and other Workers on the account (V1) are not counted.',
    queries_per_run: { ceiling: queryCeiling, runs: per, latest: per[0] || null, headroom_latest: per[0] && per[0].q_total != null ? queryCeiling - per[0].q_total : null },
    invocations_recorded: recorded ? { http: sum('invocations', (r) => r.kind === 'fetch'), scheduled: sum('invocations', (r) => r.kind === 'scheduled'),
      note: 'Invocations that read D1 rows (lower bound); not the Worker request count.' } : null,
  };
}

// Worker requests / CPU: only from Cloudflare's GraphQL Analytics API with an owner-provided read-only token
// (Account Analytics: Read) stored as Worker secrets CF_ANALYTICS_TOKEN + CF_ACCOUNT_ID. Absent = NOT AVAILABLE.
export async function workerAnalytics(env, { now, fetchImpl = fetch, script = 'pulseworker-v2' } = {}) {
  if (!env.CF_ANALYTICS_TOKEN || !env.CF_ACCOUNT_ID) return { available: false, reason: 'read-only Account Analytics token not configured (Worker secrets CF_ANALYTICS_TOKEN and CF_ACCOUNT_ID)' };
  const start = new Date(Date.parse(utcDay(now) + 'T00:00:00Z')).toISOString(), end = new Date(now).toISOString();
  const query = `query($a: string!, $s: string!, $from: Time!, $to: Time!) { viewer { accounts(filter: { accountTag: $a }) {
    workersInvocationsAdaptive(limit: 10, filter: { scriptName: $s, datetime_geq: $from, datetime_leq: $to }) {
      sum { requests errors subrequests } quantiles { cpuTimeP50 cpuTimeP99 } dimensions { status } } } } }`;
  try {
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 8000);
    const res = await fetchImpl('https://api.cloudflare.com/client/v4/graphql', { method: 'POST', signal: ctl.signal,
      headers: { Authorization: `Bearer ${env.CF_ANALYTICS_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, variables: { a: env.CF_ACCOUNT_ID, s: script, from: start, to: end } }) });
    clearTimeout(t);
    const j = await res.json();
    if (!res.ok || (j.errors && j.errors.length)) return { available: false, reason: `analytics API error (${res.status})` };
    const groups = j?.data?.viewer?.accounts?.[0]?.workersInvocationsAdaptive || [];
    const tot = groups.reduce((a, g) => ({ requests: a.requests + (g.sum?.requests || 0), errors: a.errors + (g.sum?.errors || 0) }), { requests: 0, errors: 0 });
    const byStatus = Object.fromEntries(groups.map((g) => [g.dimensions?.status || 'unknown', g.sum?.requests || 0]));
    const p = groups.map((g) => g.quantiles || {}).filter((x) => x.cpuTimeP50 != null);
    return { available: true, since: start, requests: tot.requests, errors: tot.errors, by_status: byStatus,
      cpu_ms: p.length ? { p50: Math.max(...p.map((x) => x.cpuTimeP50)) / 1000, p99: Math.max(...p.map((x) => x.cpuTimeP99)) / 1000, note: 'highest p50/p99 across status groups (microseconds converted to ms)' } : null,
      exceeded_cpu: byStatus.exceededCpu || 0 };
  } catch (e) { return { available: false, reason: 'analytics API unreachable: ' + String((e && e.message) || e).slice(0, 80) }; }
}

export async function getOpsHealth(env, { now = Date.now(), freshness = null, chronos = null, fetchImpl, readStop = 2500000, queryCeiling = 50, glmBudget = 0 } = {}) {
  const db = env.DB;
  const day = utcDay(now), yday = utcDay(now - D);
  const [btc, resolved, v1srv, v2, v2ok, runs, coll, glm, adj, ledger, tfm, calib, archive, catalyst, learning, events, usage, challenger] = await Promise.all([
    q(db, 'SELECT ts FROM btc_data ORDER BY rowid DESC LIMIT 1'),
    q(db, 'SELECT MAX(resolved_ts) AS t FROM (SELECT resolved_ts FROM predictions ORDER BY rowid DESC LIMIT 60)'),
    q(db, 'SELECT slot_ts, computed_ts, below_floor, completeness FROM server_composite_readings ORDER BY slot_ts DESC LIMIT 1'),
    q(db, 'SELECT decision_ts, status FROM sentiment_v2_results ORDER BY rowid DESC LIMIT 1'),
    q(db, "SELECT MAX(decision_ts) AS t FROM (SELECT decision_ts, status FROM sentiment_v2_results ORDER BY rowid DESC LIMIT 60) WHERE status = 'OK'"),
    q(db, "SELECT run_id, started_ts, finished_ts, json_extract(summary_json, '$.chain') AS chain FROM event_runs WHERE trigger = 'cron' ORDER BY started_ts DESC LIMIT 24"),
    q(db, 'SELECT run_ts, subrequests, items_new, errors_json FROM sv2_collection_runs ORDER BY run_ts DESC LIMIT 60'),
    q(db, 'SELECT run_id, status, started_ts, finished_ts, decision_cutoff_ts, reason FROM glm_runs ORDER BY rowid DESC LIMIT 60'),
    q(db, 'SELECT created_ts, signal_status, applied, mode FROM glm_adjustments ORDER BY rowid DESC LIMIT 1'),
    q(db, 'SELECT day, slot, reserved_ts, reserved_neurons, actual_neurons, status FROM sv2_ai_neurons WHERE day >= ? ORDER BY day DESC, slot DESC LIMIT 40', [yday]),
    q(db, 'SELECT ts FROM experiment_4_timesfm ORDER BY rowid DESC LIMIT 1'),
    q(db, 'SELECT computed_ts FROM calibration_curve ORDER BY rowid DESC LIMIT 1'),
    q(db, 'SELECT archived_ts, observation_ts FROM research_sentiment_archive ORDER BY rowid DESC LIMIT 1'),
    q(db, 'SELECT ts FROM coin_catalyst_log ORDER BY rowid DESC LIMIT 1'),
    q(db, 'SELECT updated_ts FROM learning_candidates ORDER BY rowid DESC LIMIT 1'),
    q(db, 'SELECT detection_ts FROM research_events ORDER BY rowid DESC LIMIT 1'),
    q(db, 'SELECT day, kind, key, rows_read, rows_written, invocations, last_ts FROM d1_usage_daily WHERE day >= ? AND kind <> ? LIMIT 200', [yday, 'stmt']),
    q(db, 'SELECT ts FROM challenger_predictions ORDER BY rowid DESC LIMIT 1'),
  ]);
  const first = (r, k) => (r.ok && r.rows[0] ? n(r.rows[0][k]) : null);
  const chainRuns = runs.rows.map((r) => { let c = null; try { c = r.chain ? JSON.parse(r.chain) : null; } catch (_e) { c = null; } return { run_id: r.run_id, started_ts: n(r.started_ts), finished_ts: n(r.finished_ts), chain: c }; });
  const withChain = chainRuns.filter((r) => r.chain);
  const lastStep = (k, ok) => { for (const r of withChain) { const s = r.chain.steps?.[k]; if (s && ok(s)) return r.started_ts; } return null; };
  const latestStep = (k) => { for (const r of withChain) { const s = r.chain.steps?.[k]; if (s) return { ts: r.started_ts, s }; } return null; };
  const scheduledLast = (key) => { const rows = usage.rows.filter((r) => r.kind === 'scheduled' && r.key === key); return rows.length ? Math.max(...rows.map((r) => n(r.last_ts) || 0)) : null; };
  const glmRuns = glm.rows.map((r) => ({ ...r, started_ts: n(r.started_ts), finished_ts: n(r.finished_ts), origin: /^trigger:/.test(r.reason || '') ? 'trigger' : 'daily' }));
  const daily = glmRuns.filter((r) => r.origin === 'daily');
  const fns = [];
  const add = (f) => { const c = opsClassify({ ...f.ev, now }); fns.push({ id: f.id, name: f.name, category: f.category, status: c.status,
    why: f.why ? f.why(c) : c.why, last_success_ts: f.ev.lastSuccessTs ?? null, last_attempt_ts: f.ev.lastAttemptTs ?? null,
    expected_ms: f.ev.expectedMs ?? null, source: f.source, details: f.details || null }); };

  // ---- A. Core prediction engines ----
  const v1ts = first(v1srv, 'slot_ts');
  add({ id: 'v1', name: 'Sentiment V1 (hourly server reading)', category: 'core', source: 'D1 server_composite_readings (written by the V1 Worker)',
    ev: { readable: v1srv.ok, lastSuccessTs: v1ts, lastAttemptTs: v1ts, expectedMs: H, graceMs: 45 * 60e3 },
    details: v1srv.rows[0] ? { completeness: v1srv.rows[0].completeness, below_floor: !!v1srv.rows[0].below_floor } : null });
  const v2Last = first(v2, 'decision_ts'), v2Ok = first(v2ok, 't'), v2step = latestStep('v2');
  add({ id: 'v2', name: 'Sentiment V2 decision generation', category: 'core', source: 'D1 sentiment_v2_results + hourly chain record',
    ev: { enabled: flag(env, 'SENTIMENT_V2_ENABLED'), readable: v2.ok, lastSuccessTs: v2Ok, lastAttemptTs: v2Last,
      lastAttemptOk: v2.rows[0] ? v2.rows[0].status === 'OK' : null, expectedMs: 2 * H, graceMs: H,
      held: v2step && v2step.s.deferred ? 'deferred by the per-run D1 query budget' : null },
    details: v2step ? { latest_run: { ts: v2step.ts, written: v2step.s.written, deferred: v2step.s.deferred, reason: v2step.s.reason } } : null });
  add({ id: 'v2_research', name: 'V2 forecast research score (TimesFM, Chronos, k-NN, GLM family)', category: 'core', source: 'computed with each V2 decision (sentiment_v2_results); research only, never the production score',
    ev: { enabled: flag(env, 'SENTIMENT_V2_ENABLED'), readable: v2.ok, lastSuccessTs: v2Ok, lastAttemptTs: v2Last, expectedMs: 2 * H, graceMs: H } });
  const fr = freshness && freshness.ok !== false ? freshness : null;
  for (const coin of ['BTC', 'ETH', 'LINK']) {
    const hz = fr && fr.coins && fr.coins[coin] ? fr.coins[coin].horizons || {} : {};
    // the OLDEST of the two horizons' latest core predictions: both must be on schedule for the function to be LIVE
    const lat = [12, 24].map((h) => n(hz[h]?.core?.latest_ts));
    const ts = lat.every((x) => x != null) ? Math.min(...lat) : null;
    add({ id: `knn_${coin.toLowerCase()}`, name: `${coin} price prediction (k-NN core, 12 h and 24 h)`, category: 'core', source: '/prediction-freshness (prediction tables, cached)',
      ev: { readable: !!fr, lastSuccessTs: ts, lastAttemptTs: ts, expectedMs: 3 * H, graceMs: H },
      details: { latest_12h: lat[0], latest_24h: lat[1], status_12h: hz[12]?.core?.status ?? null, status_24h: hz[24]?.core?.status ?? null } });
  }
  add({ id: 'challenger', name: 'Challenger model (regime-trend)', category: 'core', source: 'D1 challenger_predictions',
    ev: { enabled: flag(env, 'CHALLENGER_ENABLED', '1'), readable: challenger.ok, lastSuccessTs: first(challenger, 'ts'), lastAttemptTs: first(challenger, 'ts'), expectedMs: 3 * H, graceMs: H } });
  const lastAdj = first(adj, 'created_ts');
  add({ id: 'glm_adjust', name: 'V2 probability adjustment (GLM tick hook)', category: 'core', source: 'D1 glm_adjustments (one record per BTC 24 h prediction)',
    ev: { enabled: flag(env, 'GLM_TICK_HOOK_ENABLED'), readable: adj.ok, lastSuccessTs: lastAdj, lastAttemptTs: lastAdj, expectedMs: 3 * H, graceMs: H },
    details: adj.rows[0] ? { latest_signal_status: adj.rows[0].signal_status, latest_applied: adj.rows[0].applied, mode: adj.rows[0].mode } : null });
  const cap = Number(env.GLM_INFLUENCE_CAP || 0);
  add({ id: 'glm_influence', name: 'GLM influence on BTC 24 h (cap ' + (cap > 0 ? cap : 'off') + ')', category: 'core', source: 'configuration + latest adjustment record',
    ev: { enabled: flag(env, 'GLM_TICK_HOOK_ENABLED') && cap > 0, readable: adj.ok, lastSuccessTs: lastAdj, lastAttemptTs: lastAdj, expectedMs: 3 * H, graceMs: H },
    why: (c) => c.status === 'LIVE' && adj.rows[0] && !Number(adj.rows[0].applied) ? `active; latest adjustment 0 (${adj.rows[0].signal_status})` : c.why });
  const dailyOk = daily.find((r) => GLM_ANSWERED.has(r.status)), dailyLast = daily[0];
  add({ id: 'glm_daily', name: 'GLM daily evidence analysis (07:00 UTC)', category: 'core', source: 'D1 glm_runs',
    ev: { enabled: flag(env, 'GLM_SIGNAL_ENABLED') && flag(env, 'GLM_INFERENCE_ENABLED'), readable: glm.ok, lastSuccessTs: dailyOk ? dailyOk.started_ts : null,
      lastAttemptTs: dailyLast ? dailyLast.started_ts : null, lastAttemptOk: dailyLast ? GLM_ANSWERED.has(dailyLast.status) : null, expectedMs: D, graceMs: 2 * H },
    why: (c) => dailyLast && !GLM_ANSWERED.has(dailyLast.status) ? `${c.why} (latest: ${dailyLast.status})` : c.why,
    details: dailyLast ? { latest_status: dailyLast.status, latest_reason: String(dailyLast.reason || '').slice(0, 160) } : null });
  const tfmTs = first(tfm, 'ts');
  add({ id: 'timesfm', name: 'TimesFM 2.5 forecasts', category: 'core', source: 'D1 experiment_4_timesfm (written by the GitHub Action)',
    ev: { readable: tfm.ok, lastSuccessTs: tfmTs, lastAttemptTs: tfmTs, expectedMs: D, graceMs: 6 * H } });
  const chrTs = chronos && chronos.ledger && Array.isArray(chronos.ledger.forecasts) && chronos.ledger.forecasts.length
    ? Math.max(...chronos.ledger.forecasts.map((f) => n(f.issued_ts) || 0)) : null;
  add({ id: 'chronos', name: 'Chronos-2 forecasts', category: 'core', source: 'Chronos ledger (GitHub, read by the Worker)',
    ev: { readable: !!(chronos && !chronos.error), lastSuccessTs: chrTs, lastAttemptTs: chrTs, expectedMs: D, graceMs: 6 * H } });
  add({ id: 'knn_shadow', name: 'Corrected k-NN core (shadow, knn-core-v2)', category: 'core', source: 'configuration (KNN_V2_SHADOW_ENABLED)',
    ev: { enabled: flag(env, 'KNN_V2_SHADOW_ENABLED') } });
  add({ id: 'gemini_daily', name: 'Gemini daily analysis', category: 'core', source: 'configuration (GEMINI_DAILY_CRON_ENABLED)',
    ev: { enabled: String(env.GEMINI_DAILY_CRON_ENABLED ?? '1') === '1' } });

  // ---- B. Data collection and evidence ----
  const btcTs = first(btc, 'ts');
  add({ id: 'price_log', name: 'Price data logging (BTC, ETH, LINK)', category: 'data', source: 'D1 btc_data', ev: { readable: btc.ok, lastSuccessTs: btcTs, lastAttemptTs: btcTs, expectedMs: 3 * H, graceMs: H } });
  const det = latestStep('detection');
  add({ id: 'events', name: 'Event detection', category: 'data', source: 'hourly chain record (event_runs)',
    ev: { readable: runs.ok, lastSuccessTs: lastStep('detection', (s) => s.ok), lastAttemptTs: det ? det.ts : null, lastAttemptOk: det ? !!det.s.ok : null, expectedMs: 2 * H, graceMs: H } });
  const sync = latestStep('sync');
  add({ id: 'v1_sync', name: 'V1 archive synchronisation', category: 'data', source: 'hourly chain record + D1 research_sentiment_archive',
    ev: { enabled: String(env.V1_ARCHIVE_SYNC_ENABLED ?? '1') === '1', readable: runs.ok, lastSuccessTs: lastStep('sync', (s) => s.ok), lastAttemptTs: sync ? sync.ts : null,
      lastAttemptOk: sync ? !!sync.s.ok : null, expectedMs: 2 * H, graceMs: H }, details: archive.rows[0] ? { last_archived_ts: n(archive.rows[0].archived_ts) } : null });
  const fetched = coll.rows.find((r) => n(r.subrequests) > 0), col = latestStep('collector');
  add({ id: 'collector', name: 'News / evidence collector', category: 'data', source: 'D1 sv2_collection_runs + hourly chain record',
    ev: { enabled: flag(env, 'SV2_COLLECTOR_ENABLED'), readable: coll.ok, lastSuccessTs: fetched ? n(fetched.run_ts) : null, lastAttemptTs: col ? col.ts : null,
      lastAttemptOk: col ? !col.s.error : null, expectedMs: 2 * H, graceMs: 2 * H,
      held: col && col.s.skipped && col.s.auto_stop === 'd1_daily_budget' ? 'held by the daily D1 safety stop until 00:00 UTC' : (col && col.s.skipped && col.s.reason ? 'skipped: ' + col.s.reason : null) },
    details: col ? { latest_run: { ts: col.ts, ...col.s } } : null });
  const glmT = latestStep('glm');
  add({ id: 'glm_trigger', name: 'Forecast-triggered GLM check', category: 'data', source: 'hourly chain record (glm step) + glm_runs',
    ev: { enabled: flag(env, 'GLM_SIGNAL_ENABLED') && flag(env, 'GLM_INFERENCE_ENABLED'), readable: runs.ok,
      lastSuccessTs: lastStep('glm', (s) => !s.error && s.status !== 'failed'), lastAttemptTs: glmT ? glmT.ts : null, lastAttemptOk: glmT ? !glmT.s.error && glmT.s.status !== 'failed' : null, expectedMs: 2 * H, graceMs: H },
    details: glmT ? { latest_run: { ts: glmT.ts, ...glmT.s } } : null });
  const catTs = first(catalyst, 'ts');
  add({ id: 'catalyst', name: 'Catalyst and source validation', category: 'data', source: 'D1 coin_catalyst_log', ev: { readable: catalyst.ok, lastSuccessTs: catTs, lastAttemptTs: catTs } });
  const resTs = first(resolved, 't');
  add({ id: 'resolution', name: 'Historical outcome resolution (predictions)', category: 'data', source: 'D1 predictions.resolved_ts', ev: { readable: resolved.ok, lastSuccessTs: resTs, lastAttemptTs: resTs, expectedMs: 3 * H, graceMs: 3 * H } });

  // ---- C. Research and evaluation ----
  add({ id: 'calibration', name: 'Calibration curves (daily refresh)', category: 'research', source: 'D1 calibration_curve', ev: { readable: calib.ok, lastSuccessTs: first(calib, 'computed_ts'), lastAttemptTs: first(calib, 'computed_ts'), expectedMs: D, graceMs: 2 * H } });
  const v1c = fns.find((f) => f.id === 'v1'), v2c = fns.find((f) => f.id === 'v2');
  const cmpTs = v1ts && v2Ok ? Math.min(v1ts, v2Ok) : null;
  add({ id: 'comparison', name: 'V1 vs V2 forecast comparison', category: 'research', source: 'on demand; depends on V1 and V2 decisions',
    ev: { readable: v1srv.ok && v2.ok, lastSuccessTs: cmpTs, lastAttemptTs: cmpTs, expectedMs: 2 * H, graceMs: H },
    why: (c) => `${c.why} (inputs: V1 ${v1c.status}, V2 ${v2c.status})` });
  add({ id: 'evaluation', name: 'Model evaluation (resolved outcomes, GLM evaluation)', category: 'research', source: 'D1 predictions.resolved_ts', ev: { readable: resolved.ok, lastSuccessTs: resTs, lastAttemptTs: resTs, expectedMs: 3 * H, graceMs: 3 * H } });
  const learnTs = Math.max(first(learning, 'updated_ts') || 0, first(events, 'detection_ts') || 0) || null;
  add({ id: 'learning', name: 'Audit and learning ledger', category: 'research', source: 'D1 learning_candidates + research_events', ev: { readable: learning.ok || events.ok, lastSuccessTs: learnTs, lastAttemptTs: learnTs } });
  for (const [id, name, k] of [['exp002', 'Research experiment EXP-002 (scheduled)', 'EXP002_CRON_ENABLED'], ['exp003', 'Research experiment EXP-003 (scheduled)', 'EXP003_CRON_ENABLED']]) {
    add({ id, name, category: 'research', source: `configuration (${k})`, ev: { enabled: String(env[k] ?? '1') === '1' } });
  }

  // ---- D. Infrastructure ----
  const reads = [btc, resolved, v1srv, v2, v2ok, runs, coll, glm, adj, ledger, tfm, calib, archive, catalyst, learning, events, usage, challenger];
  const failed = reads.filter((r) => !r.ok);
  add({ id: 'worker', name: 'Cloudflare Worker (this API)', category: 'infra', source: 'this response', ev: { lastSuccessTs: now, lastAttemptTs: now } });
  fns.push({ id: 'd1', name: 'D1 database', category: 'infra', status: failed.length === reads.length ? 'DOWN' : failed.length ? 'DELAYED' : 'LIVE',
    why: failed.length === reads.length ? 'every read failed' : failed.length ? `${failed.length} of ${reads.length} reads failed` : 'every read succeeded',
    last_success_ts: failed.length === reads.length ? null : now, last_attempt_ts: now, expected_ms: null, source: `${reads.length} bounded reads in this response`,
    details: failed.length ? { errors: failed.map((r) => r.error) } : null });
  // OD-23 (2026-11-22): the daily trigger became '0 2,5,7,10,11,14,17,19,22,23 * * *' (07:00 daily jobs + scheduled GLM
  // hours); the old key still counts for days recorded before the change.
  const newest = (...xs) => xs.filter((x) => x != null).reduce((m, x) => (m == null || x > m ? x : m), null);
  const hourly = scheduledLast('0 * * * *'), dailyCron = newest(scheduledLast('0 7 * * *'), scheduledLast('0 2,5,7,10,11,14,17,19,22,23 * * *'), scheduledLast('0 2,5,7,10,11,13,14,16,17,19,20,22,23 * * *'));
  add({ id: 'cron_hourly', name: 'Scheduled cron: hourly (0 * * * *)', category: 'infra', source: 'D1 d1_usage_daily (scheduled invocations)', ev: { readable: usage.ok, lastSuccessTs: hourly, lastAttemptTs: hourly, expectedMs: H, graceMs: 30 * 60e3 } });
  add({ id: 'cron_daily', name: 'Scheduled cron: daily 07:00 + GLM hours', category: 'infra', source: 'D1 d1_usage_daily (scheduled invocations)', ev: { readable: usage.ok, lastSuccessTs: dailyCron, lastAttemptTs: dailyCron, expectedMs: D, graceMs: H } });
  const lastCall = ledger.rows[0];
  add({ id: 'glm_provider', name: 'GLM inference provider (Workers AI)', category: 'infra', source: 'D1 sv2_ai_neurons (latest model call)',
    ev: { enabled: flag(env, 'GLM_INFERENCE_ENABLED'), readable: ledger.ok, lastSuccessTs: (() => { const ok = ledger.rows.find((r) => r.status === 'ok' || r.status === 'invalid_output'); return ok ? n(ok.reserved_ts) : null; })(),
      lastAttemptTs: lastCall ? n(lastCall.reserved_ts) : null, lastAttemptOk: lastCall ? (lastCall.status === 'ok' || lastCall.status === 'invalid_output') : null, expectedMs: D, graceMs: 2 * H },
    why: (c) => lastCall && lastCall.status && lastCall.status !== 'ok' ? `${c.why} (latest call: ${lastCall.status})` : c.why });

  const usageRows = usage.ok ? usage.rows : [];
  return {
    ok: true, version: OPS_HEALTH_VERSION, generated_ts: now, cache_s: 300,
    functions: fns,
    summary: Object.fromEntries(['total', ...OPS_STATUSES].map((s) => [s, s === 'total' ? fns.length : fns.filter((f) => f.status === s).length])),
    usage: {
      d1: usage.ok ? d1UsageBlock(usageRows, chainRuns, { now, readStop, queryCeiling }) : { available: false, reason: 'd1_usage_daily unreadable: ' + usage.error },
      glm: ledger.ok && glm.ok ? glmUsageModel(ledger.rows, glmRuns, { budget: glmBudget, now }) : { available: false, reason: 'GLM ledger unreadable' },
      worker: await workerAnalytics(env, { now, fetchImpl }),
    },
    read_errors: failed.map((r) => r.error),
  };
}
