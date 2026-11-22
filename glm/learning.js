// GLM decision learning: outcome feedback and bounded historical-experience retrieval
// (docs/TECHNICAL_INDICATORS_AND_GLM_LEARNING.md §5). Operational learning only: resolved past decisions are given to GLM
// as context. Nothing here retrains a model, changes a weight, a threshold, a calibration or model selection, and nothing
// rewrites a decision-time record (glm_runs / glm_signals are read only; outcomes go to glm_decision_outcomes).
//
// Leakage rules: an outcome is used only when the authoritative prediction it links to resolved at or before the cutoff
// of the run that uses it (resolved_ts <= cutoff); a decision can never see its own outcome (that resolves after its
// own cutoff by construction). Learning items are AI-derived context: they never count as corroboration (signal.js).

export const GLM_LEARN_VERSION = 'glm-learn-1';
export const GLM_LEARN_LIMITS = Object.freeze({
  pendingLookbackMs: 21 * 24 * 3600e3,  // decisions older than this are not resolved any more (bounded queue)
  minAgeMs: 24 * 3600e3,                // a 24 h decision cannot resolve before cutoff + 24 h
  unresolvableAfterMs: 30 * 3600e3,     // no resolved prediction 30 h after the validity window closed -> unresolvable
  pendingBatch: 12,
  predictionRows: 200,
  retrieveRows: 60,
  examples: 4,
  sample: Object.freeze({ insufficient: 5, usable: 10 }),   // < 5 insufficient, < 10 limited, >= 10 usable (never "reliable")
});
const H = 3600e3;

export function sampleLabel(n) {
  return n <= 0 ? 'none' : n < GLM_LEARN_LIMITS.sample.insufficient ? 'insufficient' : n < GLM_LEARN_LIMITS.sample.usable ? 'limited' : 'usable';
}

// Decision-time technical labels used for similarity (primary timeframe snapshot), or null.
export function decisionFeatures(snapshot) {
  if (!snapshot || !snapshot.interpretation) return null;
  const it = snapshot.interpretation;
  return { timeframe: snapshot.timeframe, snapshot_id: snapshot.snapshot_id, hash: snapshot.hash,
    trend: it.trend?.direction ?? 'unavailable', momentum: it.momentum?.state ?? 'unavailable',
    volatility: it.volatility?.regime ?? 'unclassified', agreement: it.agreement?.state ?? 'unavailable',
    bollinger: it.bollinger?.width_state ?? 'unclassified' };
}

function jparse(s, d = null) { if (s == null) return d; try { return JSON.parse(s); } catch { return d; } }

// Pure: evaluate one decision against the predictions read (ascending ts). Returns an outcome row, or null while pending.
export function evaluateDecision({ sig, preds, adjByTs = new Map(), features = null, cutoff, nowTs }) {
  const inWin = preds.filter((p) => Number(p.ts) >= Number(sig.valid_from_ts) && Number(p.ts) < Number(sig.valid_until_ts));
  const p = inWin[0] || null;
  const resolved = p && p.resolved_ts != null && Number(p.resolved_ts) <= cutoff && (Number(p.realized_up) === 0 || Number(p.realized_up) === 1);
  const base = {
    signal_id: sig.signal_id, run_id: sig.run_id, asset: 'BTC', horizon_hours: 24, decision_cutoff_ts: Number(sig.decision_cutoff_ts),
    proposed_direction: sig.proposed_direction ?? null, proposed_strength: sig.proposed_strength ?? null, direction: sig.direction, eligibility: sig.eligibility,
    trend: features?.trend ?? null, momentum: features?.momentum ?? null, volatility: features?.volatility ?? null, agreement: features?.agreement ?? null,
    technical_timeframe: features?.timeframe ?? null, technical_snapshot_id: features?.snapshot_id ?? null,
    features_json: JSON.stringify(features || {}), eval_version: GLM_LEARN_VERSION, evaluated_ts: nowTs,
  };
  if (!resolved) {
    if (cutoff - Number(sig.valid_until_ts) >= GLM_LEARN_LIMITS.unresolvableAfterMs) {
      return { ...base, outcome_status: 'unresolvable', outcome_prediction_id: p ? p.id : null, outcome_prediction_ts: p ? Number(p.ts) : null,
        realized_up: null, resolved_ts: cutoff, evaluation: 'unresolvable', technical_alignment: 'unavailable',
        baseline_p_up: null, applied: null, final_p_up: null, final_correct: null };
    }
    return null;
  }
  const up = Number(p.realized_up) === 1;
  const pd = sig.proposed_direction;
  const evaluation = pd === 'UP' || pd === 'DOWN' ? ((pd === 'UP') === up ? 'correct' : 'incorrect') : 'neutral';
  const t = features?.trend;
  const technical_alignment = t === 'bullish' || t === 'bearish' ? ((t === 'bullish') === up ? 'supported' : 'contradicted')
    : t === 'mixed' || t === 'neutral' ? 'neutral' : 'unavailable';
  const a = adjByTs.get(Number(p.ts)) || null;
  const fin = a && Number.isFinite(Number(a.final_p_up)) ? Number(a.final_p_up) : null;
  return { ...base, outcome_status: 'resolved', outcome_prediction_id: p.id, outcome_prediction_ts: Number(p.ts), realized_up: up ? 1 : 0,
    resolved_ts: Number(p.resolved_ts), evaluation, technical_alignment,
    baseline_p_up: a ? Number(a.baseline_p_up) : null, applied: a ? Number(a.applied) : null, final_p_up: fin,
    final_correct: fin == null || fin === 0.5 ? null : (fin > 0.5) === up ? 1 : 0 };
}

