// QUI-16 regime scorecard and daily report (spec 7901f45d, v2 cc3819d3, v2.1 2dcddeb9; owner decision 2026-12-14).
// DESCRIPTIVE ONLY: it reads the ledger and reports. It never changes p_up, a cap, the guard or a direction, and it defines no
// pass/fail threshold. Owner-only route (bearer admin token, see V2_OPS_ROUTES in worker.js), never edge-cached.
//
// Pure functions over the rows (tested on the 14 Dec evidence extract) plus one bounded read in regimeScorecardRead().
//   population : BTC 24 h glm_adjustments rows (staging_probe excluded) from SCORECARD_POPULATION_START (first scheduled tick
//                after the regime lane deploy: 6254ec6, Deploy Worker run 47341006210; evidence accepted by ChatGPT e58a7904).
//   replay gate: every row must be reproduced by composeLanes() from its own lane row within 1e-9, else `unavailable`.
//   regime-only: replay with g = 0 and every non-regime lane term = 0 (counterfactual, not an observed served output).
//   cohorts    : primary = daily 09:00 origins (glm_regime.origin = 1, the guard's basis); secondary = all ticks (overlapping).
import { composeLanes, GLM_LANES_VERSION } from './lanes.js';
import { GLM_REGIME_VERSION, GLM_REGIME_GUARD } from './regime.js';

export const SCORECARD_VERSION = 'regime-scorecard-1';
export const SCORECARD_POPULATION_START = Date.UTC(2026, 11, 4, 15, 0, 0);
export const SCORECARD_LIMITS = Object.freeze({ rows: 3000, bootstrapB: 10000, defaultSeed: 7, replayTol: 1e-9, pClip: 1e-6, smallBin: 5 });
// Coverage and abstention: mutually exclusive, first match wins (spec v2.1 §A). Coverage = (no_flip_boundary_capped + applied) / ticks.
export const COVERAGE_CLASSES = Object.freeze(['unavailable', 'version_excluded', 'ineligible', 'conflict_unknown', 'transition',
  'neutral_or_mixed', 'direction_off', 'no_flip_boundary_capped', 'zero_applied_other', 'applied']);
export const BUCKETS = Object.freeze(['bearish', 'bullish', 'sideways', 'transition', 'unknown']);
export const SAFEGUARD_PATHS = Object.freeze(['unchanged', 'no_flip_partial', 'blocked', 'lm_added', 'total_capped']);

const H3 = 3 * 3600e3, DAY = 24 * 3600e3;
const num = (x) => typeof x === 'number' && Number.isFinite(x);
const r6 = (x) => (x == null ? null : Math.round(x * 1e6) / 1e6);
const iso = (t) => (num(t) ? new Date(t).toISOString() : null);
const slotOf = (t) => Math.floor(t / H3) * H3;
const dayOf = (t) => new Date(t).toISOString().slice(0, 10);
const brier = (p, y) => (p - y) ** 2;
const logloss = (p, y) => { const q = Math.min(Math.max(p, SCORECARD_LIMITS.pClip), 1 - SCORECARD_LIMITS.pClip); return -(y * Math.log(q) + (1 - y) * Math.log(1 - q)); };
const upCall = (p) => p >= 0.5; // existing decision rule (runner.js glmEvaluationSummary); a tie at 0.500 is an UP call

export function wilson(k, n, z = 1.959964) {
  if (!n) return null;
  const p = k / n, d = 1 + z * z / n, c = (p + z * z / (2 * n)) / d, h = (z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n))) / d;
  return [r6(Math.max(0, c - h)), r6(Math.min(1, c + h))];
}

