// Production D1 migration helper (owner authorisation 2026-11-22 for 0033). Allow-list only; every statement must be
// additive (assertAdditive, shared with the staging tool); before/after evidence proves existing rows are untouched.
//   node scripts/production-migration.mjs check <file>                   -> validates the file is allow-listed and additive
//   node scripts/production-migration.mjs verify <file> <pre.json> <post.json>  -> compares wrangler --json outputs
import { readFileSync } from 'node:fs';
import { assertAdditive } from './staging-migrations.mjs';

export const PRODUCTION_ALLOWED = Object.freeze({
  '0033_glm_decision_outcomes.sql': Object.freeze({ table: 'glm_decision_outcomes', index: 'idx_glm_outcomes_asset_h_resolved', preserved: ['glm_runs', 'glm_signals', 'glm_adjustments', 'predictions'] }),
  // CMC integration (owner licensing green light 2026-11-22): three cmc_* tables + two indexes, nothing else touched. Required only
  // before CMC_ENABLED is set to "1" in production; harmless while the integration is off.
  '0034_cmc_market_intelligence.sql': Object.freeze({ objects: ['cmc_credit_budget', 'cmc_snapshots', 'cmc_usage_daily', 'idx_cmc_credit_budget_month', 'idx_cmc_snapshots_dataset_fetched'], preserved: ['predictions', 'glm_runs'] }),
  // Sentiment V3 (owner decision OD-26, 2026-11-27): one table + one index, nothing else touched. Required before SV3_ENABLED = "1".
  '0035_sentiment_v3_results.sql': Object.freeze({ objects: ['sentiment_v3_results', 'idx_sv3_asset_version_ts'], preserved: ['sentiment_v2_results', 'predictions', 'cmc_snapshots'] }),
  // QUI-16 per-lane audit (owner approval 2026-12-03): one table, nothing else touched. Required before GLM_TOTAL_CAP > 0 for full audit.
  '0036_glm_adjustment_lanes.sql': Object.freeze({ objects: ['glm_adjustment_lanes'], preserved: ['glm_adjustments'] }),
  // QUI-16 regime lane (owner decision 2026-12-04, recorded §12 delegation, comment 61925cfe): one table + one index. Required
  // before GLM_REGIME_LANE_CAP > 0 for the audit and the learning data (without it the lane uses its prior only).
  '0037_glm_regime.sql': Object.freeze({ objects: ['glm_regime', 'idx_glm_regime_origin'], preserved: ['glm_adjustments', 'predictions'] }),
});
const objectsOf = (spec) => (spec.objects ? [...spec.objects] : [spec.table, spec.index]);

export function checkFile(file, sql) {
  const spec = PRODUCTION_ALLOWED[file];
  if (!spec) throw new Error(`${file} is not on the production allow-list`);
  const objects = assertAdditive(file, sql);
  const names = objects.map((o) => o.name).sort();
  const expected = objectsOf(spec).sort();
  if (JSON.stringify(names) !== JSON.stringify(expected)) throw new Error(`${file} creates ${names.join(',')}, expected ${expected.join(',')}`);
  return spec;
}

// The evidence query (one statement per result set, run with wrangler d1 execute --json).
export function evidenceSql(spec) {
  return [`SELECT name, type FROM sqlite_master WHERE name IN (${objectsOf(spec).map((n) => `'${n}'`).join(', ')}) ORDER BY name`,
    ...spec.preserved.map((t) => `SELECT '${t}' AS t, COUNT(*) AS n FROM ${t}`)].join('; ');
}

// wrangler --json returns [{ results: [...] }, ...] for a multi-statement command.
export function parseEvidence(json) {
  const sets = (Array.isArray(json) ? json : [json]).map((r) => (r && r.results) || []);
  return { objects: sets[0].map((r) => r.name).sort(), counts: Object.fromEntries(sets.slice(1).map((s) => [s[0].t, Number(s[0].n)])) };
}

export function verify(spec, pre, post) {
  const errs = [];
  for (const n of objectsOf(spec)) if (!post.objects.includes(n)) errs.push(`missing after migration: ${n}`);
  // rows can only grow (live writers); a decrease would mean data loss
  for (const [t, n] of Object.entries(pre.counts)) if (!(post.counts[t] >= n)) errs.push(`${t}: ${n} rows before, ${post.counts[t]} after`);
  return errs;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [cmd, file, a, b] = process.argv.slice(2);
  const sql = readFileSync(`.ai/migrations/${file}`, 'utf8');
  const spec = checkFile(file, sql);
  if (cmd === 'check') { console.log(evidenceSql(spec)); process.exit(0); }
  if (cmd === 'verify') {
    const pre = parseEvidence(JSON.parse(readFileSync(a, 'utf8'))), post = parseEvidence(JSON.parse(readFileSync(b, 'utf8')));
    console.log(JSON.stringify({ pre, post }, null, 2));
    const errs = verify(spec, pre, post);
    if (errs.length) { console.error(errs.join('\n')); process.exit(1); }
    console.log(`verified: ${objectsOf(spec).join(', ')} present; preserved tables not reduced`);
    process.exit(0);
  }
  console.error('usage: check|verify <file> [pre.json post.json]'); process.exit(2);
}
