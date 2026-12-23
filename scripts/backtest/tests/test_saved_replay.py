"""Saved trial reports use the selected, settled cohort and isolated calculator."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import saved_replay as sr


class SavedReplayTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        report = Path(tmp.name).resolve() / '回测报告.html'
        self.directory = report.parent / '批次' / '20261223-164544-c498fd9d'
        self.directory.mkdir(parents=True)
        for target in (patch.object(sr, 'REPORT', report), patch.object(sr.study, 'version', return_value='version')):
            target.start()
            self.addCleanup(target.stop)
        self.plan = dict(stage='launch', metric='gross', method='进度法', label='D3 收盘',
                         createdAt='2026-01-01T13:00:00', config={'main': 90})

    def row(self, model, **options):
        record = dict(stage='launch', metric='gross', method='进度法', label='D3 收盘',
                      model=model, activity='launch|' + model, asOf='2026-01-05',
                      start='2026-01-02', cutoff='2026-01-04', params='version',
                      baseline=120, prediction=120, actual=100)
        return dict(record, **options)

    def publish(self, *rows):
        data = dict(chunkSize=64, inputs=dict(points={'2026-01-04': 0, '2026-01-04@0': 1}),
                    rows=rows, archived=[self.row('留档')])
        (self.directory / 'online.html').write_text(
            '<html>' + sr.DATA_TAG + sr.study.json_text(data) + '</script></html>', encoding='utf-8')

    def test_same_cohort_including_zero_pending_incomplete_and_duplicate(self):
        a = self.row('A', start='2026-01-01')
        self.publish(a, a, self.row('B', actual=300, prediction=270, baseline=270),
                     self.row('C', actual=0, baseline=0, prediction=0),
                     self.row('未完成', pending=True), self.row('无预测'), self.row('缺实绩', actual=None),
                     self.row('不一致', baseline=110), self.row('已跳过', skip='缺少输入'),
                     self.row('不通过', mismatch=True), self.row('另一方法', method='参数法'))
        with patch.object(sr, '_predict', return_value=[110, 300, 5, None]) as predict:
            stats = sr.evaluate(self.directory, self.plan)
        self.assertEqual([r['model'] for r in predict.call_args.args[2]], ['A', 'B', 'C', '无预测'])
        self.assertEqual(stats['all'], dict(count=3, total=400, base=87.5, accuracy=96.3,
                                            baseBias=-10, bias=15, wins=2, ties=0, losses=1, missing=5, pending=1))
        self.assertEqual(stats['future']['count'], 2)

    def test_cutoff_uses_activity_start_and_excludes_rescheduled_models(self):
        self.publish(self.row('已有', label='D1 收盘'), self.row('旧活动', start='2025-12-23'))
        self.plan['knownActivities'] = sr.known_activities(self.directory, 'launch', self.plan)
        self.assertEqual(set(self.plan['knownActivities']), {'已有', '旧活动'})
        self.publish(self.row('已有', activity='launch|已有|改期'), self.row('同日', start='2026-01-01'),
                     self.row('新车', actual=0))
        with patch.object(sr, '_predict', return_value=[101, 102, 103]):
            stats = sr.evaluate(self.directory, self.plan)
        self.assertEqual(stats['future']['count'], 1)
        self.assertEqual(stats['future']['bias'], 103)
        self.assertIsNone(stats['future']['accuracy'])
        self.assertIsNone(stats['future']['base'])

    def test_saved_brand_year_and_model_do_not_hide_new_same_brand_models(self):
        self.plan.update(scope=dict(brand='智界', year='2025', model='A'))
        first = self.row('A', brand=' 智界 ', start='2025-10-01')
        self.publish(first, self.row('B', brand='智界'), self.row('C', brand='问界', label='D1 收盘'))
        self.plan['knownActivities'] = sr.known_activities(self.directory, 'launch', self.plan)
        self.assertEqual(self.plan['knownActivities'], ['A', 'B', 'C'])
        self.publish(first, self.row('B', brand='智界'), self.row('C', brand='智界'),
                     self.row('D', brand='智界', actual=50), self.row('E', brand='问界'),
                     self.row('F', brand='智界', pending=True))
        with patch.object(sr, '_predict', return_value=[99, 52]) as predict:
            stats = sr.evaluate(self.directory, self.plan)
        self.assertEqual([r['model'] for r in predict.call_args.args[2]], ['A', 'D'])
        self.assertEqual(stats['all']['count'], 1)
        self.assertEqual(stats['all']['bias'], -1)
        self.assertEqual(stats['all']['pending'], 0)
        self.assertEqual(stats['future']['count'], 1)
        self.assertEqual(stats['future']['pending'], 1)
        self.assertEqual(stats['future']['bias'], 2)

    def test_scope_uses_steady_target_year_and_unknown_buckets(self):
        self.plan.update(stage='steady', metric='4W', method='滚动平销', label='W1')
        def steady(model, **kw):
            return self.row(model, stage='steady', metric='4W', method='滚动平销', label='W1', **kw)
        self.publish(steady('问界 A', periodStart='2025-12-30', periodEnd='2026-01-25', start='2025-11-01'),
                     steady('B', brand='问界', periodStart='2026-01-01', start='2025-12-31'),
                     steady('问界 C', brand=' ', periodStart='', start='2025-12-31'))
        for brand, year, model in [('问界', '2025', '问界 A'), ('问界', '2026', 'B'), ('未知品牌', '未知年度', '问界 C')]:
            with self.subTest(brand=brand, year=year):
                self.plan.update(scope=dict(brand=brand, year=year))
                with patch.object(sr, '_predict', return_value=[100]) as predict:
                    stats = sr.evaluate(self.directory, self.plan)
                self.assertEqual([r['model'] for r in predict.call_args.args[2]], [model])
                self.assertEqual(stats['all']['count'], 1)
                self.assertEqual(stats['future']['count'], 0)

    def test_validate_filters_at_save_but_allow_empty_later_batches(self):
        self.plan.update(scope=dict(brand='问界', year='2025'))
        self.publish(self.row('非目标', brand='智界', start='2025-01-01'), self.row('错年', brand='问界'))
        with self.assertRaisesRegex(ValueError, '所选范围'):
            sr.known_activities(self.directory, 'launch', self.plan)
        with patch.object(sr, '_predict', return_value=[120]):
            stats = sr.evaluate(self.directory, self.plan)
        self.assertEqual(stats['all']['count'], 0)
        self.assertEqual(stats['future']['count'], 1)
        self.publish(self.row('其他时点', label='D4 收盘'))
        with patch.object(sr, '_predict') as predict:
            stats = sr.evaluate(self.directory, self.plan)
        predict.assert_not_called()
        self.assertIsNone(stats['all']['accuracy'])
        self.assertEqual(stats['future']['count'], 0)

    def test_only_selected_masked_inputs_cross_browser_boundary(self):
        self.publish(self.row('测试', hourEnd=0, preOpen=False))
        with (patch.object(sr, 'browser_runtime', return_value=('node', {})),
              patch.object(sr.lab_engine, 'bundle', return_value='calculator'),
              patch.object(sr.subprocess, 'run', return_value=subprocess.CompletedProcess([], 0, '[110]')) as run):
            sr.evaluate(self.directory, self.plan)
        task = json.loads(run.call_args.kwargs['input'])
        self.assertEqual(task['config'], self.plan['config'])
        self.assertEqual(task['inputs'], {'2026-01-04@0': 1})
        self.assertEqual(set(task['points'][0]), {'stage', 'model', 'activity', 'asOf', 'cutoff', 'hourEnd', 'preOpen'})

    def test_streamed_w1_skips_incomplete_and_unrelated_rows(self):
        self.plan.update(stage='steady', metric='4W', method='滚动平销', label='W1')
        self.publish(self.row('长文本' * 30000), self.row('平销', stage='steady', metric='4W',
                     method='滚动平销', label='W1', pending=True))
        with patch.object(sr, '_predict') as predict:
            stats = sr.evaluate(self.directory, self.plan)
        predict.assert_not_called()
        self.assertEqual(stats['all']['pending'], 1)
        self.assertEqual(stats['all']['count'], 0)
        self.assertIsNone(stats['all']['bias'])

    def test_reject_unavailable_versions_unknown_targets_external_directory(self):
        self.publish(self.row('A', params='old'))
        with self.assertRaisesRegex(ValueError, '版本'):
            sr.evaluate(self.directory, self.plan)
        self.publish(self.row('A', label='D2 收盘'))
        with self.assertRaisesRegex(ValueError, '所选'):
            sr.known_activities(self.directory, 'launch', self.plan)
        with self.assertRaisesRegex(ValueError, '目录'):
            sr.evaluate(self.directory.parent, self.plan)
