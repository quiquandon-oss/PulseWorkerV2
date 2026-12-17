# QUI-49 G0: frozen read-only snapshot

Taken 2026-12-17 ~13:10 UTC from production D1 `sentiment-history`, under the owner's 17 Dec authorisation on QUI-49:
SELECT only, bounded by time window and LIMIT, keyset-paginated, logged. `rows_written` was 0 on every query.

- Window: 2026-10-09T21:00Z (seal end) to 2026-12-17T12:00Z (freeze), on each table's time column.
- Columns: numeric scores, timestamps, ids and versions only. No free text: evidence titles, summaries and URLs, AI and usage JSON, event JSON, error text and reasons/refs JSON are excluded.
- `manifest.json`: per table, every SQL statement, execution time, rows returned, rows read, file sha256.
- `d1q.py` refuses anything that is not a single SELECT with a LIMIT; `extract.py` produced the files.

All later QUI-49 development uses this snapshot, not live D1.
