"""The refresh log must show fallback and missing values without treating zero as missing."""
from datetime import date, timedelta
from types import SimpleNamespace
from unittest import TestCase
from unittest.mock import patch

from openpyxl import Workbook

from core.forecast_summary import DAILY_SHEET, MASTER_SHEET, WEEKLY_SHEET, resolved_daily_rows
from tests import test_forecast_source_backfill_e2e as fixtures
from tools.refresh_sales_forecast_data import audit_source_retention, forecast_weekly_orders


class ForecastPriorityLogTests(TestCase):
    model = '享界 G9 2027款'

    def test_edition_annual_totals_include_missing_rows_and_distinguish_observed_zero(self):
        model = self.model + ' 纯电版'
        data = {'targets': [dict(name=model, primary_generation=self.model, secondary_generation=model,
                                 launch_date='2025-10-01', end_date='2025-12-28')],
                'mix_daily': {(model, '2025-12-29', 'net'): (0, '大定选配比例_2021-2025.xlsx'),
                              (model, '2025-12-30', 'net'): (0, '大定选配比例.xlsx（覆盖范围内省略日期按0）'),
                              (model, '2026-01-01', 'net'): (15, '大定选配比例.xlsx')}}
        with self.assertLogs('sales_forecast_refresh', level='INFO') as logs:
            resolved_daily_rows([], data, [], '整理.xlsx', date(2026, 1, 3))
        annual = [s for s in logs.output if '平销汇总' in s]
        self.assertEqual(len(annual), 4)
        self.assertTrue(any('有数=1天 | 省略补零=1天 | 未写入=1天 | 缺失日期=2025-12-31' in s for s in annual))
        self.assertTrue(any('原表零值=1天 | 合计=0' in s for s in annual))
        self.assertTrue(any('非零=1天 | 原表零值=0天 | 合计=15' in s for s in annual))
        self.assertTrue(any('指标=交车锁单' in s and '缺失日期=2025-12-29～2025-12-31' in s for s in annual))
        self.assertTrue(any('缺失日期=2026-01-01～2026-01-02' in s for s in annual))
        self.assertFalse(any('阶段=平销 | 字段=大定 ' in s for s in logs.output))

    def test_final_edition_table_checks_flat_sales_against_selected_counts(self):
        book = Workbook()
        self.addCleanup(book.close)
        model = self.model + ' 增程版'
        master = book.create_sheet(MASTER_SHEET)
        master.append(['代际名', '二级代际名', '首销结束'])
        master.append([self.model, model, '2025-06-03'])
        daily = book.create_sheet(DAILY_SHEET)
        daily.append(['代际名', '二级代际名', '日期', '订单阶段', '留存大定', '交车锁单'])
        daily.append([self.model, model, '2025-06-04', '平销', 7, 0])
        mix = {(model, '2025-06-03', 'net'): (22, '首销按其他优先来源取数'),
               (model, '2025-06-04', 'net'): (7, '大定选配比例.xlsx'),
               (model, '2025-06-04', 'lock'): (0, '锁单选配比例.xlsx')}
        self.assertEqual(audit_source_retention(book, [], mix_daily=mix), [])
        daily['E2'].value = 0
        daily['F2'].value = None
        issues = audit_source_retention(book, [], mix_daily=mix)
        self.assertEqual(len(issues), 2)
        self.assertTrue(all('2025-06-04' in message for message in issues))

    def test_resolved_day_sources_and_missing_master_totals(self):
        with self.assertLogs('sales_forecast_refresh', level='INFO') as logs:
            fixtures.SourceBackfillEndToEndTests.build(self, source_quantities={
                '小转大进度': [0, None, None], '直接大定进度': [50, None, None],
                '大定进度': [50, None, None]})
        gaps = [s for s in logs.output if '[第一优先级缺失]' in s]
        for field in ('小转大', '直接大定', '大定'):
            matches = [s for s in gaps if f'Sheet={DAILY_SHEET} ' in s and f'字段={field} ' in s]
            self.assertEqual(len(matches), 1, matches)
            self.assertIn('范围=2026-09-02～2026-09-03', matches[0])
            self.assertIn('结果=首销期订单节奏·by天', matches[0])
        self.assertTrue(any(f'Sheet={MASTER_SHEET}' in line and '字段=首销期锁单 ' in line
                            and '结果=首销末日累计' in line for line in gaps), gaps)
        self.assertFalse(any('字段=交车锁单 ' in line and f'Sheet={DAILY_SHEET} ' in line for line in gaps))

    def test_steady_week_logs_missing_preferred_weekly_values_but_not_weekly_zero(self):
        monday = date(2026, 3, 2)
        data = {'targets': [{'name': self.model, 'launch_date': '2026-02-01', 'end_date': '2026-02-28'}],
                'mix_weekly': {(self.model, '26WK10', 'lock'): (0, '锁单选配比例分析')},
                'mix_daily': {(self.model, (monday+timedelta(days=i)).isoformat(), 'gross'): (1, '大定选配比例分析')
                              for i in range(7)}}
        board = SimpleNamespace(views={'week': {'pages': {'预测方案': {'workspace': {'data': data}}}}})
        with patch('modules.sales_forecast._read_model_mapping', return_value={}), \
             self.assertLogs('sales_forecast_refresh', level='INFO') as logs:
            rows = forecast_weekly_orders(None, board, monday + timedelta(days=7))
        self.assertEqual(rows[0][5:8], [7, None, 0])
        lines = [s for s in logs.output if '[第一优先级缺失]' in s and f'Sheet={WEEKLY_SHEET}' in s]
        self.assertTrue(any('字段=大定 ' in s and '26WK10' in s and '结果=逐日汇总' in s for s in lines))
        self.assertTrue(any('字段=留存大定 ' in s and '结果=留空' in s for s in lines))
        self.assertFalse(any('字段=交车锁单 ' in s for s in lines))

    def test_entire_hourly_source_missing_checks_elapsed_first_days(self):
        for cutoff in ('2026-09-01', '2026-09-05'):
            with self.subTest(cutoff=cutoff), self.assertLogs('sales_forecast_refresh', level='INFO') as logs:
                fixtures.SourceBackfillEndToEndTests.build(self, hourly=False, as_of=cutoff)
                missing = [line for line in logs.output if '[第一优先级缺失]' in line and 'D1无分时记录' in line]
                self.assertTrue(any('字段=小时小订 ' in line and '范围=2026-08-30' in line for line in missing))
                for field in ('小时大定', '小时小转大', '小时直接大定', '小时交车锁单'):
                    self.assertEqual(any(f'字段={field} ' in line and '范围=2026-09-01' in line
                                         for line in missing), cutoff > '2026-09-01', missing)
