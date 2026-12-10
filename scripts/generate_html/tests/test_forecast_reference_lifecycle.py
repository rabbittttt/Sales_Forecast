from datetime import date
from unittest import TestCase

from core.forecast_summary import SMALL_CURVE_SHEET, SMALL_DAILY_SHEET, D12_SHEET, table_records, read_public_forecast, restrict_launch_reference
from modules.sales_forecast import _history_item, _attach_small_hourly_curves
from tools.refresh_sales_forecast_data import normalize_public_names, write_rows, SUMMARY_HEADER_ALIASES
from tests import test_public_forecast_tables
from tests import test_forecast_math
from tests.legacy_order.overview import _rise_rankings_with_empty


class SummaryLifecycleTests(TestCase):
    def test_ongoing_completed_quantities_fill_every_available_day_not_only_d1(self):
        def customize(data):
            data['small_order_history'] = []
            data['targets'][0].update(small_end_date='2026-01-07')
            data['actuals'][0]['small_daily_days'] = [
                {'date': f'2026-01-{i:02d}', 'orders': value}
                for i, value in enumerate([20, 0, 12, 9, 999], 1)]
            data['reference_daily'] = {
                '小转大当日数量': {'历史车': [10, 8, 999]},
                '直接大定当日数量': {'历史车': [20, 32, 999]},
                '总大定当日数量': {'历史车': [30, 40, 1998]},
            }
        book = test_public_forecast_tables.PublicForecastTablesTests().make_public(
            customize=customize, as_of=date(2026, 1, 5))
        small = table_records(book, SMALL_DAILY_SHEET)[0]
        self.assertEqual([small[f'D{i}'] for i in range(1, 6)], [20, 0, 12, 9, 999])
        self.assertEqual(small['总小订'], 1040)
        for title, expected in [('小转大当日数量', [10, 8, 999]),
                                ('直接大定当日数量', [20, 32, 999])]:
            row = table_records(book, title)[0]
            self.assertEqual([row[f'D{i}'] for i in range(1, 4)], expected)
        metric = table_records(book, D12_SHEET)[0]
        self.assertEqual((metric['D1小转大'], metric['D2小转大']), (10, 8))
        self.assertNotIn('D1小转大/总小转大', metric)
        self.assertEqual(read_public_forecast(book, [], today=date(2026, 1, 5))[2][0]['daily_orders'], [20, 0, 12, 9])
        book.close()

    def test_replay_keeps_dated_observations_and_hides_unfinished_terminal_values(self):
        def customize(data):
            data["targets"][0].update(small_end_date="2026-01-07")
            data["small_order_history"] = []
            data["actuals"][0]["small_daily_days"] = [
                {"date":f"2026-01-{i:02d}","orders":value}
                for i,value in enumerate([20,0,12,9,777],1)]
        book = test_public_forecast_tables.PublicForecastTablesTests().make_public(
            customize=customize, as_of=date(2026,1,11))
        self.addCleanup(book.close)
        from core.forecast_summary import MASTER_SHEET, calendar_day
        day = date(2026,1,4)
        published = read_public_forecast(book, [], today=day)
        normal_total = published[0][0]["total_small"]
        self.assertGreater(normal_total, 41)
        seed = {"model":"历史车","generation":"测试车","gross":9999,"end_date":"2026-01-09"}
        history = [seed.copy()]
        profiles,windows,small,_ = read_public_forecast(book,history,today=day,replay=True)
        self.assertFalse(history)
        self.assertIsNone(profiles[0]["total_small"])
        self.assertIsNone(next(iter(windows.values()))["small"])
        self.assertEqual(small[0]["daily_orders"], [20,0,12])
        self.assertEqual([(r["date"],r["orders"]) for r in profiles[0]["small_daily_days"]],
                         [("2026-01-01",20),("2026-01-02",0),("2026-01-03",12),("2026-01-04",9)])
        self.assertFalse(small[0]["total_complete"])
        self.assertIsNone(small[0]["reported_total"])
        self.assertIsNone(small[0]["total"])
        self.assertEqual(small[0]["cancel_progress"], [])
        cutoff = calendar_day(table_records(book, MASTER_SHEET)[0]["首销结束"])
        closed = [seed.copy()]
        after = date.fromordinal(date.fromisoformat(cutoff).toordinal()+1)
        replay = read_public_forecast(book,closed,today=after,replay=True)
        self.assertEqual([item["model"] for item in closed], ["历史车"])
        self.assertEqual(replay[0][0]["total_small"],normal_total)
        self.assertTrue(replay[2][0]["total_complete"])

    def test_explicit_small_publication_synonym_does_not_borrow_launch_period(self):
        from pathlib import Path
        from tempfile import TemporaryDirectory
        from openpyxl import Workbook
        from core.model_identity import stage_records
        with TemporaryDirectory() as folder:
            path = Path(folder) / 'source.xlsx'
            book = Workbook()
            book.active.append(['代际名', '小订发布时间', '首销发布时段', '发布时段'])
            book.active.append(['测试A', '下午', '晚上', '上午'])
            book.active.append(['测试B', None, '晚上', '上午'])
            book.save(path)
            book.close()
            rows = stage_records(path)
            self.assertEqual(rows[0]['小订发布时段'], '下午')
            self.assertIsNone(rows[1]['小订发布时段'])

    def test_rise_rankings_distinguish_empty_from_no_comparable_base(self):
        series = {'测试车': {metric: {'上期': {'metrics': {metric:100}}, '本期': {'metrics': {metric:50}}}
                        for metric in ('留存大定', '交车锁单')}}
        self.assertEqual(_rise_rankings_with_empty(series, '本期', '上期')['交车锁单']['empty_reason'], '本期暂无环比上涨车型')
        self.assertIn('暂无可比数据', _rise_rankings_with_empty(series, '本期', None)['交车锁单']['empty_reason'])

    def test_ongoing_small_without_historical_curve_keeps_complete_days(self):
        def customize(data):
            data['small_order_history'] = []
            data['targets'][0].update(small_end_date='2026-01-07')
            data['actuals'][0]['small_daily_days'] += [{'date': '2026-01-04', 'orders': 999}]
        book = test_public_forecast_tables.PublicForecastTablesTests().make_public(customize=customize)
        daily = table_records(book, SMALL_DAILY_SHEET)[0]
        curve = table_records(book, SMALL_CURVE_SHEET)[0]
        self.assertEqual(daily['小订阶段'], '进行中')
        self.assertEqual((daily['D1'], daily['D2'], daily['D3'], daily['D4']), (0, 10, None, 999))
        self.assertEqual(curve['D2'], 10 / 1009)
        profiles, _, small, _ = read_public_forecast(book, [], today=date(2026, 1, 4))
        self.assertFalse(small[0]['total_complete'])
        self.assertEqual(small[0]['daily_orders'], [0, 10])
        self.assertEqual(small[0]['days'], 7)
        book.close()

    def test_unfinished_launch_saves_today_with_ineligible_reference_status(self):
        def customize(data):
            data['reference_daily'] = {'小转大当日数量': {'历史车': [10, 8]}, '直接大定当日数量': {'历史车': [20, 9]}}
        book = test_public_forecast_tables.PublicForecastTablesTests().make_public(customize=customize)
        row = table_records(book, D12_SHEET)[0]
        self.assertEqual(row['D1小转大'], 10)
        self.assertEqual(row['D2小转大'], 8)
        self.assertEqual(row['D2口径状态'], '当日未结束')
        self.assertFalse(_history_item(row, True)['d2_valid'])
        self.assertNotIn('D1小转大/总小转大', row)
        book.close()

    def test_rename_preserves_numeric_progress_percent_format(self):
        book = test_public_forecast_tables.PublicForecastTablesTests().make_public()
        def emit(name, headers, rows, percent_headers=None):
            del book[name]
            write_rows(book, name, headers, rows, 'Regression', percent_headers)
        normalize_public_names(book, {}, emit)
        sheet = book[SMALL_CURVE_SHEET]
        col = next(c.column for c in sheet[1] if c.value == 'D2')
        self.assertEqual(sheet.cell(2, col).value, 1)
        self.assertEqual(sheet.cell(2, col).number_format, '0.0%')
        self.assertNotIn('%', book[SMALL_DAILY_SHEET].cell(2, col).number_format)
        for title, total in {
            '小订当日数量': '总小订',
            '小订期退订当日数量': '小订期退订总数',
            '小订期累计退订率': '小订期退订率',
            '小转大当日数量': '总小转大',
            '累计小订转化率': '小订转化率',
            '直接大定当日数量': '总直接大定',
            '累计直接大定占比': '直接大定占比',
            '每日直接大定占比': '直接大定占比',
            '首销期退订当日数量': '小订及首销期退订总数',
            '首销期累计退订率': '小订及首销期退订率',
            '大定当日数量': '总大定',
        }.items():
            with self.subTest(title=title):
                headers = [c.value for c in book[title][1]]
                self.assertNotIn('汇总', headers)
                self.assertEqual(headers[headers.index('D1')-1], total)
                self.assertEqual('%' in book[title].cell(2, headers.index(total)+1).number_format,
                                 '率' in title or '占比' in title)
        book.close()

    def test_new_lock_rate_headers_are_distinct_and_new_end_date_is_read(self):
        self.assertEqual(SUMMARY_HEADER_ALIASES['大定到锁单率'], {'大定到锁单率'})
        item = _history_item({'传播名': '测试车', '首销结束日期': '2026-01-09',
                              '留存大定到锁单率': .9, '大定到锁单率': .6}, True)
        self.assertEqual(item['end_date'], '2026-01-09')
        self.assertEqual(item['lock_rate'], .6)

    def test_maintained_lock_rates_are_saved_but_only_used_after_launch_end(self):
        for today, expected in ((date(2026, 1, 4), None), (date(2026, 1, 10), .6)):
            book = test_public_forecast_tables.PublicForecastTablesTests().make_public(as_of=today,
                master_periods={'留存大定到锁单率': .9, '大定到锁单率': .6})
            row = table_records(book, '车型基本信息')[0]
            self.assertEqual(row['大定到锁单率'], .6)
            self.assertEqual(row['留存大定到锁单率'], .9)
            item = _history_item(row, True)
            restrict_launch_reference(item, row, today)
            self.assertEqual(item['lock_rate'], expected)
            book.close()


