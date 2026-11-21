#!/usr/bin/env python3
"""Evidence for the hourly orchestration and GLM after a UTC day starts (owner review 2026-11-21, item 6).

Read-only: it calls only the Worker's public GET routes (no token, no D1 access, nothing written) and prints one JSON
document plus a short text summary. Each section states what it proves and what it cannot prove.

  collector   per hourly run since the day start: ran / skipped, with the persisted skip reason, the guard that stopped it
              and the usage figures it compared; plus the collector's own run log (fetches, sources, items).
  glm         every GLM run record of the day: origin (daily / timesfm / chronos), status, reserved and actual Neurons,
              tokens, items and exclusions in the package, and which forecasts were covered by which run.
  neurons     the day's GLM Neurons from those records (actual where reconciled, else the reservation) against the 300 budget.
  v2          per hourly run: V2 written / deferred and the newest V2 decision timestamp served by the comparison route.
  d1_queries  per hourly run: cumulative D1 queries after each step and the total, against the 50-query ceiling.
  d1_rows     the day's recorded D1 rows read / written (lower bound, see the route's note) against the collector stop.

Usage: python3 ops/verify_orchestration.py [--day YYYY-MM-DD] [--base URL]
"""
import argparse
import datetime as dt
import json
import sys
import urllib.request

BASE = 'https://pulseworker-v2.quiquandon.workers.dev'
GLM_BUDGET = 300
D1_QUERY_CEILING = 50
COLLECTOR_READ_STOP = 2_500_000


def get(base, path):
    req = urllib.request.Request(base + path, headers={'User-Agent': 'pulseworker-ops-verify/1'})
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.loads(r.read().decode('utf-8'))


def day_bounds(day):
    start = dt.datetime.strptime(day, '%Y-%m-%d').replace(tzinfo=dt.timezone.utc)
    return int(start.timestamp() * 1000), int((start + dt.timedelta(days=1)).timestamp() * 1000)


def iso(ms):
    return None if ms is None else dt.datetime.fromtimestamp(ms / 1000, dt.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')


def summarise(day, chain, glm, status, comparison, usage):
    lo, hi = day_bounds(day)
    runs = [r for r in (chain.get('runs') or []) if lo <= int(r.get('started_ts') or 0) < hi]
    runs.sort(key=lambda r: r['started_ts'])
    hourly, collector_runs, v2_runs, q_runs = [], [], [], []
    for r in runs:
        c = r.get('chain') or {}
        s = c.get('steps') or {}
        col, v2, g = s.get('collector') or {}, s.get('v2') or {}, s.get('glm') or {}
        hourly.append({'run': iso(r['started_ts']), 'recorded': bool(c)})
        if not c:
            continue
        collector_runs.append({'run': iso(r['started_ts']), 'ran': not col.get('skipped', True) and 'error' not in col,
                               'skipped': col.get('skipped'), 'reason': col.get('reason'), 'auto_stop': col.get('auto_stop'),
                               'd1_today': col.get('d1_today'), 'stops': col.get('stops'), 'sources': col.get('sources'),
                               'items_new': col.get('items_new'), 'error': col.get('error')})
        v2_runs.append({'run': iso(r['started_ts']), 'written': v2.get('written'), 'deferred': v2.get('deferred'),
                        'reason': v2.get('reason'), 'error': v2.get('error')})
        q_runs.append({'run': iso(r['started_ts']), 'q_after': {k: (s.get(k) or {}).get('q') for k in ('detection', 'sync', 'v2', 'collector', 'glm')},
                       'q_total': c.get('q_total'), 'ceiling': D1_QUERY_CEILING, 'glm_step': {k: g.get(k) for k in ('status', 'ran', 'reason', 'run_id')}})
    fetch_runs = [x for x in (status.get('runs') or []) if lo <= int(x.get('run_ts') or 0) < hi]
    glm_runs = [x for x in (glm.get('runs') or []) if lo <= int(x.get('decision_cutoff_ts') or x.get('started_ts') or 0) < hi]
    neurons = 0.0
    calls = []
    for x in glm_runs:
        n = x.get('neurons') or {}
        used = n.get('actual') if n.get('actual') is not None else n.get('reserved')
        if used is not None:
            neurons += float(used)
            calls.append({'run_id': x.get('run_id'), 'status': x.get('status'), 'reserved': n.get('reserved'), 'actual': n.get('actual'),
                          'input_tokens': n.get('input_tokens'), 'output_tokens': n.get('output_tokens')})
    pts = [p for p in (comparison.get('points') or []) if p.get('v2') is not None]
    newest_v2 = max((int(p['ts']) for p in pts), default=None)
    today = next((d for d in (usage.get('days') or []) if d.get('day') == day), None)
    return {
        'day': day,
        'hourly_runs_seen': hourly,
        'collector': {'per_run': collector_runs,
                      'fetch_log': [{'run': iso(x['run_ts']), 'subrequests': x.get('subrequests'), 'items_new': x.get('items_new'),
                                     'sources': x.get('sources'), 'errors': x.get('errors')} for x in fetch_runs],
                      'recovered': any(r['ran'] for r in collector_runs) or any((x.get('subrequests') or 0) > 0 for x in fetch_runs)},
        'glm': [{'run_id': x.get('run_id'), 'origin': x.get('origin'), 'forecast_ref': x.get('forecast_ref'), 'status': x.get('status'),
                 'cutoff': iso(x.get('decision_cutoff_ts')), 'n_items': x.get('n_items'), 'n_excluded': x.get('n_excluded'),
                 'package_bytes': x.get('package_bytes'), 'covered_by': x.get('covered_by'), 'neurons': x.get('neurons'),
                 'reason': (x.get('reason') or '')[:200]} for x in glm_runs],
        'neurons': {'calls_with_neurons': calls, 'used': round(neurons, 2), 'budget': GLM_BUDGET, 'within_budget': neurons <= GLM_BUDGET},
        'v2': {'per_run': v2_runs, 'newest_decision': iso(newest_v2),
               'all_recorded_runs_written': bool(v2_runs) and all((r['written'] or 0) >= 1 for r in v2_runs)},
        'd1_queries': {'per_run': q_runs, 'max_total': max((r['q_total'] or 0 for r in q_runs), default=None), 'ceiling': D1_QUERY_CEILING},
        'd1_rows': None if not today else {'rows_read': today.get('rows_read'), 'rows_written': today.get('rows_written'),
                                           'collector_read_stop': COLLECTOR_READ_STOP, 'note': usage.get('note'),
                                           'top': [{k: e.get(k) for k in ('kind', 'key', 'invocations', 'rows_read')} for e in (today.get('entries') or [])[:8]]},
    }


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument('--day', default=dt.datetime.now(dt.timezone.utc).strftime('%Y-%m-%d'))
    ap.add_argument('--base', default=BASE)
    a = ap.parse_args(argv)
    data = summarise(a.day, get(a.base, '/api/sentiment-v2/chain?limit=48'), get(a.base, '/api/glm/runs?limit=50'),
                     get(a.base, '/api/sentiment-v2/status'), get(a.base, '/api/sentiment-v2/comparison?period=24h'),
                     get(a.base, '/d1-usage'))
    json.dump(data, sys.stdout, indent=2)
    print()
    return 0


if __name__ == '__main__':
    sys.exit(main())