const OUT_COLS = ['signal_id', 'run_id', 'asset', 'horizon_hours', 'decision_cutoff_ts', 'proposed_direction', 'proposed_strength', 'direction', 'eligibility',
  'outcome_status', 'outcome_prediction_id', 'outcome_prediction_ts', 'realized_up', 'resolved_ts', 'evaluation', 'technical_alignment', 'trend', 'momentum',
  'volatility', 'agreement', 'technical_timeframe', 'technical_snapshot_id', 'baseline_p_up', 'applied', 'final_p_up', 'final_correct', 'features_json',
  'eval_version', 'evaluated_ts'];
export function outcomeInsert(db, row) {
  return db.prepare(`INSERT OR IGNORE INTO glm_decision_outcomes (${OUT_COLS.join(', ')}) VALUES (${OUT_COLS.map(() => '?').join(',')})`)
    .bind(...OUT_COLS.map((k) => (row[k] === undefined ? null : row[k])));
}

// Similarity of a past decision to the current conditions (higher = closer). Weights are documented, not tuned.
export function similarity(o, cur) {
  if (!cur) return 0;
  return (o.trend === cur.trend ? 3 : 0) + (o.volatility === cur.volatility ? 2 : 0) + (o.agreement === cur.agreement ? 2 : 0) + (o.momentum === cur.momentum ? 1 : 0);
}

const tally = (rows) => {
  const d = rows.filter((r) => r.evaluation === 'correct' || r.evaluation === 'incorrect');
  const correct = d.filter((r) => r.evaluation === 'correct').length;
  return { n: d.length, correct, incorrect: d.length - correct, sample: sampleLabel(d.length) };
};
const minute = (ts) => new Date(Number(ts)).toISOString().slice(0, 16) + 'Z';

// Pure: the learning context for the package (bounded examples + cohort statistics with sample labels).
export function buildLearningContext(outcomes, cur, cutoff) {
  const usable = outcomes.filter((o) => o.outcome_status === 'resolved' && Number(o.resolved_ts) <= cutoff && Number(o.decision_cutoff_ts) < cutoff);
  const cohort = cur ? usable.filter((o) => o.trend === cur.trend && o.volatility === cur.volatility) : [];
  const agree = cur ? usable.filter((o) => o.agreement === cur.agreement) : [];
  const ranked = [...usable].sort((a, b) => similarity(b, cur) - similarity(a, cur) || Number(b.decision_cutoff_ts) - Number(a.decision_cutoff_ts))
    .slice(0, GLM_LEARN_LIMITS.examples);
  const primary = tally(cohort);
  return {
    current_conditions: cur ? { timeframe: cur.timeframe, trend: cur.trend, momentum: cur.momentum, volatility: cur.volatility, agreement: cur.agreement } : null,
    overall: { ...tally(usable), resolved: usable.length, neutral: usable.filter((o) => o.evaluation === 'neutral').length },
    same_trend_and_volatility: primary,
    same_indicator_agreement: tally(agree),
    technical_trend_vs_outcome: { supported: usable.filter((o) => o.technical_alignment === 'supported').length,
      contradicted: usable.filter((o) => o.technical_alignment === 'contradicted').length },
    examples: ranked.map((o) => ({ decided: minute(o.decision_cutoff_ts), trend: o.trend, momentum: o.momentum, volatility: o.volatility, agreement: o.agreement,
      glm_direction: o.proposed_direction, glm_strength: o.proposed_strength, eligibility: o.eligibility, outcome: Number(o.realized_up) === 1 ? 'UP' : 'DOWN',
      evaluation: o.evaluation, applied_adjustment: o.applied ?? null })),
    example_signal_ids: ranked.map((o) => o.signal_id),
    sample: cur ? primary.sample : sampleLabel(tally(usable).n),
    latest_resolved_ts: usable.length ? Math.max(...usable.map((o) => Number(o.resolved_ts))) : null,
    limitations: ['resolved BTC 24 h decisions only, outcome = first production prediction each decision could influence',
      'below 10 directional decisions a cohort is not evidence of reliability'],
  };
}

