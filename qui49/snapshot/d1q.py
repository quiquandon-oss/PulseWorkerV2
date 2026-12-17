"""QUI-49 G0: guarded read-only D1 query. Refuses anything that is not a single SELECT with a LIMIT."""
import json, re, sys, time, urllib.request, os
ACC = "f58e761fbc8e62dc404d8684290af264"; DB = "f91ca980-b886-423a-bd6f-f3baea46d181"
URL = f"https://api.cloudflare.com/client/v4/accounts/{ACC}/d1/database/{DB}/query"
FORBID = re.compile(r"\b(INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER|ATTACH|DETACH|PRAGMA|VACUUM|REINDEX|BEGIN|COMMIT|ROLLBACK|SAVEPOINT|TRIGGER)\b", re.I)
def _token():
    # Read-only Cloudflare API token from the environment; never committed. (The QUI-49 G0 run went through a session
    # proxy that injects the credential, so the header value there was a placeholder.)
    t = os.environ.get("CLOUDFLARE_API_TOKEN", "")
    if not t: raise SystemExit("set CLOUDFLARE_API_TOKEN (a D1 read token) to rerun this extract")
    return t
def q(sql, params=()):
    s = sql.strip()
    if not re.match(r"^SELECT\b", s, re.I) or ";" in s or FORBID.search(s) or not re.search(r"\bLIMIT\s+(\d+|\?)", s, re.I):
        raise SystemExit("refused: not a single bounded SELECT: " + s[:80])
    body = json.dumps({"sql": s, "params": list(params)}).encode()
    req = urllib.request.Request(URL, data=body, method="POST", headers={"Content-Type": "application/json", "Authorization": "Bearer " + _token()})
    t0 = time.time(); d = json.load(urllib.request.urlopen(req, timeout=60)); dt = time.time() - t0
    if not d.get("success"): raise SystemExit("D1 error: " + json.dumps(d.get("errors"))[:300])
    r = d["result"][0]; meta = r.get("meta", {})
    return r["results"], {"executed_utc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "wall_s": round(dt, 2),
            "rows_read": meta.get("rows_read"), "rows_written": meta.get("rows_written"), "duration_ms": meta.get("duration")}
if __name__ == "__main__":
    rows, m = q(sys.argv[1], json.loads(sys.argv[2]) if len(sys.argv) > 2 else ())
    print(json.dumps(m)); print(json.dumps(rows[:50], indent=0)[:6000])
