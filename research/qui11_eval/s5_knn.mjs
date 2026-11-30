// QUI-11 S5: the SV2F-1 walk-forward k-NN (sv2-knn-0.1) at horizon 12, computed by the UNCHANGED production module
// comparison/sv2-forecast.js (pre-registration §7: "SV2F-1 code, unchanged, pinned").
//
// stdin : {"readings": [...sentiment_v2_results rows, sv2-1.1.0, BTC, status != FAILED...],
//          "prices":   [{"ts": ms, "btc_price": number}, ...]  (deduplicated, ascending),
//          "origins":  [ms, ...]}
// stdout: [{"origin": ms, "decision_ts": ms|null, "status": "ok"|"insufficient_history"|"no_input", "p_up": number|null,
//           "n_train": int}, ...]
//
// For each origin t, only readings with created_ts <= t and decision_ts <= t are given to buildRecords, and "now" is t,
// so every training label is an outcome already resolved at the input reading's decision time (resolved_ts <= decision
// ts <= t). Offline and deterministic: no network, no database, no clock.
import { buildRecords, SV2_KNN_VERSION } from '../../comparison/sv2-forecast.js';

const H = 12;

export function s5ForOrigins(readings, prices, origins) {
  const rs = [...readings].sort((a, b) => a.decision_ts - b.decision_ts);
  const ps = [...prices].sort((a, b) => a.ts - b.ts);
  return origins.map((t) => {
    const avail = rs.filter((r) => r.created_ts <= t && r.decision_ts <= t);
    if (!avail.length) return { origin: t, decision_ts: null, status: 'no_input', p_up: null, n_train: 0 };
    const { records } = buildRecords(avail, ps, [], H, t);
    const last = records[records.length - 1];
    return { origin: t, decision_ts: last.decision_ts, status: last.v2_knn.status, p_up: last.v2_knn.p_up, n_train: last.v2_knn.n_train };
  });
}

async function main() {
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  const input = JSON.parse(raw);
  const out = s5ForOrigins(input.readings || [], input.prices || [], input.origins || []);
  process.stdout.write(JSON.stringify({ model_version: SV2_KNN_VERSION, horizon_hours: H, results: out }));
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch((e) => { process.stderr.write(String(e && e.stack || e)); process.exit(1); });