// mulberry32: small seeded PRNG so a stored seed reproduces every interval.
export function prng(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

// ---------- one row ----------

// Classify one ledger row and, when it passes the replay gate, compute its scores. Never throws.
export function classifyRow(row) {
  const out = { prediction_ts: row.prediction_ts, slot: num(row.prediction_ts) ? slotOf(row.prediction_ts) : null, coverage: null, reason: null,
    bucket: 'unknown', verified: false, resolved: row.realized_up === 0 || row.realized_up === 1, origin: row.origin === 1, origin_known: row.origin === 0 || row.origin === 1 };
  const fail = (reason) => Object.assign(out, { coverage: 'unavailable', reason });
  if (!num(row.prediction_ts)) return fail('missing_prediction_ts');
  if (!row.lanes_json) return fail('missing_lane_row');
  let L; try { L = JSON.parse(row.lanes_json); } catch { return fail('lanes_json_unparseable'); }
  if (!L || !Array.isArray(L.lanes)) return fail('lanes_json_unparseable');
  const reg = L.lanes.find((l) => l && l.lane === 'regime');
  if (!reg) return fail('missing_regime_record');
  out.regime = { state: reg.state ?? null, cell: reg.cell ?? null, abstain_reason: reg.abstain_reason ?? null, p_a: reg.p_a ?? null,
    would_term: reg.would_term ?? null, term: reg.term ?? null, basis: reg.basis ?? null, train_n_dir: reg.train_n_dir ?? null,
    b: reg.b ?? null, b_dir: reg.b_dir ?? null, guard: reg.guard ?? null, version: reg.version ?? null,
    prov_1d: reg.prov_1d ? { freshness: reg.prov_1d.freshness ?? null, status: reg.prov_1d.status ?? null, age_ms: reg.prov_1d.age_ms ?? null } : null,
    prov_4h: reg.prov_4h ? { freshness: reg.prov_4h.freshness ?? null, status: reg.prov_4h.status ?? null, age_ms: reg.prov_4h.age_ms ?? null } : null };
  out.read_errors = Array.isArray(L.read_errors) ? L.read_errors.length : 0;
  out.regime_audit = L.regime_audit ?? null;
  out.bucket = reg.state === 'directional' && typeof reg.cell === 'string'
    ? (reg.cell.startsWith('down:') ? 'bearish' : reg.cell.startsWith('up:') ? 'bullish' : 'unknown')
    : reg.state === 'neutral' || reg.state === 'mixed' ? 'sideways' : reg.state === 'transition' ? 'transition' : 'unknown';
  if (!num(reg.term)) return fail('missing_regime_term');
  if (!num(row.baseline_p_up)) return fail('missing_baseline_p_up');
  if (!num(row.final_p_up)) return fail('missing_final_p_up');
  if (!L.caps || !num(L.caps.total)) return fail('missing_caps_total');
  // Every term the composition reads must be a finite number: a missing or null term is never read as 0 (ChatGPT f20b072a §1).
  if (!L.glm || !num(L.glm.raw_term)) return fail('missing_glm_term');
  if (L.lanes.some((l) => !l || !l.lane || !num(l.term) || !l.validity)) return fail('missing_lane_field');
  // Replay gate (all recorded terms). allowFlip = false: GLM_ALLOW_FLIP default; a served flip would fail here, never be approximated.
  const g = L.glm.raw_term;
  const full = composeLanes({ baseline_p_up: row.baseline_p_up, g, lanes: L.lanes, totalCap: L.caps.total, allowFlip: false });
  const cf = composeLanes({ baseline_p_up: row.baseline_p_up, g: 0, lanes: L.lanes.map((l) => (l.lane === 'regime' ? l : { ...l, term: 0 })), totalCap: L.caps.total, allowFlip: false });
  // Finite outputs are required BEFORE the comparison: |NaN - x| > tol is false and would otherwise pass the gate.
  if (![full.final_p_up, full.applied, cf.final_p_up, cf.applied].every(num)) return fail('replay_non_finite');
  if (!(Math.abs(full.final_p_up - row.final_p_up) <= SCORECARD_LIMITS.replayTol)) return fail('replay_mismatch_gt_1e-9');
  out.verified = true;
  Object.assign(out, { p0: row.baseline_p_up, final: row.final_p_up, regime_only: cf.final_p_up, applied: full.applied, g: r6(g),
    flip_capped: full.flip_capped, total_capped: full.total_capped,
    lane_capped: num(reg.p_a) && num(reg.would_term) ? Math.abs(reg.p_a - row.baseline_p_up) > Math.abs(reg.would_term) + 1e-6 : false });
  // Coverage (first match wins).
  const ar = reg.abstain_reason;
  if ((row.lanes_version && row.lanes_version !== GLM_LANES_VERSION) || (L.version && L.version !== GLM_LANES_VERSION)) return Object.assign(out, { coverage: 'version_excluded', reason: 'lanes:' + (row.lanes_version || L.version) });
  if (reg.version !== GLM_REGIME_VERSION) return Object.assign(out, { coverage: 'version_excluded', reason: 'regime:' + (reg.version ?? 'none') });
  if (ar === 'lane_off') return Object.assign(out, { coverage: 'direction_off', reason: 'lane_off' });
  if (reg.state === 'ineligible' || reg.state == null) return Object.assign(out, { coverage: 'ineligible', reason: ar || 'no_state' });
  if (reg.state === 'conflict_unknown') return Object.assign(out, { coverage: 'conflict_unknown', reason: ar || 'conflict_unknown' });
  if (reg.state === 'transition') return Object.assign(out, { coverage: 'transition', reason: 'transition' });
  if (reg.state === 'neutral' || reg.state === 'mixed') return Object.assign(out, { coverage: 'neutral_or_mixed', reason: reg.state });
  // directional from here
  if (reg.term === 0 && (ar === 'direction_switched_off' || ar === 'direction_disabled_config')) return Object.assign(out, { coverage: 'direction_off', reason: ar });
  if (reg.term === 0 && (ar === 'no_baseline' || ar === 'no_fit')) return Object.assign(out, { coverage: 'unavailable', reason: 'regime_abstain:' + ar, verified: false });
  if (full.flip_capped) return Object.assign(out, { coverage: 'no_flip_boundary_capped', reason: 'flip_capped' });
  if (full.applied === 0) return Object.assign(out, { coverage: 'zero_applied_other', reason: reg.term === 0 ? 'regime_term_zero' : full.raw === 0 ? 'terms_cancel' : 'other' });
  return Object.assign(out, { coverage: 'applied', reason: full.reason });
}

// The only rows that enter any score: replay-verified, same versions, not unavailable, outcome known.
export const scorable = (c) => c.verified === true && c.resolved === true && c.coverage !== 'unavailable' && c.coverage !== 'version_excluded';

// Mutually exclusive safeguard path of a regime-active row (552bffab); lane_capped is an overlapping attribute.
export function safeguardPath(c) {
  if (!c.verified || c.coverage === 'unavailable' || c.coverage === 'version_excluded' || !num(c.regime && c.regime.term) || c.regime.term === 0) return null;
  if (c.applied === 0) return 'blocked';
  if (c.flip_capped) return 'no_flip_partial';
  if (c.total_capped) return 'total_capped';
  if (c.g !== 0) return 'lm_added';
  return 'unchanged';
}

// ---------- aggregates ----------

function scoreBlock(rows) {
  const n = rows.length;
  if (!n) return { n: 0 };
  let b0 = 0, b1 = 0, br = 0, l0 = 0, l1 = 0, lr = 0;
  for (const c of rows) {
    const y = c.y;
    b0 += brier(c.p0, y); b1 += brier(c.final, y); br += brier(c.regime_only, y);
    l0 += logloss(c.p0, y); l1 += logloss(c.final, y); lr += logloss(c.regime_only, y);
  }
  return { n,
    brier: { baseline: r6(b0 / n), served: r6(b1 / n), diff_served: r6((b1 - b0) / n), regime_only: r6(br / n), diff_regime_only: r6((br - b0) / n), lm_increment: r6((b1 - br) / n) },
    log_loss: { baseline: r6(l0 / n), served: r6(l1 / n), diff_served: r6((l1 - l0) / n), regime_only: r6(lr / n), diff_regime_only: r6((lr - l0) / n), lm_increment: r6((l1 - lr) / n) },
    labels: { regime_only: 'counterfactual (replay), not an observed served output', lm_increment: 'difference of score deltas, not causal attribution', sign: 'positive difference = worse' } };
}

// Cluster percentile bootstrap of the paired mean differences. Clusters with no resolved rows never enter (rows are resolved).
export function clusterBootstrap(rows, keyOf, { B = SCORECARD_LIMITS.bootstrapB, seed = SCORECARD_LIMITS.defaultSeed } = {}) {
  const m = new Map();
  for (const c of rows) {
    const k = keyOf(c); let s = m.get(k);
    if (!s) m.set(k, (s = { n: 0, db: 0, dbr: 0, dl: 0, dlr: 0 }));
    s.n++; s.db += brier(c.final, c.y) - brier(c.p0, c.y); s.dbr += brier(c.regime_only, c.y) - brier(c.p0, c.y);
    s.dl += logloss(c.final, c.y) - logloss(c.p0, c.y); s.dlr += logloss(c.regime_only, c.y) - logloss(c.p0, c.y);
  }
  const cl = [...m.values()], k = cl.length;
  const base = { clusters: k, B, seed, method: 'percentile 2.5/97.5' };
  if (k < 2) return { ...base, unavailable: 'fewer than 2 clusters' };
  const rnd = prng(seed), acc = { db: [], dbr: [], dl: [], dlr: [] };
  for (let i = 0; i < B; i++) {
    let n = 0, db = 0, dbr = 0, dl = 0, dlr = 0;
    for (let j = 0; j < k; j++) { const s = cl[Math.floor(rnd() * k)]; n += s.n; db += s.db; dbr += s.dbr; dl += s.dl; dlr += s.dlr; }
    acc.db.push(db / n); acc.dbr.push(dbr / n); acc.dl.push(dl / n); acc.dlr.push(dlr / n);
  }
  const ci = (a) => { a.sort((x, y) => x - y); return [r6(a[Math.floor(0.025 * (B - 1))]), r6(a[Math.ceil(0.975 * (B - 1))])]; };
  return { ...base, brier_served: ci(acc.db), brier_regime_only: ci(acc.dbr), log_loss_served: ci(acc.dl), log_loss_regime_only: ci(acc.dlr) };
}

export function calibrationBins(rows) {
  const bins = Array.from({ length: 10 }, (_, i) => ({ bin: `[${(i / 10).toFixed(1)}, ${((i + 1) / 10).toFixed(1)}${i === 9 ? ']' : ')'}`, n: 0, sp: 0, sy: 0 }));
  for (const c of rows) { const i = Math.min(9, Math.max(0, Math.floor(c.final * 10 + 1e-9))); bins[i].n++; bins[i].sp += c.final; bins[i].sy += c.y; }
  return bins.map((b) => ({ bin: b.bin, n: b.n, mean_predicted: b.n ? r6(b.sp / b.n) : null, realised_up: b.n ? r6(b.sy / b.n) : null, small: b.n < SCORECARD_LIMITS.smallBin }));
}

function directional(rows) {
  const n = rows.length;
  const hit = (p, y) => (upCall(p) ? 1 : 0) === y;
  const kb = rows.filter((c) => hit(c.p0, c.y)).length, kf = rows.filter((c) => hit(c.final, c.y)).length;
  const moved = rows.filter((c) => c.applied !== 0);
  const aligned = moved.filter((c) => (c.applied > 0) === (c.y === 1)).length;
  return { n, baseline_hits: kb, baseline_hit_rate: n ? r6(kb / n) : null, baseline_wilson95: wilson(kb, n),
    served_hits: kf, served_hit_rate: n ? r6(kf / n) : null, served_wilson95: wilson(kf, n),
    ties_at_0_5: rows.filter((c) => c.final === 0.5).length, tie_rule: 'p_up >= 0.500 is an UP call',
    direction_aligned: aligned, direction_opposed: moved.length - aligned, alignment_label: 'sign agreement only, not independent of Brier' };
}

function modelBasis(rows) {
  const rs = rows.filter((c) => c.regime && c.regime.basis != null && c.coverage !== 'version_excluded');
  if (!rs.length) return { n: 0 };
  const byBasis = {}; for (const c of rs) byBasis[c.regime.basis] = (byBasis[c.regime.basis] || 0) + 1;
  const t = rs.map((c) => c.regime.train_n_dir).filter(num).sort((a, b) => a - b);
  const pick = (c) => ({ prediction_ts: iso(c.prediction_ts), basis: c.regime.basis, train_n_dir: c.regime.train_n_dir, b: c.regime.b, b_dir: c.regime.b_dir, guard: c.regime.guard });
  return { n: rs.length, by_basis: byBasis, train_n_dir: t.length ? { min: t[0], median: t[Math.floor((t.length - 1) / 2)], max: t[t.length - 1] } : null,
    first: pick(rs[0]), last: pick(rs[rs.length - 1]), note: 'read from each row\'s own lane record, not today\'s state' };
}

function countBy(rows, f) { const o = {}; for (const r of rows) { const k = f(r); o[k] = (o[k] || 0) + 1; } return o; }

function cohortBlock(rows, cohort, opts) {
  const ticks = rows.length;
  const scored = rows.filter(scorable);
  const pending = rows.filter((c) => !c.resolved).length;
  const cov = Object.fromEntries(COVERAGE_CLASSES.map((k) => [k, 0]));
  const reasons = {};
  for (const c of rows) { cov[c.coverage]++; const k = `${c.coverage}:${c.reason}`; reasons[k] = (reasons[k] || 0) + 1; }
  const active = rows.filter((c) => safeguardPath(c));
  const paths = Object.fromEntries(SAFEGUARD_PATHS.map((k) => [k, 0]));
  for (const c of active) paths[safeguardPath(c)]++;
  if (!ticks) return { cohort, ticks: 0, status: 'not evaluated' };
  const keyOf = cohort === 'primary_09utc_origins' ? (c) => c.prediction_ts : (c) => dayOf(c.prediction_ts);
  return { cohort, ticks, resolved: rows.filter((c) => c.resolved).length, pending, scored: scored.length,
    distinct_days: new Set(rows.map((c) => dayOf(c.prediction_ts))).size,
    window: { start: iso(rows[0].prediction_ts), end: iso(rows[rows.length - 1].prediction_ts) },
    coverage: { classes: cov, reasons, coverage_rate: r6((cov.no_flip_boundary_capped + cov.applied) / ticks) },
    scores: scoreBlock(scored),
    uncertainty: scored.length ? { cluster: cohort === 'primary_09utc_origins' ? 'origin' : 'UTC day block', ...clusterBootstrap(scored, keyOf, opts) } : { unavailable: 'no scored rows' },
    calibration: calibrationBins(scored), directional: directional(scored),
    safeguards: { regime_active: active.length, paths, lane_capped: active.filter((c) => c.lane_capped).length },
    model_basis: modelBasis(rows),
    ...(cohort === 'secondary_all_ticks' ? { dependence: 'overlapping, not independent (24 h windows sampled every 3 h)' } : {}) };
}

// Population checks: every expected 3 h slot from the start to the newest slot read, duplicates, rows before the start.
export function populationCheck(classified, { start = SCORECARD_POPULATION_START } = {}) {
  const inScope = classified.filter((c) => num(c.prediction_ts) && c.prediction_ts >= start);
  const seen = countBy(inScope, (c) => c.slot);
  const missing = [];
  if (inScope.length) { const last = Math.max(...inScope.map((c) => c.slot)); for (let s = start; s <= last; s += H3) if (!seen[s]) missing.push(iso(s)); }
  return { start: iso(start), start_basis: 'first scheduled 3 h tick after the regime lane deploy (6254ec6, run 47341006210), ChatGPT e58a7904',
    caveat: 'a deploy or dashboard change outside GitHub Actions is not observable here',
    rows_in_scope: inScope.length, missing_3h_slots: missing, duplicate_slots: Object.keys(seen).filter((k) => seen[k] > 1).map((k) => iso(Number(k))),
    rows_before_start_excluded: classified.length - inScope.length };
}

function header(rows, now) {
  const created = rows.map((r) => r.created_ts).filter(num), resolved = rows.map((r) => r.resolved_ts).filter(num);
  return { data_as_of_utc: created.length ? iso(Math.max(...created)) : null, report_generated_utc: iso(now),
    outcome_cutoff_utc: resolved.length ? iso(Math.max(...resolved)) : null };
}

// Full scorecard over the population (descriptive only).
// At the row cap only the newest rows were read: the population then starts at the first slot read, and the output says so.
function capStart(sorted, start, truncated) {
  if (!truncated || !sorted.length) return { start, incomplete: null };
  const s = Math.max(start, slotOf(sorted[0].prediction_ts));   // the slot that CONTAINS the oldest row read (floor, not ceil)
  return { start: s, incomplete: `INCOMPLETE: row cap ${SCORECARD_LIMITS.rows} reached; rows before ${iso(s)} were not read, so this covers ${iso(s)} onward only` };
}

export function buildRegimeScorecard(rows, { now = Date.now(), seed = SCORECARD_LIMITS.defaultSeed, B = SCORECARD_LIMITS.bootstrapB, start: start0 = SCORECARD_POPULATION_START, truncated = false, override = null } = {}) {
  const sorted = (rows || []).slice().sort((a, b) => a.prediction_ts - b.prediction_ts);
  const { start, incomplete } = capStart(sorted, start0, truncated);
  const all = sorted.map((r) => ({ ...classifyRow(r), y: r.realized_up }));
  const pop = all.filter((c) => num(c.prediction_ts) && c.prediction_ts >= start);
  const buckets = {};
  for (const b of BUCKETS) {
    const rs = pop.filter((c) => c.bucket === b);
    buckets[b] = { primary_09utc_origins: cohortBlock(rs.filter((c) => c.origin), 'primary_09utc_origins', { seed, B }),
      secondary_all_ticks: cohortBlock(rs, 'secondary_all_ticks', { seed, B }) };
  }
  const scoredAll = pop.filter(scorable);
  return { ok: true, version: SCORECARD_VERSION, lanes_version: GLM_LANES_VERSION, regime_version: GLM_REGIME_VERSION, descriptive_only: true,
    complete: !incomplete, ...(incomplete ? { incomplete } : {}), ...header(sorted, now), truncated, seed, B,
    pipeline: { ...populationCheck(all, { start }), unavailable: countBy(pop.filter((c) => c.coverage === 'unavailable'), (c) => c.reason),
      read_errors_rows: pop.filter((c) => c.read_errors > 0).length, regime_audit_failures: pop.filter((c) => c.regime_audit).length,
      origin_flag_missing: pop.filter((c) => c.origin_known === false).length,
      note: 'pipeline and contract health, kept apart from predictive value: a healthy pipeline is not evidence of benefit' },
    buckets,
    objective_60pct: { label: 'objective, not a result', ...directional(scoredAll), coverage_rate: pop.length ? r6(pop.filter((c) => c.coverage === 'applied' || c.coverage === 'no_flip_boundary_capped').length / pop.length) : null },
    guard: { rule: GLM_REGIME_GUARD, manual_override_GLM_REGIME_DIRECTIONS: override },
    rules: ['no tuning against this scorecard', 'no threshold or pass/fail label is defined here', 'a failed read is "unavailable", never 0', 'QUI-11 stays frozen'] };
}

// Daily report for one UTC day (spec 7901f45d §2 + cc3819d3 §3). Pending rows are listed, never scored.
export const validDate = (date) => typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) && num(Date.parse(date + 'T00:00:00Z'))
  && new Date(date + 'T00:00:00Z').toISOString().slice(0, 10) === date;   // rejects 2026-02-30, 2026-13-01

