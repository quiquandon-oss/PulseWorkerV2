import verify_orchestration as v

DAY = '2026-11-22'
T = lambda h, m=0: 1795305600000 + h * 3600000 + m * 60000   # 2026-11-22T00:00Z + h


def run(h, collector, v2_written=1, glm=None):
    return {'run_id': f'edr_{h}', 'started_ts': T(h, 0) + 54635, 'chain': {'v': 'chain-1', 'q_total': 38, 'steps': {
        'detection': {'q': 23}, 'sync': {'q': 25}, 'v2': {'written': v2_written, 'deferred': False, 'q': 36},
        'collector': {**collector, 'q': 37}, 'glm': {'status': 'nothing_due', 'ran': False, 'q': 38, **(glm or {})}}}}


def test_summary_reports_each_evidence_item():
    chain = {'runs': [run(1, {'ok': True, 'skipped': False, 'sources': 3, 'items_new': 2}),
                      run(2, {'ok': True, 'skipped': True, 'reason': 'collector stopped: daily D1 usage ...', 'auto_stop': 'd1_daily_budget',
                              'd1_today': {'rows_read': 2600000, 'rows_written': 900}, 'stops': {'reads': 2500000, 'writes': 50000}}),
                      {'run_id': 'old', 'started_ts': T(-2), 'chain': None}]}
    glm = {'runs': [{'run_id': 'glm_a', 'origin': 'daily_0700', 'status': 'ok', 'decision_cutoff_ts': T(7), 'n_items': 40, 'n_excluded': 3,
                     'neurons': {'reserved': 210.0, 'actual': 150.5, 'input_tokens': 6000, 'output_tokens': 900}},
                    {'run_id': 'glm_b', 'origin': 'chronos', 'status': 'duplicate_package', 'decision_cutoff_ts': T(7), 'covered_by': 'glm_a',
                     'neurons': {'reserved': None, 'actual': None}}]}
    status = {'runs': [{'run_ts': T(1) + 54635, 'subrequests': 3, 'items_new': 2, 'sources': ['decrypt:OK'], 'errors': []}]}
    comparison = {'points': [{'ts': T(2, 5), 'v2': 40.0}, {'ts': T(1, 5), 'v2': None}]}
    usage = {'note': 'Lower bound', 'days': [{'day': DAY, 'rows_read': 2600000, 'rows_written': 900, 'entries': []}]}
    d = v.summarise(DAY, chain, glm, status, comparison, usage)
    assert [r['run'] for r in d['hourly_runs_seen']] == ['2026-11-22T01:00:54Z', '2026-11-22T02:00:54Z']   # previous day excluded
    assert d['collector']['recovered'] is True
    assert d['collector']['per_run'][1]['auto_stop'] == 'd1_daily_budget' and d['collector']['per_run'][1]['d1_today']['rows_read'] == 2600000
    assert d['neurons'] == {'calls_with_neurons': [{'run_id': 'glm_a', 'status': 'ok', 'reserved': 210.0, 'actual': 150.5,
                                                    'input_tokens': 6000, 'output_tokens': 900}], 'used': 150.5, 'budget': 300, 'within_budget': True}
    assert d['glm'][1]['covered_by'] == 'glm_a'
    assert d['v2']['all_recorded_runs_written'] is True and d['v2']['newest_decision'] == '2026-11-22T02:05:00Z'
    assert d['d1_queries']['max_total'] == 38 and d['d1_queries']['per_run'][0]['q_after']['v2'] == 36
    assert d['d1_rows']['rows_read'] == 2600000


def test_unreconciled_timeout_counts_its_reservation():
    glm = {'runs': [{'run_id': 'g', 'origin': 'daily_0700', 'status': 'timeout', 'decision_cutoff_ts': T(7), 'neurons': {'reserved': 206.05, 'actual': None}}]}
    d = v.summarise(DAY, {'runs': []}, glm, {'runs': []}, {'points': []}, {'days': []})
    assert d['neurons']['used'] == 206.05 and d['collector']['recovered'] is False and d['d1_rows'] is None
