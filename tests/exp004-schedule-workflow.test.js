// Static guard for .github/workflows/exp004-timesfm.yml (QUI-16, owner decision 2026-12-04): early daily slots so the
// 07:00 UTC GLM run sees a live forecast, and a read-only guard so only the first slot that runs forecasts.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const wf = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '.github', 'workflows', 'exp004-timesfm.yml'), 'utf8');
const code = wf.split('\n').filter((l) => !l.trim().startsWith('#')).join('\n');

describe('exp004-timesfm.yml schedule', () => {
  it('has four slots after the 03:00 UTC tick and before 07:00, plus the 07:30 fallback and manual runs', () => {
    const crons = [...code.matchAll(/- cron: '([^']+)'/g)].map((m) => m[1]);
    expect(crons).toEqual(['17 3 * * *', '17 4 * * *', '17 5 * * *', '17 6 * * *', '30 7 * * *']);
    expect(code).toMatch(/^  workflow_dispatch: \{\}$/m);
  });
  it('guard is read-only, scheduled runs only, and gates install and run', () => {
    const guard = code.slice(code.indexOf("Skip if today's forecast exists"), code.indexOf('actions/setup-python'));
    expect(guard).toContain('[ "$EVENT" = "schedule" ]');
    expect(guard).toMatch(/SELECT COUNT\(\*\) AS n FROM experiment_4_timesfm WHERE coin='BTC' AND horizon_hours=24 AND ts >= \$day_ms/);
    expect(guard).not.toMatch(/INSERT|UPDATE|DELETE|DROP|CREATE|ALTER/);
    expect(guard).toContain('run=true');
    for (const step of ['uses: actions/setup-python@v5', 'name: Install TimesFM (CPU, pinned)', 'name: Run Experiment 4 (forecast + resolve)']) {
      const after = code.slice(code.indexOf(step)).split('\n')[1];
      expect(after.trim()).toBe("if: steps.guard.outputs.run == 'true'");
    }
  });
  it('permissions stay read-only', () => {
    expect(code).toMatch(/^permissions:\n  contents: read$/m);
  });
});