// Run-time step (inside a GLM run): resolve due decisions, read the resolved history, build the context. At most three
// D1 calls (read batch, context batch when something is due, one write batch). Never throws; a missing table makes
// learning unavailable and the run continues without it.
export async function glmLearningPrepare(db, cutoff, cur, { nowTs = Date.now() } = {}) {
  const usage = { d1_calls: 0, d1_rows_read: 0, d1_rows_written: 0 };
  const L = GLM_LEARN_LIMITS;
  try {
    usage.d1_calls += 1;
    const [pend, preds, outs] = await db.batch([
      db.prepare(`SELECT s.signal_id, s.run_id, s.decision_cutoff_ts, s.valid_from_ts, s.valid_until_ts, s.direction, s.strength, s.eligibility,
          s.proposed_direction, s.proposed_strength FROM glm_signals s
        WHERE s.asset = 'BTC' AND s.horizon_hours = 24 AND s.decision_cutoff_ts >= ? AND s.decision_cutoff_ts <= ? AND s.proposed_direction IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM glm_decision_outcomes o WHERE o.signal_id = s.signal_id)
        ORDER BY s.decision_cutoff_ts ASC LIMIT ${L.pendingBatch}`).bind(cutoff - L.pendingLookbackMs, cutoff - L.minAgeMs),
      db.prepare(`SELECT id, ts, target_ts, realized_up, resolved_ts FROM predictions WHERE horizon_hours = 24 AND ts >= ? AND ts <= ? ORDER BY ts ASC LIMIT ${L.predictionRows}`)
        .bind(cutoff - L.pendingLookbackMs, cutoff),
      db.prepare(`SELECT * FROM glm_decision_outcomes WHERE asset = 'BTC' AND horizon_hours = 24 AND resolved_ts <= ? ORDER BY resolved_ts DESC LIMIT ${L.retrieveRows}`).bind(cutoff),
    ]);
    for (const r of [pend, preds, outs]) usage.d1_rows_read += Number(r?.meta?.rows_read ?? (r?.results || []).length) || 0;
    const pending = pend.results || [];
    let fresh = [];
    if (pending.length) {
      const runIds = [...new Set(pending.map((s) => s.run_id))];
      usage.d1_calls += 1;
      const [runs, adjs] = await db.batch([
        db.prepare(`SELECT run_id, usage_json FROM glm_runs WHERE run_id IN (${runIds.map(() => '?').join(',')})`).bind(...runIds),
        db.prepare(`SELECT prediction_ts, signal_id, baseline_p_up, applied, final_p_up FROM glm_adjustments WHERE coin = 'BTC' AND horizon_hours = 24
          AND prediction_ts >= ? AND prediction_ts <= ? ORDER BY prediction_ts ASC LIMIT ${L.predictionRows}`).bind(cutoff - L.pendingLookbackMs, cutoff),
      ]);
      for (const r of [runs, adjs]) usage.d1_rows_read += Number(r?.meta?.rows_read ?? (r?.results || []).length) || 0;
      const ctxByRun = new Map((runs.results || []).map((r) => [r.run_id, jparse(r.usage_json, {})?.decision_context || null]));
      const adjByTs = new Map((adjs.results || []).map((a) => [Number(a.prediction_ts), a]));
      for (const sig of pending) {
        const ctx = ctxByRun.get(sig.run_id);
        const row = evaluateDecision({ sig, preds: preds.results || [], adjByTs, features: ctx?.technical?.features || null, cutoff, nowTs });
        if (row) fresh.push(row);
      }
      if (fresh.length) {
        usage.d1_calls += 1;
        await db.batch(fresh.map((r) => outcomeInsert(db, r)));
        usage.d1_rows_written += fresh.length;
      }
    }
    const seen = new Set((outs.results || []).map((o) => o.signal_id));
    const all = [...(outs.results || []), ...fresh.filter((o) => !seen.has(o.signal_id))];
    return { available: true, context: buildLearningContext(all, cur, cutoff), resolved_now: fresh.map((r) => r.signal_id), pending: pending.length - fresh.length, usage };
  } catch (e) {
    return { available: false, error: String((e && e.message) || e).slice(0, 160), context: null, resolved_now: [], usage };
  }
}

