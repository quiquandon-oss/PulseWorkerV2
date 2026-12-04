// Production migration path (owner authorisation 2026-11-22): allow-list, additivity, evidence parsing and the workflow's
// gates (main only, approval gate, production environment, no other migration).
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { checkFile, evidenceSql, parseEvidence, verify, PRODUCTION_ALLOWED } from '../scripts/production-migration.mjs';

const SQL = readFileSync('.ai/migrations/0033_glm_decision_outcomes.sql', 'utf8');
const WF = readFileSync('.github/workflows/apply-production-migration.yml', 'utf8');

describe('production migration helper', () => {
  it('accepts only the allow-listed additive 0033 and its exact objects', () => {
    const spec = checkFile('0033_glm_decision_outcomes.sql', SQL);
    expect(spec.table).toBe('glm_decision_outcomes');
    expect(() => checkFile('0031_glm_signal.sql', 'CREATE TABLE x (a)')).toThrow(/allow-list/);
    expect(() => checkFile('0033_glm_decision_outcomes.sql', SQL + '\nDROP TABLE glm_runs;')).toThrow(/additive/);
    expect(() => checkFile('0033_glm_decision_outcomes.sql', 'CREATE TABLE IF NOT EXISTS other (a INTEGER);')).toThrow(/expected/);
    expect(Object.keys(PRODUCTION_ALLOWED)).toEqual(['0033_glm_decision_outcomes.sql', '0034_cmc_market_intelligence.sql', '0035_sentiment_v3_results.sql', '0036_glm_adjustment_lanes.sql', '0037_glm_regime.sql']);
  });
  it('evidence: new objects must exist after, existing tables may not lose rows', () => {
    const spec = PRODUCTION_ALLOWED['0033_glm_decision_outcomes.sql'];
    expect(evidenceSql(spec)).toMatch(/sqlite_master/);
    const mk = (objs, n) => [{ results: objs.map((name) => ({ name })) }, ...spec.preserved.map((t) => ({ results: [{ t, n }] }))];
    const pre = parseEvidence(mk([], 10)), ok = parseEvidence(mk([spec.table, spec.index], 11)), lost = parseEvidence(mk([spec.table, spec.index], 9));
    expect(verify(spec, pre, ok)).toEqual([]);
    expect(verify(spec, pre, lost).length).toBe(spec.preserved.length);
    expect(verify(spec, pre, parseEvidence(mk([spec.table], 10)))).toEqual(['missing after migration: idx_glm_outcomes_asset_h_resolved']);
  });
});

describe('apply-production-migration.yml', () => {
  it('manual, main only, approval gate, production environment, allow-listed input only', () => {
    expect(WF).toMatch(/on:\n  workflow_dispatch:/);
    expect(WF).not.toMatch(/\n  push:|\n  schedule:|pull_request/);
    expect(WF).toMatch(/verify_production_environment\.py --repo "\$\{\{ github\.repository \}\}" --environment production --branch main/);
    expect(WF).toMatch(/environment: production/);
    expect((WF.match(/if: github\.ref == 'refs\/heads\/main'/g) || []).length).toBe(2);
    expect(WF).toMatch(/options:\n {10}- 0033_glm_decision_outcomes\.sql\n {10}- 0034_cmc_market_intelligence\.sql\n {10}- 0035_sentiment_v3_results\.sql\n/);
    expect(WF).toMatch(/production-migration\.mjs check/);
    expect(WF).toMatch(/production-migration\.mjs verify/);
    expect(WF).toMatch(/group: production-migration-pulseworker-v2/);   // never replaces a pending Worker deploy
  });
});

describe('0034 (CMC) on the production allow-list', () => {
  const SQL34 = readFileSync('.ai/migrations/0034_cmc_market_intelligence.sql', 'utf8');
  it('is additive and creates exactly the five cmc_* objects', () => {
    const spec = checkFile('0034_cmc_market_intelligence.sql', SQL34);
    expect(spec.objects).toHaveLength(5);
    expect(() => checkFile('0034_cmc_market_intelligence.sql', SQL34 + '\nCREATE TABLE extra (x INTEGER);')).toThrow(/expected/);
    expect(() => checkFile('0034_cmc_market_intelligence.sql', SQL34 + '\nDROP TABLE predictions;')).toThrow(/additive/);
  });
  it('evidence query and verification cover every created object and preserved tables', () => {
    const spec = PRODUCTION_ALLOWED['0034_cmc_market_intelligence.sql'];
    const sql = evidenceSql(spec);
    for (const n of spec.objects) expect(sql).toContain(`'${n}'`);
    const pre = { objects: [], counts: { predictions: 10, glm_runs: 5 } };
    expect(verify(spec, pre, { objects: [...spec.objects], counts: { predictions: 11, glm_runs: 5 } })).toEqual([]);
    expect(verify(spec, pre, { objects: spec.objects.slice(1), counts: { predictions: 9, glm_runs: 5 } })).toHaveLength(2);
  });
});

describe('0035 (Sentiment V3, OD-26) on the production allow-list', () => {
  const SQL35 = readFileSync('.ai/migrations/0035_sentiment_v3_results.sql', 'utf8');
  it('is additive and creates exactly sentiment_v3_results and its index', () => {
    const spec = checkFile('0035_sentiment_v3_results.sql', SQL35);
    expect(spec.objects).toEqual(['sentiment_v3_results', 'idx_sv3_asset_version_ts']);
    expect(spec.preserved).toContain('sentiment_v2_results');
    expect(() => checkFile('0035_sentiment_v3_results.sql', SQL35 + '\nDROP TABLE sentiment_v2_results;')).toThrow(/additive/);
  });
});
