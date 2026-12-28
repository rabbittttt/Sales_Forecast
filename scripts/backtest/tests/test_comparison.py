import base64
from datetime import date
import gzip
import json
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
from unittest import TestCase
from unittest.mock import patch, Mock

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / 'backtest'), str(ROOT / 'generate_html')]

import lab_inputs
import selection
import study


class ComparisonTests(TestCase):
    def test_verification_sends_only_an_index_and_reads_frozen_chunks(self):
        import lab_engine
        import report
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            pool = ['payload-' + str(i) for i in range(130)]
            snapshots = {str(i): {'history': [0, i, i]} for i in range(130)}
            inputs = dict(key='test', points=snapshots, pool=pool)
            index = report.stage_inputs(root, inputs)
            points = [{'cutoff': '129'}, {'cutoff': '64'}, {'cutoff': '0'}]
            with patch.object(lab_engine, 'browser_runtime', return_value=('node', {})), \
                 patch.object(lab_engine, 'bundle', return_value='calculator'), \
                 patch.object(lab_engine.subprocess, 'run', return_value=Mock(stdout='[]')) as worker:
                lab_engine._run_checks(dict(index, directory=tmp, chunkSize=report.CHUNK_SIZE,
                                            pool=pool), points)
            raw = worker.call_args.kwargs['input']
            self.assertNotIn('payload-', raw)
            sent = json.loads(raw)
            self.assertEqual(sent['inputs'], index)
            self.assertEqual(sent['points'], points)

            def read(name, offset):
                chunk, item = divmod(offset, sent['chunkSize'])
                return json.loads((root / f'{name}-{chunk}.json').read_bytes())[item]
            for key, position in sent['inputs']['points'].items():
                ids = read('points', position)['history']
                self.assertEqual([read('pool', i) for i in ids], [pool[0], pool[int(key)], pool[int(key)]])

    def test_real_calendar_origin_is_relative_to_each_activity(self):
        self.assertEqual(selection.relative_week(date(2025, 12, 31), date(2026, 1, 5)), 2)
        self.assertEqual(selection.relative_week(date(2025, 12, 29), date(2026, 1, 5)), 2)
        self.assertEqual(selection.relative_week(date(2026, 1, 4), date(2026, 1, 4)), 1)
        self.assertEqual(selection.relative_week(date(2026, 1, 5), date(2026, 1, 5)), 1)

    def test_input_interning_keeps_masks_and_does_not_read_future_truth(self):
        store = tempfile.TemporaryDirectory()
        self.addCleanup(store.cleanup)
        self.enterContext(patch.object(study, 'STORE', Path(store.name)))
        engine = self.enterContext(patch.object(study, 'engine_version', return_value='first'))
        observations = [2, 0, 6, 900]
        def snapshot(day, hour):
            return {'actuals': [{'days': observations[:day.day]}], 'hour': hour,
                    'history': [{'model': 'A'}, {'model': 'B'}]}
        edition = SimpleNamespace(signature='one', source_sha256='hash', weight_settings={},
                                  payload=Mock(side_effect=snapshot))
        rows = [dict(cutoff='2026-04-03', hourEnd=h) for h in (None, 0, 5, 5)]
        first = lab_inputs.build(edition, rows)
        self.assertEqual(edition.payload.call_count, 3)
        self.assertIn('2026-04-03@0', first['points'])
        indices = first['points']['2026-04-03']
        def decode(i):
            return json.loads(gzip.decompress(base64.b64decode(first['pool'][i])))
        self.assertEqual(decode(indices['actuals'][0]), {'days': [2, 0, 6]})
        self.assertEqual([decode(i)['model'] for i in indices['history']], ['A', 'B'])
        self.assertEqual(lab_inputs.build(edition, rows), first)
        self.assertEqual(edition.payload.call_count, 3)
        observations[3] = 1800
        edition.signature = 'two'
        second = lab_inputs.build(edition, rows)
        self.assertNotEqual(second['key'], first['key'])
        self.assertEqual(second['pool'], first['pool'])
        edition.source_sha256 = 'new hash'
        third = lab_inputs.build(edition, rows)
        self.assertNotEqual(third['key'], second['key'])
        engine.return_value = 'second'
        self.assertNotEqual(lab_inputs.build(edition, rows)['key'], third['key'])

    def test_pool_reuses_masked_inputs_and_fingerprints_survive_renumbering(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(study, 'STORE', Path(tmp)):
            a, b = '2026-01-01', '2026-01-02'
            edition = SimpleNamespace(signature='one', source_sha256='hash', weight_settings={},
                                      payload=Mock(return_value={'history': ['B', 'A']}))
            pool = lab_inputs.InputPool()
            pool.add(b, 0, {'history': ['A', 'B'], 'target': {'hidden': 1}})
            first = lab_inputs.build(edition, [dict(cutoff=a), dict(cutoff=b, hourEnd=0)], pool)
            edition.payload.assert_called_once_with(date(2026, 1, 1), None)
            self.assertNotIn('target', first['points'][b+'@0'])
            second = {'pool': list(reversed(first['pool'])), 'points': {
                a: {'history': [0, 1]}, b+'@0': {'history': [1, 0]}}}
            self.assertEqual(lab_inputs.fingerprints(first), lab_inputs.fingerprints(second))
            self.assertNotEqual(lab_inputs.fingerprints(first)[a], lab_inputs.fingerprints(first)[b+'@0'])

    def test_incremental_checks_compare_again_and_only_replay_changed_inputs(self):
        import lab_engine
        with tempfile.TemporaryDirectory() as tmp, patch.object(study, 'STORE', Path(tmp)), \
             patch.object(study, 'version', return_value='v1') as version:
            rows = [dict(stage='small', activity='x', model='X', cutoff='2026-05-01',
                         method='小订预测', metric='small_orders', hourEnd=h,
                         asOf='2026-05-01', actual=11, prediction=0) for h in (0, 12)]
            fingerprints = {'2026-05-01@0': 'a', '2026-05-01@12': 'b'}
            def check(inputs, points):
                return [{'小订预测/small_orders': 0} for _ in points]
            with patch.object(lab_engine, '_run_checks', side_effect=check) as replay:
                lab_engine.verify(dict(key='first', fingerprints=fingerprints), rows)
                self.assertEqual(len(replay.call_args.args[1]), 2)
                rows[0].update(actual=35, prediction=1)
                fingerprints['2026-05-01@12'] = 'new'
                lab_engine.verify(dict(key='second', fingerprints=fingerprints), rows)
                self.assertEqual([p['hourEnd'] for p in replay.call_args.args[1]], [12])
                self.assertTrue(rows[0]['mismatch'])
                self.assertEqual(rows[0]['baseline'], 0)
                version.return_value = 'v2'
                lab_engine.verify(dict(key='second', fingerprints=fingerprints), rows)
                self.assertEqual(len(replay.call_args.args[1]), 2)

    def test_truth_keeps_missing_and_zero_distinct_and_censors_unfinished_day(self):
        edition = SimpleNamespace(as_of=date(2026, 4, 4), terminal_days={
            ('A', 'small_orders'): {date(2026, 4, 1): 0, date(2026, 4, 3): 5, date(2026, 4, 4): 120}
        })
        row = dict(stage='small', model='A', activity='campaign', start='2026-04-01', end='2026-04-08')
        self.assertEqual(lab_inputs.actual_curves(edition, [row, row]),
                         {'campaign': {'small_orders': [0, None, 5]}})

    def test_verified_defaults_for_all_stages_exclude_mismatch_and_cache_only_predictions(self):
        import lab_engine
        with tempfile.TemporaryDirectory() as tmp, patch.object(study, 'STORE', Path(tmp)):
            records = [
                ('small', '小订预测', 'small_orders', 0, None), ('small', '小订预测', 'small_orders', 93, 9),
                ('launch', '进度法', 'gross', None, 12), ('launch', '参数法', 'gross', 50, 12),
                ('steady', '滚动平销', 'W2', 300, None)]
            rows = [dict(stage=k, method=m, activity=k, model=k, asOf='2026-05-02',
                         cutoff='2026-05-01' if h is None else '2026-05-02', metric=t, hourEnd=h,
                         actual=100, prediction=q) for k,m,t,q,h in records]
            def compute(inputs, points):
                self.assertEqual(len(points), 4)
                self.assertTrue(all('actual' not in p and 'prediction' not in p for p in points))
                return [{m+'/'+t:q for k,m,t,q,h in records if k==p['stage'] and h==p['hourEnd']} for p in points]
            with patch.object(lab_engine,'_run_checks',side_effect=compute) as check:
                lab_engine.verify({'key':'A'}, rows)
                self.assertTrue(all(r['check']=='一致' for r in rows))
                self.assertEqual([r['baseline'] for r in rows],[0,93,None,50,300])
                rows[3]['prediction']=51
                lab_engine.verify({'key':'A'}, rows)
                self.assertTrue(rows[3]['mismatch'])
                self.assertEqual(check.call_count,1)
                lab_engine.verify({'key':'B'},rows)
                self.assertEqual(check.call_count,2)

    def test_empty_steady_window_skipped_without_losing_partial_pending_or_zero(self):
        import run
        with tempfile.TemporaryDirectory() as tmp, patch.object(study,'STORE',Path(tmp)):
            cases=[dict(model=k, stage='steady', day=1, asOf='2026-01-05',cutoff='2026-01-04')
                   for k in ('missing','real zero','one week')]
            def actual(model, begin, end):
                if begin==date(2026,1,12) and end==date(2026,1,18):
                    return {'real zero':0,'one week':10}.get(model)
            edition=SimpleNamespace(as_of=date(2026,2,2), steady_actual=actual,
                                    signature='batch', source_sha256='hash', weight_settings={})
            def run_selected():
                with patch.object(run,'run_batches',return_value=[]) as calculate:
                    skipped=run.evaluate(edition,cases)
                    items=calculate.call_args.args[1][0][1]
                    return skipped, [c['model'] for c,truth in items]
            skipped,covered=run_selected()
            self.assertEqual(len(skipped),5)
            self.assertTrue(all(row['status']=='缺实绩' for row in skipped))
            self.assertEqual(covered,['real zero','one week'])
            edition.as_of=date(2026,2,1)
            skipped,covered=run_selected()
            self.assertEqual(len(skipped),0)
            self.assertEqual(len(covered),3)