export function buildDailyRegimeReport(rows, { date, now = Date.now(), start: start0 = SCORECARD_POPULATION_START, override = null, truncated = false } = {}) {
  const sorted = (rows || []).slice().sort((a, b) => a.prediction_ts - b.prediction_ts);
  if (!validDate(date)) return { ok: false, error: 'invalid date' };
  const d0 = Date.parse(date + 'T00:00:00Z');
  const d1 = d0 + DAY;
  const { start, incomplete } = capStart(sorted, start0, truncated);
  if (incomplete && d0 < start) return { ok: false, error: 'date not covered: ' + incomplete };
  const all = sorted.map((r) => ({ ...classifyRow(r), y: r.realized_up, resolved_ts: r.resolved_ts ?? null, created_ts: r.created_ts ?? null }));
  const day = all.filter((c) => c.prediction_ts >= d0 && c.prediction_ts < d1);
  const expected = []; for (let s = Math.max(d0, start); s < d1 && s <= now; s += H3) expected.push(s);
  const have = countBy(day, (c) => c.slot);
  const originRow = day.find((c) => c.origin);
  const last = day.length ? day[day.length - 1] : null;
  const guard = last && last.regime ? last.regime.guard : null;
  const tick = (c) => ({ prediction_ts: iso(c.prediction_ts), bucket: c.bucket, coverage: c.coverage, reason: c.reason, verified: c.verified, origin: c.origin,
    state: c.regime ? c.regime.state : null, cell: c.regime ? c.regime.cell : null, prov_1d: c.regime ? c.regime.prov_1d : null, prov_4h: c.regime ? c.regime.prov_4h : null,
    read_errors: c.read_errors ?? null, p0: c.p0 ?? null, p_a: c.regime ? c.regime.p_a : null, would_term: c.regime ? c.regime.would_term : null,
    regime_term: c.regime ? c.regime.term : null, lane_capped: c.lane_capped ?? null, flip_capped: c.flip_capped ?? null, lm_term: c.g ?? null,
    applied: c.applied ?? null, final: c.final ?? null, regime_only: c.regime_only ?? null, safeguard_path: safeguardPath(c),
    outcome: c.resolved ? c.y : 'pending' });
  const resolvedInDay = all.filter((c) => num(c.resolved_ts) && c.resolved_ts >= d0 && c.resolved_ts < d1);
  const resolvedToday = resolvedInDay.filter(scorable)
    .map((c) => ({ prediction_ts: iso(c.prediction_ts), origin: c.origin, realized_up: c.y, brier_baseline: r6(brier(c.p0, c.y)), brier_served: r6(brier(c.final, c.y)), brier_regime_only: r6(brier(c.regime_only, c.y)) }));
  return { ok: true, version: SCORECARD_VERSION, descriptive_only: true, date, complete: !incomplete, ...(incomplete ? { incomplete } : {}), ...header(sorted, now), truncated,
    A_pipeline: { expected_ticks: expected.length, written_ticks: day.length, lane_rows: day.filter((c) => c.reason !== 'missing_lane_row').length,
      missing_slots: expected.filter((s) => !have[s]).map(iso), duplicate_slots: Object.keys(have).filter((k) => have[k] > 1).map((k) => iso(Number(k))),
      origin_09utc: originRow ? iso(originRow.prediction_ts) : null, regime_audit_failures: day.filter((c) => c.regime_audit).length,
      versions: { lanes: GLM_LANES_VERSION, regime: GLM_REGIME_VERSION }, unavailable: countBy(day.filter((c) => c.coverage === 'unavailable'), (c) => c.reason) },
    B_C_ticks: day.map(tick),
    C_totals: { coverage: countBy(day, (c) => c.coverage), safeguard_paths: countBy(day.filter((c) => safeguardPath(c)), safeguardPath) },
    D_guard: { rule: GLM_REGIME_GUARD, manual_override_GLM_REGIME_DIRECTIONS: override,
      latest_record: guard ? { direction: last.bucket, ...guard, origins_until_minN: Math.max(0, GLM_REGIME_GUARD.minN - (guard.n || 0)), note: 'arithmetic at one origin per day, not a forecast' } : null },
    E_outcomes: { resolved_during_day: resolvedToday,
      resolved_not_scored: resolvedInDay.filter((c) => !scorable(c)).map((c) => ({ prediction_ts: iso(c.prediction_ts), coverage: c.coverage, reason: c.reason })),
      pending: all.filter((c) => c.prediction_ts >= start && !c.resolved).map((c) => ({ prediction_ts: iso(c.prediction_ts), target_utc: iso(c.prediction_ts + DAY), coverage: c.coverage })) } };
}

