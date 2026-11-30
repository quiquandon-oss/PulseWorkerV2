"""Tests for the QUI-11 snapshot exporter (QUI-14 PR 2). No network: the D1 query function is injected."""
import hashlib
import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import qui11_export as X  # noqa: E402

AS_OF = X.parse_iso("2026-11-20T00:00:00Z")


def _sv2(dts, cts):
    return {"asset": "BTC", "decision_ts": dts, "created_ts": cts, "calc_version": "sv2-1.1.0", "status": "OK",
            "sentiment_score": 40.0, "evidence_coverage": 0.6, "event_intensity": 0.5, "confidence": 0.4,
            "market_regime": "bearish", "predictive_json": "{}"}


def test_point_in_time_filter():
    snap = X.build_snapshot([_sv2(AS_OF - 10, AS_OF - 5), _sv2(AS_OF - 10, AS_OF + 1), _sv2(AS_OF + 1, AS_OF + 2)],
                            [{"ts": AS_OF, "btc_price": 1.0}, {"ts": AS_OF + 1, "btc_price": 2.0}], AS_OF)
    assert [r["created_ts"] for r in snap["sentiment_v2_results"]] == [AS_OF - 5]
    assert [r["ts"] for r in snap["btc_data"]] == [AS_OF]


def test_manifest_hash_matches_file_and_is_deterministic(tmp_path):
    snap = X.build_snapshot([_sv2(AS_OF - 10, AS_OF - 5)], [{"ts": AS_OF, "btc_price": 1.0}], AS_OF)
    m1 = X.write_snapshot(snap, tmp_path / "a")
    m2 = X.write_snapshot(snap, tmp_path / "b")
    assert m1["snapshot_sha256"] == hashlib.sha256((tmp_path / "a.json").read_bytes()).hexdigest()
    assert m1["snapshot_sha256"] == m2["snapshot_sha256"]
    assert m1["rows"] == {"sentiment_v2_results": 1, "btc_data": 1}


def test_main_uses_only_selects_and_refuses_truncation(tmp_path):
    seen = []

    def fake(sql, params):
        seen.append(sql)
        return [_sv2(AS_OF - 10, AS_OF - 5)] if "sentiment_v2_results" in sql else [{"ts": AS_OF, "btc_price": 1.0}]

    assert X.main(["--as-of", "2026-11-20T00:00:00Z", "--out", str(tmp_path / "s")], query=fake) == 0
    assert all(s.lstrip().upper().startswith("SELECT") for s in seen)
    man = json.loads((tmp_path / "s.manifest.json").read_text())
    assert man["snapshot_ts"] == AS_OF

    def full(sql, params):
        return [{}] * X.MAX_SV2_ROWS
    with pytest.raises(SystemExit):
        X.main(["--as-of", "2026-11-20T00:00:00Z", "--out", str(tmp_path / "t")], query=full)


def test_snapshot_is_readable_by_the_evaluator_manifest_check(tmp_path):
    snap = X.build_snapshot([_sv2(AS_OF - 10, AS_OF - 5)], [{"ts": AS_OF, "btc_price": 1.0}], AS_OF)
    man = X.write_snapshot(snap, tmp_path / "s")
    data = (tmp_path / "s.json").read_bytes()
    assert hashlib.sha256(data).hexdigest() == man["snapshot_sha256"]
    assert json.loads(data)["snapshot_ts"] == AS_OF


def test_token_is_required_no_fallback():
    assert X.resolve_token({"CLOUDFLARE_API_TOKEN": "t"}) == "t"
    for env in ({}, {"CLOUDFLARE_API_TOKEN": ""}, {"HTTPS_PROXY": "http://p"}):
        with pytest.raises(SystemExit):
            X.resolve_token(env)


def test_request_sends_the_token_as_bearer(monkeypatch):
    seen = {}

    class Resp:
        def __enter__(self): return self
        def __exit__(self, *a): return False
        def read(self): return json.dumps({"success": True, "result": [{"results": [], "meta": {"changes": 0, "rows_written": 0}}]}).encode()

    def fake_urlopen(req, timeout):
        seen["auth"] = req.get_header("Authorization"); seen["method"] = req.get_method(); seen["body"] = json.loads(req.data)
        return Resp()
    monkeypatch.setattr(X.urllib.request, "urlopen", fake_urlopen)
    assert X.d1_query(X.SV2_SQL, [1, 2, 3], "tok") == []
    assert seen["auth"] == "Bearer tok" and seen["method"] == "POST" and seen["body"]["sql"].startswith("SELECT")


def test_a_reported_write_stops_the_export(monkeypatch):
    class Resp:
        def __enter__(self): return self
        def __exit__(self, *a): return False
        def read(self): return json.dumps({"success": True, "result": [{"results": [], "meta": {"changes": 1}}]}).encode()
    monkeypatch.setattr(X.urllib.request, "urlopen", lambda req, timeout: Resp())
    with pytest.raises(SystemExit):
        X.d1_query(X.SV2_SQL, [1, 2, 3], "tok")


def test_manifest_records_the_price_time_limitation(tmp_path):
    def fake(sql, params):
        return [] if "sentiment_v2_results" in sql else [{"ts": AS_OF, "btc_price": 1.0}]
    X.main(["--as-of", "2026-11-20T00:00:00Z", "--out", str(tmp_path / "s")], query=fake)
    man = json.loads((tmp_path / "s.manifest.json").read_text())
    assert "no ingest timestamp" in man["price_time_note"]
