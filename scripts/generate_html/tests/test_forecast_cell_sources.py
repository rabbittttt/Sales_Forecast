"""Selected physical-cell provenance, independent of equal-valued candidates."""
from datetime import date, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from unittest import TestCase
from unittest.mock import patch
from openpyxl import Workbook
from core.excel import (WorkbookItem, WorkbookStore, cell_source_text, cell_origin_points,
                        covered_date_source_text, join_source_texts, source_files_text)
from core.model_identity import model_key
from core.forecast_summary import resolved_daily_rows
from modules.sales_forecast import _read_actual_profiles, _read_steady_history, _resolve_stage_candidate
from tools.refresh_sales_forecast_data import forecast_weekly_orders


class ForecastCellSourceTests(TestCase):
    model = "问界 M9 2026款"
    day = date(2026, 9, 1)

    def item(self, filename, rows, title=None, coverage=None):
        book = Workbook(); self.addCleanup(book.close)
        book.active.title = title or self.model+"by天"
        for row in rows: book.active.append(row)
        item = WorkbookItem(Path(filename), book)
        if coverage: item._boundary_date_range = coverage
        return item

    def store(self, items):
        store = WorkbookStore(Path(".")); store.items = items
        return store

    parent = "问界 M7 2024款"
    ultra, pro = parent + " Ultra版", parent + " Pro版"

    def edition_mix(self, items):
        data = {"targets": [
            {"name": name, "primary_generation": self.parent, "secondary_generation": name,
             "launch_date": start, "end_date": end}
            for name, start, end in ((self.ultra, "2024-05-31", "2024-06-30"),
                                    (self.pro, "2024-08-26", "2024-10-08"))]}
        dashboard = SimpleNamespace(views={"week": {"pages": {"预测方案": {"workspace": {"data": data}}}}})
        mapping = {model_key(name): name for name in (self.ultra, self.pro)}
        with patch("modules.sales_forecast._read_model_mapping", return_value=mapping), \
             patch("modules.sales_forecast.generation_records", return_value=[]):
            forecast_weekly_orders(self.store(items), dashboard, self.day, collect_only=True)
        return data

    def test_parent_versions_continue_after_launch_and_during_sibling_launch(self):
        dates = ["2024-05-31", "2024-06-30", "2024-07-01", "2024-08-26", "2024-10-08", "2024-10-09"]
        header = ["指标", "统计类型", "分类", *map(date.fromisoformat, dates), "总计"]
        order = self.item("大定选配比例分析.xlsx", [header,
            ["大定", "数量", "数量", 20, 25, 20, 20, 25, 20],
            ["净大定", "数量", "数量", 20, 20, 20, 20, 20, 20],
            ["版本", "占比", "Ultra", .5, .5, .5, .5, .5, .5],
            [None, "数量", self.parent + " Ultra 增程 五座 后驱", 7, 6, 7, 2, 3, 4],
            [None, None, "四驱 Ultra", 3, 4, 3, 3, 3, 3],
            [None, None, self.parent + " Pro 增程 五座 后驱", 10, 10, 10, 15, 14, 13],
            [None, None, "合计", 20, 20, 20, 20, 20, 20]], self.parent+"by天")
        lock = self.item("锁单选配比例分析.xlsx", [header,
            ["交车锁单", "数量", "数量", 5, 4, 5, 6, 5, 5],
            ["已交付", "数量", "数量", 4, 3, 4, 5, 4, 4],
            ["版本", "数量", "Ultra", 3, 0, 2, 2, 2, 2],
            [None, None, "Pro", 2, 4, 3, 4, 3, 3]], self.parent+"by天")
        data = self.edition_mix([order, lock])
        mix = data["mix_daily"]
        self.assertEqual({k: v[0] for k, v in mix.items() if k[0] != self.parent and k[1] in dates}, {
            (self.ultra, dates[0], "net"): 10, (self.ultra, dates[1], "net"): 10,
            (self.pro, dates[3], "net"): 15, (self.pro, dates[4], "net"): 14,
            (self.ultra, dates[0], "lock"): 3, (self.ultra, dates[1], "lock"): 0,
            (self.pro, dates[3], "lock"): 4, (self.pro, dates[4], "lock"): 3,
            (self.ultra, dates[2], "net"): 10, (self.ultra, dates[2], "lock"): 2,
            (self.ultra, dates[3], "net"): 5, (self.ultra, dates[3], "lock"): 2,
            (self.ultra, dates[4], "net"): 6, (self.ultra, dates[4], "lock"): 2,
            (self.ultra, dates[5], "net"): 7, (self.ultra, dates[5], "lock"): 2,
            (self.pro, dates[5], "net"): 13, (self.pro, dates[5], "lock"): 3})
        self.assertFalse(any(model != self.parent and field == "gross" for model, _, field in mix))
        self.assertEqual(mix[self.ultra, "2024-07-02", "lock"][0], 0)
        self.assertNotIn((self.pro, "2024-07-02", "lock"), mix)
        self.assertNotIn((self.pro, "2024-10-10", "lock"), mix)
        self.assertEqual(mix[self.parent, dates[3], "gross"][0], 20)
        actual = {"订单分析代际名": self.ultra, "日期": dates[0], "来源类型": "首销订单", "大定": 0}
        rows = resolved_daily_rows([actual], data, [], "整理.xlsx", self.day)
        first = next(r for r in rows if r["订单分析代际名"] == self.ultra and r["生命周期"] == "D1")
        self.assertEqual((first["大定"], first["交车锁单"]), (0, 3))
        self.assertIn("锁单选配比例分析.xlsx｜"+self.parent+"by天（版本数量：Ultra）", first["字段来源"])

    def test_version_week_never_infers_gross_from_matching_total(self):
        order = self.item("大定选配比例分析.xlsx", [
            ["指标", "统计类型", "分类", "24WK42", "24WK43", "24WK44"],
            ["大定", "数量", "数量", 10, 10, 10],
            ["留存大定", "数量", "数量", 10, 8, None],
            ["版本", "数量", "Ultra", 6, 6, 6],
            [None, None, "Pro", 4, 4, 4]], self.parent+"by周")
        with self.assertLogs("sales_forecast_refresh", level="WARNING"):
            weekly = self.edition_mix([order])["mix_weekly"]
        self.assertEqual({k: v[0] for k, v in weekly.items() if k[0] != self.parent}, {
            (self.ultra, "24WK42", "net"): 6, (self.pro, "24WK42", "net"): 4})

    def test_yearly_mix_uses_only_versions_present_in_the_periods_source(self):
        self.parent = "问界 M8 2025款"
        self.ultra, self.pro = self.parent + " 增程版", self.parent + " 纯电版"
        for kind, label, field in (("大定", "净大定", "net"), ("锁单", "交车锁单", "lock")):
            for grain, dates, periods in (
                ("天", (date(2025, 12, 30), date(2025, 12, 31), date(2026, 1, 1)),
                 ("2025-12-30", "2025-12-31", "2026-01-01")),
                ("周", ("25WK51", "25WK52", "26WK02"), ("25WK51", "25WK52", "26WK02")),
            ):
                with self.subTest(kind=kind, grain=grain):
                    title = self.parent + "by" + grain
                    filename = "鸿蒙智行" + kind + "选配比例分析"
                    old = self.item(filename + "_2021-2025.xlsx", [
                        ["指标", "统计类型", "分类", *dates[:2]],
                        [label, "数量", "数量", 6, 9],
                        ["版本", "数量", "增程 六座", 6, 4],
                        [None, None, "纯电 六座", None, 5]],
                        title + ("_2021-2025" if kind == "锁单" else ""))
                    new = self.item(filename + "_2026.xlsx", [
                        ["指标", "统计类型", "分类", dates[2]],
                        [label, "数量", "数量", 10],
                        ["版本", "数量", "增程 六座", 2],
                        [None, None, "纯电 五座", 8]],
                        title + ("_2026" if kind == "锁单" else ""))
                    with self.assertLogs("sales_forecast_refresh", level="WARNING"):
                        data = self.edition_mix([new, old])
                    mix = data["mix_daily" if grain == "天" else "mix_weekly"]
                    for model, previous, current in ((self.ultra, 4, 2), (self.pro, 5, 8)):
                        # A real blank still invalidates the first column.
                        self.assertNotIn((model, periods[0], field), mix)
                        self.assertEqual(mix[model, periods[1], field][0], previous)
                        self.assertIn(old.path.name, mix[model, periods[1], field][1])
                        self.assertEqual(mix[model, periods[2], field][0], current)
                        self.assertIn(new.path.name, mix[model, periods[2], field][1])

    def test_energy_editions_prefer_power_and_use_versions_only_in_exports_without_power(self):
        self.parent = "问界 M8 2025款"
        self.ultra, self.pro = self.parent + " 增程版", self.parent + " 纯电版"
        for kind, label, field in (("大定", "留存大定", "net"), ("锁单", "交车锁单", "lock")):
            for grain, previous, current, period, next_period in (
                ("天", date(2025, 12, 31), date(2026, 1, 1), "2025-12-31", "2026-01-01"),
                ("周", "25WK52", "26WK02", "25WK52", "26WK02"),
            ):
                with self.subTest(kind=kind, grain=grain):
                    filename = "鸿蒙智行" + kind + "选配比例分析"
                    title = self.parent + " by" + grain
                    old = self.item(filename + "_2021-2025.xlsx", [
                        ["指标", "统计类型", "分类", previous], [label, "数量", "数量", 10],
                        ["动力", "占比", "增程", .7], [None, None, "纯电", .3],
                        [None, "数量", "增程", 7], [None, None, "纯电", 3],
                        ["版本", "数量", "增程 六座", 10], [None, None, "纯电 六座", 0]], title)
                    new = self.item(filename + ".xlsx", [
                        ["指标", "统计类型", "分类", current], [label, "数量", "数量", 8],
                        ["版本", "数量", "增程 六座", 8], [None, None, "纯电 六座", 0]], title)
                    with self.assertLogs("sales_forecast_refresh", level="INFO") as logs:
                        data = self.edition_mix([new, old])
                    mix = data["mix_daily" if grain == "天" else "mix_weekly"]
                    for name, old_count, new_count in ((self.ultra, 7, 8), (self.pro, 3, 0)):
                        value, source = mix[name, period, field]
                        self.assertEqual(value, old_count)
                        self.assertIn(old.path.name, source)
                        self.assertIn("动力数量", source)
                        self.assertEqual(mix[name, next_period, field][0], new_count)
                        self.assertIn("版本数量", mix[name, next_period, field][1])
                        self.assertNotIn((name, period, "gross"), mix)
                    self.assertTrue(any("通过（动力数量）" in s and "数量=7 总量=10" in s for s in logs.output))

    def test_m8_power_only_uses_exact_quantity_rows_and_retained_total(self):
        self.parent = "问界 M8 2025款"
        self.ultra, self.pro = self.parent + " 增程版", self.parent + " 纯电版"
        item = self.item("鸿蒙智行大定选配比例分析_2021-2025.xlsx", [
            ["指标", "统计类型", "分类", date(2025, 10, 10), date(2025, 10, 11)],
            ["大定", "数量", "数量", 406, 440],
            ["留存大定", "数量", "数量", 341, 377],
            ["动力", "占比", "增程", .65, .68], [None, None, "纯电", .35, .32],
            [None, "数量", "增程", 221, 256], [None, None, "纯电", 120, 121],
            ["动力+雷达", "数量", "增程 D3", 340, 376], [None, None, "纯电 D3", 1, 1]],
            self.parent + " by天")
        data = self.edition_mix([item])
        snapshot = {"订单分析代际名": self.ultra, "日期": "2025-10-10", "来源类型": "选配实际",
                    "来源文件": "旧选配比例.xlsx", "留存大定": 0}
        rows = resolved_daily_rows([snapshot], data, [], "整理.xlsx", self.day)
        for name, expected in ((self.ultra, [221, 256]), (self.pro, [120, 121])):
            output = [r for r in rows if r["订单分析代际名"] == name]
            self.assertEqual([r["留存大定"] for r in output], expected)
            self.assertTrue(all(r["订单阶段"] == "平销" and r.get("大定") is None for r in output))
            self.assertTrue(all("动力数量" in r["字段来源"] for r in output))

    def test_invalid_power_counts_stay_missing_but_version_blanks_do_not_affect_power(self):
        self.parent = "问界 M8 2025款"
        self.ultra, self.pro = self.parent + " 增程版", self.parent + " 纯电版"
        dates = [date(2025, 12, i) for i in range(1, 7)]
        item = self.item("锁单选配比例分析_2021-2025.xlsx", [
            ["指标", "统计类型", "分类", *dates],
            ["交车锁单", "数量", "数量", 9, 9, 9, 9, 9, 0],
            ["动力", "数量", "增程", 9, 4, 1, 6, 8, 0],
            [None, None, "纯电", None, 4, 8, 3, 1, 0],
            ["版本", "数量", "增程 六座", 2, 2, 2, 2, 8, 0],
            [None, None, "纯电 六座", 0, 0, 0, 0, 0, 0],
            [None, None, "未标动力", 7, 7, 7, 7, None, 0]], self.parent+"by天")
        with self.assertLogs("sales_forecast_refresh", level="INFO") as logs:
            daily = self.edition_mix([item])["mix_daily"]
        self.assertTrue(any("动力数量为空或无效" in s for s in logs.output))
        self.assertTrue(any("动力合计与总量不符" in s for s in logs.output))
        for model, actual in ((self.ultra, [1, 6, 8, 0]), (self.pro, [8, 3, 1, 0])):
            for day in (1, 2):
                self.assertNotIn((model, f"2025-12-0{day}", "lock"), daily)
            self.assertEqual([daily[model, f"2025-12-0{day}", "lock"][0] for day in range(3, 7)], actual)

    def test_version_week_inside_one_stage_and_explicit_sheet_wins(self):
        header = ["指标", "统计类型", "分类", "24WK22", "24WK23", "24WK35", "24WK41"]
        item = self.item("锁单选配比例分析.xlsx", [header,
            ["交车锁单", "数量", "数量", 30, 30, 30, 30],
            ["版本", "数量", "Ultra", 20, 15, 10, 5],
            [None, None, "Pro", 10, 15, 20, 25]], self.parent+"by周")
        explicit = item.workbook.create_sheet(self.ultra+"by周")
        explicit.append(header[:3]+["24WK23"])
        explicit.append(["交车锁单", "数量", "数量", 0])
        weekly = self.edition_mix([item])["mix_weekly"]
        self.assertEqual({k: v[0] for k, v in weekly.items() if k[0] != self.parent}, {
            (self.ultra, "24WK23", "lock"): 0, (self.pro, "24WK35", "lock"): 20,
            (self.ultra, "24WK35", "lock"): 10, (self.ultra, "24WK41", "lock"): 5})

    def test_missing_or_inconsistent_versions_never_copy_parent_totals(self):
        dates = [date(2024, 6, i) for i in (1, 2, 3)]
        item = self.item("锁单选配比例分析.xlsx", [
            ["指标", "统计类型", "分类", *dates], ["交车锁单", "数量", "数量", 9, 7, 8],
            ["版本", "数量", "Ultra", 3, None, 2], [None, None, "Pro", 5, 7, None]],
            self.parent+"by天")
        with self.assertLogs("sales_forecast_refresh", level="WARNING"):
            daily = self.edition_mix([item])["mix_daily"]
        self.assertFalse(any(key[0] == self.ultra for key in daily))
        self.assertEqual(daily[self.parent, "2024-06-01", "lock"][0], 9)

    def test_flat_sales_blank_and_mismatch_stay_missing_even_inside_coverage(self):
        item = self.item("锁单选配比例分析.xlsx", [
            ["指标", "统计类型", "分类", date(2024, 10, 9), date(2024, 10, 10), date(2024, 10, 11)],
            ["交车锁单", "数量", "数量", 5, 7, 9],
            ["版本", "数量", "Ultra", 0, None, 2], [None, None, "Pro", 5, 7, 6]],
            self.parent+"by天", coverage=(date(2024, 10, 9), date(2024, 10, 12)))
        with self.assertLogs("sales_forecast_refresh", level="INFO") as logs:
            daily = self.edition_mix([item])["mix_daily"]
        details = [line for line in logs.output if "[二级代际排查]" in line]
        self.assertTrue(any("版本数量为空或无效" in line and "2024-10-10 Ultra" in line for line in details))
        self.assertTrue(any("版本合计与总量不符" in line and "2024-10-11 版本合计=8 总量=9" in line for line in details))
        self.assertTrue(any("类型=大定选配比例 | 未找到匹配文件" in line for line in details))
        self.assertEqual(daily[self.ultra, "2024-10-09", "lock"][0], 0)
        self.assertNotIn((self.ultra, "2024-10-10", "lock"), daily)
        self.assertNotIn((self.pro, "2024-10-11", "lock"), daily)
        self.assertIn("省略日期按0", daily[self.pro, "2024-10-12", "lock"][1])

    def test_edition_log_identifies_physical_year_and_unmatched_token(self):
        items = [self.item("大定选配比例分析_" + suffix + ".xlsx", [
            ["指标", "统计类型", "分类", day], ["净大定", "数量", "数量", 8],
            ["版本", "数量", category, 8]], self.parent+"by天") for suffix, day, category in (
                ("2021-2025", date(2025, 12, 31), "基础型"), ("2026", date(2026, 1, 1), "Ultra"))]
        with self.assertLogs("sales_forecast_refresh", level="INFO") as logs:
            self.edition_mix(items)
        lines = [line for line in logs.output if "版本校验" in line and "代际="+self.ultra in line]
        self.assertTrue(any("_2021-2025.xlsx" in s and "未匹配到唯一版本" in s and "候选=基础型" in s for s in lines))
        self.assertTrue(any("_2026.xlsx" in s and "结果=通过" in s for s in lines))

    def read(self, items, aliases=(), windows=None):
        mapping = {model_key(name): self.model for name in (self.model, *aliases)}
        with patch("modules.sales_forecast._read_model_mapping", return_value=mapping), \
             patch("modules.sales_forecast.generation_records", return_value=[]):
            profiles, _ = _read_actual_profiles(self.store(items), windows, today=self.day+timedelta(days=3))
        return next(p for p in profiles if p["model"] == self.model)

    def mix(self, suffix, values, title=None, days=None, coverage=None):
        return self.item("小订选配比例_"+suffix+".xlsx", [
            ["指标", "统计类型", "分类", *(days or [self.day, self.day+timedelta(days=1)])],
            ["小订", "数量", "数量", *values]], title, coverage)

    def test_zero_and_blank_fill_keep_their_own_file(self):
        first, second = self.mix("A", [0, None]), self.mix("B", [9, 30])
        p = self.read([first, second]); title=self.model+"by天"
        self.assertEqual([r["orders"] for r in p["small_daily_days"]], [0, 30])
        self.assertEqual({day: join_source_texts(origin) for day, origin in p["small_daily_sources"].items()}, {"2026-09-01": f"{first.path.name}｜{title}",
                                                  "2026-09-02": f"{second.path.name}｜{title}"})

    def test_equal_values_keep_only_first_selected_cell(self):
        first, second = self.mix("A", [0, 30]), self.mix("B", [0, 30])
        sheet=self.store([first, second]).find("小订选配比例").workbook.worksheets[0]
        self.assertEqual(cell_origin_points(sheet, 2, 5), ((first.path.name, self.model+"by天", "E2"),))

    def test_alias_keeps_original_sheet_for_second_file_fill(self):
        alias="M9旗舰2026款"
        first, second=self.mix("A", [0, None]), self.mix("B", [9, 30], alias+"by天")
        self.assertEqual(join_source_texts(self.read([first, second], (alias,))["small_daily_sources"]["2026-09-02"]),
                         f"{second.path.name}｜{alias}by天")

    def test_physical_omitted_date_zero_keeps_coverage_source(self):
        end=self.day+timedelta(days=2)
        first=self.mix("A", [1, None], days=[self.day, end], coverage=(self.day, end))
        second=self.mix("B", [9, 7], days=[self.day+timedelta(days=1), end], coverage=(self.day, end))
        p=self.read([first, second])
        self.assertEqual([r["orders"] for r in p["small_daily_days"]], [1, 0, 7])
        self.assertEqual(join_source_texts(p["small_daily_sources"]["2026-09-02"]), f"{first.path.name}｜{self.model}by天")
        self.assertEqual(covered_date_source_text(first, first.workbook.active, "2026-09-02"),
                         f"{first.path.name}｜{self.model}by天")

    def test_cancel_daily_zero_and_cumulative_have_independent_owners(self):
        title=self.model+"_日度退订"; header=["取消日期", "当日小订退", "累计小订退"]
        first=self.item("小订退订分析_A.xlsx", [header, [self.day, 0, None]], title)
        second=self.item("小订退订分析_B.xlsx", [header, [self.day, 9, 10]], title)
        row=self.read([first, second])["cancel_days"][0]
        self.assertEqual((row["daily_cancel"], row["cancel"]), (0, 10))
        self.assertEqual(row["_field_origins"], {"daily_cancel":f"{first.path.name}｜{title}", "cancel":f"{second.path.name}｜{title}"})

    def test_small_hour_sum_lists_every_actual_contributor(self):
        title=self.model+"_小订分时退订"; header=["小订日期", "小订小时", "小订数"]
        first=self.item("小订退订分析_A.xlsx", [header, [self.day, 1, 2]], title)
        second=self.item("小订退订分析_B.xlsx", [header, [self.day, 2, 3]], title)
        p=self.read([first, second]); bucket=p["small_hourly_days"][0]
        self.assertEqual(bucket["orders"], 5)
        self.assertEqual(p["small_daily_sources"]["2026-09-01"], f"{first.path.name}｜{title}、{second.path.name}｜{title}")
        self.assertEqual(bucket["hours"][1]["_field_origins"]["orders"], f"{second.path.name}｜{title}")

    def test_launch_day_and_cumulative_follow_selected_cells(self):
        def item(suffix,gross,direct,cumulative):
            return self.item("首销期订单节奏_"+suffix+".xlsx", [["周期", "D1"], ["时间", self.day],
                ["当日大定数量", gross], ["当日直接大定数量", direct], ["累计直接大定数量", cumulative]])
        first, second=item("A",0,None,None),item("B",9,3,3)
        p=self.read([first,second]); row=p["days"][0]; title=self.model+"by天"
        self.assertEqual((row["gross"],row["direct"]),(0,3))
        self.assertEqual(row["_field_origins"], {"gross":f"{first.path.name}｜{title}","direct":f"{second.path.name}｜{title}"})
        self.assertEqual(p["cumulative_days"][0]["_field_origins"]["direct"], f"{second.path.name}｜{title}")

    def test_complete_hour_day_sum_keeps_both_selected_file_sources(self):
        title=self.model+"by时"; times=[datetime(2026,9,1,h) for h in range(24)]
        def item(suffix,values):
            return self.item("首销期订单节奏_"+suffix+".xlsx", [["周期",*range(24)], ["时间",*times], ["当日大定数量",*values]],title)
        first,second=item("A",[1]*12+[None]*12),item("B",[None]*12+[2]*12)
        p=self.read([first,second]); row=p["days"][0]
        self.assertEqual(row["gross"],36)
        self.assertEqual(row["_field_origins"]["gross"],f"{first.path.name}｜{title}、{second.path.name}｜{title}")
        self.assertEqual(p["hourly_days"][0]["hours"][12]["_field_origins"]["gross"],f"{second.path.name}｜{title}")

    def test_boundary_week_sum_has_both_contributing_cells(self):
        title=self.model+"by周"
        def item(suffix,value,first,last):
            return self.item("大定选配比例_"+suffix+".xlsx", [["指标","统计类型","分类","26WK27"],
                ["大定","数量","数量",value]],title,(first,last))
        first=item("A",20,date(2026,6,29),date(2026,6,30))
        second=item("B",30,date(2026,7,1),date(2026,7,5))
        sheet=self.store([first,second]).find("大定选配比例").workbook.worksheets[0]
        self.assertEqual(sheet.cell(2,4).value,50)
        self.assertEqual(cell_source_text(sheet,2,4),f"{first.path.name}｜{title}、{second.path.name}｜{title}")
        self.assertEqual(source_files_text(cell_source_text(sheet,2,4)),first.path.name+"、"+second.path.name)

    def test_stage_merge_moves_origin_with_selected_value(self):
        first={"days":[{"date":"2026-09-01","gross":0,"net":None,"_field_origins":{"gross":"A.xlsx｜A","net":"stale.xlsx｜stale"}}]}
        second={"days":[{"date":"2026-09-01","gross":9,"net":3,"_field_origins":{"gross":"B.xlsx｜B","net":"B.xlsx｜B"}}]}
        row=_resolve_stage_candidate({"history":first,"launch":second},"active")["days"][0]
        self.assertEqual((row["gross"],row["net"]),(0,3))
        self.assertEqual(row["_field_origins"],{"gross":"A.xlsx｜A","net":"B.xlsx｜B"})
        self.assertEqual(join_source_texts("A.xlsx｜A","A.xlsx｜A","B.xlsx｜B"),"A.xlsx｜A、B.xlsx｜B")

    def test_no_small_direct_orders_use_the_selected_gross_and_net_sources(self):
        title=self.model+"by天"; header=["指标","统计类型","分类",self.day]
        first=self.item("大定选配比例_A.xlsx", [header,["大定","数量","数量",None],["净大定","数量","数量",0]],title)
        second=self.item("大定选配比例_B.xlsx", [header,["大定","数量","数量",30],["净大定","数量","数量",20]],title)
        windows={model_key(self.model):{"generation":self.model,"has_small":False,
            "launch_date":"2026-09-01","end_date":"2026-09-01"}}
        row=self.read([first,second],windows=windows)["days"][0]
        self.assertEqual((row["gross"],row["net"],row["direct"],row["small_to_big"]),(30,0,30,0))
        self.assertEqual(row["_field_origins"]["gross"],f"{second.path.name}｜{title}")
        self.assertEqual(row["_field_origins"]["direct"],f"{second.path.name}｜{title}")
        self.assertEqual(row["_field_origins"]["net"],f"{first.path.name}｜{title}")

    def test_steady_day_and_week_do_not_revert_to_the_first_file_label(self):
        title=self.model+"by天"; header=["指标","统计类型","分类",date(2026,8,31),self.day]
        first=self.item("锁单选配比例_A.xlsx",[header,["交车锁单","数量","数量",0,None]],title)
        second=self.item("锁单选配比例_B.xlsx",[header,["交车锁单","数量","数量",9,5]],title)
        for item,value in ((first,None),(second,10)):
            sheet=item.workbook.create_sheet(self.model+"by周")
            sheet.append(["指标","统计类型","分类","26WK36"])
            sheet.append(["交车锁单","数量","数量",value])
        mapping={model_key(self.model):self.model}
        windows={model_key(self.model):{"generation":self.model,"launch_date":"2026-08-29","end_date":"2026-08-30"}}
        with patch("modules.sales_forecast._read_model_mapping",return_value=mapping), \
             patch("modules.sales_forecast._read_model_master",return_value={}), \
             patch("modules.sales_forecast.generation_records",return_value=[]):
            result,_=_read_steady_history(self.store([first,second]),windows,date(2026,9,7))
        row=result[0]
        self.assertEqual(row["daily_sources"]["2026-08-31"],f"{first.path.name}｜{title}")
        self.assertEqual(row["daily_sources"]["2026-09-01"],f"{second.path.name}｜{title}")
        self.assertEqual(row["weeks"][0]["_field_origins"]["lock"],f"{second.path.name}｜{self.model}by周")
