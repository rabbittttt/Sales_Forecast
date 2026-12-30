import os
import sqlite3
from contextlib import closing
from argparse import Namespace
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch

from openpyxl import Workbook, load_workbook

from core.campaign_source import campaign_batch
from core.data_paths import forecast_database_path, forecast_summary_path
from core.summary_sqlite import open_workbook
from tests import test_forecast_source_backfill_e2e as fixtures
from tools import refresh_sales_forecast_data as refresh


class CampaignScheduleTests(TestCase):
    def test_effective_and_original_windows_stay_with_the_selected_stage(self):
        from core.forecast_summary import campaign_dates
        book = Workbook()
        sheet = book.active
        sheet.title = '车型基本信息'
        sheet.append(['代际名', '二级代际名', '小订开始', '小订结束', '首销开始', '首销结束'])
        sheet.append(['车型甲', '阶段一', '2026-08-01', '2026-08-20', '2026-08-20', '2026-09-09'])
        sheet.append(['车型甲', '阶段二', None, None, '2026-10-01', '2026-10-15'])
        refresh.append_schedule_dates(book, {refresh.normalize('阶段一'): {
            '代际名': '车型甲', '盲订开始日期': '2026-08-01', '配置公开日期': '2026-08-10',
            '小订延期至': '2026-08-20', '首销延期至': '2026-09-09', '原定小订开始': '2026-08-10',
            '原定小订结束': '2026-08-18', '原定首销开始': '2026-08-18', '原定首销结束': '2026-09-01'}})
        headers, first, second = list(sheet.values)
        a, b = [campaign_dates(dict(zip(headers, row))) for row in (first, second)]
        self.assertTrue(a['blind_order'])
        self.assertEqual(a['schedule']['reveal'], '2026-08-10')
        self.assertEqual(a['schedule']['original_end'], '2026-09-01')
        self.assertEqual(a['schedule']['launch_delay'], '2026-09-09')
        self.assertFalse(b['blind_order'])
        self.assertEqual(b['schedule']['small_delay'], '')
        self.assertEqual(b['schedule']['original_launch'], '2026-10-01')


