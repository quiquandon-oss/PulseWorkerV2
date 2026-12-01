# QUI-11 evaluator — frozen pre-registration copy

`PREREGISTRATION.md` in this folder is a verbatim copy of the Linear document
"QUI-11 Pre-registration — V2 Challenger: Sentiment V2 (trader lens), v1.5 FROZEN"
(document id `f2a1b99c-edde-4fa4-abe2-f1bca99fa0cc`, revision 2026-11-30T06:35:30.232Z),
as returned by the Linear API (Linear markdown, including its issue-link tags).

- It was frozen by the owner on 2026-11-30. It must not be edited. A new idea needs a new pre-registration.
- Its SHA-256 is recorded on Linear QUI-11 (§12 condition 3, A13).
- The evaluator (QUI-14) implements this text exactly. Nothing in this folder runs in production.

## Evaluator (QUI-14 PR 1)

| File | Purpose |
| -- | -- |
| `qui11_protocol.py` | The frozen constants (costs, thresholds, L, B, seed, T0, hash). |
| `qui11_evaluator.py` | §3–§11 and A7–A28: windows, prices, inputs, positions, costs, baselines, bootstrap, intersection-union rule, Holm, labels, secondary report. |
| `s5_knn.mjs` | S5 through the **unchanged** `comparison/sv2-forecast.js` (`buildRecords`, `sv2-knn-0.1`, horizon 12). |
| `qui11_gate.py` | §12 start gate: validates `qui11_protocol.T0_GATE` (owner GO + complete §12 PASS checkpoint, full comment ids, full SHA-256, effective T0, §19 move record). Fail closed. Mirrored by `validateGate()` in `qui11/status.js`. The ids are provenance references, not proof: reconcile them against QUI-11 on Linear when reviewing a change. |
| `qui11_run.py` | CLI. `--mode final` is refused without a valid §12 gate record, and while any window is pending (no interim reading). `--mode retrospective` is refused for a T0 at or after the frozen T0 and labels its output "retrospective software validation, not evidence". |
| `test_qui11_eval.py` | The §11 / A25 / A26 tests on synthetic fixtures. |

```
python3 research/qui11_eval/qui11_run.py --snapshot S.json --manifest S.manifest.json --mode final --out report.json
## Snapshot exporter (QUI-14 PR 2)

`qui11_export.py` runs two bounded read-only SELECTs (`sentiment_v2_results` BTC, `btc_data`) through the Cloudflare D1
REST API, keeps only rows that existed at or before `--as-of`, and writes `<out>.json` plus `<out>.manifest.json`
(SHA-256, row counts, SQL, as-of). The token comes from `CLOUDFLARE_API_TOKEN` only (no fallback); no secret is stored
here. It refuses a truncated export and any response that reports a write.

```
python3 research/qui11_eval/qui11_export.py --as-of 2027-01-01T00:20:00Z --out snap/qui11
```
