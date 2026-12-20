from datetime import date, datetime
from pathlib import Path
from types import SimpleNamespace
from unittest import TestCase
from unittest.mock import patch
from tempfile import TemporaryDirectory

from openpyxl import Workbook

from core.excel import WorkbookItem
from core.forecast_summary import (
    GUIDE_SHEET, MASTER_SHEET, DAILY_SHEET, SMALL_HOURLY_SHEET, LAUNCH_HOURLY_SHEET,
    WEEKLY_SHEET, SMALL_CURVE_SHEET, SMALL_DAILY_SHEET, SMALL_CANCEL_DAILY_SHEET, SMALL_REFERENCE_FIELDS, D12_SHEET,
    public_forecast_tables, read_public_forecast, visible_target_names, table_records,
)
from tools.refresh_sales_forecast_data import forecast_weekly_orders, write_rows
from modules.sales_forecast import _attach_reference_attributes, _history_item, _target_options


class PublicForecastTablesTests(TestCase):
    def test_config_price_tiers_accept_amounts_ranges_and_lower_bounds(self):
        from core.model_identity import LAUNCH_PRICE, vehicle_prices

        for value in (25.98, 259800, '25.98万元', '25.98 W', '２５．９８万起', '￥259，800元',
                      '人民币 25.98 万', '25.98–30万', '25.98万至30万元', '25.98 ~ 30',
                      '25.98万—300000元', '259800-300000', '起售价：25.98万', '≥25.98万元',
                      '25.98万及以上', '25.98w+', '25.98万档'):
            with self.subTest(value=value):
                for row in ({'指导价（元）': 333000, '价格档位': value},
                            {'价格档位': value, '起售价（元）': 333000}):
                    self.assertEqual(vehicle_prices(row), {LAUNCH_PRICE: 259800})
        self.assertEqual(vehicle_prices({'价格档位（万元）': '25.98到30'}), {LAUNCH_PRICE: 259800})
        self.assertEqual(vehicle_prices({'价格档位': ' ', '起售价（元）': 319800}), {LAUNCH_PRICE: 319800})

    def test_price_tiers_do_not_use_caps_or_ambiguous_values(self):
        from core.model_identity import vehicle_prices

        for value in (None, '', False, 0, -1, '20万以下', '≤20万', '30万以内', '30-25万', '25-',
                      '20~30~40', '20万/30万', '1,23万', '2026款', 'T2', '待定', '2980', '25.99888万'):
            with self.subTest(value=value):
                self.assertEqual(vehicle_prices({'价格档位': value}), {})
        self.assertEqual(vehicle_prices({'价格档位': '20万以下', '起售价（元）': 300000}), {})

    def test_config_price_tier_reaches_scoring_and_respects_replay_date(self):
        from core.forecast_summary import summary_scope
        from core.models import Subject
        from modules.sales_forecast import SalesForecastModule

        book = self.make_public(master_periods={'价格档位': '25–30万'})
        self.addCleanup(book.close)
        self.assertEqual(table_records(book, MASTER_SHEET)[0]['起售价（元）'], 250000)
        module = SalesForecastModule()
        with summary_scope(module.summary_path, book):
            for replay, day, expected in ((False, '2026-01-02', 250000), (True, '2026-01-03', None),
                                          (True, '2026-01-04', 250000)):
                module.set_config({'forecast_as_of_date': day, 'sandbox_replay': replay})
                dashboard = module.build(None, Subject('all', '全部', 'group'))
                data = dashboard.views['week']['pages']['预测方案']['workspace']['data']
                for item in [data['target'], *data['targets'], *data['history'], *data['small_order_history']]:
                    self.assertEqual(item['price_yuan'], expected, (day, item.get('model')))

    def test_whole_vehicle_prices_keep_units_and_publication_dates(self):
        from core.forecast_summary import summary_scope
        from core.models import Subject
        from modules.sales_forecast import SalesForecastModule

        book = self.make_public(master_periods={
            '厂商指导价（元）': 328000, '起售价（万元）': 31.98, '预售价': '33.98万元', '选配价（元）': 9000,
        })
        self.addCleanup(book.close)
        record = table_records(book, MASTER_SHEET)[0]
        self.assertEqual(record['起售价（元）'], 319800)
        self.assertEqual(record['预售起售价（元）'], 339800)
        module = SalesForecastModule()
        with summary_scope(module.summary_path, book):
            for day, expected in (('2025-12-31', None), ('2026-01-02', 339800), ('2026-01-03', 339800),
                                  ('2026-01-04', 319800), ('2026-01-12', 319800)):
                module.set_config({'forecast_as_of_date': day, 'sandbox_replay': True})
                dashboard = module.build(None, Subject('all', '全部', 'group'))
                data = dashboard.views['week']['pages']['预测方案']['workspace']['data']
                for item in [data['target'], *data['targets'], *data['history'], *data['small_order_history']]:
                    self.assertEqual(item['price_yuan'], expected, (day, item.get('model')))

    def test_prices_do_not_guess_units_or_borrow_sibling_values(self):
        from core.model_identity import model_key, vehicle_prices

        self.assertEqual(vehicle_prices({'指导价(万元)': '29.98'}), {'起售价（元）': 299800})
        self.assertEqual(vehicle_prices({'指导价': '320,000元'}), {'起售价（元）': 320000})
        self.assertEqual(vehicle_prices({'指导价': 25, '起售价（元）': True, '预售价（万元）': -3, '选配金（元）': 6000}), {})
        self.assertEqual(vehicle_prices({'起售价（万元）': '28元', '指导价（万元）': '28~35'}), {})
        targets = [{'name': name, 'primary_generation': '车 2025款', 'secondary_generation': name}
                   for name in ('车 A', '车 B')]
        refs = [{'model': name} for name in ('车 A', '车 B', '车 2025款')]
        master = {model_key(row['name']): {'primary_generation': '车 2025款'} for row in targets}
        master[model_key('车 A')]['指导价（元）'] = 329000
        _attach_reference_attributes(targets, refs, master, date(2026, 1, 4), False)
        self.assertEqual([r['primary_generation'] for r in refs], ['车 2025款'] * 3)
        self.assertEqual([r['price_yuan'] for r in refs], [329000, None, None])
        master[model_key('车 B')]['指导价（元）'] = 297000
        _attach_reference_attributes(targets, refs, master, date(2026, 1, 4), False)
        self.assertEqual([r['price_yuan'] for r in refs], [329000, 297000, 297000])

    def test_summary_completes_exact_stage_hours_and_calendar_fields(self):
        def customize(data):
            profile = data['actuals'][0]
            profile['small_hour_source'] = {'file': '小订.xlsx'}
            profile['small_hourly_days'].append({'date': '2026-01-01', 'hours': [
                {'hour': 17, 'orders': 5}, {'hour': 0, 'orders': 1}, {'hour': 9, 'orders': 0}]})
            profile['hour_source'] = {'file': '首销.xlsx'}
            profile['hourly_days'] = [{'date': '2026-01-03', 'hours': [
                {'hour': 17, 'gross': 5}, {'hour': 13, 'gross': 3}, {'hour': 9, 'gross': None}]}]
        book = self.make_public(customize=customize)
        row = table_records(book, MASTER_SHEET)[0]
        self.assertEqual(row['小订开始小时'], 0)
        self.assertEqual(row['首销开始小时'], 13)
        self.assertEqual(row['小订发布时段'], '上午')
        self.assertEqual(row['首销发布时段'], '下午')
        self.assertIn('小订.xlsx', row['小订开始小时来源'])
        self.assertIn('首销.xlsx', row['首销开始小时来源'])
        self.assertEqual(row['小订天数'], 2)
        self.assertEqual(row['首销天数'], 7)
        self.assertEqual(row['小订发布星期'], '周四')
        self.assertEqual(row['首销发布星期'], '周六')
        self.assertEqual(row['平销开始'].date(), date(2026, 1, 10))
        _, _, small, _ = read_public_forecast(book, [])
        self.assertEqual(small[0]['release_start_hour'], 0)
        self.assertEqual(small[0]['launch_period'], '上午')
        book.close()

    def test_inferred_period_boundaries_preserve_exact_hour_and_provenance(self):
        from core.forecast_summary import complete_master_fields
        book = Workbook()
        expected = [(0, '上午'), (11, '上午'), (12, '下午'), (17, '下午'), (18, '下午'), (19, '晚上'), (23, '晚上')]
        masters = [{'订单分析代际名': str(hour), '小订开始': '2026-01-01', '首销开始': '2026-01-02',
                    '小订发布时段': '未维护', '首销发布时段': '未维护'} for hour, _ in expected]
        for stage, sheet_name, quantity, day in [('小订', SMALL_HOURLY_SHEET, '小时小订', '2026-01-01'),
                                                ('首销', LAUNCH_HOURLY_SHEET, '小时大定', '2026-01-02')]:
            sheet = book.create_sheet(sheet_name)
            sheet.append(['订单分析代际名', '日期', '小时', quantity, '来源文件'])
            for hour, _ in expected:
                sheet.append([str(hour), day, hour, 2, stage + '.xlsx'])
        for _ in range(2):
            complete_master_fields(book, masters, [])
            for row, (hour, period) in zip(masters, expected):
                for stage in ('小订', '首销'):
                    self.assertEqual(row[stage + '发布时段'], period)
                    self.assertEqual(row[stage + '开始小时'], hour)
                    self.assertIn('D1首个正数', row[stage + '开始小时来源'])
        book.close()

    def test_maintained_period_is_not_replaced_by_inferred_label(self):
        def customize(data):
            data['actuals'][0]['small_hourly_days'].append({'date': '2026-01-01', 'hours': [{'hour': 17, 'orders': 2}]})
        book = self.make_public(customize=customize, master_periods={'小订发布时段': '上午'})
        row = table_records(book, MASTER_SHEET)[0]
        self.assertEqual((row['小订发布时段'], row['小订开始小时']), ('上午', 9))
        self.assertEqual(row['小订开始小时来源'], '原表维护时段')
        book.close()

    def test_missing_d1_does_not_borrow_d2_and_maintained_period_wins(self):
        book = self.make_public(master_periods={'首销发布时段': '晚上'})
        row = table_records(book, MASTER_SHEET)[0]
        self.assertIsNone(row['小订开始小时'])  # fixture has positive D2, not D1
        self.assertEqual(row['首销开始小时'], 19)
        self.assertEqual(row['首销开始小时来源'], '原表维护时段')
        book.close()

    def test_completion_never_borrows_another_edition_or_accepts_invalid_hours(self):
        from core.forecast_summary import complete_master_fields
        book = Workbook()
        sheet = book.create_sheet(SMALL_HOURLY_SHEET)
        sheet.append(['代际名', '二级代际名', '日期', '小时', '小时小订', '来源文件'])
        for edition, hour, count in [('车 Ultra', 13, 1), ('车 Pro', 15, 2),
                                      ('车 Pro', 9, 0), ('车 Pro', 8, None), ('车 Pro', 25, 3)]:
            sheet.append(['车', edition, '2026-01-01', hour, count, '来源.xlsx'])
        rows = [{'订单分析代际名': name, '小订开始': '2026-01-01'}
                for name in ('车 Ultra', '车 Pro', '车')]
        headers = []
        complete_master_fields(book, rows, headers)
        self.assertEqual([r['小订开始小时'] for r in rows], [13, 15, None])
        self.assertTrue(all(r['首销开始小时'] is None for r in rows))
        book.close()

    def test_separate_publication_periods_survive_public_workbook(self):
        book = self.make_public(customize=lambda data:data['targets'][0].update(
            small_period='下午',launch_period='晚上'))
        record = table_records(book, MASTER_SHEET)[0]
        self.assertEqual(record['小订发布时段'], '下午')
        self.assertEqual(record['首销发布时段'], '晚上')
        _, _, small, _ = read_public_forecast(book, [])
        self.assertEqual(small[0]['launch_period'], '下午')
        book.close()

    def test_legacy_period_does_not_fill_either_stage(self):
        book = self.make_public(master_periods={'发布时段': '晚上'})
        record = table_records(book, MASTER_SHEET)[0]
        self.assertEqual(record['小订发布时段'], '未维护')
        self.assertEqual(record['首销发布时段'], '未维护')
        self.assertNotIn('发布时段', record)
        # Also exercise reading a legacy field from an existing visible summary.
        sheet = book[MASTER_SHEET]
        col = sheet.max_column + 1
        sheet.cell(1, col, '发布时段')
        sheet.cell(2, col, '晚上')
        for i, cell in enumerate(sheet[1], 1):
            if cell.value == '小订发布时段':
                sheet.cell(2, i).value = None
        _, _, small, _ = read_public_forecast(book, [])
        self.assertEqual(small[0]['launch_period'], '未维护')
        book.close()

    def test_stage_periods_never_borrow_from_each_other(self):
        for small_period, launch_period in ((None, '晚上'), ('下午', None), ('下午', '晚上')):
            with self.subTest(small=small_period, launch=launch_period):
                attrs = {'发布时段': '上午', '小订发布时段': small_period, '首销发布时段': launch_period}
                book = self.make_public(master_periods=attrs)
                record = table_records(book, MASTER_SHEET)[0]
                self.assertEqual(record['小订发布时段'], small_period or '未维护')
                self.assertEqual(record['首销发布时段'], launch_period or '未维护')
                _, _, small, _ = read_public_forecast(book, [])
                self.assertEqual(small[0]['launch_period'], small_period or '未维护')
                target = _target_options([], [{'model': '测试车', 'launch_date': '2026-01-03'}], {},
                    today=date(2026, 1, 4), model_master={'测试车': {**attrs, '首销天数': 7}})[0]
                self.assertEqual(target['small_period'], small_period or '未维护')
                self.assertEqual(target['launch_period'], launch_period or '未维护')
                self.assertEqual(_history_item({'传播名': '测试车', **attrs}, True)['launch_period'],
                                 launch_period or '未维护')
                book.close()

    def make_public(self, target_start='2026-01-03', customize=None, as_of=date(2026, 1, 4), master_periods=None,
                    baseline_small=100):
        book = Workbook()
        book.active.title = MASTER_SHEET
        book.active.append(['历史传播名', '订单分析代际名', '产品档位'])
        book.active.append(['历史车', '测试车', '中型SUV'])
        for col, (field, value) in enumerate((master_periods or {}).items(), 4):
            book.active.cell(1, col, field)
            book.active.cell(2, col, value)
        base = book.create_sheet('预测基准总表')
        base.append(['传播名', '代际名', '总大定', '发布日', '首销截止', '总小订'])
        base.append(['历史车', '测试车', 20, datetime(2026, 1, 3), datetime(2026, 1, 9), baseline_small])
        metrics = book.create_sheet('D1_D2预测指标')
        metrics.append(['传播名', 'D1大定'])
        metrics.append(['历史车', 20])
        profile = {'model': '测试车', 'total_small': 100, 'stage_profiles': {},
                   'launch_total_small': 100, 'launch_total_small_valid': True,
                   'day_source': {'file': '首销期订单节奏.xlsx', 'sheet': '测试车by天'},
                   'days': [{'date': '2026-01-03', 'day': 'D1', 'gross': 30, 'small_to_big': 10, 'direct': 20}],
                   'small_daily_days': [{'date': '2026-01-01', 'orders': 0}, {'date': '2026-01-02', 'orders': 10}],
                   'small_hourly_days': [{'date': '2026-01-02', 'orders': 10, 'hours': [{'hour': 15, 'orders': 4}, {'hour': 16, 'orders': 6}]}]}
        for stage, gross, owner in [('before', 20, 'history'), ('active', 30, 'launch'), ('ended', 20, 'history')]:
            profile['stage_profiles'][stage] = {'total_small': 100, 'total_small_source': 'history', 'selected_source': owner,
                'days': [{'date': '2026-01-03', 'day': 'D1', 'gross': gross, 'small_to_big': 10, 'direct': gross - 10,
                          '_field_sources': {'gross': owner, 'small_to_big': owner, 'direct': owner}}]}
        data = {'targets': [{'name': '测试车', 'history_model': '历史车', 'launch_date': target_start, 'end_date': '2026-01-09',
                            'small_start_date': '2026-01-01', 'small_end_date': '2026-01-02', 'days': 7}],
                'actuals': [profile], 'history': [{'model': '历史车', 'generation': '测试车', 'launch_date': '2026-01-03', 'daily_orders': [30]}], 'steady_history': [],
                'small_order_history': [{'model': '历史车', 'generation': '测试车', 'event_id': 'event1',
                    'small_start_date': '2026-01-01', 'small_end_date': '2026-01-02', 'days': 2, 'total': 100,
                    'daily_actual': True, 'source_sheet': '小订by天', 'total_complete': True,
                    'dates': ['2026-01-01', '2026-01-02'], 'daily_orders': [0, 10],
                    'small_progress': [0, .1], 'standard_progress': [0, .1, .8, 1], 'small_hourly_curve': []}]}
        if customize:
            customize(data)
        def emit(name, headers, rows, percent_headers=None):
            if name in book.sheetnames:
                del book[name]
            write_rows(book, name, headers, rows, 'PublicTest', percent_headers)
        public_forecast_tables(book, data, emit, as_of_date=as_of)
        return book

    def test_no_cache_merged_tables_and_typed_values(self):
        book = self.make_public()
        self.assertEqual(book.sheetnames[:6], [GUIDE_SHEET, MASTER_SHEET, SMALL_HOURLY_SHEET, LAUNCH_HOURLY_SHEET, DAILY_SHEET, WEEKLY_SHEET])
        self.assertNotIn('预测基准总表', book.sheetnames)
        self.assertTrue(all(s.sheet_state == 'visible' for s in book))
        self.assertEqual(visible_target_names(book), ['测试车'])
        headers = [c.value for c in book[DAILY_SHEET][1]]
        self.assertNotIn('累计退订', headers)
        self.assertNotIn('累计退订率', headers)
        self.assertIsInstance(book[DAILY_SHEET].cell(2, headers.index('日期') + 1).value, datetime)
        book.close()

    def test_launch_extension_reads_only_dated_post_launch_facts_for_same_model(self):
        book = self.make_public()
        sheet = book[DAILY_SHEET]
        headers = [c.value for c in sheet[1]]
        for model, day, gross, lock in [
            ("测试车", "2026-01-10", 8, None), ("测试车", "2026-01-11", 0, 2),
            ("其他车", "2026-01-10", 99, 3), ("测试车", "2026-01-12", 56, None),
        ]:
            row = {"订单分析代际名": model, "日期": day, "订单阶段": "平销", "大定": gross, "交车锁单": lock}
            sheet.append([row.get(h) for h in headers])
        for replay in (False, True):
            profiles, *_ = read_public_forecast(book, [], today=date(2026, 1, 11), replay=replay)
            profile = next(p for p in profiles if p["model"] == "测试车")
            self.assertEqual(profile["launch_extension_days"], [
                {"date": "2026-01-10", "gross": 8}, {"date": "2026-01-11", "gross": 0, "lock": 2}])
            self.assertFalse(any(row["date"] >= "2026-01-10" for row in profile["days"]))
        book.close()

    def test_public_cells_are_authoritative_and_partial_history_is_not_padded(self):
        book = self.make_public()
        profiles, windows, small, _ = read_public_forecast(book, [])
        self.assertEqual(small[0]['daily_orders'], [0, 10])
        self.assertEqual(small[0]['small_progress'], [0, 1])
        self.assertNotIn('standard_progress', small[0])
        self.assertEqual(small[0]['small_hourly_curve'], [])
        self.assertEqual(profiles[0]['days'][0]['gross'], 30)
        self.assertEqual(profiles[0]['small_hourly_days'][0]['hours'][0]['hour'], 15)
        sheet = book[DAILY_SHEET]
        headers = [c.value for c in sheet[1]]
        for row in sheet.iter_rows(min_row=2):
            if '首销' in row[headers.index('订单阶段')].value:
                row[headers.index('大定')].value = 99
        updated = read_public_forecast(book, [])[0]
        self.assertEqual(updated[0]['days'][0]['gross'], 99)
        history = [{'model': '历史车'}]
        read_public_forecast(book, history)
        self.assertEqual(history[0]['daily_orders'], [99])
        book.close()

    def test_launch_lock_and_retention_use_same_closed_dates_as_gross_in_both_workspaces(self):
        from core.forecast_summary import summary_scope
        from core.models import Subject
        from modules.sales_forecast import SalesForecastModule

        book = self.make_public(as_of=date(2026, 1, 11))
        self.addCleanup(book.close)
        sheet = book[DAILY_SHEET]
        headers = [c.value for c in sheet[1]]
        # D1 has reported gross only. Keep D2's real zero and D3's missing
        # quantities distinct. Neither a sibling edition nor flat sales can fill D3.
        for model, day, stage, gross, net, lock in [
            ('测试车', 4, '小订/首销', 20, 18, 0),
            ('测试车', 5, '平销', 300, 200, 100),
            ('别的车', 5, '首销', 400, 300, 200),
            ('测试车', 6, '首销', 10, None, 3),
            ('测试车', 7, '首销', 25, 17, 12),
            ('测试车', 7, '首销', 22, 18, 10),
            ('测试车', 8, '首销', 6, 0, None),
            ('测试车', 10, '首销', 900, 800, 700),
        ]:
            row = {'订单分析代际名': model, '日期': f'2026-01-{day:02d}', '订单阶段': stage,
                   '大定': gross, '留存大定': net, '交车锁单': lock, '小订退订': 5}
            sheet.append([row.get(h) for h in headers])

        module = SalesForecastModule()
        with summary_scope(module.summary_path, book):
            for replay in (False, True):
                module.set_config({'forecast_as_of_date': '2026-01-11', 'sandbox_replay': replay})
                board = module.build(None, Subject('all', '全部', 'group'))
                ref = board.views['week']['pages']['预测方案']['workspace']['data']['history'][0]
                self.assertEqual(ref['daily_orders'], [30, 20, None, 10, None, 6])
                self.assertEqual(ref['daily_net'], [None, 18, None, None, None, 0])
                self.assertEqual(ref['daily_lock'], [None, 0, None, 3, None, None])
        active = [{'model': '历史车', 'generation': '测试车', 'lock_rate': .8}]
        read_public_forecast(book, active, today=date(2026, 1, 5))
        self.assertEqual(active[0]['daily_net'], [None, 18])
        self.assertEqual(active[0]['daily_lock'], [None, 0])
        self.assertIsNone(active[0]['lock_rate'])
        read_public_forecast(book, active, today=date(2026, 1, 5), replay=True)
        self.assertFalse(active)

    def test_legacy_launch_gross_preserves_dated_gaps_and_duplicate_days(self):
        book = Workbook()
        self.addCleanup(book.close)
        daily = book.create_sheet(DAILY_SHEET)
        daily.append(['历史传播名', '来源类型', '生命周期', '日期', '大定'])
        for label, stamp, gross in [
            ('D6', '2026-01-06', 60),
            ('D3', '2026-01-03', 30),
            ('D1', '2026-01-01', 0),
            ('D3', '2026-01-03', 35),
            (None, '2026-01-04', 40),
            ('D5', '2026-01-04', 999),
        ]:
            daily.append(['历史车', '历史首销', label, stamp, gross])
        master = book.create_sheet(MASTER_SHEET)
        master.append(['历史传播名', '首销开始', '首销结束'])
        master.append(['历史车', '2026-01-01', '2026-01-06'])
        with patch('modules.sales_forecast._read_model_mapping', return_value={}), \
             patch('modules.sales_forecast._read_model_master', return_value={}):
            for replay in (False, True):
                with self.subTest(replay=replay):
                    history = [{'model': '历史车', 'launch_date': '2026-01-01', 'days': 6}]
                    read_public_forecast(book, history, date(2026, 1, 7), replay=replay)
                    self.assertEqual(history[0]['daily_orders'], [0, None, None, 40, None, 60])

    def test_current_window_does_not_overwrite_historical_reference_dates(self):
        book = self.make_public(target_start='2026-01-05')
        rows = list(book[MASTER_SHEET].values)
        record = dict(zip(rows[0], rows[1]))
        self.assertEqual(record['首销开始'], datetime(2026, 1, 3))
        current = next(dict(zip(rows[0], r)) for r in rows[1:] if dict(zip(rows[0], r)).get('订单来源文件'))
        self.assertEqual(current['首销开始'], datetime(2026, 1, 5))
        windows = read_public_forecast(book, [])[1]
        self.assertEqual(next(iter(windows.values()))['launch_date'], '2026-01-05')
        book.close()

    def test_dashboard_reads_public_workbook_without_original_files(self):
        from modules.sales_forecast import SalesForecastModule
        from core.models import Subject
        book = self.make_public()
        with TemporaryDirectory() as folder:
            path = Path(folder) / 'summary.xlsx'
            book.save(path)
            module = SalesForecastModule()
            module.summary_path = path
            module.as_of_date = date(2026, 1, 4)
            with patch('modules.sales_forecast._read_actual_profiles', side_effect=AssertionError('raw orders must not be loaded')), \
                 patch('modules.sales_forecast._read_small_order_history', side_effect=AssertionError('raw history must not be loaded')), \
                 patch('modules.sales_forecast._read_steady_history', side_effect=AssertionError('raw steady must not be loaded')), \
                 patch('modules.sales_forecast._resolve_actual_profiles', side_effect=AssertionError('summary must not reselect sources')), \
                 patch('modules.sales_forecast._merge_small_daily_history', side_effect=AssertionError('summary must not merge history again')):
                dashboard = module.build(None, Subject('summary', '鸿蒙智行', 'group'))
            data = dashboard.views['week']['pages']['预测方案']['workspace']['data']
            self.assertEqual(data['actuals'][0]['days'][0]['gross'], 30)
            self.assertEqual(data['small_order_history'][0]['daily_orders'], [0, 10])
        book.close()

    def test_sqlite_batch_preserves_entire_forecast_board_and_source_names(self):
        from core.forecast_summary import summary_scope
        from core.models import Subject
        from core.summary_sqlite import open_workbook, publish_workbook
        from modules.sales_forecast import SalesForecastModule

        book = self.make_public()
        with TemporaryDirectory() as folder:
            path = Path(folder) / '鸿蒙智行销量数据汇总.xlsx'
            database = Path(folder) / 'forecast.sqlite3'
            book.save(path)
            subject = Subject('group', '鸿蒙智行', 'group')
            module = SalesForecastModule()
            module.summary_path = path
            module.as_of_date = date(2026, 1, 4)
            expected = module.build(None, subject).to_dict()
            metadata = {'subjects': [subject.to_dict()], 'load_errors': [], 'source_count': 1}
            publish_workbook(database, book, source_path=path, signature='fixture', metadata=metadata)
            with open_workbook(database, source_path=path, signature='fixture') as batch, summary_scope(path, batch), \
                 patch('core.forecast_summary.load_workbook', side_effect=AssertionError('不能重读 Excel')), \
                 patch('modules.sales_forecast.stage_records', side_effect=AssertionError('不能重读原始数据')):
                self.assertEqual(module.build(None, subject).to_dict(), expected)
        book.close()

    def test_missing_launch_date_keeps_actuals_without_relative_cancel_curve(self):
        from core.model_identity import model_key
        for invalid in (None, '', 'not-a-date'):
            with self.subTest(start=invalid):
                book = self.make_public()
                sheet = book[MASTER_SHEET]
                headers = [c.value for c in sheet[1]]
                sheet.cell(2, headers.index('首销开始') + 1).value = invalid
                sheet = book['首销期累计退订率']
                sheet.cell(2, [c.value for c in sheet[1]].index('D1')+1).value = .1
                history = [{'model': '历史车', 'generation': '测试车'}]
                profiles, windows, _, _ = read_public_forecast(book, history)
                self.assertEqual(windows[model_key('测试车')]['launch_date'], '')
                self.assertEqual(profiles[0]['days'][0]['date'], '2026-01-03')
                self.assertEqual(profiles[0]['days'][0]['gross'], 30)
                self.assertIsNone(profiles[0]['days'][0].get('cancel'))
                self.assertEqual(history[0]['daily_orders'], [])
                book.close()

    def test_missing_launch_date_does_not_disable_shared_forecast_dashboard(self):
        from modules.sales_forecast import SalesForecastModule
        from core.models import Subject
        book = self.make_public()
        for name in (MASTER_SHEET, DAILY_SHEET):
            sheet = book[name]
            headers = [c.value for c in sheet[1]]
            for values in list(sheet.values)[1:]:
                clone = list(values)
                clone[headers.index('订单分析代际名')] = '缺少日期车'
                clone[headers.index('历史传播名')] = '缺少日期车'
                if name == MASTER_SHEET:
                    clone[headers.index('首销开始')] = None
                sheet.append(clone)
        with TemporaryDirectory() as folder:
            path = Path(folder) / 'summary.xlsx'
            book.save(path)
            module = SalesForecastModule()
            module.summary_path = path
            module.as_of_date = date(2026, 1, 4)
            dashboard = module.build(None, Subject('summary', '鸿蒙智行', 'group'))
            data = dashboard.views['week']['pages']['预测方案']['workspace']['data']
            targets = {t['name']: t for t in data['targets']}
            self.assertFalse(targets['测试车']['data_error'])
            self.assertIn('首销开始日期缺失或无法解析', targets['缺少日期车']['hard_errors'])
            actuals = {p['model']: p for p in data['actuals']}
            self.assertEqual(actuals['缺少日期车']['days'][0]['gross'], 30)
        book.close()

    def test_valid_launch_date_still_applies_relative_cancel_curve(self):
        book = self.make_public()
        sheet = book['首销期累计退订率']
        sheet.cell(2, [c.value for c in sheet[1]].index('D1')+1).value = .1
        history = [{'model': '历史车', 'generation': '测试车'}]
        profiles, _, _, _ = read_public_forecast(book, history)
        self.assertEqual(profiles[0]['days'][0]['cancel'], 1)
        self.assertEqual(history[0]['daily_orders'], [30])
        book.close()

    def test_invalid_window_dates_are_not_calendar_anchors(self):
        from core.model_identity import model_key
        for column, field in (('首销结束', 'end_date'), ('小订开始', 'small_start_date'),
                              ('小订结束', 'small_end_date')):
            with self.subTest(column=column):
                book = self.make_public()
                sheet = book[MASTER_SHEET]
                headers = [c.value for c in sheet[1]]
                sheet.cell(2, headers.index(column) + 1).value = 'not-a-date'
                _, windows, _, _ = read_public_forecast(book, [])
                self.assertEqual(windows[model_key('测试车')][field], '')
                book.close()

    def test_small_tables_match_launch_curve_format_and_order(self):
        book = self.make_public()
        self.assertEqual(book.sheetnames[5:10], [WEEKLY_SHEET, SMALL_DAILY_SHEET, SMALL_CURVE_SHEET, SMALL_CANCEL_DAILY_SHEET, '小订期累计退订率'])
        self.assertNotIn('D1_D2预测指标', book.sheetnames)
        self.assertNotIn('小订参考曲线', book.sheetnames)
        self.assertNotIn('小订来源总量', book.sheetnames)
        for name in (SMALL_CURVE_SHEET, SMALL_DAILY_SHEET):
            headers = [c.value for c in book[name][1]]
            self.assertEqual(headers[0], '传播名')
            self.assertEqual(headers[1], '小订阶段')
            self.assertTrue(all(h.startswith('D') and h[1:].isdigit() for h in headers[headers.index('D1'):]))
        counts = table_records(book, SMALL_DAILY_SHEET)[0]
        curve = table_records(book, SMALL_CURVE_SHEET)[0]
        self.assertEqual((counts['D1'], counts['D2']), (0, 10))
        self.assertEqual((curve['D1'], curve['D2']), (0, 1))
        self.assertEqual(book[SMALL_CURVE_SHEET].cell(2, 3).number_format,
                         book['直接大定累计完成度'].cell(2, 2).number_format)
        self.assertEqual(book[SMALL_DAILY_SHEET].cell(2, 3).number_format,
                         book['直接大定当日数量'].cell(2, 2).number_format)
        book.close()

    def test_direct_launch_keeps_daily_facts_without_deriving_a_reservation_reference(self):
        def customize(data):
            data['targets'][0].update(has_small=False, small_start_date='', small_end_date='')
            data['actuals'][0]['small_daily_days'] = [
                {'date': '2026-01-01', 'orders': 3}, {'date': '2026-01-02', 'orders': 5}]
            data['small_order_history'][0].update(daily_orders=[3, 5], total=8)

        book = self.make_public(customize=customize, baseline_small=None)
        master = table_records(book, MASTER_SHEET)[0]
        self.assertIsNone(master['总小订'])
        self.assertIs(master['小订参考总量有效'], False)
        self.assertEqual(table_records(book, SMALL_CURVE_SHEET), [])
        daily = [r['小订数量'] for r in table_records(book, DAILY_SHEET) if r['小订数量'] is not None]
        self.assertEqual(daily, [3, 5])

        # An already generated summary may have stale reference rows and totals.
        sheet = book[MASTER_SHEET]
        columns = [cell.value for cell in sheet[1]]
        sheet.cell(2, columns.index('总小订') + 1, 8)
        sheet.cell(2, columns.index('小订参考总量有效') + 1, True)
        book[SMALL_CURVE_SHEET].append(['历史车', '已结束'])
        history = [{'model': '历史车', 'generation': '测试车', 'small': 8, 'conversion': .5}]
        profiles, windows, references, _ = read_public_forecast(book, history, today=date(2026, 1, 12))
        self.assertEqual(history[0]['small'], 0)
        self.assertIsNone(history[0]['conversion'])
        self.assertEqual(references, [])
        self.assertIsNone(next(iter(windows.values()))['small'])
        self.assertEqual(profiles[0]['total_small'], 0)
        book.close()

    def test_same_name_reservation_is_identified_across_summary_formats(self):
        book = self.make_public(target_start='2026-01-05')
        curves = book[SMALL_CURVE_SHEET]
        for sheet in (curves, book[SMALL_DAILY_SHEET]):
            self.assertEqual(sheet.cell(1, 3 if sheet is curves else 4).value, 'D1')
            self.assertEqual(sheet.cell(1, sheet.max_column).value, '小订开始')
        start_column = curves.max_column
        self.assertEqual(curves.cell(2, start_column).value.date(), date(2026, 1, 1))
        self.assertEqual(read_public_forecast(book, [])[2][0]['daily_orders'], [0, 10])

        # An old narrow table can still identify the sole reservation window.
        curves.delete_cols(start_column)
        self.assertEqual(read_public_forecast(book, [])[2][0]['daily_orders'], [0, 10])
        # A second plausible owner makes that old undated reference ambiguous.
        master = book[MASTER_SHEET]
        start_column = [c.value for c in master[1]].index('小订开始') + 1
        master.cell(2, start_column).value = date(2025, 12, 1)
        self.assertEqual(read_public_forecast(book, [])[2], [])
        book.close()

    def test_small_reference_metadata_survives_narrow_curve_table(self):
        def customize(data):
            data['small_order_history'][0].update(leads=500, heat=25)
        book = self.make_public(customize=customize)
        master = table_records(book, MASTER_SHEET)[0]
        self.assertNotIn('线索数', master)
        self.assertNotIn('热度', master)
        item = read_public_forecast(book, [])[2][0]
        self.assertNotIn('leads', item)
        self.assertNotIn('heat', item)
        self.assertEqual(item['total'], 10)
        self.assertEqual(item['daily_orders'], [0, 10])
        book.close()

    def test_removed_columns_are_not_exported(self):
        book = self.make_public()
        prohibited = {'适用取数阶段', '小订参考累计完成度', '小订标准进度', '真实逐日',
                      '已结束日', '参考事件', '数据状态', '用途', '截至末小时小转大',
                      '截至末小时直接大定', '截至末小时交车锁单', '平销完整周参考',
                      '累计小转大', '累计直接大定', '累计交车锁单'}
        for sheet in book:
            self.assertFalse(prohibited.intersection(c.value for c in sheet[1]), sheet.title)
        self.assertEqual(book[MASTER_SHEET].max_column, 40 + len(SMALL_REFERENCE_FIELDS))
        self.assertIn('小订发布时段', [c.value for c in book[MASTER_SHEET][1]])
        self.assertIn('首销发布时段', [c.value for c in book[MASTER_SHEET][1]])
        self.assertIn("有小订", [c.value for c in book[MASTER_SHEET][1]])
        headers = [c.value for c in book[MASTER_SHEET][1]]
        self.assertEqual(headers.index('小订天数') + 1, headers.index('首销天数'))
        for name in (SMALL_HOURLY_SHEET, LAUNCH_HOURLY_SHEET):
            self.assertEqual(book[name].max_column, 6 if name == SMALL_HOURLY_SHEET else 8)
            if name == SMALL_HOURLY_SHEET:
                self.assertEqual(book[name].cell(1, 6).value, "分时口径状态")
            self.assertEqual(book[name].cell(1, 5).value, '来源文件')
        self.assertEqual([c.value for c in book[LAUNCH_HOURLY_SHEET][1]][5:],
                         ['小时小转大', '小时直接大定', '小时交车锁单'])
        book.close()

    def test_partial_small_data_preserves_blanks_without_inventing_terminal(self):
        def customize(data):
            item = data['small_order_history'][0]
            item.update(daily_orders=[0, None], total=0, total_complete=False,
                        total_source='小订by天已填累计（非终值）')
            data['actuals'][0]['small_daily_days'][1]['orders'] = None
        book = self.make_public(customize=customize)
        item = read_public_forecast(book, [])[2][0]
        self.assertEqual(item['daily_orders'], [0, None])
        self.assertEqual(item['small_progress'], [None, None])
        self.assertFalse(item['total_complete'])
        self.assertEqual(item['reported_total'], 0)
        self.assertEqual(item['total'], 0)
        self.assertIsNone(table_records(book, SMALL_DAILY_SHEET)[0]['D2'])
        self.assertIsNone(table_records(book, SMALL_CURVE_SHEET)[0]['D2'])
        self.assertNotIn('standard_progress', item)
        book.close()

    def test_reported_total_survives_open_or_undated_window_without_becoming_a_reference(self):
        for end in (datetime(2026, 2, 5), None):
            with self.subTest(end=end):
                book = self.make_public()
                self.addCleanup(book.close)
                master = book[MASTER_SHEET]
                headers = [cell.value for cell in master[1]]
                master.cell(2, headers.index('小订结束') + 1).value = end
                master.cell(2, headers.index('小订参考总量有效') + 1).value = False
                item = read_public_forecast(book, [], today=date(2026, 2, 1))[2][0]
                self.assertEqual(item['reported_total'], 10)
                self.assertFalse(item['total_complete'])
                self.assertIsNone(item['d1_share'])
                self.assertTrue(all(value is None for value in item['small_progress']))

    def test_synthetic_curve_is_not_exported_as_real_daily_orders(self):
        def customize(data):
            item = data['small_order_history'][0]
            item.update(daily_actual=False, source_sheet='小订进度', standard_progress=[.333, 1])
            item.pop('total_complete', None)
            data['actuals'][0]['small_daily_days'] = []
        book = self.make_public(customize=customize)
        # Model an already-published workbook from before the retirement. All
        # real day values are missing, while the legacy curve is fully filled.
        curve = book[SMALL_CURVE_SHEET]
        for column, value in enumerate((.333, 1), 3):
            curve.cell(1, column).value = f'D{column - 2}'
            curve.cell(2, column).value = value
        master = book[MASTER_SHEET]
        source_column = [cell.value for cell in master[1]].index('小订参考来源') + 1
        master.cell(2, source_column).value = '小订进度'
        item = read_public_forecast(book, [])[2][0]
        self.assertIsNone(item['total'])
        self.assertEqual(item['daily_orders'], [])
        self.assertIsNone(item['d1_share'])
        self.assertNotIn('standard_progress', item)
        self.assertFalse(item['daily_actual'])
        self.assertEqual(item['small_progress'], [])
        from core.forecast_summary import table_records
        self.assertFalse(any(r['小订数量'] is not None for r in table_records(book, DAILY_SHEET)))
        headers = [cell.value for cell in master[1]]
        master.cell(2, headers.index('小订参考总量有效') + 1).value = False
        for total in (0, None):
            with self.subTest(total=total):
                master.cell(2, headers.index('总小订') + 1).value = total
                item = read_public_forecast(book, [])[2][0]
                self.assertEqual(item['total'], total)
                self.assertFalse(item['daily_actual'])
                self.assertEqual(item['daily_orders'], [])
                self.assertEqual(item['small_progress'], [])
                self.assertIsNone(item['d1_share'])
        book.close()

    def test_hourly_components_use_verified_daily_cells(self):
        def customize(data):
            data['actuals'][0]['hourly_days'] = [{'date': '2026-01-03', 'last_hour': 16,
                'gross': 30, 'small_to_big': 10, 'direct': 20, 'lock': None,
                'hours': [{'hour': 15, 'gross': 9}, {'hour': 16, 'gross': 21}]}]
            data['actuals'][0]['hour_source'] = {'file': '首销期订单节奏.xlsx', 'sheet': '测试车by时'}
        book = self.make_public(customize=customize)
        bucket = read_public_forecast(book, [])[0][0]['hourly_days'][0]
        self.assertEqual((bucket['gross'], bucket['small_to_big'], bucket['direct'], bucket['lock']), (30, 10, 20, None))
        self.assertEqual(bucket['component_status'], '一致：小转大/直接大定')
        self.assertEqual(book[LAUNCH_HOURLY_SHEET].cell(2, 5).value, '首销期订单节奏.xlsx')
        book.close()

    def test_mismatched_hourly_snapshot_does_not_borrow_daily_components(self):
        for gross, small, direct in ((9, 0, 9), (30, 9, 21), (30, None, None)):
            with self.subTest(gross=gross, small=small):
                def customize(data):
                    data['actuals'][0]['hourly_days'] = [{'date': '2026-01-03',
                        'gross': gross, 'small_to_big': small, 'direct': direct,
                        'hours': [{'hour': 15, 'gross': gross}]}]
                book = self.make_public(customize=customize)
                profile = read_public_forecast(book, [])[0][0]
                bucket = profile['hourly_days'][0]
                self.assertEqual(bucket['gross'], gross)
                self.assertIsNone(bucket['small_to_big'])
                self.assertIsNone(bucket['direct'])
                self.assertEqual(profile['days'][0]['gross'], 30)
                book.close()

    def test_daily_hourly_reconciliation_preserves_zero_and_checks_each_component(self):
        from core.forecast_summary import reconcile_intraday_fields
        rows = [{'订单分析代际名': 'A', '日期': '2026-01-03', '大定': 30,
                 '小转大': 0, '直接大定': 30, '交车锁单': 4}]
        profiles = [{'model': 'A', 'hourly_days': [{'date': '2026-01-03', 'gross': 30,
                     'small_to_big': 0, 'direct': 30, 'lock': 3}]}]
        records = {('A', '2026-01-03', 15): ['A', '2026-01-03', 15, 30, '原始.xlsx']}
        reconcile_intraday_fields(rows, profiles, records)
        self.assertEqual(rows[0]['首销分时核对'], '一致：小转大/直接大定')
        self.assertEqual(rows[0]['交车锁单'], 4)
        records[('A', '2026-01-03', 15)][3] = 29
        reconcile_intraday_fields(rows, profiles, records)
        self.assertEqual(rows[0]['首销分时核对'], '日/时大定数量不一致')

    def test_missing_summary_does_not_fall_back_to_raw_files(self):
        from modules.sales_forecast import SalesForecastModule
        from core.models import Subject
        with TemporaryDirectory() as folder:
            module = SalesForecastModule()
            module.summary_path = Path(folder) / 'missing.xlsx'
            with patch.object(module, '_build_from_sources', side_effect=AssertionError('no raw fallback')):
                with self.assertRaisesRegex(FileNotFoundError, '销量汇总缺失'):
                    module.build(None, Subject('summary', '鸿蒙智行', 'group'))

    def test_unverified_summary_cannot_supply_hourly_actual_components(self):
        def customize(data):
            data['actuals'][0]['hourly_days'] = [{'date': '2026-01-03', 'gross': 30,
                'small_to_big': 10, 'direct': 20, 'hours': [{'hour': 15, 'gross': 30}]}]
        book = self.make_public(customize=customize)
        sheet = book[DAILY_SHEET]
        column = [c.value for c in sheet[1]].index('首销分时核对') + 1
        for row in range(2, sheet.max_row + 1):
            sheet.cell(row, column).value = None
        bucket = read_public_forecast(book, [])[0][0]['hourly_days'][0]
        self.assertEqual(bucket['gross'], 30)
        self.assertIsNone(bucket['small_to_big'])
        self.assertIsNone(bucket['direct'])
        book.close()

    def test_week_reference_eligibility_is_derived_from_dates(self):
        book = self.make_public()
        sheet = book[WEEKLY_SHEET]
        # Launch ends Fri Jan 9; the Jan 5 week is not a complete steady week.
        sheet.append(['测试车', '26WK02', '平销', datetime(2026, 1, 10), datetime(2026, 1, 11), None, None, 3])
        sheet.append(['测试车', '26WK03', '平销', datetime(2026, 1, 12), datetime(2026, 1, 18), 20, 12, 7])
        sheet.append(['测试车', '26WK04', '平销', datetime(2026, 1, 19), datetime(2026, 1, 25), None, None, 9])
        for row in range(2, 5):
            sheet.cell(row, 11, '锁单选配比例分析.xlsx｜测试车by周')
        steady = read_public_forecast(book, [], today=date(2026, 1, 25))[3]
        self.assertEqual([w['period'] for w in steady[0]['weeks']], ['26WK03'])
        self.assertEqual(steady[0]['weeks'][0]['gross'], 20)  # Not retained orders (12).
        sheet.cell(3, 6, 0)
        self.assertEqual(read_public_forecast(book, [], today=date(2026, 1, 25))[3][0]['weeks'][0]['gross'], 0)
        sheet.cell(3, 11, '大定选配比例分析.xlsx｜测试车by周')
        self.assertEqual(read_public_forecast(book, [], today=date(2026, 1, 25))[3], [])
        book.close()

    def test_summary_result_is_authoritative_across_stages(self):
        from modules.sales_forecast import _package_summary_profiles
        book = self.make_public()
        history = [{'model': '历史车', 'generation': '测试车', 'small': 100, 'gross': 20,
                    'days': 1, 'daily_small': [10], 'daily_direct': [10],
                    'launch_date': '2026-01-03'}]
        raw = read_public_forecast(book, history)[0]
        targets = [{'name': '测试车', 'stage': 'ended', 'launch_date': '2026-01-03'}]
        result = _package_summary_profiles(raw, targets)[0]
        self.assertEqual(result['stage_profiles']['active']['days'][0]['gross'], 30)
        self.assertEqual(result['stage_profiles']['ended']['days'][0]['gross'], 30)
        book.close()

    def weekly_fixture(self, *, complete_days=True, cutoff='2026-01-01'):
        model = '问界 M7 2026款'
        book = Workbook()
        week = book.active
        week.title = model + 'by周'
        week.append(['指标', '统计类型', '分类', '26WK01'])
        week.append(['大定', '数量', '数量', 100])
        week.append(['净大定', '数量', '数量', 70])
        week.append(['交车锁单', '数量', '数量', 50])
        if complete_days:
            day = book.create_sheet(model + 'by天')
            dates = [date.fromisocalendar(2026, 1, n) for n in range(1, 8)]
            day.append(['指标', '统计类型', '分类', *dates])
            day.append(['大定', '数量', '数量', 1, 2, 3, 4, 5, 6, 7])
            day.append(['留存大定', '数量', '数量', 1, 1, 2, 2, 3, 3, 4])
            day.append(['交车锁单', '数量', '数量', 0, 1, 1, 1, 2, 2, 2])
        item = WorkbookItem(Path('大定选配比例分析.xlsx'), book)
        store = SimpleNamespace(find=lambda key: item if key == '大定选配比例' else None)
        data = {'targets': [{'name': model, 'launch_date': '2025-12-20', 'end_date': cutoff}], 'actuals': []}
        dashboard = SimpleNamespace(views={'week': {'pages': {'预测方案': {'workspace': {'data': data}}}}})
        with patch('modules.sales_forecast._read_model_mapping', return_value={}):
            rows = forecast_weekly_orders(store, dashboard, date(2026, 1, 10))
        book.close()
        return rows

    def test_cross_year_week_is_split_at_stage_date_for_all_three_metrics(self):
        rows = self.weekly_fixture()
        self.assertEqual([(r[2], *r[5:8]) for r in rows], [('首销', 10, 6, 3), ('平销', 18, 10, 6)])
        self.assertEqual(sum(r[5] for r in rows), 28)  # Never repeat the original whole-week 100.

    def test_cannot_split_whole_week_without_daily_evidence(self):
        with self.assertLogs('sales_forecast_refresh', level='WARNING') as logs:
            rows = self.weekly_fixture(complete_days=False)
        self.assertEqual(len(logs.output), 6)
        for stage in ('首销', '平销'):
            for field in ('大定', '留存大定', '交车锁单'):
                self.assertTrue(any(f'阶段={stage} | 字段={field} |' in message for message in logs.output))
        self.assertTrue(all(r[5:8] == [None, None, None] for r in rows))

    def test_whole_steady_week_prefers_source_week_over_daily_sum(self):
        rows = self.weekly_fixture(cutoff='2025-12-28')
        self.assertEqual(rows[0][5:8], [100, 70, 50])
