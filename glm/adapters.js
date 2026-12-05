// GLM evidence intelligence: read-only adapters (contract §1–§3).
// readGlmInputs() issues a fixed set of bounded, indexed SELECTs in ONE D1 batch (one subrequest). Nothing here writes,
// and nothing touches V1 tables except SELECT. The normalizers turn rows into `glm-input-1` items: they never invent a
// value, label every time with its basis, and mark interpretations (Gemini or other models) as such with derived_from.
import { GLM_LIMITS, GLM_FAMILY_OF_CLASS } from './contract.js';
import { servedCoreP } from '../served-p.js';

const H = 3600e3;
const DAY = 24 * H;

// Every query: indexed or primary-key access, explicit LIMIT, parameters only (no string interpolation of values).
// `rowsBound` is the worst-case rows read, used for the per-run budget check (contract §12).
export const GLM_READ_QUERIES = Object.freeze([
  { key: 'v1_composite', rowsBound: 24, sql:
    'SELECT slot_ts, computed_ts, version, weights_version, composite, completeness, below_floor, n_ok, n_missing, provenance_json ' +
    'FROM server_composite_readings WHERE slot_ts > ? AND slot_ts <= ? ORDER BY slot_ts DESC LIMIT 24',
    args: (c) => [c - DAY, c] },
  { key: 'v1_source_obs', rowsBound: 41, sql:
    'SELECT slot_ts, source_id, status, score, observed_at, fetched_at, collector_version FROM server_source_observations ' +
    'WHERE slot_ts = (SELECT MAX(slot_ts) FROM server_source_observations WHERE slot_ts <= ?) LIMIT 40',
    args: (c) => [c] },
  { key: 'v1_history', rowsBound: 12, sql:
    'SELECT id, ts, score, technical_score, regime_mag, bottom_score, gold_regime, sources_json FROM history ' +
    'WHERE ts > ? AND ts <= ? ORDER BY ts DESC LIMIT 12',
    args: (c) => [c - DAY, c] },
  { key: 'v1_technical', rowsBound: 2, sql:
    'SELECT id, ts, evaluation, score FROM technical_eval WHERE ts <= ? ORDER BY ts DESC LIMIT 2',
    args: (c) => [c] },
  { key: 'v1_risk_regime', rowsBound: 1, sql:
    'SELECT ts, version, status, score, regime, generated_ts FROM risk_regime_readings WHERE ts <= ? ORDER BY ts DESC LIMIT 1',
    args: (c) => [c] },
  { key: 'v1_foufi', rowsBound: 10, sql:
    'SELECT video_id, published_ts, title, url, transcript_status, summary_json, overall_lean, fetched_ts, video_type, special_edition, error_message ' +
    // QUI-16 point-in-time: only rows published AND fetched (first available to the system) at or before the cutoff can
    // take one of the slots; deterministic order (publication time, then video_id).
    // Both timestamps must also be in the validTs() domain [minTs, maxTs] before the LIMIT, so an invalid value can never
    // take a read slot (fail-closed; NULL excluded).
    'FROM foufi_digest WHERE published_ts IS NOT NULL AND fetched_ts IS NOT NULL ' +
    'AND published_ts >= ? AND fetched_ts >= ? AND published_ts <= ? AND fetched_ts <= ? ' +
    'ORDER BY published_ts DESC, video_id DESC LIMIT 10',
    args: (c) => { const hi = Math.min(c, GLM_LIMITS.maxTs); return [GLM_LIMITS.minTs, GLM_LIMITS.minTs, hi, hi]; } },
  { key: 'v1_catalysts', rowsBound: 20, sql:
    'SELECT id, ts, coin, price_move_pct, headline_matched, headline_source, extracted_reason, verdict, category, direction, ' +
    'source_url, discovery_timestamp, confidence, first_public_timestamp, investigation_id, source_grounded, timestamp_source ' +
    'FROM coin_catalyst_log ORDER BY rowid DESC LIMIT 20',
    args: () => [] },
  { key: 'v2_gemini_daily', rowsBound: 14, sql:
    'SELECT id, ts, bias_short, bias_medium, bias_long, narrative, bias_short_correct, resolved_ts FROM gemini_daily_analysis ' +
    'ORDER BY rowid DESC LIMIT 14',
    args: () => [] },
  { key: 'collector', rowsBound: 60, sql:
    'SELECT evidence_id, source_id, family, canonical_url, title, summary, published_ts, retrieved_ts, title_hash, content_hash, dup_of ' +
    'FROM sv2_evidence WHERE retrieved_ts > ? AND retrieved_ts <= ? ORDER BY retrieved_ts DESC LIMIT 60',
    args: (c) => [c - GLM_LIMITS.evidenceLookbackMs, c] },
  { key: 'events', rowsBound: 20, sql:
    'SELECT event_id, event_type, asset, source, source_url, source_ts, detected_ts, direction, severity, explanation, status, expires_ts ' +
    'FROM event_ledger WHERE detected_ts > ? AND detected_ts <= ? ORDER BY detected_ts DESC LIMIT 20',
    args: (c) => [c - GLM_LIMITS.evidenceLookbackMs, c] },
  { key: 'market', rowsBound: 64, sql:
    'SELECT ts, btc_price FROM btc_data WHERE ts > ? AND ts <= ? ORDER BY ts ASC LIMIT 64',
    args: (c) => [c - 2 * DAY, c] },
  { key: 'v2_track', rowsBound: 30, sql:
    'SELECT id, ts, target_ts, p_up, calibrated_p_up, realized_up, resolved_ts FROM predictions ' +
    'WHERE horizon_hours = 24 AND ts <= ? ORDER BY ts DESC LIMIT 30',
    args: (c) => [c] },
  // NOT INDEXED: a reverse rowid scan that stops at the first match. With the (asset, calc_version, decision_ts) index the
  // planner sorted every BTC row in a temp B-tree (production EXPLAIN 2026-11-19), which grows without bound.
  // result_id order = insertion order = decision order (runSentimentV2Cycle inserts pending readings in time order).
  { key: 'v2_sentiment', rowsBound: 10, sql:
    'SELECT result_id, asset, decision_ts, calc_version, status, sentiment_score, sentiment_class, confidence, evidence_coverage, created_ts ' +
    'FROM sentiment_v2_results NOT INDEXED WHERE asset = ? AND decision_ts <= ? ORDER BY result_id DESC LIMIT 1',
    args: (c) => ['BTC', c] },
  { key: 'timesfm', rowsBound: 11, sql:
    'SELECT id, coin, horizon_hours, ts, input_end_ts, target_ts, price_at_prediction, forecast_price, predicted_return_pct, direction, ' +
    'model_version, actual_direction, correct, resolved_ts FROM experiment_4_timesfm ' +
    'WHERE coin = ? AND horizon_hours = ? AND ts <= ? ORDER BY ts DESC LIMIT 11',
    args: (c) => ['BTC', 24, c] },
]);

