"""Backtest reports must retain one verified edition across live refreshes."""
import csv
from datetime import date
import hashlib
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch

from openpyxl import Workbook

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import run
from core.forecast_summary import DAILY_SHEET, GUIDE_SHEET, MASTER_SHEET
from core.summary_sqlite import publish_workbook, SummaryDatabaseError
from modules.sales_forecast import SalesForecastModule
from report_job import report_info, current_versions


class SnapshotTests(TestCase):
    def setUp(self):
        root = Path(self.enterContext(TemporaryDirectory())).resolve()
        self.enterContext(patch.dict(os.environ, SHARED_DATA_ROOT=str(root / 'shared'),
                                     SALES_FORECAST_DATA_DIR=str(root / 'private')))
        self.enterContext(patch.object(run, 'OUTPUTS', root))
        self.enterContext(patch.object(run.study, 'STORE', root / 'cache'))
        self.report = root / 'report' / run.REPORT.name
        self.enterContext(patch.object(sys, 'argv', ['run.py', '--stage', 'small',
                                                     '--output', str(self.report.parent)]))
        self.source = run.forecast_summary_path()
        self.source.parent.mkdir(parents=True)
        self.publish_pair('first', 10, 3)

    def publish_pair(self, signature, d1, as_of):
        book = Workbook()
        self.addCleanup(book.close)
        book.active.title = GUIDE_SHEET
        book.active.append(['项目', '内容'])
        book.active.append(['数据判定日期', date(2026, 1, as_of)])
        master = book.create_sheet(MASTER_SHEET)
        master.append(['代际名', '小订开始', '小订结束', '总小订', '有小订'])
        master.append(['A', date(2026, 1, 1), date(2026, 1, 2), d1 + 2, True])
        daily = book.create_sheet(DAILY_SHEET)
        daily.append(['代际名', '日期', '订单阶段', '小订数量'])
        for day, n in enumerate([d1, 2], 1):
            daily.append(['A', date(2026, 1, day), '小订', n])
        book.save(self.source)
        publish_workbook(run.forecast_database_path(), book, source_path=self.source,
                         signature=signature, metadata={})

    def test_refresh_during_replay_keeps_truth_comparison_and_both_reports_together(self):
        start_hash = hashlib.sha256(self.source.read_bytes()).hexdigest()
        case = dict(stage='small', model='A', cutoff='2026-01-01', day=1, label='D1 收盘',
                    start='2026-01-01', end='2026-01-02', asOf='2026-01-02')

        def replace_during_replay(edition, cases, workers):
            self.publish_pair('second', 300, 4)
            self.assertEqual(current_versions()[0], 'second')
            forecast = dict(method='小订预测', metric='small_orders', prediction=15)
            return list(run.score(case, run.expected(case, edition), [forecast]))

        def verify_inputs(book, subject):
            self.assertEqual([row[-1] for row in book[DAILY_SHEET].rows], [10])

        with patch.object(run, 'evaluate', side_effect=replace_during_replay), \
             patch.object(SalesForecastModule, '_build_from_visible', side_effect=verify_inputs) as inputs, \
             patch('lab_engine.verify'):
            run.main()
        inputs.assert_called_once()
        info = report_info(self.report)
        self.assertEqual(info['signature'], 'first')
        self.assertEqual(info['source_sha256'], start_hash)
        self.assertEqual(info['cutoff'], '2026-01-02')
        folder = self.report.parent / '批次' / info['revision']
        self.assertEqual(report_info(folder / 'online.html'), info)
        with (folder / '回测明细.csv').open(encoding='utf-8-sig') as handle:
            row, = csv.DictReader(handle)
        self.assertEqual((row['输入批次'], row['实际量'], row['预测减实际']), ('first', '12', '3'))
        later = run.load_edition()
        self.assertEqual(later.signature, 'second')
        self.assertEqual(later.terminal('A', 'small_orders'), 302)

    def test_invalid_pair_at_start_keeps_existing_report(self):
        self.report.parent.mkdir()
        self.report.write_bytes(b'previous')
        self.source.write_bytes(b'changed')
        with patch.object(run, 'evaluate') as replay, self.assertRaises(SummaryDatabaseError):
            run.main()
        replay.assert_not_called()
        self.assertEqual(self.report.read_bytes(), b'previous')

    def test_older_run_cannot_replace_a_newer_snapshot(self):
        self.report.parent.mkdir()
        newer = b'<!--forecast-run {"snapshot_at":"2099-01-01T00:00:00"} -->'
        self.report.write_bytes(newer)
        with patch.object(run, 'evaluate', return_value=[]), patch.object(run, 'publish') as publish:
            run.main()
        publish.assert_not_called()
        self.assertEqual(self.report.read_bytes(), newer)

    def test_weights_changed_during_assembly_still_block_publication(self):
        self.report.parent.mkdir()
        self.report.write_bytes(b'previous')
        with patch.object(run, 'evaluate', return_value=[]), patch.object(run, 'publish'), \
             patch.object(run.study, 'version', side_effect=['a', 'a', 'b']):
            with self.assertRaisesRegex(RuntimeError, '算法或参数版本已变化'):
                run.main()
        self.assertEqual(self.report.read_bytes(), b'previous')
