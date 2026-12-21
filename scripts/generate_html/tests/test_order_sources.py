"""The order-preprocess database is an input, never the forecast publication."""
from contextlib import closing
from datetime import date, datetime
import os
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch

from openpyxl import load_workbook

from core.data_paths import FORECAST_ORDER_NAMES, forecast_source_files, orders_input_directory
from core.excel import WorkbookStore, _coverage_date
from core.live_server import scan_inputs
from core.order_source import ORDER_FILES, SourceError, database_path
from tests import test_forecast_source_backfill_e2e as fixtures
from tools import refresh_sales_forecast_data as refresh


class ForecastSourcesTests(TestCase):
    def setUp(self):
        root = Path(self.enterContext(TemporaryDirectory())).resolve()
        self.enterContext(patch.dict(os.environ, {
            "PLANHUB_DATA_ROOT": str(root), "SHARED_DATA_ROOT": "",
            "SALES_FORECAST_DATA_DIR": str(root / "private"),
            "ORDER_PREPROCESS_DB": "", "ORDER_SOURCE_MODE": "auto",
        }))
        self.orders = orders_input_directory()
        self.orders.mkdir(parents=True)
        self.database = database_path(self.orders)
        self.database.parent.mkdir(parents=True)
        self.db = self.enterContext(closing(sqlite3.connect(self.database)))
        self.db.executescript("""
            CREATE TABLE run_file(run_id,file_id,file_name,saved_at,sheets,rows,cells,PRIMARY KEY(run_id,file_id));
            CREATE TABLE sheet(run_id,parent_key,sheet_key,ordinal,name,rows,cols,freeze,state);
            CREATE TABLE cell(run_id,parent_key,sheet_key,row,col,number,number_format,data_type,text);
            CREATE TABLE "merge"(run_id,parent_key,sheet_key,min_row,min_col,max_row,max_col);
        """)

    def save(self, name, rows, *, run="B", saved="2026-12-01 09:12:00.001", sheet="同名 by天"):
        parent = "export/" + name
        self.db.execute("INSERT INTO run_file VALUES (?,?,?,?,?,?,?)",
                        (run, parent, name, saved, 1, len(rows), len(rows)))
        self.db.execute("INSERT INTO sheet VALUES (?,?,?,?,?,?,?,?,?)",
                        (run, parent, sheet, 0, sheet, len(rows), max(map(len, rows)), None, "visible"))
        for i, row in enumerate(rows, 1):
            for j, value in enumerate(row, 1):
                if value is None:
                    continue
                numeric = isinstance(value, (int, float))
                self.db.execute("INSERT INTO cell VALUES (?,?,?,?,?,?,?,?,?)",
                                (run, parent, sheet, i, j, value if numeric else None,
                                 "General", "n" if numeric else "s", None if numeric else value))
        self.db.commit()

    def test_source_probe_sees_committed_order_batch_before_materialization(self):
        from core.live_inputs import InputProbe
        self.db.execute("PRAGMA journal_mode=WAL")
        probe = InputProbe(self.orders, ())
        initial = probe()
        self.save(ORDER_FILES[0], [["日期", "数量"], ["2026-10-01", 10]])
        self.db.commit()
        saved = probe()
        self.assertNotEqual(initial, saved)
        self.db.execute("UPDATE run_file SET saved_at='2026-12-02 00:00:00'")
        self.assertEqual(probe(), saved)
        self.db.commit()
        self.assertNotEqual(probe(), saved)

    def test_auto_resolves_each_filename_and_separates_sheets_and_archives(self):
        first, second, fallback = ORDER_FILES[:3]
        historical = first.replace(".xlsx", "_2021-2025.xlsx")
        for name in (first, historical, fallback):
            (self.orders / name).touch()
        self.save(first, [[3]], run="Z", saved="2026-11-30 09:12:00.000")
        self.save(first, [[4]], run="A")
        self.save(second, [[5]], run="A")
        self.save(historical, [[6]])
        paths = {p.name: p for p in refresh.forecast_order_files(self.orders)}
        self.assertEqual(paths[fallback], self.orders / fallback)
        self.assertEqual(len(paths), 4)
        for name, value in ((first, 4), (second, 5), (historical, 6)):
            self.assertNotEqual(paths[name].parent, self.orders)
            with closing(load_workbook(paths[name], data_only=True)) as book:
                self.assertEqual(book.active["A1"].value, value)
        self.assertEqual((self.orders / first).stat().st_size, 0)
        self.assertAlmostEqual(paths[first].stat().st_mtime,
                               datetime.fromisoformat("2026-12-01T09:12:00.001+08:00").timestamp(), places=3)
        # main.cleanup_input_cache removes the entire .cache directory at exit.
        self.assertNotIn(".cache", paths[first].parts)

    def test_sqlite_only_requires_current_metric_inputs_and_excel_never_opens_db(self):
        for name in FORECAST_ORDER_NAMES:
            (self.orders / name).touch()
        first, *others = FORECAST_ORDER_NAMES
        self.save(first.replace(".xlsx", "_2021-2025.xlsx"), [[99]])
        for name in others:
            self.save(name, [[1]])
        os.environ["ORDER_SOURCE_MODE"] = "sqlite"
        with self.assertRaisesRegex(SourceError, first):
            forecast_source_files(self.orders)
        self.save(first, [[2]])
        self.assertTrue(all(p.parent != self.orders for p in forecast_source_files(self.orders)))
        os.environ["ORDER_SOURCE_MODE"] = "excel"
        with patch("core.order_source.database_path", side_effect=AssertionError("opened order database")):
            self.assertEqual(set(forecast_source_files(self.orders)), set(self.orders.iterdir()))

    def test_replacement_invalidates_live_scan_and_both_signatures(self):
        name = FORECAST_ORDER_NAMES[0]
        self.save(name, [[1]])
        raw = self.orders / name
        raw.write_bytes(b"ignored because database has the same name")
        source = self.orders.parent / "campaign.xlsx"
        source.touch()
        self.enterContext(patch("core.live_server.edition_signature", return_value=("id", 1, "aa")))

        def signatures():
            args = source, source, self.orders, "2026-12-01"
            return scan_inputs(self.orders), refresh.forecast_signature(*args), refresh.forecast_database_signature(*args)

        before = signatures()
        raw.write_bytes(b"new unused Excel")
        self.assertEqual(before, signatures())
        with self.db:
            self.db.execute("UPDATE cell SET number=2")
            self.db.execute("UPDATE run_file SET saved_at='2026-12-02 09:00:00.000'")
        for old, new in zip(before, signatures()):
            self.assertNotEqual(old, new)

    def test_sparse_percentage_and_formula_text_in_fallback_reader(self):
        self.save(ORDER_FILES[0], [["26-12-01 00:00", 28.2, .456, "=A1", None]])
        with self.db:
            self.db.execute("UPDATE cell SET number_format='0.0%' WHERE col IN (2,3)")
            self.db.execute("UPDATE cell SET data_type='f' WHERE col=4")
            self.db.execute('INSERT INTO "merge" SELECT run_id,parent_key,sheet_key,1,4,1,5 FROM sheet')
        with closing(WorkbookStore(self.orders)) as store:
            store.load(data_only_view=True)
            sheet = store.items[0].workbook.worksheets[0]
            self.assertEqual(_coverage_date(sheet.cell(1, 1)), date(2026, 12, 1))
            self.assertAlmostEqual(sheet.cell(1, 2).value, .282)
            self.assertEqual(sheet.cell(1, 3).value, .456)
            self.assertEqual(sheet.cell(1, 4).value, "=A1")
            self.assertIsNone(sheet.cell(1, 5).value)

    def test_mixed_inputs_match_reference_summary_and_failure_preserves_it(self):
        fixture = fixtures.SourceBackfillEndToEndTests()
        self.addCleanup(fixture.doCleanups)
        model = fixture.model
        self.save("鸿蒙智行小订退订分析.xlsx", [
            ["日度退订"], ["取消日期", "当日小订退", "累计小订退"],
            ["26/9/1", 1, 1], ["26/9/2", 2, 3], ["26/9/3", 3, 6],
        ], sheet=model + "_日度退订")
        os.environ["ORDER_PREPROCESS_DB"] = str(self.database)

        def remove_cancel(directory):
            (directory / "鸿蒙智行小订退订分析.xlsx").unlink()

        book = fixture.build(add_sources=remove_cancel)
        fixture.assert_complete(book)
        output = book._test_path
        previous = output.read_bytes()
        source = output.parent / "小订及首销数据整理.xlsx"
        with self.db:
            self.db.execute("DROP TABLE run_file")
        with self.assertRaises(SourceError):
            refresh.build_secondary(source, output, source, source.parent / "orders", "2026-09-05")
        self.assertEqual(output.read_bytes(), previous)
