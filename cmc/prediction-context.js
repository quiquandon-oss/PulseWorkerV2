// Existing CryptoPulse prediction context for the CMC view. READ-ONLY and display-only: nothing here is written, and nothing
// here feeds a prediction, selection, calibration or GLM decision. Each model keeps its own reading (no blending, no vote), so
// disagreement between models stays visible.
//
// Reads per request (uncached; the route caches the assembled result):
//   k-NN baseline rows: <= 16 rows from each of predictions / eth_predictions / link_predictions (reverse rowid, horizon 24)
//   TimesFM 2.5:        <= 6 rows per coin from experiment_4_timesfm via its (coin, horizon_hours, ts) index
//   Chronos-2:          the existing memoised ledger download (glm/adapters.js fetchChronosLedger), BTC 24 h only
// Each read is isolated: a missing table or failed read makes only that model "unavailable".

export const CMC_PRED_TABLES = Object.freeze({
  BTC: { table: 'predictions', price: 'btc_price_at_prediction' },
  ETH: { table: 'eth_predictions', price: 'eth_price_at_prediction' },
  LINK: { table: 'link_predictions', price: 'link_price_at_prediction' },
});

async function safeAll(db, sql, binds) {
  try { const r = await db.prepare(sql).bind(...binds).all(); return { ok: true, rows: (r && r.results) || [] }; }
  catch (e) { return { ok: false, rows: [], error: String((e && e.message) || e).slice(0, 120) }; }
}
const dir = (p) => (p == null ? null : p > 0.5 ? 'UP' : p < 0.5 ? 'DOWN' : 'NEUTRAL');

export async function readKnn(db, coin) {
  const t = CMC_PRED_TABLES[coin];
  const q = await safeAll(db, `SELECT id, ts, target_ts, horizon_hours, p_up, calibrated_p_up, ${t.price} AS price_at_prediction, realized_up, realized_return, resolved_ts FROM ${t.table} WHERE horizon_hours = 24 ORDER BY rowid DESC LIMIT 16`, []);
  if (!q.ok) return { available: false, error: q.error };
  const rows = q.rows.slice().sort((a, b) => b.ts - a.ts);
  const latest = rows[0] || null;
  const resolved = rows.find((r) => r.realized_up != null) || null;
  const shape = (r) => r && ({ id: r.id, ts: r.ts, target_ts: r.target_ts, p_up: r.p_up, calibrated_p_up: r.calibrated_p_up ?? null, direction: dir(r.p_up),
    price_at_prediction: r.price_at_prediction, realized_up: r.realized_up, realized_return_pct: r.realized_return, resolved_ts: r.resolved_ts });
  return { available: !!latest, model: 'k-NN baseline (production predictions table)', table: t.table,
    note: 'Baseline row as stored. The forecast served to users may differ (variant selection, and for BTC 24 h the bounded GLM adjustment).',
    latest: shape(latest), latest_resolved: shape(resolved) };
}

export async function readTimesfm(db, coin) {
  const q = await safeAll(db, 'SELECT id, ts, target_ts, price_at_prediction, forecast_price, predicted_return_pct, direction, model_version, actual_direction, correct, resolved_ts FROM experiment_4_timesfm WHERE coin = ? AND horizon_hours = 24 ORDER BY ts DESC LIMIT 6', [coin]);
  if (!q.ok) return { available: false, error: q.error };
  const latest = q.rows[0] || null;
  return { available: !!latest, model: 'TimesFM 2.5 (exp004, GitHub Actions)', latest: latest && { id: latest.id, ts: latest.ts, target_ts: latest.target_ts,
    predicted_return_pct: latest.predicted_return_pct, direction: latest.direction, model_version: latest.model_version },
    latest_resolved: (() => { const r = q.rows.find((x) => x.resolved_ts != null); return r ? { id: r.id, ts: r.ts, direction: r.direction, actual_direction: r.actual_direction, correct: r.correct } : null; })() };
}

export function chronosFromLedger(ledger, coin, now) {
  if (coin !== 'BTC') return { available: false, error: 'Chronos-2 forecasts BTC only' };
  if (!ledger || ledger.format !== 'exp008-chronos-ledger-v1' || !Array.isArray(ledger.forecasts)) return { available: false, error: 'ledger unavailable' };
  const fs = ledger.forecasts.filter((f) => f && f.coin === 'BTC' && Number(f.horizon_hours) === 24 && Number.isFinite(f.issued_ts) && f.issued_ts <= now)
    .sort((a, b) => b.issued_ts - a.issued_ts);
  const l = fs[0];
  if (!l) return { available: false, error: 'no BTC 24 h forecast in the ledger' };
  return { available: true, model: 'Chronos-2 (exp008, GitHub Actions)', latest: { id: l.id, ts: l.issued_ts, target_ts: l.target_ts,
    predicted_return_pct: l.predicted_return_pct ?? null, direction: l.direction ?? null, model_revision: l.model_revision_resolved ?? l.model_revision ?? null } };
}

export async function readPredictionContext(db, { now = Date.now(), chronosLedger = null } = {}) {
  const out = {};
  for (const coin of Object.keys(CMC_PRED_TABLES)) {
    const [knn, tfm] = await Promise.all([readKnn(db, coin), readTimesfm(db, coin)]);
    out[coin] = { knn, timesfm: tfm, chronos: chronosFromLedger(chronosLedger, coin, now) };
  }
  return out;
}

// Cross-source check of one RESOLVED k-NN window: CryptoPulse's realised return (its own price source) vs the CMC aggregate
// return over the same [ts, target_ts] window. The outcome (hit/miss) is CryptoPulse's own realized_up; CMC is an independent
// observation of the same window. One window per coin: no accuracy claim can be made from it.
export function windowCheck(resolved, cmcPoints, toleranceMs = 30 * 60e3) {
  if (!resolved || !Array.isArray(cmcPoints) || !cmcPoints.length) return { available: false };
  const near = (t) => { let best = null; for (const p of cmcPoints) { const d = Math.abs(p.ts - t); if (d <= toleranceMs && (!best || d < best.d)) best = { p, d }; } return best && best.p; };
  const a = near(resolved.ts), b = near(resolved.target_ts);
  if (!a || !b) return { available: false, reason: 'no CMC quote within 30 min of both window ends' };
  const cmcRet = (b.price / a.price - 1) * 100;
  const cpRet = resolved.realized_return_pct;
  const predicted = resolved.direction;
  return { available: true, window: { start_ts: resolved.ts, end_ts: resolved.target_ts }, cmc_start: { ts: a.ts, price: a.price }, cmc_end: { ts: b.ts, price: b.price },
    cmc_return_pct: Math.round(cmcRet * 100) / 100, cryptopulse_return_pct: cpRet == null ? null : Math.round(cpRet * 100) / 100,
    source_gap_pp: cpRet == null ? null : Math.round((cpRet - cmcRet) * 100) / 100,
    predicted_direction: predicted,
    outcome_cryptopulse: resolved.realized_up == null || (predicted !== 'UP' && predicted !== 'DOWN') ? null : (predicted === 'UP') === (Number(resolved.realized_up) === 1) ? 'hit' : 'miss',
    cmc_direction: cmcRet > 0 ? 'UP' : cmcRet < 0 ? 'DOWN' : 'FLAT',
    sources_agree_on_direction: cpRet == null ? null : Math.sign(cpRet) === Math.sign(cmcRet) };
}