// ---------- bounded read + owner-only route ----------

export async function regimeScorecardRead(env, { start = SCORECARD_POPULATION_START, limit = SCORECARD_LIMITS.rows } = {}) {
  const r = await env.DB.prepare(
    `SELECT a.prediction_ts, a.baseline_p_up, a.final_p_up, a.applied, a.reason, a.created_ts, p.realized_up, p.resolved_ts,
       l.lanes_version, l.lanes_json, g.origin
     FROM glm_adjustments a
     LEFT JOIN predictions p ON p.horizon_hours = a.horizon_hours AND p.ts = a.prediction_ts
     LEFT JOIN glm_adjustment_lanes l ON l.coin = a.coin AND l.horizon_hours = a.horizon_hours AND l.prediction_ts = a.prediction_ts
     LEFT JOIN glm_regime g ON g.coin = a.coin AND g.horizon_hours = a.horizon_hours AND g.prediction_ts = a.prediction_ts AND g.regime_version = ?
     WHERE a.coin = 'BTC' AND a.horizon_hours = 24 AND a.chosen_variant IS NOT 'staging_probe' AND a.prediction_ts >= ?
     ORDER BY a.prediction_ts DESC LIMIT ?`,
  ).bind(GLM_REGIME_VERSION, start, limit + 1).all();
  // Newest rows first, so that at the cap the report stays current and the OLDEST rows are the ones left out (stated, never silent).
  const rows = (r.results || []).slice(0, limit).reverse();
  return { rows, truncated: (r.results || []).length > limit };
}

