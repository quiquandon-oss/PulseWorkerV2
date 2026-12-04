// QUI-13 owner decision C (Olivier, 4 Dec 2026): the served core probability is never exactly 0 or 1.
// When the raw kNN p_up is exactly 0 or exactly 1 (every analog went the same way), the served value is the
// calibrated_p_up of the same prediction. The raw p_up is unchanged in the response and in storage, for audit.
// Evidence (BTC 24 h, resolved): raw 0 -> 13/29 went up (45%), raw 1 -> 52/122 went up (43%).
// Fail-closed: when calibrated_p_up is missing or not a probability strictly between 0 and 1, the raw value is served
// and the source says so ('p_up_extreme_uncalibrated'), so the case is visible instead of silently patched.
export const SERVED_P_VERSION = 'served-p-1';

export function servedCoreP(pUp, calibratedPUp) {
  const raw = typeof pUp === 'number' && Number.isFinite(pUp) ? pUp : null;
  if (raw === null) return { served_p_up: null, served_p_up_source: null };
  if (raw !== 0 && raw !== 1) return { served_p_up: raw, served_p_up_source: 'p_up' };
  const cal = typeof calibratedPUp === 'number' && Number.isFinite(calibratedPUp) ? calibratedPUp : null;
  if (cal !== null && cal > 0 && cal < 1) return { served_p_up: cal, served_p_up_source: 'calibrated_extreme' };
  return { served_p_up: raw, served_p_up_source: 'p_up_extreme_uncalibrated' };
}