export const GLM_READ_ROWS_BOUND = GLM_READ_QUERIES.reduce((s, q) => s + q.rowsBound, 0);

// One batch, one subrequest. D1 batches are all-or-nothing, so on a batch error:
//  - a missing table (a permanent schema condition, e.g. staging without V1 tables) is detected once with one bounded
//    sqlite_master lookup for exactly the needed table names; the batch is re-run once without those queries, and each
//    missing input is reported as 'missing_table:<name>' (no per-query retries: 3 calls at most);
//  - any other error is treated as transient: each query is tried alone ONCE to isolate it (bounded by the query count).
// Failure class of one input read: permanent schema conditions are reported as such and never retried.
export function glmReadErrorClass(msg) {
  const m = String(msg || '');
  if (/^missing_table:/.test(m) || /no such table/i.test(m)) return 'missing_table';
  if (/no such column|has no column named/i.test(m)) return 'schema_mismatch';
  return 'transient';
}

export function glmQueryTable(sql) { const m = /\bFROM\s+([a-z_0-9]+)/i.exec(sql); return m ? m[1] : null; }

export async function readGlmInputs(db, cutoffTs, queries = GLM_READ_QUERIES) {
  const out = { rows: {}, errors: {}, rowsRead: 0, calls: 0, missingTables: [] };
  const runBatch = async (qs) => {
    out.calls += 1;
    const res = await db.batch(qs.map((q) => db.prepare(q.sql).bind(...q.args(cutoffTs))));
    qs.forEach((q, i) => {
      const r = res[i] || {};
      out.rows[q.key] = r.results || [];
      out.rowsRead += Number(r.meta?.rows_read ?? out.rows[q.key].length) || 0;
    });
  };
  try { await runBatch(queries); return out; } catch (e) {
    const msg = String(e?.message || e);
    if (/no such table/i.test(msg)) {
      try {
        const names = [...new Set(queries.map((q) => glmQueryTable(q.sql)).filter(Boolean))];
        out.calls += 1;
        const r = await db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${names.map(() => '?').join(',')})`).bind(...names).all();
        out.rowsRead += Number(r?.meta?.rows_read ?? 0) || 0;
        const present = new Set((r.results || []).map((x) => x.name));
        const ok = queries.filter((q) => present.has(glmQueryTable(q.sql)));
        for (const q of queries) if (!present.has(glmQueryTable(q.sql))) {
          out.rows[q.key] = [];
          out.errors[q.key] = 'missing_table:' + glmQueryTable(q.sql);
          if (!out.missingTables.includes(glmQueryTable(q.sql))) out.missingTables.push(glmQueryTable(q.sql));
        }
        if (ok.length) await runBatch(ok);
        return out;
      } catch (_e2) { /* fall through to isolation */ }
    }
    for (const q of queries) {
      if (out.errors[q.key] || (out.rows[q.key] && out.rows[q.key].length)) continue;
      try {
        out.calls += 1;
        const r = await db.prepare(q.sql).bind(...q.args(cutoffTs)).all();
        out.rows[q.key] = r.results || [];
        out.rowsRead += Number(r.meta?.rows_read ?? out.rows[q.key].length) || 0;
      } catch (err) {
        out.rows[q.key] = [];
        out.errors[q.key] = String(err?.message || err).slice(0, 160);
      }
    }
    return out;
  }
}

// ---------- normalization helpers ----------

export function validTs(x) {
  const n = Number(x);
  return Number.isFinite(n) && n >= GLM_LIMITS.minTs && n <= GLM_LIMITS.maxTs ? n : null;
}

const CONTROL_CHARS = new RegExp('[\\u0000-\\u001f\\u007f-\\u009f\\u200b-\\u200f\\u2028-\\u202e\\u2066-\\u2069]', 'g');

export function sanitizeText(s, max = GLM_LIMITS.maxTextChars) {
  if (s == null) return null;
  let t = String(s)
    .replace(/<[^>]*>/g, ' ')                       // markup
    .replace(CONTROL_CHARS, ' ')                    // control / bidi
    .replace(/https?:\/\/\S+/gi, (u) => { try { return '[link:' + new URL(u).host + ']'; } catch { return '[link]'; } })
    .replace(/\s+/g, ' ')
    .trim();
  if (t.length > max) t = t.slice(0, max - 1) + '…';
  return t || null;
}

function host(u) { try { return new URL(String(u)).host.toLowerCase(); } catch { return null; } }

// Canonical URL used for the independence key: lower-case host, no fragment, no tracking params, no trailing slash.
export function canonicalUrl(u) {
  try {
    const x = new URL(String(u));
    x.hash = '';
    for (const k of [...x.searchParams.keys()]) if (/^(utm_|fbclid|gclid|mc_|ref$|source$)/i.test(k)) x.searchParams.delete(k);
    x.host = x.host.toLowerCase();
    x.protocol = 'https:';
    let s = x.toString();
    if (s.endsWith('/') && x.pathname !== '/') s = s.slice(0, -1);
    return s;
  } catch { return null; }
}

function safeJson(s) { if (s == null) return null; try { return JSON.parse(s); } catch { return undefined; } }

// Record identity for stored text without a stored hash (synchronous FNV-1a 64-bit as two 32-bit lanes; identity, not
// security). Lets an audit tie a package item to the exact stored text it was built from.
export function contentId(s) {
  if (s == null) return null;
  let a = 0x811c9dc5, b = 0xcbf29ce4;
  const str = String(s);
  for (let i = 0; i < str.length; i++) { const c = str.charCodeAt(i); a = Math.imul(a ^ c, 0x01000193) >>> 0; b = Math.imul(b ^ c, 0x100001b3) >>> 0; }
  return 'fnv1a:' + a.toString(16).padStart(8, '0') + b.toString(16).padStart(8, '0');
}

// V1 sources whose score is derived from an existing Gemini output (V1 worker.js at fb30da1: scompScorers.foufi maps the
// Gemini summary's BTC score to 0-100). They belong to the Gemini evidence chain, not to independent sentiment.
export const V1_GEMINI_DERIVED_SOURCES = Object.freeze({ foufi: 'foufi_digest (Gemini summary of a Foufi video)' });
const GEMINI_MODEL_NOTE = 'gemini (model version not recorded per row; V1 code at fb30da1 calls gemini-3.6-flash)';

// times: every known time, the first-available time and the basis it was taken from (contract §5).
function times(t, basisOrder) {
  const out = { event_ts: null, published_ts: null, retrieved_ts: null, created_ts: null, input_cutoff_ts: null,
    target_ts: null, resolved_ts: null, first_available_ts: null, first_available_basis: null, uncertain: [] };
  for (const k of Object.keys(t)) {
    if (t[k] == null) continue;
    const v = validTs(t[k]);
    if (v == null) out.uncertain.push(k + ':invalid');
    else out[k] = v;
  }
  for (const k of basisOrder) {
    if (out[k] != null) { out.first_available_ts = out[k]; out.first_available_basis = k; break; }
  }
  if (out.published_ts != null && out.retrieved_ts != null && out.published_ts > out.retrieved_ts) out.uncertain.push('published_after_retrieved');
  return out;
}

function item(ref, cls, o) {
  return {
    ref, provenance_class: cls, family: o.family || GLM_FAMILY_OF_CLASS[cls],
    origin: o.origin, table: o.table, record_id: o.record_id == null ? null : String(o.record_id),
    asset_scope: o.asset_scope || ['BTC'], independence_key: o.independence_key, derived_from: o.derived_from || [],
    times: o.times, content: o.content, ident: o.ident || null,
    quality: o.quality || { status: 'valid', issues: [] },
  };
}

// ---------- per-source normalizers (rows -> items) ----------

export function normV1Composite(rows) {
  return rows.map((r) => {
    const prov = safeJson(r.provenance_json);
    const issues = [];
    let status = 'valid';
    const c = Number(r.composite);
    if (r.composite == null || !Number.isFinite(c) || c < 0 || c > 100) { status = 'invalid'; issues.push('composite_missing_or_out_of_range'); }
    if (prov === undefined) issues.push('provenance_malformed');
    if (Number(r.below_floor) === 1) issues.push('below_v1_floor');
    if (r.completeness != null && Number(r.completeness) < 0.5) issues.push('low_completeness');
    if (status === 'valid' && issues.length) status = 'degraded';
    const sources = Array.isArray(prov?.sources)
      ? prov.sources.slice(0, 20).map((s) => ({ id: String(s.id), score: Number.isFinite(Number(s.score)) ? Number(s.score) : null }))
      : null;
    return item(`v1c:${r.slot_ts}`, 'v1_aggregate', {
      origin: 'sentiment-ff75', table: 'server_composite_readings', record_id: r.slot_ts, independence_key: 'v1agg',
      asset_scope: ['*'], quality: { status, issues },
      times: times({ created_ts: r.computed_ts, event_ts: r.slot_ts }, ['created_ts']),
      content: { kind: 'v1_server_composite', version: r.version ?? null, composite: r.composite ?? null,
        completeness: r.completeness ?? null, below_floor: r.below_floor ?? null, n_ok: r.n_ok ?? null,
        n_missing: r.n_missing ?? null, sources, provenance_parse: prov === undefined ? 'malformed' : (prov ? 'ok' : 'missing') },
    });
  });
}

// observed_at semantics are per source in V1 (publisher time when the API gives one, else fetch time). It is kept as
// observed_ts with that caveat, never relabelled as a publication time.
// foufiRows (optional): the foufi_digest rows read for this package, used to tie a Gemini-derived V1 score to the
// video it came from (V1 records the video's published_ts as observed_at). Unmatched -> its own Gemini chain key.
// QUI-16 qualification families (flag GLM_V1_FAMILIES = "1"; owner decision 2026-12-03, design d8753b798dd7 R3.3).
// Family labels do not prove statistical independence. macrogeo and Foufi (with verified quotes) share 'narrative'
// (counted once); hypefunding and funding come from one Hyperliquid call, so they share one independence key per slot.
// Leans are deterministic (|score - 50| >= 5); funding is read contrarian (provisional, RT-5: 17 signal days).
export const QUI16_FAMILIES_VERSION = 'qui16-fam-1';
export const V1_QUI16_FAMILY = Object.freeze({ macrogeo: 'narrative', hypefunding: 'positioning', funding: 'positioning' });
function v1Lean(sourceId, score) {
  const sc = Number(score);
  if (!Number.isFinite(sc)) return null;
  let l = sc >= 55 ? 'bullish' : sc <= 45 ? 'bearish' : 'neutral';
  if (sourceId === 'funding' && l !== 'neutral') l = l === 'bullish' ? 'bearish' : 'bullish';
  return l;
}

export function normV1SourceObs(rows, foufiRows = [], { v1Families = false } = {}) {
  const byPublished = new Map((foufiRows || []).filter((f) => validTs(f.published_ts) != null).map((f) => [Number(f.published_ts), f.video_id]));
  return rows.filter((r) => r.status === 'ok' && r.score != null).map((r) => {
    const gem = V1_GEMINI_DERIVED_SOURCES[r.source_id];
    const vid = gem ? byPublished.get(Number(r.observed_at)) : undefined;
    const sc = Number(r.score);
    const issues = [];
    let status = 'valid';
    if (!Number.isFinite(sc) || sc < 0 || sc > 100) { status = 'invalid'; issues.push('score_out_of_range'); }
    const age = validTs(r.fetched_at) != null && validTs(r.observed_at) != null ? r.fetched_at - r.observed_at : null;
    if (age != null && age < -60e3) issues.push('observed_after_fetch');
    if (status === 'valid' && age != null && age > GLM_LIMITS.v1SourceStaleMs) { status = 'stale'; issues.push('observation_older_than_36h'); }
    if (status === 'valid' && issues.length) status = 'degraded';
    const fam = v1Families && !gem ? V1_QUI16_FAMILY[r.source_id] : undefined;
    return item(`v1s:${r.slot_ts}:${r.source_id}`, 'v1_aggregate', {
      quality: { status, issues },
      family: gem ? 'news' : fam,
      origin: 'sentiment-ff75', table: 'server_source_observations', record_id: `${r.slot_ts}:${r.source_id}`,
      independence_key: gem ? (vid ? `src:youtube:${vid}` : `gemini:${r.source_id}:${r.observed_at}`)
        : fam === 'positioning' ? `hl:${r.slot_ts}` : `v1src:${r.source_id}`, asset_scope: ['*'],
      derived_from: gem && vid ? [`gem:foufi:${vid}`] : [],
      times: times({ retrieved_ts: r.fetched_at, event_ts: r.observed_at }, ['retrieved_ts']),
      content: { kind: 'v1_source_score', source_id: String(r.source_id), score: Number(r.score),
        observed_ts_semantics: 'publisher_time_if_given_else_fetch_time',
        ...(fam ? { qui16_family: fam, lean: v1Lean(r.source_id, r.score), lean_rule: r.source_id === 'funding' ? 'contrarian: score >= 55 bearish, <= 45 bullish' : 'score >= 55 bullish, <= 45 bearish' } : {}),
        ...(gem ? { ai_derived: gem, verification: vid ? 'derived_from_listed_gemini_summary' : 'gemini_summary_not_in_package' } : {}) },
    });
  });
}

export function normV1History(rows) {
  return rows.map((r) => {
    const src = safeJson(r.sources_json);
    const sc = Number(r.score);
    const bad = r.score == null || !Number.isFinite(sc) || sc < 0 || sc > 100;
    const quality = bad ? { status: 'invalid', issues: ['score_missing_or_out_of_range'] }
      : src === undefined ? { status: 'degraded', issues: ['sources_json_malformed'] } : { status: 'valid', issues: [] };
    return item(`v1h:${r.id}`, 'v1_aggregate', {
      origin: 'sentiment-ff75', table: 'history', record_id: r.id, independence_key: 'v1agg', asset_scope: ['*'], quality,
      times: times({ created_ts: r.ts }, ['created_ts']),
      content: { kind: 'v1_composite_reading', score: r.score ?? null, technical_score: r.technical_score ?? null,
        regime_mag: r.regime_mag ?? null, bottom_score: r.bottom_score ?? null, gold_regime: r.gold_regime ?? null,
        source_scores: src && typeof src === 'object' ? Object.fromEntries(Object.entries(src).slice(0, 20)) : null,
        sources_parse: src === undefined ? 'malformed' : (src ? 'ok' : 'missing') },
    });
  });
}

// Llama-3.1-8B technical read: a V1 model interpretation of price, so its family is `market`, not news.
export function normV1Technical(rows) {
  return rows.map((r) => item(`v1t:${r.id}`, 'v1_ai_interpretation', {
    family: 'market', origin: 'sentiment-ff75', table: 'technical_eval', record_id: r.id, independence_key: 'v1tech',
    times: times({ created_ts: r.ts }, ['created_ts']),
    content: { kind: 'v1_technical_read', model: '@cf/meta/llama-3.1-8b-instruct-fast', score: r.score ?? null,
      text: sanitizeText(r.evaluation) },
  }));
}

export function normV1RiskRegime(rows) {
  return rows.map((r) => item(`v1r:${r.ts}`, 'v1_aggregate', {
    origin: 'sentiment-ff75', table: 'risk_regime_readings', record_id: r.ts, independence_key: 'v1agg', asset_scope: ['*'],
    times: times({ created_ts: r.generated_ts ?? r.ts }, ['created_ts']),
    content: { kind: 'v1_risk_regime', version: r.version ?? null, status: r.status ?? null, score: r.score ?? null, regime: r.regime ?? null },
  }));
}

// Per-source status of V1's last server slot (ok / stale / error / timeout / unavailable): failed sources are reported,
// never silently dropped (V1 records them with status and no score).
export function v1SourceStatusSummary(rows) {
  const by = {};
  for (const r of rows || []) { const st = String(r.status || 'unknown'); (by[st] = by[st] || []).push(String(r.source_id)); }
  for (const k of Object.keys(by)) by[k].sort();
  return { slot_ts: rows && rows.length ? Math.max(...rows.map((r) => Number(r.slot_ts) || 0)) : null, by_status: by };
}

// Foufi: the Gemini summary is an interpretation; the video itself is the original source (metadata only: there is no
// stored transcript, so none is claimed). Both share one independence key: one confirmation, not two.
// Same tie order as SQLite's default BINARY collation in the v1_foufi query (`video_id DESC`). JS `<` compares UTF-16 code
// units; SQLite BINARY compares UTF-8 bytes. Both give the same order for YouTube IDs ([A-Za-z0-9_-], ASCII). Never
// localeCompare: it is case-insensitive-first and would reorder mixed-case ties.
function binaryDesc(x, y) { const a = String(x), b = String(y); return a < b ? 1 : a > b ? -1 : 0; }

export function normV1Foufi(rows, cutoffTs, { keep = 3, v1Families = false } = {}) {
  const out = [];
  // The newest `keep` videos are considered whatever the state of their summary, so a failed or malformed Gemini summary
  // is reported (as an invalid item, excluded with its reason) instead of silently disappearing.
  const usable = rows
    // Both times valid BEFORE the top-N selection, so an invalid fetch time cannot displace a valid video.
    .filter((r) => validTs(r.published_ts) != null && validTs(r.fetched_ts) != null)
    .sort((a, b) => b.published_ts - a.published_ts || binaryDesc(a.video_id, b.video_id))
    .slice(0, keep);
  for (const r of usable) {
    const key = `src:youtube:${r.video_id}`;
    const orig = `src:youtube:${r.video_id}`;
    const s0 = safeJson(r.summary_json);
    const ev = s0 && s0.evidence && typeof s0.evidence === 'object' ? s0.evidence : null;
    const verified = !!(ev && ev.status === 'ok' && Array.isArray(ev.quotes) && ev.quotes.length > 0);
    out.push(item(orig, 'original_source', {
      // QUI-16: a video with WP1 verbatim quotes (timestamped, checkable) is family 'narrative'; otherwise 'news' as before.
      family: v1Families && verified ? 'narrative' : undefined,
      origin: 'youtube', table: 'foufi_digest', record_id: r.video_id, independence_key: key, asset_scope: ['*'],
      // Operational first availability = when V1 fetched the video (fetched_ts), never the publication time: no fallback.
      // published_ts stays in times.published_ts (public time, a separately labelled estimand).
      times: times({ published_ts: r.published_ts, retrieved_ts: r.fetched_ts }, ['retrieved_ts']),
      content: { kind: 'video', host: host(r.url), title: sanitizeText(r.title, 160), video_type: r.video_type ?? null,
        transcript_available: false,
        // The quotes enter the package only with GLM_V1_FAMILIES = "1": with the flag off the package is byte-identical to before.
        ...(v1Families && ev ? { evidence: { version: ev.version ?? null, status: ev.status ?? null, horizon: ev.horizon ?? null,
          quotes: (Array.isArray(ev.quotes) ? ev.quotes : []).slice(0, 3).map((q) => ({ t: q && q.t, fr: sanitizeText(q && q.fr, 300) })),
          price_levels: (Array.isArray(ev.price_levels) ? ev.price_levels : []).slice(0, 6) } } : {}) },
    }));
    const s = safeJson(r.summary_json);
    const btc = s && s.coins && s.coins.BTC ? s.coins.BTC : null;
    const btcScore = btc && btc.score !== null && btc.score !== undefined && Number.isFinite(Number(btc.score)) ? Number(btc.score) : null;
    const issues = [];
    let status = 'valid';
    if (r.summary_json == null) { status = 'invalid'; issues.push('summary_missing' + (r.transcript_status ? ':' + String(r.transcript_status).slice(0, 20) : '')); }
    else if (s === undefined) { status = 'invalid'; issues.push('summary_malformed'); }
    else if (!s || typeof s !== 'object' || !s.coins || r.transcript_status === 'unstructured') { status = 'invalid'; issues.push('summary_unstructured'); }
    else if (btcScore != null && (btcScore < -2 || btcScore > 2)) { status = 'invalid'; issues.push('btc_score_out_of_range'); }
    else if (btcScore == null) { status = 'degraded'; issues.push('btc_score_missing'); }
    out.push(item(`gem:foufi:${r.video_id}`, 'gemini_interpretation', {
      quality: { status, issues },
      origin: 'sentiment-ff75', table: 'foufi_digest', record_id: r.video_id, independence_key: key, derived_from: [orig],
      asset_scope: ['*'],
      // A summary is available when V1 fetched (generated) it, never earlier than the video itself.
      times: times({ published_ts: r.published_ts, retrieved_ts: r.fetched_ts }, ['retrieved_ts']),
      content: s ? { kind: 'gemini_video_summary', model: GEMINI_MODEL_NOTE, content_id: contentId(r.summary_json),
        verification: 'original_metadata_only (no transcript stored: claims cannot be checked against the video)',
        overall_lean: r.overall_lean ?? null,
        market_summary: sanitizeText(s.market_summary),
        macro: s.macro ? { lean: s.macro.lean ?? null, text: sanitizeText(s.macro.text, 200) } : null,
        micro: s.micro ? { lean: s.micro.lean ?? null, text: sanitizeText(s.micro.text, 200) } : null,
        tradfi: s.tradfi ? { lean: s.tradfi.lean ?? null, text: sanitizeText(s.tradfi.text, 200) } : null,
        btc: btc ? { score: btcScore, note: sanitizeText(btc.note, 200) } : null,
        dominant_driver: s.dominant_driver ?? null, major_catalyst: s.major_catalyst?.name ? sanitizeText(s.major_catalyst.name, 120) : null }
        : { kind: 'gemini_video_summary', parse: r.summary_json == null ? 'missing' : 'malformed', content_id: contentId(r.summary_json),
          transcript_status: r.transcript_status ?? null, error: sanitizeText(r.error_message, 120) },
    }));
  }
  return out;
}

export function normV1Catalysts(rows, cutoffTs) {
  const out = [];
  for (const r of rows) {
    const ts = validTs(r.ts);
    if (ts == null || ts < cutoffTs - 7 * DAY) continue;
    if (r.coin && !['BTC', '*'].includes(String(r.coin).toUpperCase())) continue;
    const cu = canonicalUrl(r.source_url);
    const key = cu ? `url:${cu}` : `catalyst:${r.id}`;
    const derived = [];
    if (cu) {
      const oref = `src:url:${r.id}`;
      derived.push(oref);
      out.push(item(oref, 'original_source', {
        origin: host(cu) || 'unknown', table: 'coin_catalyst_log', record_id: r.id, independence_key: key,
        times: times({ published_ts: r.first_public_timestamp, retrieved_ts: r.discovery_timestamp ?? r.ts }, ['retrieved_ts']),
        content: { kind: 'headline', host: host(cu), headline: sanitizeText(r.headline_matched, 200), source: r.headline_source ?? null },
      }));
    }
    const gemini = r.investigation_id != null && String(r.investigation_id) !== '';
    out.push(item(`cat:${r.id}`, gemini ? 'gemini_interpretation' : 'v1_ai_interpretation', {
      quality: cu ? { status: 'valid', issues: [] } : { status: 'degraded', issues: ['no_original_reference'] },
      family: 'news', origin: gemini ? 'pulseworker-v2 (historical gemini investigation)' : 'sentiment-ff75', table: 'coin_catalyst_log',
      record_id: r.id, independence_key: key, derived_from: derived,
      times: times({ created_ts: r.ts, published_ts: r.first_public_timestamp }, ['created_ts']),
      content: { kind: 'catalyst_classification', model: gemini ? 'gemini (historical V2 investigation; version in gemini_investigations)' : '@cf/meta/llama-3.1-8b-instruct-fast',
        verification: cu ? 'original_linked' : 'no_original (unverified against an original source)',
        content_id: contentId(JSON.stringify([r.headline_matched ?? null, r.extracted_reason ?? null, r.verdict ?? null, r.direction ?? null, r.category ?? null])),
        price_move_pct: r.price_move_pct ?? null, verdict: r.verdict ?? null, category: r.category ?? null,
        direction: r.direction ?? null, confidence: r.confidence ?? null, reason: sanitizeText(r.extracted_reason, 200),
        source_grounded: r.source_grounded ?? null },
    }));
  }
  return out;
}

// Frozen V2 Gemini daily BTC analyses (cron stopped 2026-11-17): the newest one at or before the cutoff becomes an
// item (an AI market narrative with no original source; marked stale once older than 24 h). Its own resolved outcome is
// shown only if resolved by the cutoff. Track-record counts are computed separately (summarizeGeminiDaily).
export function normGeminiDaily(rows, cutoffTs) {
  const r = rows.filter((x) => validTs(x.ts) != null && x.ts <= cutoffTs).sort((a, b) => b.ts - a.ts)[0];
  if (!r) return [];
  const resolved = validTs(r.resolved_ts) != null && r.resolved_ts <= cutoffTs;
  return [item(`gem:daily:${r.id}`, 'gemini_interpretation', {
    family: 'news', origin: 'pulseworker-v2 (historical, frozen)', table: 'gemini_daily_analysis', record_id: r.id,
    quality: cutoffTs - r.ts > GLM_LIMITS.freshMs ? { status: 'stale', issues: ['older_than_24h'] } : { status: 'valid', issues: [] },
    independence_key: `gemini:daily:${r.id}`, asset_scope: ['BTC'],
    times: times({ created_ts: r.ts }, ['created_ts']),
    content: { kind: 'gemini_daily_analysis', model: 'gemini (historical V2 daily analysis)', bias_short: r.bias_short ?? null,
      bias_medium: r.bias_medium ?? null, bias_long: r.bias_long ?? null, narrative: sanitizeText(r.narrative, 200),
      content_id: contentId(JSON.stringify([r.bias_short ?? null, r.bias_medium ?? null, r.bias_long ?? null, r.narrative ?? null])),
      verification: 'no_original (market narrative; no source documents stored)',
      own_outcome: resolved ? (Number(r.bias_short_correct) === 1 ? 'bias_short_correct' : 'bias_short_wrong') : 'unresolved_at_cutoff',
      stale: cutoffTs - r.ts > GLM_LIMITS.freshMs },
  })];
}

// Frozen V2 Gemini daily analyses: track record (counts computed in code).
export function summarizeGeminiDaily(rows, cutoffTs) {
  const resolved = rows.filter((r) => validTs(r.resolved_ts) != null && r.resolved_ts <= cutoffTs && r.bias_short_correct != null);
  const latest = rows.map((r) => validTs(r.ts)).filter((x) => x != null && x <= cutoffTs).sort((a, b) => b - a)[0] ?? null;
  return { kind: 'gemini_daily_track_record', model: 'gemini (historical, V2, cron off since 2026-11-17)',
    n_resolved: resolved.length, n_correct: resolved.filter((r) => Number(r.bias_short_correct) === 1).length,
    latest_ts: latest };
}

export function normCollector(rows) {
  return rows.map((r) => {
    const cu = canonicalUrl(r.canonical_url);
    const issues = [];
    if (!r.title || !String(r.title).trim()) issues.push('missing_title');
    if (!cu) issues.push('missing_or_invalid_url');
    return item(`ev:${r.evidence_id}`, 'collector_evidence', {
      quality: issues.length ? { status: 'invalid', issues } : { status: 'valid', issues: [] },
      origin: String(r.source_id), table: 'sv2_evidence', record_id: r.evidence_id,
      independence_key: cu ? `url:${cu}` : `ev:${r.evidence_id}`, asset_scope: ['*'],
      times: times({ published_ts: r.published_ts, retrieved_ts: r.retrieved_ts }, ['retrieved_ts']),
      content: { kind: 'evidence', source_id: String(r.source_id), source_family: r.family ?? null, host: host(r.canonical_url),
        title: sanitizeText(r.title, 160), summary: sanitizeText(r.summary, 200), dup_of: r.dup_of ?? null },
      ident: { title_hash: r.title_hash ?? null, content_hash: r.content_hash ?? null },
    });
  });
}

export function normEvents(rows) {
  return rows.filter((r) => !r.asset || ['BTC', '*', 'ALL', 'CRYPTO'].includes(String(r.asset).toUpperCase())).map((r) => {
    const cu = canonicalUrl(r.source_url);
    return item(`evt:${r.event_id}`, 'collector_evidence', {
      origin: String(r.source || 'event_ledger'), table: 'event_ledger', record_id: r.event_id,
      independence_key: cu ? `url:${cu}` : `evt:${r.event_id}`,
      times: times({ event_ts: r.source_ts, retrieved_ts: r.detected_ts }, ['retrieved_ts']),
      content: { kind: 'detected_event', event_type: r.event_type ?? null, direction: r.direction ?? null,
        severity: r.severity ?? null, status: r.status ?? null, explanation: sanitizeText(r.explanation, 200) },
    });
  });
}

// Market: one summary item computed from btc_data at or before the cutoff. Returns null when there is no price.
export function normMarket(rows, cutoffTs) {
  const pts = rows.map((r) => ({ ts: validTs(r.ts), p: Number(r.btc_price) }))
    .filter((x) => x.ts != null && x.ts <= cutoffTs && Number.isFinite(x.p) && x.p > 0).sort((a, b) => a.ts - b.ts);
  if (!pts.length) return null;
  const last = pts[pts.length - 1];
  const at = (ms) => { let best = null; for (const x of pts) if (x.ts <= last.ts - ms) best = x; return best; };
  const ret = (ms) => { const a = at(ms); return a ? Math.round((last.p / a.p - 1) * 1e4) / 100 : null; };
  const lr = [];
  for (let i = 1; i < pts.length; i++) if (pts[i].ts - pts[i - 1].ts > 60e3) lr.push(Math.log(pts[i].p / pts[i - 1].p));
  const sd = lr.length > 2 ? Math.sqrt(lr.reduce((s, x) => s + x * x, 0) / lr.length) : null;
  return item(`mkt:btc:${last.ts}`, 'market_data', {
    origin: 'pulseworker-v2', table: 'btc_data', record_id: last.ts, independence_key: 'market:btc',
    times: times({ created_ts: last.ts }, ['created_ts']),
    content: { kind: 'btc_market_summary', price: last.p, ret_6h_pct: ret(6 * H), ret_24h_pct: ret(DAY), ret_48h_pct: ret(2 * DAY),
      tick_return_sd_pct: sd == null ? null : Math.round(sd * 1e4) / 100, n_points: pts.length,
      high_48h: Math.max(...pts.map((x) => x.p)), low_48h: Math.min(...pts.map((x) => x.p)) },
  });
}

// V2 24 h track record: only outcomes resolved by the cutoff (a later resolution is look-ahead).
export function normV2Track(rows, cutoffTs) {
  const resolved = rows.filter((r) => validTs(r.resolved_ts) != null && r.resolved_ts <= cutoffTs && r.realized_up != null);
  if (!resolved.length) return null;
  const hits = resolved.filter((r) => (Number(r.p_up) >= 0.5) === (Number(r.realized_up) === 1)).length;
  return item(`v2t:24:${cutoffTs}`, 'v2_prediction', {
    origin: 'pulseworker-v2', table: 'predictions', record_id: resolved.map((r) => r.id).join(','), independence_key: 'v2',
    times: times({ created_ts: Math.max(...resolved.map((r) => r.resolved_ts)) }, ['created_ts']),
    content: { kind: 'v2_track_record', horizon_hours: 24, n_resolved: resolved.length, n_direction_correct: hits },
  });
}

// V2 baseline as served (the displayed headline), from the prediction snapshot body: cycle_p_up for a non-original
// chosen variant, else p_up (owner decision 2026-11-19; mirrors the frontend's headlineOf).
export function headlineBaseline(body) {
  if (!body || typeof body !== 'object') return null;
  const sel = body.selection;
  // Exact mirror of CryptoPulseV2 headlineOf(): non-original -> cycle_p_up when it is a number, else chosen_p_up.
  if (sel && sel.ok && sel.chosen_variant && sel.chosen_variant !== 'original') {
    if (typeof sel.cycle_p_up === 'number' && Number.isFinite(sel.cycle_p_up)) {
      return { baseline_p_up: sel.cycle_p_up, baseline_source: 'cycle_p_up', chosen_variant: sel.chosen_variant };
    }
    if (typeof sel.chosen_p_up === 'number' && Number.isFinite(sel.chosen_p_up)) {
      return { baseline_p_up: sel.chosen_p_up, baseline_source: 'chosen_p_up', chosen_variant: sel.chosen_variant };
    }
    return null;
  }
  // Original variant: the served core value (QUI-13 decision C, served-p.js): raw p_up of exactly 0 or 1 is replaced by
  // calibrated_p_up. Computed from p_up and calibrated_p_up, so stored snapshot bodies from before the change agree.
  if (Number.isFinite(Number(body.p_up)) && body.p_up !== null && body.p_up !== '') {
    const sv = servedCoreP(Number(body.p_up), typeof body.calibrated_p_up === 'number' ? body.calibrated_p_up : null);
    // Keep the served source as baseline provenance (ChatGPT P2 on #243): 'p_up' | 'calibrated_extreme' | 'p_up_extreme_uncalibrated'.
    const source = sv.served_p_up_source;
    return { baseline_p_up: sv.served_p_up, baseline_source: source, chosen_variant: sel?.chosen_variant ?? null };
  }
  return null;
}

export function normV2Sentiment(rows) {
  return rows.map((r) => item(`v2s:${r.result_id}`, 'v2_sentiment', {
    origin: 'pulseworker-v2', table: 'sentiment_v2_results', record_id: r.result_id, independence_key: 'v2',
    times: times({ created_ts: r.created_ts ?? r.decision_ts, event_ts: r.decision_ts }, ['created_ts']),
    content: { kind: 'v2_sentiment', calc_version: r.calc_version ?? null, status: r.status ?? null,
      score: r.sentiment_score ?? null, class: r.sentiment_class ?? null, confidence: r.confidence ?? null,
      evidence_coverage: r.evidence_coverage ?? null },
  }));
}

// TimesFM: a forecast is available at its row creation time (`ts`), never at its input cutoff. Resolved outcomes are
// admissible only if resolved by the decision cutoff.
export function normTimesfm(rows, cutoffTs) {
  const items = [];
  const sorted = rows.filter((r) => validTs(r.ts) != null && r.ts <= cutoffTs).sort((a, b) => b.ts - a.ts);
  const latest = sorted[0];
  if (latest) {
    items.push(item(`tfm:${latest.id}`, 'forecast_timesfm', {
      origin: 'github-actions exp004-timesfm', table: 'experiment_4_timesfm', record_id: latest.id, independence_key: 'model:timesfm',
      times: times({ created_ts: latest.ts, input_cutoff_ts: latest.input_end_ts, target_ts: latest.target_ts }, ['created_ts']),
      content: { kind: 'timesfm_forecast', model_version: latest.model_version ?? null, horizon_hours: latest.horizon_hours,
        price_at_prediction: latest.price_at_prediction ?? null, forecast_price: latest.forecast_price ?? null,
        predicted_return_pct: latest.predicted_return_pct ?? null, direction: latest.direction ?? null,
        uncertainty: 'not_supplied (point forecast; quantiles not stored)' },
    }));
  }
  const res = sorted.slice(1).filter((r) => validTs(r.resolved_ts) != null && r.resolved_ts <= cutoffTs && r.correct != null);
  return { items, latest: latest || null, track: { n_resolved: res.length, n_correct: res.filter((r) => Number(r.correct) === 1).length } };
}

// Chronos-2: parse the derived ledger (format exp008-chronos-ledger-v1); never imputes a missing pair.
export function normChronos(ledger, cutoffTs, horizon = 24) {
  if (!ledger || ledger.format !== 'exp008-chronos-ledger-v1' || !Array.isArray(ledger.forecasts)) {
    return { items: [], latest: null, track: { n_resolved: 0, n_correct: 0 }, error: 'ledger_unavailable_or_unknown_format' };
  }
  const fs = ledger.forecasts.filter((f) => f && f.coin === 'BTC' && Number(f.horizon_hours) === horizon && validTs(f.issued_ts) != null && f.issued_ts <= cutoffTs)
    .sort((a, b) => b.issued_ts - a.issued_ts);
  const latest = fs[0] || null;
  const items = [];
  if (latest) {
    items.push(item(`chr:${latest.id}`, 'forecast_chronos', {
      origin: 'github-actions exp008-chronos', table: 'research-data/exp008-chronos', record_id: latest.id, independence_key: 'model:chronos',
      times: times({ created_ts: latest.issued_ts, input_cutoff_ts: latest.input_end_ts, target_ts: latest.target_ts }, ['created_ts']),
      content: { kind: 'chronos_forecast', model_id: latest.model_id ?? null, model_revision: latest.model_revision_resolved ?? latest.model_revision ?? null,
        horizon_hours: horizon, price_at_prediction: latest.price_at_prediction ?? null, forecast_median: latest.forecast_median ?? null,
        forecast_q10: latest.forecast_q10 ?? null, forecast_q90: latest.forecast_q90 ?? null,
        predicted_return_pct: latest.predicted_return_pct ?? null, direction: latest.direction ?? null, timesfm_ts: latest.timesfm_ts ?? null },
    }));
  }
  const res = fs.slice(1).filter((f) => validTs(f.resolved_ts) != null && f.resolved_ts <= cutoffTs && f.correct != null);
  return { items, latest, track: { n_resolved: res.length, n_correct: res.filter((f) => f.correct === true || Number(f.correct) === 1).length } };
}

// Bounded Chronos ledger fetch (1 subrequest, size + time capped, no retry). Returns { ledger, error }.
export const GLM_CHRONOS_LEDGER_URL =
  'https://raw.githubusercontent.com/quiquandon-oss/PulseWorkerV2/research-data/exp008-chronos/exp008_chronos/derived/ledger.json';

// One download per isolate per 10 minutes when the real network fetch is used (the hourly chain read it twice: the GLM
// trigger and the V2 forecast family; audit review 2026-11-21, P3-2). A failed download is never cached.
let _chronosMemo = null;
export const CHRONOS_MEMO_MS = 10 * 60 * 1000;
export async function fetchChronosLedger(fetchImpl = fetch, opts = {}) {
  const real = typeof fetch === 'function' && fetchImpl === fetch && !opts.url;
  if (real && _chronosMemo && Date.now() - _chronosMemo.at < CHRONOS_MEMO_MS) return _chronosMemo.result;
  const result = await fetchChronosLedgerOnce(fetchImpl, opts);
  if (real && result && result.ledger) _chronosMemo = { at: Date.now(), result };
  return result;
}
async function fetchChronosLedgerOnce(fetchImpl = fetch, { url = GLM_CHRONOS_LEDGER_URL, maxBytes = GLM_LIMITS.chronosMaxBytes, timeoutMs = GLM_LIMITS.chronosTimeoutMs } = {}) {
  const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = ctl ? setTimeout(() => ctl.abort(), timeoutMs) : null;
  try {
    const r = await fetchImpl(url, { signal: ctl?.signal, headers: { accept: 'application/json' } });
    if (!r.ok) return { ledger: null, error: `http_${r.status}` };
    const len = Number(r.headers?.get?.('content-length'));
    if (Number.isFinite(len) && len > maxBytes) return { ledger: null, error: 'too_large' };
    const text = await r.text();
    if (text.length > maxBytes) return { ledger: null, error: 'too_large' };
    try { return { ledger: JSON.parse(text), error: null }; } catch { return { ledger: null, error: 'malformed_json' }; }
  } catch (e) {
    return { ledger: null, error: e?.name === 'AbortError' ? 'timeout' : 'fetch_failed' };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ---------- glm-input-4: technical indicators and decision history ----------

// Prompt-side precision (production 2026-11-22 22:00: GLM quoted 2.347 as "2.35" and the exact grounding rule rejected it):
// values >= 100 in absolute terms as whole numbers, everything else to 2 decimals, so a quoted value matches DATA exactly.
// Full precision stays in the stored snapshot (decision_context) and its hash.
export function promptNum(x) {
  if (x == null || !Number.isFinite(Number(x))) return x ?? null;
  const n = Number(x);
  return Math.abs(n) >= 100 ? Math.round(n) : Math.round(n * 100) / 100;
}
const promptNums = (o) => (o ? Object.fromEntries(Object.entries(o).map(([k, v]) => [k, typeof v === 'number' ? promptNum(v) : v])) : o);

// Deterministic technical snapshot (technical/snapshot.js) -> one item per timeframe. Available when its last candle
// closed; computed by code, never by GLM. Same independence key as the btc_data market summary: both are derived from
// BTC prices, so they are ONE evidence chain (no double counting with market data or among themselves).
export function normTechnical(snapshots, cutoffTs) {
  const out = [];
  for (const s of snapshots || []) {
    if (!s || !s.snapshot_id || !s.values) continue;
    const status = s.status === 'ok' ? 'valid' : s.status === 'stale' ? 'stale' : 'invalid';
    const issues = [...(s.status !== 'ok' ? ['freshness:' + s.quality?.freshness] : []), ...((s.quality?.unavailable_indicators || []).map((k) => 'insufficient_history:' + k)),
      ...(s.quality?.gaps ? ['candle_gaps:' + s.quality.gaps] : [])];
    const it = s.interpretation || {};
    out.push(item(`tech:${s.asset}:${s.timeframe}:${s.latest_close_ts}`, 'technical_indicators', {
      origin: 'pulseworker-v2 technical/' + s.calc_version, table: 'hyperliquid-candles', record_id: s.snapshot_id, independence_key: 'market:btc',
      times: times({ created_ts: s.latest_close_ts }, ['created_ts']),
      quality: { status: status === 'valid' && issues.length ? 'degraded' : status, issues },
      ident: { content_hash: s.hash },
      // params: the indicator periods (EMA 12/26, MACD 9, Bollinger 20 x 2, ATR 14, momentum 10, RV 20, RSI 14) are part of
      // DATA, so "EMA 26" in an answer is grounded (production 2026-11-23 07:00: "26" was rejected as ungrounded).
      content: { kind: 'technical_snapshot', timeframe: s.timeframe, candles: s.quality?.n_candles, params: s.params || null, values: promptNums(s.values),
        trend: it.trend ? { direction: it.trend.direction, strength: it.trend.strength, ema_spread_atr: promptNum(it.trend.ema_spread_atr) } : null,
        momentum: it.momentum ? { state: it.momentum.state, macd_vs_signal: it.momentum.macd_vs_signal, recent_cross: it.momentum.recent_cross, momentum10_sign: it.momentum.momentum10_sign } : null,
        volatility: it.volatility ? { regime: it.volatility.regime, rv20_percentile: it.volatility.rv20_percentile } : null,
        atr: it.atr ? { movement_risk: it.atr.movement_risk, atr_pct_of_price: promptNum(it.atr.atr_pct_of_price) } : null,
        bollinger: it.bollinger ? { position: it.bollinger.position, width_state: it.bollinger.width_state } : null,
        agreement: it.agreement ? { state: it.agreement.state, components: it.agreement.components } : null,
        rules_version: s.rules_version },
    }));
  }
  return out;
}

// Resolved past GLM decisions (glm/learning.js buildLearningContext). AI-derived context: it qualifies confidence and
// never corroborates a direction (signal.js isAiDerived). Available at the cutoff (all outcomes resolved by then).
export function normLearning(ctx, cutoffTs) {
  if (!ctx) return [];
  return [item(`learn:BTC:24:${cutoffTs}`, 'glm_learning', {
    origin: 'pulseworker-v2 glm/learning', table: 'glm_decision_outcomes', record_id: (ctx.example_signal_ids || []).join(',') || 'none',
    independence_key: 'glm:history', times: times({ created_ts: cutoffTs }, ['created_ts']),
    content: { kind: 'glm_decision_history', current_conditions: ctx.current_conditions, overall: ctx.overall,
      same_trend_and_volatility: ctx.same_trend_and_volatility, same_indicator_agreement: ctx.same_indicator_agreement,
      technical_trend_vs_outcome: ctx.technical_trend_vs_outcome, examples: ctx.examples, sample: ctx.sample, limitations: ctx.limitations },
  })];
}
