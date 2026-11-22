// D1 storage of the CMC integration (migration 0034): normalised snapshots and the daily credit ledger.
// Every query is bounded (index lookups, LIMIT, at most 31 x endpoints usage rows) and touches only cmc_* tables.

export const CMC_RETENTION_MS = 30 * 24 * 3600e3;
const PRUNE_EVERY_MS = 3600e3;
let lastPrune = 0;
export function resetCmcStoreState() { lastPrune = 0; }

export const utcDay = (ts) => new Date(ts).toISOString().slice(0, 10);
export const monthStart = (ts) => utcDay(ts).slice(0, 8) + '01';

export async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const SNAP_COLS = 'id, dataset, endpoint, fetched_ts, observed_ts, cmc_timestamp, credits, status, issues_json, payload_json, payload_hash, norm_version, client_version, git_sha, correlation_id';
function parseSnap(r) {
  if (!r) return null;
  let value = null, issues = [];
  try { value = JSON.parse(r.payload_json); } catch { value = null; }
  try { issues = JSON.parse(r.issues_json || '[]'); } catch { issues = []; }
  return { ...r, value, issues, payload_json: undefined, issues_json: undefined };
}

export async function latestSnapshot(db, dataset) {
  const r = await db.prepare(`SELECT ${SNAP_COLS} FROM cmc_snapshots WHERE dataset = ? ORDER BY fetched_ts DESC LIMIT 1`).bind(dataset).first();
  return parseSnap(r);
}

// As-of read for research: the newest snapshot of a dataset fetched at or before ts (no look-ahead).
export async function snapshotAsOf(db, dataset, ts) {
  const r = await db.prepare(`SELECT ${SNAP_COLS} FROM cmc_snapshots WHERE dataset = ? AND fetched_ts <= ? ORDER BY fetched_ts DESC LIMIT 1`).bind(dataset, ts).first();
  return parseSnap(r);
}

export async function latestSnapshotTimes(db) {
  // One row per dataset via the (dataset, fetched_ts) index: MAX per group, bounded by the number of datasets.
  const r = await db.prepare('SELECT dataset, MAX(fetched_ts) AS fetched_ts, COUNT(*) AS n FROM cmc_snapshots WHERE fetched_ts >= ? GROUP BY dataset ORDER BY dataset LIMIT 50')
    .bind(Date.now() - CMC_RETENTION_MS).all();
  return (r && r.results) || [];
}

export async function putSnapshot(db, { dataset, endpoint, fetchedTs, observedTs, cmcTimestamp, credits, issues, value, normVersion, clientVersion, gitSha, correlationId }) {
  const payload = JSON.stringify(value);
  const hash = await sha256Hex(payload);
  await db.prepare('INSERT INTO cmc_snapshots (dataset, endpoint, fetched_ts, observed_ts, cmc_timestamp, credits, status, issues_json, payload_json, payload_hash, norm_version, client_version, git_sha, correlation_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .bind(dataset, endpoint, fetchedTs, observedTs ?? null, cmcTimestamp ?? null, credits || 0, 'ok', JSON.stringify((issues || []).slice(0, 50)), payload, hash,
      normVersion, clientVersion, gitSha ?? null, correlationId ?? null).run();
  return hash;
}

export async function pruneSnapshots(db, now = Date.now()) {
  if (now - lastPrune < PRUNE_EVERY_MS) return { pruned: false };
  lastPrune = now;
  await db.prepare('DELETE FROM cmc_snapshots WHERE id IN (SELECT id FROM cmc_snapshots WHERE fetched_ts < ? ORDER BY id LIMIT 500)').bind(now - CMC_RETENTION_MS).run();
  return { pruned: true };
}

export async function recordUsage(db, { endpoint, credits = 0, ok = true, rate_limited = false, ts = Date.now() }) {
  await db.prepare(`INSERT INTO cmc_usage_daily (day, endpoint, calls, credits, errors, rate_limited, updated_ts) VALUES (?, ?, 1, ?, ?, ?, ?)
    ON CONFLICT(day, endpoint) DO UPDATE SET calls = calls + 1, credits = credits + excluded.credits, errors = errors + excluded.errors,
    rate_limited = rate_limited + excluded.rate_limited, updated_ts = excluded.updated_ts`)
    .bind(utcDay(ts), endpoint, credits, ok ? 0 : 1, rate_limited ? 1 : 0, ts).run();
}

export async function readUsage(db, now = Date.now()) {
  const r = await db.prepare('SELECT day, endpoint, calls, credits, errors, rate_limited FROM cmc_usage_daily WHERE day >= ? ORDER BY day DESC, endpoint LIMIT 400')
    .bind(monthStart(now)).all();
  const rows = (r && r.results) || [];
  const today = utcDay(now);
  const sum = (xs, k) => xs.reduce((s, x) => s + (Number(x[k]) || 0), 0);
  const t = rows.filter((x) => x.day === today);
  const byEndpoint = {};
  for (const x of rows) { const e = byEndpoint[x.endpoint] || (byEndpoint[x.endpoint] = { calls: 0, credits: 0, errors: 0, rate_limited: 0 }); for (const k of ['calls', 'credits', 'errors', 'rate_limited']) e[k] += Number(x[k]) || 0; }
  return { day: today, month_start: monthStart(now),
    today: { calls: sum(t, 'calls'), credits: sum(t, 'credits'), errors: sum(t, 'errors'), rate_limited: sum(t, 'rate_limited') },
    month: { calls: sum(rows, 'calls'), credits: sum(rows, 'credits'), errors: sum(rows, 'errors'), rate_limited: sum(rows, 'rate_limited') },
    by_endpoint_month: byEndpoint, rows };
}

// Budget object for cmcRequest: check() fails closed when the ledger cannot be read.
export function d1Budget(db, now = () => Date.now()) {
  return {
    async check(est, cfg) {
      let u;
      try { u = await readUsage(db, now()); } catch (e) { return { ok: false, error: 'budget_unavailable', message: 'credit ledger unreadable (migration 0034 applied?)' }; }
      if (u.today.credits + est > cfg.daily_credit_cap) return { ok: false, error: 'budget_exhausted', message: `daily credit ceiling ${cfg.daily_credit_cap} reached (${u.today.credits} used)` };
      if (u.month.credits + est > cfg.monthly_credit_cap) return { ok: false, error: 'budget_exhausted', message: `monthly credit ceiling ${cfg.monthly_credit_cap} reached (${u.month.credits} used)` };
      return { ok: true, usage: u };
    },
    async record(ev) { await recordUsage(db, ev); },
  };
}