const PRIVATE_HEADERS = { 'Content-Type': 'application/json', 'Cache-Control': 'private, no-store' };

// GET /api/glm/regime-scorecard[?view=daily&date=YYYY-MM-DD][&seed=N][&b=N]. Auth is enforced before this runs (V2_OPS_ROUTES).
export async function handleRegimeScorecardRoute(request, env, url, corsHeaders = {}, now = Date.now()) {
  if (url.pathname !== '/api/glm/regime-scorecard') return null;
  const send = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...corsHeaders, ...PRIVATE_HEADERS } });
  if (request.method !== 'GET') return send({ ok: false, error: 'method not allowed' }, 405);
  const view = url.searchParams.get('view') || 'scorecard';
  const override = env.GLM_REGIME_DIRECTIONS ?? null;
  try {
    const { rows, truncated } = await regimeScorecardRead(env);
    if (view === 'daily') {
      const date = url.searchParams.get('date') || dayOf(now - DAY);
      if (!validDate(date)) return send({ ok: false, error: 'invalid date' }, 400);
      const rep = buildDailyRegimeReport(rows, { date, now, override, truncated });
      return send(rep, rep.ok ? 200 : 422);
    }
    if (view !== 'scorecard') return send({ ok: false, error: 'invalid view' }, 400);
    const int = (k, d, lo, hi) => { const v = parseInt(url.searchParams.get(k) || '', 10); return Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : d; };
    return send(buildRegimeScorecard(rows, { now, seed: int('seed', SCORECARD_LIMITS.defaultSeed, 0, 2 ** 31 - 1), B: int('b', SCORECARD_LIMITS.bootstrapB, 200, SCORECARD_LIMITS.bootstrapB), override, truncated }));
  } catch (e) {
    return send({ ok: false, unavailable: 'read failed: ' + String(e && e.message || e).slice(0, 160) }, 503);
  }
}
