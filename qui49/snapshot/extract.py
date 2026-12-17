"""QUI-49 G0 extract: bounded, column-limited, keyset-paginated SELECTs; writes JSONL per table and a manifest."""
import json, hashlib, os, sys, time
sys.path.insert(0, os.path.dirname(__file__)); from d1q import q
LO, HI, PAGE = 1791579600000, 1797508800000, 5000   # seal end 2026-10-09T21:00Z .. freeze 2026-12-17T12:00Z
OUT = sys.argv[1]; os.makedirs(OUT, exist_ok=True)
T = {
 "btc_data": ("id", "ts", "id, ts, btc_price, technical_score", ""),
 "server_source_observations": ("slot_ts||'|'||source_id", "slot_ts", "slot_ts, source_id, status, score, observed_at, fetched_at, attempts, collector_version", ""),
 "server_composite_readings": ("slot_ts", "slot_ts", "slot_ts, computed_ts, version, weights_version, composite, composite_exact, completeness, below_floor, n_ok, n_missing, provenance_json", ""),
 "sentiment_v2_results": ("result_id", "decision_ts", "result_id, asset, decision_ts, calc_version, status, degraded_reason, sentiment_score, sentiment_class, confidence, evidence_coverage, market_regime, event_intensity, regime_json, family_json, predictive_json, created_ts", " AND asset = 'BTC'"),
 "sv2_evidence": ("evidence_id", "retrieved_ts", "evidence_id, source_id, family, published_ts, retrieved_ts, dup_of, collector_version", ""),
 "glm_signals": ("signal_id", "decision_cutoff_ts", "signal_id, run_id, asset, horizon_hours, decision_cutoff_ts, valid_from_ts, valid_until_ts, direction, strength, eligibility, proposed_direction, proposed_strength, supporting_families_json, contradicting_families_json, models_live, would_apply, reference_cap, rule_version, created_ts", " AND asset = 'BTC'"),
 "research_sentiment_archive": ("archive_id", "observation_ts", "archive_id, observation_ts, sources_json, score, technical_score, btc_price, gold_regime, source_weights_version, schema_version, content_hash, archived_ts", ""),
}
man = {"database": "sentiment-history (D1, production)", "access": "read-only SELECT via Cloudflare API, owner authorisation 2026-12-17 (QUI-49)",
       "window_utc": ["2026-10-09T21:00:00Z", "2026-12-17T12:00:00Z"], "window_ms": [LO, HI], "page_limit": PAGE,
       "excluded": "free text (evidence titles, summaries, URLs; AI and usage JSON; event_json; error text; reasons/refs JSON)", "tables": {}}
for name, (key, tcol, cols, extra) in T.items():
    rows, logs, last = [], [], None
    while True:
        sql = f"SELECT {cols}, {key} AS _k FROM {name} WHERE {tcol} >= ?1 AND {tcol} < ?2{extra}" + (" AND " + key + " > ?3" if last is not None else "") + f" ORDER BY {key} LIMIT {PAGE}"
        r, m = q(sql, [LO, HI] + ([last] if last is not None else [])); logs.append({**m, "sql": sql, "rows": len(r)})
        assert m["rows_written"] == 0
        rows += r
        if len(r) < PAGE: break
        last = r[-1]["_k"]; time.sleep(1)
    for x in rows: x.pop("_k", None)
    p = os.path.join(OUT, name + ".jsonl")
    with open(p, "w") as f:
        for x in rows: f.write(json.dumps(x, separators=(",", ":"), sort_keys=True) + "\n")
    man["tables"][name] = {"file": name + ".jsonl", "rows": len(rows), "sha256": hashlib.sha256(open(p, "rb").read()).hexdigest(),
                           "time_column": tcol, "queries": logs, "rows_read_total": sum(l["rows_read"] or 0 for l in logs)}
    print(name, len(rows), "rows_read", man["tables"][name]["rows_read_total"]); time.sleep(1)
json.dump(man, open(os.path.join(OUT, "manifest.json"), "w"), indent=1)
