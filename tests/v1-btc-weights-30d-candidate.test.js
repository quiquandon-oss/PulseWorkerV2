import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

const profile = JSON.parse(readFileSync(
  new URL('../learning/weights/v1-btc-recent30d-candidate-2026-12-17.json', import.meta.url),
  'utf8',
));

describe('V1 recent-30-day BTC source-weight candidate', () => {
  it('is explicitly research-only and does not replace the pinned baseline', () => {
    expect(profile.status).toBe('RESEARCH_ONLY_NOT_ACTIVE');
    expect(profile.baseline_methodology).toBe('v1-defaults@0a1dfb8c');
  });

  it('accounts for all 21 V1 source IDs exactly once', () => {
    expect(profile.sources).toHaveLength(21);
    expect(new Set(profile.sources.map((source) => source.id)).size).toBe(21);
  });

  it('keeps the 19-source adjusted allocation at 100 relative units', () => {
    const adjusted = profile.sources.filter((source) => source.adjusted);
    expect(adjusted).toHaveLength(19);
    const total = adjusted.reduce((sum, source) => sum + source.candidate_effective_weight, 0);
    expect(total).toBeCloseTo(100, 10);
  });

  it('retains global and foufi at their existing effective weights', () => {
    const retained = profile.sources.filter((source) => !source.adjusted);
    expect(retained.map((source) => source.id).sort()).toEqual(['foufi', 'global']);
    expect(retained.reduce((sum, source) => sum + source.candidate_effective_weight, 0)).toBeCloseTo(8.4, 10);
  });

  it('preserves the weight × confidence calculation', () => {
    for (const source of profile.sources) {
      expect(source.candidate_weight * source.confidence).toBeCloseTo(source.candidate_effective_weight, 5);
    }
  });

  it('documents the SoSoValue / ETF-flow overlap control', () => {
    expect(profile.caveats.some((caveat) => /SoSoValue and ETF flows may overlap/.test(caveat))).toBe(true);
  });
});