// ---------- read-only API ----------

const DIR_EVALS = (rows) => rows.filter((r) => r.evaluation === 'correct' || r.evaluation === 'incorrect');
function groupStats(rows, keyFn) {
  const m = {};
  for (const r of DIR_EVALS(rows)) { const k = keyFn(r); (m[k] = m[k] || []).push(r); }
  return Object.fromEntries(Object.entries(m).map(([k, v]) => {
    const c = v.filter((r) => r.evaluation === 'correct').length;
    return [k, { n: v.length, correct: c, incorrect: v.length - c, accuracy: v.length ? Math.round((c / v.length) * 1e4) / 1e4 : null, sample: sampleLabel(v.length) }];
  }));
}

export async function glmLearningSummary(env, { limit = 30, nowTs = Date.now() } = {}) {
  const db = env.DB;
  const [outs, unres] = await db.batch([
    db.prepare(`SELECT * FROM glm_decision_outcomes WHERE asset = 'BTC' AND horizon_hours = 24 ORDER BY resolved_ts DESC LIMIT 200`),
    db.prepare(`SELECT s.signal_id, s.run_id, s.decision_cutoff_ts, s.valid_until_ts, s.direction, s.eligibility, s.proposed_direction, s.proposed_strength FROM glm_signals s
      WHERE s.asset = 'BTC' AND s.horizon_hours = 24 AND s.decision_cutoff_ts >= ? AND s.proposed_direction IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM glm_decision_outcomes o WHERE o.signal_id = s.signal_id) ORDER BY s.decision_cutoff_ts DESC LIMIT 50`).bind(nowTs - 60 * 24 * H),
  ]);
  const rows = (outs.results || []).map((r) => ({ ...r, features: jparse(r.features_json, {}), features_json: undefined }));
  const d = DIR_EVALS(rows);
  const c = d.filter((r) => r.evaluation === 'correct').length;
  return {
    eval_version: GLM_LEARN_VERSION, scope: 'BTC 24 h (GLM scope); ETH and LINK are outside GLM scope: no decisions exist',
    overall: { resolved: rows.filter((r) => r.outcome_status === 'resolved').length, directional: d.length, correct: c, incorrect: d.length - c,
      neutral: rows.filter((r) => r.evaluation === 'neutral').length, unresolvable: rows.filter((r) => r.outcome_status === 'unresolvable').length,
      accuracy: d.length ? Math.round((c / d.length) * 1e4) / 1e4 : null, sample: sampleLabel(d.length) },
    by_asset_horizon: groupStats(rows, (r) => `${r.asset}:${r.horizon_hours}`),
    by_trend_volatility: groupStats(rows, (r) => `${r.trend || 'unavailable'}|${r.volatility || 'unavailable'}`),
    by_agreement: groupStats(rows, (r) => r.agreement || 'unavailable'),
    by_direction: groupStats(rows, (r) => r.proposed_direction || 'none'),
    by_eligibility: groupStats(rows, (r) => r.eligibility),
    technical_trend_vs_outcome: { supported: rows.filter((r) => r.technical_alignment === 'supported').length,
      contradicted: rows.filter((r) => r.technical_alignment === 'contradicted').length, neutral: rows.filter((r) => r.technical_alignment === 'neutral').length,
      unavailable: rows.filter((r) => r.technical_alignment === 'unavailable').length },
    freshness: { latest_evaluated_ts: rows.length ? Math.max(...rows.map((r) => Number(r.evaluated_ts))) : null,
      latest_resolved_ts: rows.length ? Math.max(...rows.map((r) => Number(r.resolved_ts))) : null },
    unresolved: { count: (unres.results || []).length, count_is_capped_at: 50, decisions: (unres.results || []).slice(0, limit) },
    recent: rows.slice(0, limit),
    note: 'Resolved outcomes are linked after resolution only and never used as decision-time inputs. Below 10 directional decisions a group is not evidence of reliability.',
  };
}

