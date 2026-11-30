# QUI-11 evaluator — frozen pre-registration copy

`PREREGISTRATION.md` in this folder is a verbatim copy of the Linear document
"QUI-11 Pre-registration — V2 Challenger: Sentiment V2 (trader lens), v1.5 FROZEN"
(document id `f2a1b99c-edde-4fa4-abe2-f1bca99fa0cc`, revision 2026-11-30T06:35:30.232Z),
as returned by the Linear API (Linear markdown, including its issue-link tags).

- It was frozen by the owner on 2026-11-30. It must not be edited. A new idea needs a new pre-registration.
- Its SHA-256 is recorded on Linear QUI-11 (§12 condition 3, A13).
- The evaluator (QUI-14) implements this text exactly. Nothing in this folder runs in production.

## Snapshot exporter (QUI-14 PR 2)

`qui11_export.py` runs two bounded read-only SELECTs (`sentiment_v2_results` BTC, `btc_data`) through the Cloudflare D1
REST API, keeps only rows that existed at or before `--as-of`, and writes `<out>.json` plus `<out>.manifest.json`
(SHA-256, row counts, SQL, as-of). The token comes from `CLOUDFLARE_API_TOKEN` or an authenticating proxy; no secret is
stored here. It refuses a truncated export and any response that reports a write.

```
python3 research/qui11_eval/qui11_export.py --as-of 2027-01-01T00:20:00Z --out snap/qui11
```
