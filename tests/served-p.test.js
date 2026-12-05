// QUI-13 owner decision C: the served core probability is never exactly 0 or 1.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { servedCoreP, SERVED_P_VERSION } from '../served-p.js';
import { headlineBaseline } from '../glm/adapters.js';

describe('servedCoreP (decision C)', () => {
  it('replaces raw 0 by calibrated_p_up (prediction 2038: 0 -> 0.504)', () => {
    expect(servedCoreP(0, 0.504)).toEqual({ served_p_up: 0.504, served_p_up_source: 'calibrated_extreme' });
  });
  it('replaces raw 1 by calibrated_p_up', () => {
    expect(servedCoreP(1, 0.542)).toEqual({ served_p_up: 0.542, served_p_up_source: 'calibrated_extreme' });
  });
  it('keeps every raw value strictly between 0 and 1', () => {
    for (const p of [0.001, 0.067, 0.5, 0.667, 0.999]) expect(servedCoreP(p, 0.3)).toEqual({ served_p_up: p, served_p_up_source: 'p_up' });
  });
  it('fails closed when calibrated_p_up is missing or not a strict probability: raw served, source says so', () => {
    for (const c of [null, undefined, NaN, 0, 1, -0.1, 1.2, '0.5']) {
      expect(servedCoreP(0, c)).toEqual({ served_p_up: 0, served_p_up_source: 'p_up_extreme_uncalibrated' });
      expect(servedCoreP(1, c)).toEqual({ served_p_up: 1, served_p_up_source: 'p_up_extreme_uncalibrated' });
    }
  });
  it('returns nulls when p_up is not a number', () => {
    for (const p of [null, undefined, NaN, '0']) expect(servedCoreP(p, 0.5)).toEqual({ served_p_up: null, served_p_up_source: null });
  });
  it('has a version', () => { expect(SERVED_P_VERSION).toBe('served-p-1'); });
});

describe('headlineBaseline uses the served value on the original variant', () => {
  it('raw 0 with calibrated -> calibrated, source calibrated_extreme', () => {
    expect(headlineBaseline({ p_up: 0, calibrated_p_up: 0.504, selection: { ok: true, chosen_variant: 'original' } }))
      .toEqual({ baseline_p_up: 0.504, baseline_source: 'calibrated_extreme', chosen_variant: 'original' });
  });
  it('raw 1 without selection -> calibrated', () => {
    expect(headlineBaseline({ p_up: 1, calibrated_p_up: 0.542 })).toEqual({ baseline_p_up: 0.542, baseline_source: 'calibrated_extreme', chosen_variant: null });
  });
  it('raw 0 or 1 without a usable calibrated value keeps raw (fail-closed) and records p_up_extreme_uncalibrated', () => {
    expect(headlineBaseline({ p_up: 0 })).toEqual({ baseline_p_up: 0, baseline_source: 'p_up_extreme_uncalibrated', chosen_variant: null });
    expect(headlineBaseline({ p_up: 1, calibrated_p_up: 1, selection: { ok: true, chosen_variant: 'original' } }))
      .toEqual({ baseline_p_up: 1, baseline_source: 'p_up_extreme_uncalibrated', chosen_variant: 'original' });
  });
  it('a normal raw value is unchanged', () => {
    expect(headlineBaseline({ p_up: 0.667, calibrated_p_up: 0.55 })).toEqual({ baseline_p_up: 0.667, baseline_source: 'p_up', chosen_variant: null });
  });
  it('non-original variants are unchanged (decision C is about the core kNN p_up only)', () => {
    expect(headlineBaseline({ p_up: 0, calibrated_p_up: 0.5, selection: { ok: true, chosen_variant: 'flat', cycle_p_up: 0 } }))
      .toEqual({ baseline_p_up: 0, baseline_source: 'cycle_p_up', chosen_variant: 'flat' });
  });
  it('a null p_up gives no baseline (was baseline 0 through Number(null))', () => {
    expect(headlineBaseline({ p_up: null, calibrated_p_up: 0.5 })).toBe(null);
  });
});

describe('every core /predict body carries the served fields', () => {
  const src = readFileSync(new URL('../worker.js', import.meta.url), 'utf8');
  it('BTC, ETH and LINK bodies spread servedCoreP next to p_up and calibrated_p_up', () => {
    const n = (src.match(/\.\.\.servedCoreP\(Number\(pUp\.toFixed\(3\)\), Number\(calibratedPUp\.toFixed\(3\)\)\)/g) || []).length;
    expect(n).toBe(3);
  });
  it('raw p_up is still returned unchanged (audit)', () => {
    expect((src.match(/p_up: Number\(pUp\.toFixed\(3\)\),/g) || []).length).toBeGreaterThanOrEqual(3);
  });
});