class DatabaseRefreshTests(TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, ORDER_SOURCE_MODE="excel"))
        root = Path(self.enterContext(TemporaryDirectory())).resolve()
        self.enterContext(patch.dict(os.environ, {"SALES_FORECAST_DATA_DIR": str(root / "private")}))
        output = root / "orders" / forecast_summary_path().name
        self.enterContext(patch.object(refresh, "forecast_summary_path", return_value=output))
        fixture = fixtures.SourceBackfillEndToEndTests()
        self.addCleanup(fixture.doCleanups)
        book = fixture.build()
        self.custom = book._test_path
        source = self.custom.parent / "小订及首销数据整理.xlsx"
        self.args = Namespace(source=source, mapping=source, output=output,
                              orders=source.parent / "orders", as_of_date="2026-09-05", force=False)
        self.database = forecast_database_path()
        self.enterContext(campaign_batch(source))

    def refresh(self):
        self.assertEqual(refresh.refresh_selected(self.args), 0)

    def test_strict_database_publishes_without_an_excel_file(self):
        from tests.test_published_reports import PublishedForecastTests
        reports = PublishedForecastTests()
        self.addCleanup(reports.doCleanups)
        reports.setUp()
        reports.seed()
        os.environ["ORDER_SOURCE_MODE"] = "database"
        self.args.orders = reports.orders
        with patch.object(Workbook, "save", side_effect=AssertionError("unexpected Excel write")):
            self.refresh()
        self.assertFalse(self.args.output.exists())
        with open_workbook(forecast_database_path(), source_path=None) as db:
            master = refresh.table_records(db, "车型基本信息")[0]
            self.assertEqual((master["首销期留存大定"], master["首销期锁单"]), (117, 65))

    def test_direct_publication_and_on_demand_export(self):
        output = self.args.output
        with patch.dict(os.environ, ORDER_SOURCE_MODE="auto"):
            with patch.object(Workbook, "save", side_effect=AssertionError("unexpected Excel write")):
                self.refresh()
            self.assertFalse(output.exists())
            original = self.database.read_bytes()
            with open_workbook(self.database, source_path=None) as db:
                self.assertEqual(len(db.source_sha256), 64)
                tables = {sheet.title: list(sheet.iter_rows(values_only=True)) for sheet in db.worksheets}
            refresh.export_excel(output)
            book = load_workbook(output, data_only=True)
            try:
                self.assertEqual(list(tables), book.sheetnames)
                for sheet in book:
                    for row, expected in zip(sheet.values, tables[sheet.title], strict=True):
                        for actual, value in zip(row, expected, strict=True):
                            if isinstance(value, float):
                                self.assertAlmostEqual(actual, value)
                            else:
                                self.assertEqual(actual, None if value == "" else value, sheet.title)
                self.assertEqual(book["小订累计完成度"].freeze_panes, "C2")
            finally:
                book.close()
            output.write_bytes(b"stale")
            with patch.object(refresh, "build_secondary", side_effect=AssertionError("unexpected rebuild")):
                self.refresh()
            self.assertEqual(original, self.database.read_bytes())
            self.database.write_bytes(b"invalid")
            self.refresh()
            self.assertEqual(output.read_bytes(), b"stale")
            with open_workbook(self.database, source_path=None):
                pass

    def test_custom_export_preserves_private_database_and_shared_build_reuses_both(self):
        self.assertFalse(self.database.exists())
        chart = Workbook()
        chart.active.title = "选配图表"
        chart.active.append(["问界 R123"])
        chart.save(self.args.orders / "其他订单.xlsx")
        chart.close()
        self.refresh()
        with open_workbook(self.database, source_path=self.args.output) as db:
            self.assertEqual(db.metadata["source_count"], 3)
            self.assertIn("问界 R123", [subject["name"] for subject in db.metadata["subjects"]])
        with patch.object(refresh, "load_workbook", side_effect=AssertionError("unnecessary XLSX parsing")), \
             patch.object(refresh, "build_secondary", side_effect=AssertionError("unnecessary refresh")):
            self.refresh()

    def test_index_only_changes_refresh_metadata_without_recalculating_workbook(self):
        self.refresh()
        excel = self.args.output.read_bytes()
        chart = Workbook()
        chart.active.title = "问界 R234by天"
        chart.save(self.args.orders / "SKU.xlsx")
        chart.close()
        with patch.object(refresh, "build_secondary", side_effect=AssertionError("order metrics unchanged")):
            self.refresh()
            self.database.unlink()
            self.refresh()
        self.assertEqual(self.args.output.read_bytes(), excel)
        with open_workbook(self.database, source_path=self.args.output) as db:
            self.assertIn("问界 R234", [subject["name"] for subject in db.metadata["subjects"]])

    def test_sweep_on_reuse_only_removes_old_summary_temporary_files(self):
        self.refresh()
        output = self.args.output
        prefix = f".{output.stem}"
        old = [output.with_name(f"{prefix}.{tag}refreshing.xlsx") for tag in ("", "a" * 32 + ".")]
        unrelated = [output.with_name(name) for name in (
            f"{prefix}.manual.refreshing.xlsx", f"{prefix}.{'a'*31}.refreshing.xlsx",
            f"{prefix}.{'b'*32}.bak", ".其他汇总.refreshing.xlsx")]
        for path in old + unrelated:
            path.write_bytes(b"old")
            os.utime(path, (1, 1))
        fresh = output.with_name(f"{prefix}.{'c'*32}.refreshing.xlsx")
        fresh.write_bytes(b"active")
        with patch.object(refresh, 'build_secondary', side_effect=AssertionError('unexpected refresh')):
            self.refresh()
        self.assertEqual(set(output.parent.iterdir()), {output, fresh, *unrelated})
        self.assertEqual(fresh.read_bytes(), b"active")

    def test_no_intermediate_excel_during_calculation_and_failed_replace_discards_staging(self):
        self.refresh()
        output = self.args.output
        previous = output.read_bytes()
        original = refresh.append_forecast_views

        def calculate(path, *args, **kwargs):
            from datetime import date
            from modules.sales_forecast import _read_small_order_history, _read_stage_windows

            self.assertFalse(path.exists())
            with refresh.summary_scope(path, workbook=kwargs["workbook"]):
                _, windows = _read_stage_windows()
                self.assertEqual([w["end_date"] for w in windows.values()], ["2026-09-03"])
                _, history = _read_small_order_history(today=date.fromisoformat(self.args.as_of_date))
                self.assertTrue(history)
            return original(path, *args, **kwargs)

        self.args.force = True
        with patch.object(refresh, "append_forecast_views", calculate), \
             patch.object(refresh, "replace_summary", side_effect=PermissionError("Excel 占用")), \
             self.assertRaisesRegex(PermissionError, "Excel 占用"):
            self.refresh()
        self.assertEqual(list(output.parent.iterdir()), [output])
        self.assertEqual(output.read_bytes(), previous)
        with open_workbook(self.database, source_path=output):
            pass

    def test_interrupted_save_releases_file_and_retries_a_temporary_lock(self):
        output = self.args.output
        output.parent.mkdir(parents=True, exist_ok=True)
        temp = output.with_name(f".{output.stem}.{'a'*32}.refreshing.xlsx")
        unlink = Path.unlink
        attempts = []

        def fail_once(path):
            attempts.append(path)
            if len(attempts) == 1:
                raise PermissionError("暂时占用")
            return unlink(path)

        def interrupted(stream):
            stream.write(b"partial")
            raise KeyboardInterrupt

        book = Workbook()
        self.addCleanup(book.close)
        with patch.object(book, "save", interrupted), patch.object(Path, "unlink", fail_once), \
             self.assertRaises(KeyboardInterrupt), refresh.stage_excel(output, temp, book):
            self.fail("interrupted workbook should not be published")
        self.assertEqual(attempts, [temp, temp])
        self.assertFalse(temp.exists())

    def test_failed_second_rename_restores_previous_excel_and_database(self):
        self.refresh()
        excel = self.args.output.read_bytes()
        original = os.replace

        def replace(source, target):
            if target == self.database:
                raise PermissionError("模拟数据库占用")
            return original(source, target)

        self.args.force = True
        with patch.object(os, "replace", side_effect=replace), self.assertRaises(PermissionError):
            self.refresh()
        self.assertEqual(self.args.output.read_bytes(), excel)
        with open_workbook(self.database, source_path=self.args.output):
            pass
        self.assertEqual(list(self.args.output.parent.iterdir()), [self.args.output])

    def test_managed_database_cannot_share_a_source_or_excel_output_path(self):
        private = self.database
        private.parent.mkdir(parents=True, exist_ok=True)
        private.write_bytes(b"original")
        for selected in (dict(source=private), dict(mapping=private), dict(output=private)):
            values = vars(self.args) | selected
            args = Namespace(**values)
            with self.subTest(fields=list(selected)):
                with self.assertRaisesRegex(ValueError, "不能覆盖"):
                    refresh.reuse_summary(args)
                with self.assertRaisesRegex(ValueError, "不能覆盖"):
                    refresh.build_secondary(args.source, args.output, args.mapping, args.orders, args.as_of_date)
        self.assertEqual(private.read_bytes(), b"original")

    def test_database_only_edit_is_repaired_from_verified_excel(self):
        self.refresh()
        original = self.args.output.read_bytes()
        with closing(sqlite3.connect(self.database)) as db, db:
            db.execute("UPDATE 车型基本信息 SET 品牌='未发布' WHERE _excel_row=2")
        with patch.object(refresh, "build_secondary", side_effect=AssertionError("Excel is current")):
            self.refresh()
        self.assertEqual(self.args.output.read_bytes(), original)
        with open_workbook(self.database, source_path=self.args.output) as db, \
             closing(load_workbook(self.args.output, read_only=True, data_only=True)) as book:
            for sheet in book.worksheets:
                self.assertEqual(list(sheet.values), list(db[sheet.title].iter_rows(values_only=True)))

    def test_manually_edited_excel_does_not_become_the_business_source(self):
        self.refresh()
        with closing(load_workbook(self.args.output)) as book:
            book["车型基本信息"]["A2"] = "手动覆盖"
            book.save(self.args.output)
        with patch.object(refresh, 'build_secondary', wraps=refresh.build_secondary) as rebuild:
            self.refresh()
        rebuild.assert_called_once()
        with open_workbook(self.database, source_path=self.args.output) as db:
            self.assertNotEqual(db["车型基本信息"][2][0].value, "手动覆盖")

    def test_interrupt_between_replacements_restores_the_previous_pair(self):
        self.refresh()
        previous = self.args.output.read_bytes(), self.database.read_bytes()
        replace = os.replace

        def interrupt(source, target):
            if target == self.database:
                raise KeyboardInterrupt
            return replace(source, target)

        self.args.force = True
        with patch.object(os, "replace", interrupt), self.assertRaises(KeyboardInterrupt):
            self.refresh()
        self.assertEqual(previous, (self.args.output.read_bytes(), self.database.read_bytes()))

    def test_database_audit_error_repairs_from_the_current_excel(self):
        self.refresh()
        audit = refresh.audit_final_forecast
        def audit_or_fail(book, day):
            if hasattr(book, "metadata"):
                raise ValueError("unreadable database cell")
            return audit(book, day)
        with patch.object(refresh, "audit_final_forecast", side_effect=audit_or_fail) as called, \
             patch.object(refresh, "build_secondary", side_effect=AssertionError("Excel is valid")):
            self.refresh()
        self.assertEqual(called.call_count, 2)
