"""Keep reservation and launch cancellation sources on their own date axes."""
from datetime import date, datetime
from pathlib import Path
from unittest import TestCase
from unittest.mock import patch

from openpyxl import Workbook, load_workbook

from core.forecast_summary import (
    DAILY_SHEET, D12_SHEET, LAUNCH_CANCEL_SHEET, SMALL_CANCEL_SHEET,
    SMALL_CANCEL_DAILY_SHEET, LAUNCH_CANCEL_DAILY_SHEET, summary_scope, table_records, read_public_forecast,
)
from modules.sales_forecast import _read_history
from tools.refresh_sales_forecast_data import (
    audit_source_retention, curve_for, extract_quantity_table, load_mapping, workbook_header_index,
)
from tests import test_forecast_source_backfill_e2e as source_fixtures
from tests import test_forecast_reference_backfill as reference_fixtures


class CancelStageCurvesTests(TestCase):
    model = '享界 G9 2027款'

    def build(self, small=(2, 0), launch=(7, None, 0), *, include_launch=True,
              fallback=True, maintained=None, small_headers=None, launch_orders=True, report_d1=(1, 1), **kwargs):
        def edit(path):
            book = load_workbook(path)
            if include_launch:
                book['退订进度'].title = '首销期退订进度'
            else:
                del book['退订进度']
            if small is not None:
                sheet = book.create_sheet('小订期退订进度', 1)
                sheet.append(['代际名', *(small_headers or [f'D{i+1}' for i in range(len(small))])])
                sheet.append([self.model, *small])
                # Ratio blocks are not a second set of daily quantities.
                sheet.append(['代际名', 'D1', 'D2'])
                sheet.append([self.model, .88, .99])
            book.save(path)
            book.close()

        def sources(folder):
            if not launch_orders:
                (folder/'鸿蒙智行首销期订单节奏.xlsx').unlink()
            path = folder/'鸿蒙智行小订退订分析.xlsx'
            book = load_workbook(path)
            sheet = book.active
            # Deliberately contradictory fallback tests source priority and zero.
            sheet.cell(3, 2).value, sheet.cell(3, 3).value = report_d1
            sheet.append([datetime(2026, 8, 30), 5, 5])
            sheet.append([datetime(2026, 8, 31), 6, 11])
            sheet.cell(2, 4, '当日退订数')
            sheet.cell(2, 5, '累计退订数')
            for row in range(3, sheet.max_row+1):
                sheet.cell(row, 4, 999)
                sheet.cell(row, 5, 9999)
            book.save(path)
            book.close()
            if not fallback:
                path.unlink()

        return source_fixtures.SourceBackfillEndToEndTests.build(self, source_quantities={'退订进度': launch},
            maintained=maintained, source_edit=edit, add_sources=sources, **kwargs)

    def values(self, book, name, count=2):
        row = table_records(book, name)[0]
        return [row.get(f'D{i+1}') for i in range(count)]

    def test_new_names_and_independent_stage_d1_preserve_primary_zero(self):
        book = self.build()
        self.assertEqual(self.values(book, SMALL_CANCEL_SHEET), [.02, .02])
        self.assertEqual(self.values(book, LAUNCH_CANCEL_SHEET, 3), [.03, .05, .05])
        self.assertNotIn('累计退订率', book.sheetnames)
        self.assertIn(SMALL_CANCEL_DAILY_SHEET, book.sheetnames)
        self.assertEqual(book.sheetnames[book.sheetnames.index('小订累计完成度')+1], SMALL_CANCEL_DAILY_SHEET)
        self.assertEqual(self.values(book, SMALL_CANCEL_DAILY_SHEET), [2, 0])
        self.assertEqual(self.values(book, LAUNCH_CANCEL_DAILY_SHEET, 3), [1, 2, 0])
        self.assertNotIn('退订当日数量', book.sheetnames)
        for name in (SMALL_CANCEL_DAILY_SHEET, LAUNCH_CANCEL_DAILY_SHEET):
            headers = [c.value for c in book[name][1]]
            self.assertNotIn('%', book[name].cell(2, headers.index('D1')+1).number_format)
        self.assertEqual(book.sheetnames[-1], D12_SHEET)
        rows = {r['日期'].date(): r for r in table_records(book, DAILY_SHEET)}
        self.assertEqual(rows[date(2026, 8, 30)]['退订数量'], 2)
        self.assertEqual(rows[date(2026, 8, 31)]['退订数量'], 0)
        self.assertIn('小订期退订进度', rows[date(2026, 8, 31)]['字段来源'])
        self.assertEqual(table_records(book, D12_SHEET)[0]['D1退订'], 1)
        for name in (SMALL_CANCEL_SHEET, LAUNCH_CANCEL_SHEET):
            headers = [c.value for c in book[name][1]]
            self.assertIn('%', book[name].cell(2, headers.index('D1')+1).number_format)

    def test_missing_small_cell_uses_only_small_cancellations(self):
        book = self.build(small=(None, 0))
        self.assertEqual(self.values(book, SMALL_CANCEL_SHEET), [.05, .05])
        self.assertEqual(self.values(book, SMALL_CANCEL_DAILY_SHEET), [5, 0])

    def test_missing_small_sheet_falls_back_on_small_calendar_window(self):
        book = self.build(small=None)
        self.assertEqual(self.values(book, SMALL_CANCEL_SHEET), [.05, .11])
        self.assertEqual(self.values(book, SMALL_CANCEL_DAILY_SHEET), [5, 6])
        self.assertEqual(self.values(book, LAUNCH_CANCEL_SHEET, 3), [.12, .14, .14])

    def test_missing_launch_sheet_does_not_select_small_sheet(self):
        book = self.build(include_launch=False)
        self.assertEqual(self.values(book, LAUNCH_CANCEL_SHEET, 3), [.03, .05, .08])
        self.assertEqual(self.values(book, SMALL_CANCEL_SHEET), [.02, .02])

    def test_missing_both_sheets_uses_analysis_without_name_error(self):
        book = self.build(small=None, include_launch=False)
        self.assertEqual(self.values(book, SMALL_CANCEL_SHEET), [.05, .11])
        self.assertEqual(self.values(book, LAUNCH_CANCEL_SHEET, 3), [.12, .14, .17])

    def test_missing_all_cancellation_sources_stays_unknown(self):
        book = self.build(small=None, include_launch=False, fallback=False)
        self.assertEqual(self.values(book, SMALL_CANCEL_SHEET), [None, None])
        self.assertEqual(self.values(book, LAUNCH_CANCEL_SHEET, 3), [None]*3)
        self.assertEqual(self.values(book, SMALL_CANCEL_DAILY_SHEET), [None, None])

    def test_small_window_stops_before_later_source_days(self):
        book = self.build(small=(2, 3, 800))
        self.assertEqual(self.values(book, SMALL_CANCEL_SHEET, 3), [.02, .05, None])
        self.assertNotIn('D3', [c.value for c in book[SMALL_CANCEL_SHEET][1]])
        self.assertEqual(self.values(book, SMALL_CANCEL_DAILY_SHEET), [2, 3])
        self.assertNotIn('D3', [c.value for c in book[SMALL_CANCEL_DAILY_SHEET][1]])

    def test_sparse_small_days_keep_gap_not_shift_or_fill_zero(self):
        book = self.build(small=(2, 3), small_headers=['D1', 'D3'], fallback=False)
        self.assertEqual(self.values(book, SMALL_CANCEL_SHEET), [.02, None])
        self.assertEqual(self.values(book, SMALL_CANCEL_DAILY_SHEET), [2, None])

    def test_overlap_uses_small_final_daily_value_in_both_curves_once(self):
        book = self.build(small=(2, 3, 50), maintained={'小订结束日期': datetime(2026, 9, 1)})
        self.assertEqual(self.values(book, SMALL_CANCEL_SHEET, 3), [.02, .05, .55])
        self.assertEqual(self.values(book, SMALL_CANCEL_DAILY_SHEET, 3), [2, 3, 50])
        self.assertEqual(self.values(book, LAUNCH_CANCEL_SHEET, 3), [.55, .57, .57])
        self.assertEqual(table_records(book, LAUNCH_CANCEL_DAILY_SHEET)[0]['小订及首销期退订总数'], 57)
        self.assertEqual(table_records(book, D12_SHEET)[0]['D1退订'], 50)

    def test_shared_day_matches_full_year_progress_to_short_year_schedule(self):
        book = self.build(small=(2, 3, 50), launch=(999, 2, 0),
                          maintained={'代际名': '享界 G9 27款', '小订结束日期': datetime(2026, 9, 1)})
        days = [r for r in table_records(book, DAILY_SHEET) if r['日期'].date() == date(2026, 9, 1)]
        self.assertEqual([(r['代际名'], r['小订退订']) for r in days], [('享界 G9 27款', 50)])
        self.assertIn('小订期退订进度', days[0]['字段来源'])
        self.assertEqual(self.values(book, SMALL_CANCEL_DAILY_SHEET, 3), [2, 3, 50])
        self.assertEqual(self.values(book, LAUNCH_CANCEL_DAILY_SHEET, 3), [50, 2, 0])
        self.assertEqual(table_records(book, LAUNCH_CANCEL_DAILY_SHEET)[0]['小订及首销期退订总数'], 57)

    def test_year_alias_keeps_edition_and_exact_owners_separate(self):
        parent = '问界 M7 24款'
        ultra, pro = parent + ' Ultra版', parent + ' Pro版'
        full_pro = '问界 M7 2024款 Pro版'
        stages = [{'代际名': parent, '二级代际名': name} for name in (ultra, pro, full_pro)]
        with patch('tools.refresh_sales_forecast_data.stage_records', return_value=stages):
            mapping, aliases = load_mapping(Path('campaigns.sqlite3'))
        curves = {'问界 M7 2024款 Ultra版': [0], '问界 M7 2025款 Pro版': [100], full_pro: [50]}
        self.assertEqual(curve_for(ultra, curves, mapping, aliases, '小订期退订'), [0])
        self.assertEqual(curve_for(pro, curves, mapping, aliases, '小订期退订'), [])
        self.assertEqual(curve_for(full_pro, curves, mapping, aliases, '小订期退订'), [50])

    def test_shared_day_audit_checks_source_even_when_all_outputs_lost_the_same_zero(self):
        book = self.build(small=(2, 3, 0), maintained={'小订结束日期': datetime(2026, 9, 1)})
        source = {(self.model, '2026-09-01'): ('D3', 0)}
        self.assertEqual(audit_source_retention(book, [], shared_day_cancels=source), [])
        for sheet, field in ((DAILY_SHEET, '小订退订'), (SMALL_CANCEL_DAILY_SHEET, 'D3'),
                             (LAUNCH_CANCEL_DAILY_SHEET, 'D1')):
            headers = [c.value for c in book[sheet][1]]
            row = next(r for r in book[sheet].iter_rows(min_row=2)
                       if sheet != DAILY_SHEET or r[headers.index('日期')].value.date() == date(2026, 9, 1))
            row[headers.index(field)].value = None
        issues = audit_source_retention(book, [], shared_day_cancels=source)
        for sheet in (DAILY_SHEET, SMALL_CANCEL_DAILY_SHEET, LAUNCH_CANCEL_DAILY_SHEET):
            self.assertTrue(any(f'Sheet={sheet}' in issue for issue in issues), issues)

    def test_shared_day_without_launch_orders_or_end_still_exports_d1(self):
        book = self.build(small=(2, 3, 50), include_launch=False, fallback=False, launch_orders=False,
                          maintained={'小订结束日期': datetime(2026, 9, 1), '首销结束日期': None, '首销天数': None})
        self.assertEqual(self.values(book, SMALL_CANCEL_DAILY_SHEET, 3), [2, 3, 50])
        self.assertEqual(self.values(book, LAUNCH_CANCEL_DAILY_SHEET), [50, None])
        self.assertEqual(table_records(book, D12_SHEET)[0]['D1退订'], 50)

    def test_missing_launch_value_uses_same_date_small_stage_value_before_report(self):
        book = self.build(small=(2, 3, 50), include_launch=False,
                          maintained={'小订结束日期': datetime(2026, 9, 1)})
        self.assertEqual(self.values(book, SMALL_CANCEL_SHEET, 3), [.02, .05, .55])
        self.assertEqual(table_records(book, D12_SHEET)[0]['D1退订'], 50)

    def test_missing_small_end_cell_uses_daily_report_once_and_skips_launch_progress(self):
        with self.assertLogs('sales_forecast_refresh', level='INFO') as logs:
            book = self.build(small=(2, 3, None), maintained={'小订结束日期': datetime(2026, 9, 1)})
        self.assertTrue(any('同日退订缺失' in line and self.model in line and '2026-09-01' in line
                            and '小订期退订进度=D3' in line for line in logs.output))
        self.assertTrue(any('小订期退订进度=2天' in line and '日度退订补缺=1天' in line
                            and '同日D1=日度退订' in line for line in logs.output))
        day = next(r for r in table_records(book, DAILY_SHEET) if r['日期'].date() == date(2026, 9, 1))
        self.assertEqual(day['小订退订'], 1)
        self.assertIn('日度退订', day['字段来源'])
        self.assertEqual(self.values(book, SMALL_CANCEL_DAILY_SHEET, 3), [2, 3, 1])
        self.assertEqual(self.values(book, LAUNCH_CANCEL_DAILY_SHEET, 3), [1, 2, 0])
        self.assertEqual(self.values(book, LAUNCH_CANCEL_SHEET, 3), [.06, .08, .08])
        self.assertEqual(table_records(book, LAUNCH_CANCEL_DAILY_SHEET)[0]['小订及首销期退订总数'], 8)
        self.assertEqual(table_records(book, D12_SHEET)[0]['D1退订'], 1)

    def test_short_progress_sheet_and_empty_stage_use_report_including_zero_or_adjacent_delta(self):
        for report, expected in (((0, 11), 0), ((None, 15), 4)):
            with self.subTest(report=report), self.assertLogs('sales_forecast_refresh', level='INFO') as logs:
                book = self.build(small=(None, None), report_d1=report,
                                  maintained={'小订结束日期': datetime(2026, 9, 1)})
                self.assertTrue(any('最大日序=D2' in line for line in logs.output))
                self.assertTrue(any('小订期退订进度=0天' in line and '日度退订补缺=3天' in line for line in logs.output))
                self.assertEqual(self.values(book, SMALL_CANCEL_DAILY_SHEET, 3), [5, 6, expected])
                self.assertEqual(self.values(book, LAUNCH_CANCEL_DAILY_SHEET)[0], expected)
                self.assertAlmostEqual(self.values(book, LAUNCH_CANCEL_SHEET)[0], (11+expected)/100)

    def test_both_shared_day_sources_missing_does_not_take_launch_progress(self):
        book = self.build(small=(2, 3, None), fallback=False, maintained={'小订结束日期': datetime(2026, 9, 1)})
        self.assertIsNone(self.values(book, SMALL_CANCEL_DAILY_SHEET, 3)[2])
        self.assertIsNone(self.values(book, LAUNCH_CANCEL_DAILY_SHEET)[0])
        self.assertIsNone(table_records(book, D12_SHEET)[0]['D1退订'])

    def test_explicit_zero_wins_on_shared_day_in_all_three_tables(self):
        book = self.build(small=(2, 3, 0), launch=(50, 2, 0),
                          maintained={'小订结束日期': datetime(2026, 9, 1)})
        day = next(r for r in table_records(book, DAILY_SHEET) if r['日期'].date() == date(2026, 9, 1))
        self.assertEqual(day['退订数量'], 0)
        self.assertEqual(self.values(book, SMALL_CANCEL_DAILY_SHEET, 3), [2, 3, 0])
        self.assertEqual(self.values(book, LAUNCH_CANCEL_DAILY_SHEET, 3), [0, 2, 0])
        self.assertEqual(table_records(book, LAUNCH_CANCEL_DAILY_SHEET)[0]['小订及首销期退订总数'], 7)

    def test_legacy_source_and_summary_readers_remain_compatible(self):
        book = source_fixtures.SourceBackfillEndToEndTests.build(self, source_quantities={'退订进度': [7, None, 0]})
        self.assertEqual(self.values(book, LAUNCH_CANCEL_SHEET, 3), [.01, .03, .03])
        with patch('modules.sales_forecast._read_model_mapping', return_value={}), \
             patch('modules.sales_forecast._read_model_master', return_value={}):
            with summary_scope(book._test_path, workbook=book):
                current = _read_history()[1]
            book[LAUNCH_CANCEL_SHEET].title = '累计退订率'
            with summary_scope(book._test_path, workbook=book):
                legacy = _read_history()[1]
        self.assertEqual(current, legacy)
        self.assertEqual(current[0]['cancel_progress'], [.01, .03, .03])

    def test_optional_missing_denominator_does_not_fabricate_rate(self):
        book = reference_fixtures.ForecastReferenceBackfillTests.build(self, small_total=None, configured_orders=(),
            raw_fields={'small_daily_days': [], 'small_daily_sources': {}},
            history={SMALL_CANCEL_DAILY_SHEET: {'测试车': [2, 0]}})
        self.assertEqual(self.values(book, SMALL_CANCEL_SHEET), [None, None])
        self.assertEqual(self.values(book, SMALL_CANCEL_DAILY_SHEET), [2, 0])

    def test_launch_summary_includes_reservation_cancels_once(self):
        book = reference_fixtures.ForecastReferenceBackfillTests.build(self, configured_orders=(6000, 4000),
            cancel=[{"date":"2026-01-03", "daily_cancel":500}],
            history={SMALL_CANCEL_DAILY_SHEET: {'测试车': [600, 400]},
                     LAUNCH_CANCEL_DAILY_SHEET: {'测试车': [500, 0, None]}})
        day = table_records(book, LAUNCH_CANCEL_DAILY_SHEET)[0]
        rate = table_records(book, LAUNCH_CANCEL_SHEET)[0]
        self.assertEqual((day['小订及首销期退订总数'], day['D1'], day['D2']), (1500, 500, 0))
        self.assertEqual((rate['小订及首销期退订率'], rate['D1']), (.15, .15))

    def test_matching_stage_name_wins_even_when_legacy_and_small_come_first(self):
        book = Workbook()
        self.addCleanup(book.close)
        book.remove(book.active)
        for name, value in [('小订期退订进度', 2), ('退订进度', 99), ('首销期退订进度', 7)]:
            sheet = book.create_sheet(name)
            sheet.append(['代际名', 'D1'])
            sheet.append([self.model, value])
        index = workbook_header_index(book)
        self.assertEqual(extract_quantity_table(book, index, 'cancel')[0][self.model], [7])
        self.assertEqual(extract_quantity_table(book, index, 'small_cancel')[0][self.model], [2])

    def test_small_forecast_reader_uses_its_curve_and_excludes_unfinished_day(self):
        book = self.build()
        with patch('modules.sales_forecast._read_model_mapping', return_value={}), \
             patch('modules.sales_forecast._read_model_master', return_value={}):
            _, _, small, _ = read_public_forecast(book, [], date(2026, 8, 31))
        self.assertEqual(small[0]['cancel_progress'], [.02])
