"""Research validation lifecycle with a private temporary database."""
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from backtest_runtime import REPORT
from saved_store import SavedPlans


class PlanTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name).resolve()
        self.report = root / REPORT.name
        self.store = SavedPlans(root / 'plans.sqlite3', self.report)
        self.addCleanup(self.finish)
        self.info = dict(revision='20261201-120000-aabbccdd', signature='original',
                         params='weights', cutoff='2026-11-30')
        (root / '批次' / self.info['revision']).mkdir(parents=True)
        self.trial = dict(name='试算', stage='launch', method='进度法', metric='gross', label='D3 收盘',
                          config={'scores': {'launch.small_progress': {'tier': 60, 'price': 40}}})
        known = patch('saved_replay.known_activities', return_value=['已有车'])
        known.start()
        self.addCleanup(known.stop)
        replay = patch('saved_replay.evaluate', return_value={'all': {'count': 2}, 'future': {'count': 0}})
        self.evaluate = replay.start()
        self.addCleanup(replay.stop)

    def finish(self):
        worker = self.store.worker
        if worker:
            worker.join(5)
            self.assertFalse(worker.is_alive())

    def request(self, action='list', *, token='a', scope='portal', **args):
        body = dict(action=action, token=token * 64, scope=scope, revision=self.info['revision'])
        return self.store.request({**body, **args}, scope, self.info)['plans']

    def test_new_batch_without_browser_or_resave(self):
        self.request('save', **self.trial)
        self.finish()
        plan = self.request()[0]
        self.assertEqual(plan['status'], 'done')
        self.assertEqual(plan['history'][0]['all']['count'], 2)
        self.finish()
        self.store = SavedPlans(self.store.path, self.report)
        self.info['revision'] = '20261201-130000-aabbccdd'
        (self.report.parent / '批次' / self.info['revision']).mkdir()
        self.store.schedule(self.info.copy())
        self.finish()
        self.evaluate.assert_called_once()
        self.info.update(signature='new', cutoff='2026-12-01')
        self.store.schedule(self.info.copy())
        self.finish()
        self.assertEqual(self.evaluate.call_count, 2)
        old, new = [call.args[1] for call in self.evaluate.call_args_list]
        self.assertEqual(old, new)
        self.assertEqual(old['knownActivities'], ['已有车'])
        self.assertEqual([h['cutoff'] for h in self.request()[0]['history']], ['2026-12-01', '2026-11-30'])

    def test_scope_and_credential_are_both_required(self):
        self.assertEqual(self.request(), [])
        self.assertFalse(self.store.path.exists())
        key = self.request('save', **self.trial)[0]['id']
        self.finish()
        self.assertEqual(self.request(scope='other'), [])
        self.assertEqual(self.request(token='b'), [])
        with self.assertRaises(ValueError):
            self.request('delete', scope='other', id=key)
        with self.assertRaises(PermissionError):
            self.store.request(dict(action='list', scope='stale', token='a'*64), 'portal', self.info)
        with self.assertRaises(ValueError):
            self.request('save', **self.trial)
        self.assertEqual(self.request('delete', id=key), [])
        with self.store.connect() as db:
            self.assertEqual(db.execute('SELECT count(*) FROM validations').fetchone()[0], 0)

    def test_persist_plan_filters_independently_from_account_scope(self):
        filters = dict(brand='问界', year='2026', model='问界 A')
        self.request('save', scope='user1', planScope=filters, unverified=True, **self.trial)
        self.finish()
        self.assertEqual(self.evaluate.call_args.args[1]['scope'], filters)
        self.assertEqual(self.request(scope='user1')[0]['scope'], filters)
        self.assertTrue(self.request(scope='user1')[0]['unverified'])
        self.assertEqual(self.request(scope='user2'), [])
        other = self.request('save', scope='user2', **self.trial)
        self.assertEqual(other[0]['scope'], dict(brand='', year='', model=''))

    def test_stale_and_invalid_plans_do_not_enter_queue(self):
        for updates in ({'config': {'scores': {'unknown': {'a': 1}}}}, {'config': {'main': 111}},
                        {'name': ' '}, {'revision': 'other'}, {'method': '滚动平销'},
                        {'planScope': '问界'}, {'planScope': {'brand': None}}, {'planScope': {'year': 2026}},
                        {'planScope': {'year': '2024-25'}}, {'planScope': {'other': ''}},
                        {'config': {'scores': {'launch.small_progress': {'tier': float('nan')}}}}):
            with self.assertRaises(ValueError):
                self.request('save', **{**self.trial, **updates})
        self.evaluate.assert_not_called()

    def test_failed_batch_can_retry_without_resetting_previous_results(self):
        self.request('save', **self.trial)
        self.finish()
        self.info['params'] = 'new weights'
        self.evaluate.side_effect = RuntimeError('test')
        with self.assertLogs('saved_store', 'ERROR'):
            self.store.schedule(self.info.copy())
            self.finish()
        plan = self.request()[0]
        self.assertEqual(plan['status'], 'error')
        self.assertEqual(len(plan['history']), 1)
        self.evaluate.side_effect = None
        self.request('retry', id=plan['id'])
        self.finish()
        self.assertEqual(len(self.request()[0]['history']), 2)

    def test_deleting_during_calculation_never_recreates_a_plan(self):
        started = threading.Event()
        release = threading.Event()
        def slow(directory, plan):
            started.set()
            release.wait(3)
            return {}
        self.evaluate.side_effect = slow
        key = self.request('save', **self.trial)[0]['id']
        self.assertTrue(started.wait(3))
        self.request('delete', id=key)
        release.set()
        self.finish()
        self.assertFalse(self.request())