class ReleaseWeekTests(TestCase):
    run_node = test_forecast_math.ForecastMathTests.run_node

    def test_ongoing_small_can_supply_complete_d1_but_not_terminal_progress(self):
        item = "{total_complete:false,total:100,daily_orders:[20,10],small_start_hour:20,small_hourly_curve:[...Array(20).fill(null),.2,.5,.8,1]}"
        self.assertTrue(self.run_node(f"m.smallReferenceAvailable({item},'hourly')"))
        self.assertTrue(self.run_node(f"m.smallReferenceAvailable({item},'slope')"))
        self.assertFalse(self.run_node(f"m.smallReferenceAvailable({item},'progress')"))
        self.assertFalse(self.run_node(f"m.smallReferenceAvailable({item},'daily')"))
    def test_release_weeks_require_seven_complete_days(self):
        expression = "m.releaseWeeks({launchDate:'2026-01-01',today:'2026-01-15',rows:Array.from({length:14},(_,i)=>({date:'2026-01-'+String(i+1).padStart(2,'0'),lock:i===3?null:0}))})"
        result = self.run_node(expression)
        self.assertEqual([r['week'] for r in result], [2])
        self.assertEqual(result[0]['level'], 0)
        result = self.run_node(expression.replace("'2026-01-15'", "'2026-01-14'"))
        self.assertEqual(result, [])

    def test_release_alignment_never_compares_different_ages(self):
        result = self.run_node("m.alignedReleaseCurves([{week:8,level:3},{week:9,level:2}], [{week:1,level:99},{week:8,level:6},{week:9,level:4},{week:52,level:1}])")
        self.assertEqual(result, {'weeks':[8,9], 'current':[3,2], 'reference':[6,4]})
