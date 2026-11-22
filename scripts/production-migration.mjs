// Production D1 migration helper (owner authorisation 2026-11-22 for 0033). Allow-list only; every statement must be
// additive (assertAdditive, shared with the staging tool); before/after evidence proves existing rows are untouched.
//   node scripts/production-migration.mjs check <file>                   -> validates the file is allow-listed and additive
//   node scripts/production-migration.mjs verify <file> <pre.json> <post.json>  -> compares wrangler --json outputs
import { readFileSync } from 'node:fs';
import { assertAdditive } from './staging-migrations.mjs';

export const PRODUCTION_ALLOWED = Object.freeze({
  '0033_glm_decision_outcomes.sql': Object.freeze({ table: 'glm_decision_outcomes', index: 'idx_glm_outcomes_asset_h_resolved', preserved: ['glm_runs', 'glm_signals', 'glm_adjustments', 'predictions'] }),
});

export function checkFile(file, sql) {
  const spec = PRODUCTION_ALLOWED[file];
  if (!spec) throw new Error(`${file} is not on the production allow-list`);
  const objects = assertAdditive(file, sql);
  const names = objects.map((o) => o.name).sort();
  if (JSON.stringify(names) !== JSON.stringify([spec.index, spec.table].sort())) throw new Error(`${file} creates ${names.join(',')}, expected ${spec.table},${spec.index}`);
  return spec;
}

// The evidence query (one statement per result set, run with wrangler d1 execute --json).
export function evidenceSql(spec) {
  return [`SELECT name, type FROM sqlite_master WHERE name IN ('${spec.table}', '${spec.index}') ORDER BY name`,
    ...spec.preserved.map((t) => `SELECT '${t}' AS t, COUNT(*) AS n FROM ${t}`)].join('; ');
}

// wrangler --json returns [{ results: [...] }, ...] for a multi-statement command.
export function parseEvidence(json) {
  const sets = (Array.isArray(json) ? json : [json]).map((r) => (r && r.results) || []);
  return { objects: sets[0].map((r) => r.name).sort(), counts: Object.fromEntries(sets.slice(1).map((s) => [s[0].t, Number(s[0].n)])) };
}

export function verify(spec, pre, post) {
  const errs = [];
  for (const n of [spec.table, spec.index]) if (!post.objects.includes(n)) errs.push(`missing after migration: ${n}`);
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
    console.log(`verified: ${spec.table} and ${spec.index} present; preserved tables not reduced`);
    process.exit(0);
  }
  console.error('usage: check|verify <file> [pre.json post.json]'); process.exit(2);
}