// Drill-down: final V2 result -> baseline -> technical snapshot -> inputs -> learning used -> interpretation -> adjustment -> outcome.
export async function glmDecisionDetail(env, signalId) {
  const db = env.DB;
  const sig = await db.prepare('SELECT * FROM glm_signals WHERE signal_id = ?').bind(signalId).first();
  if (!sig) return null;
  const [run, adj, out] = await db.batch([
    db.prepare('SELECT run_id, decision_cutoff_ts, started_ts, finished_ts, status, reason, model, input_version, prompt_version, schema_version, rule_version, package_hash, n_items, n_excluded, input_refs_json, output_json, usage_json FROM glm_runs WHERE run_id = ?').bind(sig.run_id),
    db.prepare(`SELECT prediction_ts, baseline_p_up, baseline_source, chosen_variant, signal_status, would_apply, applied, cap, final_p_up, mode, reason FROM glm_adjustments
      WHERE coin = 'BTC' AND horizon_hours = 24 AND prediction_ts >= ? AND prediction_ts < ? ORDER BY prediction_ts ASC LIMIT 12`).bind(sig.valid_from_ts, sig.valid_until_ts),
    db.prepare('SELECT * FROM glm_decision_outcomes WHERE signal_id = ?').bind(signalId),
  ]).catch(async () => {
    // the outcome table may not exist yet: read the decision records without it
    const [r1, r2] = await db.batch([
      db.prepare('SELECT run_id, decision_cutoff_ts, started_ts, finished_ts, status, reason, model, input_version, prompt_version, schema_version, rule_version, package_hash, n_items, n_excluded, input_refs_json, output_json, usage_json FROM glm_runs WHERE run_id = ?').bind(sig.run_id),
      db.prepare(`SELECT prediction_ts, baseline_p_up, baseline_source, chosen_variant, signal_status, would_apply, applied, cap, final_p_up, mode, reason FROM glm_adjustments
        WHERE coin = 'BTC' AND horizon_hours = 24 AND prediction_ts >= ? AND prediction_ts < ? ORDER BY prediction_ts ASC LIMIT 12`).bind(sig.valid_from_ts, sig.valid_until_ts),
    ]);
    return [r1, r2, { results: [], unavailable: true }];
  });
  const r = (run.results || [])[0] || null;
  const usage = r ? jparse(r.usage_json, {}) : {};
  const output = r ? jparse(r.output_json) : null;
  const refs = r ? jparse(r.input_refs_json, []) : [];
  const o = (out.results || [])[0] || null;
  return {
    signal: { ...sig, reasons: jparse(sig.reasons_json, []), supporting_refs: jparse(sig.supporting_refs_json, []), contradicting_refs: jparse(sig.contradicting_refs_json, []),
      supporting_families: jparse(sig.supporting_families_json, []), contradicting_families: jparse(sig.contradicting_families_json, []),
      reasons_json: undefined, supporting_refs_json: undefined, contradicting_refs_json: undefined, supporting_families_json: undefined, contradicting_families_json: undefined },
    run: r ? { run_id: r.run_id, decision_cutoff_ts: r.decision_cutoff_ts, started_ts: r.started_ts, finished_ts: r.finished_ts, status: r.status, reason: r.reason,
      model: r.model, versions: { input: r.input_version, prompt: r.prompt_version, schema: r.schema_version, rule: r.rule_version }, package_hash: r.package_hash,
      n_items: r.n_items, n_excluded: r.n_excluded, input_refs_by_class: refs.reduce((m, x) => { m[x.class] = (m[x.class] || 0) + 1; return m; }, {}) } : null,
    baseline: usage.decision_context?.baseline ?? null,
    technical: usage.decision_context?.technical ?? null,
    learning_used: usage.decision_context?.learning ?? null,
    interpretation: output ? { status: output.status, horizon: (output.horizons || [])[0] || null, technical_assessment: output.technical_assessment ?? null,
      learning_assessment: output.learning_assessment ?? null, forecast_comparison: output.forecast_comparison ?? null, findings: output.findings || [],
      uncertainty: output.uncertainty ?? null, limitations: output.limitations || [] } : null,
    adjustments: adj.results || [],
    outcome: o ? { ...o, features: jparse(o.features_json, {}), features_json: undefined } : null,
    outcome_table: out.unavailable ? 'unavailable' : 'ok',
  };
}
