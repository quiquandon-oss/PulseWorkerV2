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

export const SNAP_COLS = 'id, dataset, endpoint, fetched_ts, observed_ts, cmc_timestamp, credits, status, issues_json, payload_json, payload_hash, norm_version, client_version, git_sha, correlation_id';
export function parseSnap(r) {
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

// ---- Credit ledger (cmc_credit_budget, authoritative) ----
const monthOf = (ts) => utcDay(ts).slice(0, 7);

// ONE statement: insert-or-increment today's reservation only if today's total and the month's total stay within the ceilings.
// D1 executes statements one at a time on its primary, so two isolates can never both pass a check that only one fits:
// the second statement sees the first one's increment. meta.changes === 1 <=> reserved.
export async function reserveCredits(db, est, { daily_credit_cap, monthly_credit_cap }, now = Date.now()) {
  if (!(est > 0)) return { ok: true, token: null };
  const day = utcDay(now), month = monthOf(now);
  const r = await db.prepare(`INSERT INTO cmc_credit_budget (day, month, reserved, updated_ts)
    SELECT ?, ?, ?, ?
    WHERE COALESCE((SELECT reserved FROM cmc_credit_budget WHERE day = ?), 0) + ? <= ?
      AND COALESCE((SELECT SUM(reserved) FROM cmc_credit_budget WHERE month = ?), 0) + ? <= ?
    ON CONFLICT(day) DO UPDATE SET reserved = reserved + excluded.reserved, updated_ts = excluded.updated_ts`)
    .bind(day, month, est, now, day, est, daily_credit_cap, month, est, monthly_credit_cap).run();
  const changes = Number(r && r.meta && r.meta.changes);
  if (changes === 1) return { ok: true, token: { day, est } };
  if (!Number.isFinite(changes)) throw new Error('reservation result unreadable');
  return { ok: false, error: 'budget_exhausted', message: `credit ceiling reached (daily ${daily_credit_cap}, monthly ${monthly_credit_cap}; this request needs up to ${est})` };
}

// Settlement and usage statistics in ONE transaction (D1 batch). Known cost: reserved += actual - est. Unknown cost: the
// estimate stays reserved and is counted as unknown. Throws if the reservation row is missing or the write fails (the
// client then fails closed).
export async function settleCredits(db, token, { endpoint, credits = 0, known = true, ok = true, rate_limited = false, ts = Date.now() }) {
  const stmts = [];
  if (token) {
    const actual = known ? credits : 0;
    stmts.push(db.prepare('UPDATE cmc_credit_budget SET reserved = reserved - ? + ?, actual = actual + ?, unknown = unknown + ?, attempts = attempts + 1, updated_ts = ? WHERE day = ?')
      .bind(token.est, known ? credits : token.est, actual, known ? 0 : token.est, ts, token.day));
  }
  stmts.push(db.prepare(`INSERT INTO cmc_usage_daily (day, endpoint, calls, credits, errors, rate_limited, updated_ts) VALUES (?, ?, 1, ?, ?, ?, ?)
    ON CONFLICT(day, endpoint) DO UPDATE SET calls = calls + 1, credits = credits + excluded.credits, errors = errors + excluded.errors,
    rate_limited = rate_limited + excluded.rate_limited, updated_ts = excluded.updated_ts`)
    .bind(token ? token.day : utcDay(ts), endpoint, known ? credits : 0, ok ? 0 : 1, rate_limited ? 1 : 0, ts));
  const out = await db.batch(stmts);
  if (token && !(out && out[0] && out[0].meta && Number(out[0].meta.changes) === 1)) throw new Error('reservation row missing at settlement');
}

export function d1Budget(db, now = () => Date.now()) {
  return {
    reserve: (est, cfg) => reserveCredits(db, est, cfg, now()),
    settle: (token, ev) => settleCredits(db, token, ev),
  };
}

export async function readUsage(db, now = Date.now()) {
  const [u, b] = await Promise.all([
    db.prepare('SELECT day, endpoint, calls, credits, errors, rate_limited FROM cmc_usage_daily WHERE day >= ? ORDER BY day DESC, endpoint LIMIT 400').bind(monthStart(now)).all(),
    db.prepare('SELECT day, reserved, actual, unknown, attempts FROM cmc_credit_budget WHERE month = ? ORDER BY day DESC LIMIT 31').bind(monthOf(now)).all(),
  ]);
  const rows = (u && u.results) || [], brows = (b && b.results) || [];
  const today = utcDay(now);
  const sum = (xs, k) => xs.reduce((s, x) => s + (Number(x[k]) || 0), 0);
  const t = rows.filter((x) => x.day === today), bt = brows.filter((x) => x.day === today);
  const byEndpoint = {};
  for (const x of rows) { const e = byEndpoint[x.endpoint] || (byEndpoint[x.endpoint] = { calls: 0, credits: 0, errors: 0, rate_limited: 0 }); for (const k of ['calls', 'credits', 'errors', 'rate_limited']) e[k] += Number(x[k]) || 0; }
  return { day: today, month_start: monthStart(now),
    budget: { today: { reserved: sum(bt, 'reserved'), actual: sum(bt, 'actual'), unknown: sum(bt, 'unknown') },
      month: { reserved: sum(brows, 'reserved'), actual: sum(brows, 'actual'), unknown: sum(brows, 'unknown') } },
    today: { calls: sum(t, 'calls'), credits: sum(bt, 'reserved'), actual_credits: sum(t, 'credits'), errors: sum(t, 'errors'), rate_limited: sum(t, 'rate_limited') },
    month: { calls: sum(rows, 'calls'), credits: sum(brows, 'reserved'), actual_credits: sum(rows, 'credits'), errors: sum(rows, 'errors'), rate_limited: sum(rows, 'rate_limited') },
    by_endpoint_month: byEndpoint, rows };
}
