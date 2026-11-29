// glmWhy: the model's own words for a run, shown with each decision (/api/glm/signals). Display only.
import { describe, it, expect } from 'vitest';
import { glmWhy } from '../glm/runner.js';

describe('glmWhy', () => {
  it('returns the 24 h rationale, uncertainty, limitations and technical note', () => {
    const w = glmWhy({ status: 'completed', uncertainty: 'medium', limitations: ['a', 'b', 'c', 'd', 'e'],
      technical_assessment: { note: 'trend bearish' },
      horizons: [{ horizon_hours: 24, direction: 'DOWN', strength: 'moderate', rationale: 'Bearish technicals.' }] });
    expect(w).toEqual({ status: 'completed', rationale: 'Bearish technicals.', uncertainty: 'medium', limitations: ['a', 'b', 'c', 'd'], technical: 'trend bearish' });
  });
  it('explains a no-conclusion run through its limitations', () => {
    const w = glmWhy({ status: 'no_conclusion', horizons: [], uncertainty: 'high', limitations: ['AI forecasts disagree'] });
    expect(w.rationale).toBeNull();
    expect(w.limitations).toEqual(['AI forecasts disagree']);
  });
  it('null when there is nothing to show', () => {
    expect(glmWhy(null)).toBeNull();
    expect(glmWhy({ status: 'failed', horizons: [] })).toBeNull();
  });
});
