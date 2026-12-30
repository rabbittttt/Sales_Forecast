"""End-to-end checks for the business-report input without external workbooks or projects."""
from contextlib import closing
import os
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch

from core.data_paths import orders_input_directory, forecast_source_files
from core.excel import WorkbookStore
from core.forecast_summary import MASTER_SHEET, table_records
from core.live_inputs import InputProbe, check_workbooks
from core.live_server import scan_inputs
from core.order_source import ORDER_FILES, PublishedReport, SourceError, database_path
from tests import test_forecast_source_backfill_e2e as fixtures
from tools import refresh_sales_forecast_data as refresh


class PublishedForecastTests(TestCase):
    model = fixtures.SourceBackfillEndToEndTests.model

    def setUp(self):
        root = Path(self.enterContext(TemporaryDirectory())).resolve()
        self.enterContext(patch.dict(os.environ, {
            "PLANHUB_DATA_ROOT": str(root), "SHARED_DATA_ROOT": "",
            "SALES_FORECAST_DATA_DIR": str(root / "private"),
            "ORDER_PREPROCESS_DB": "", "ORDER_SOURCE_MODE": "auto",
        }))
        self.orders = orders_input_directory()
        self.orders.mkdir(parents=True)
        path = database_path(self.orders)
        os.environ["ORDER_PREPROCESS_DB"] = str(path)
        path.parent.mkdir(parents=True)
        self.db = self.enterContext(closing(sqlite3.connect(path)))
        self.db.executescript("""
            PRAGMA journal_mode=WAL;
            CREATE VIEW op2_contract AS SELECT 2 major,0 minor;
            CREATE TABLE op2_report(report_id,kind,file_name,revision,series_count,period_count,fact_count);
            CREATE TABLE op2_head(report_id);
            CREATE VIEW op2_current AS SELECT r.*,'2026-09-06 00:00:00.000' saved_at,
                '2026-09-05 00:00:00' data_as_of FROM op2_report r JOIN op2_head USING(report_id);
            CREATE TABLE op2_series(series_id,report_id,subject_key,name,scope,grain,phase,sort_no);
            CREATE TABLE op2_period(series_id,period_no,period_key,start_at,status);
            CREATE TABLE op2_member(series_id,member_key);
            CREATE TABLE op2_mix_item(series_id,item_no,role,dimension,label);
            CREATE TABLE op2_mix(series_id,item_no,period_no,quantity);
            CREATE TABLE op2_launch(series_id,period_no,orders,converted,converted_cum,direct,direct_cum,locked);
            CREATE TABLE op2_cancel_day(series_id,period_no,small_cancel,small_cancel_cum,order_cancel,cancelled);
            CREATE TABLE op2_cancel_hour(series_id,period_no,small_orders,cancelled);
            CREATE TABLE op2_cancel_version(series_id);
        """)

    def report(self, index, kind, series, periods, facts):
        rid = index + 1
        self.db.execute("INSERT INTO op2_report VALUES(?,?,?,?,?,?,?)",
                        (rid, kind, ORDER_FILES[index], f"{rid:032x}", series, periods, facts))
        self.db.execute("INSERT INTO op2_head VALUES(?)", (rid,))

    def series(self, sid, index, grain, labels, phase=0, hour=0):
        self.db.execute("INSERT INTO op2_series VALUES(?,?,?,?,'generation',?,?,0)",
                        (sid, index+1, "gen:" + self.model, self.model, grain, phase))
        for i, key in enumerate(labels, 1):
            self.db.execute("INSERT INTO op2_period VALUES(?,?,?,?,'observed')",
                            (sid, i, key, f"2026-09-{i:02d} {hour:02d}:00:00"))

    def seed(self):
        dates = ["2026-09-01", "2026-09-02", "2026-09-03"]
        with self.db:
            for idx, kind, metrics in (
                (0, "small_mix", [("小订", [40, 60, None])]),
                (1, "order_mix", [("大定", [50, 50, 30]), ("留存大定", [45, 45, 27])]),
                (2, "lock_mix", [("交车锁单", [25, 25, 15])]),
            ):
                self.report(idx, kind, 1, 4, 4*len(metrics))
                self.series(idx, idx, "day", [*dates, "total"])
                for item, (label, values) in enumerate(metrics, 1):
                    self.db.execute("INSERT INTO op2_mix_item VALUES(?,?,'kpi',?,'')", (idx, item, label))
                    self.db.executemany("INSERT INTO op2_mix VALUES(?,?,?,?)",
                                        [(idx, item, j, v) for j, v in enumerate([*values, 9999], 1)])
            self.report(3, "cancel", 2, 4, 4)
            self.series(3, 3, "day", dates)
            self.series(4, 3, "hour", ["2026-09-01 18"], hour=18)
            self.db.execute("INSERT INTO op2_cancel_hour VALUES(4,1,10,3)")
            for i, cum in enumerate([1, 3, 6], 1):
                self.db.execute("INSERT INTO op2_cancel_day VALUES(3,?,?,?,7,?)", (i, i, cum, i+7))
            self.report(5, "launch", 2, 6, 6)
            for sid, grain, prefix, hour in [(5, "day", "D", 0), (6, "hour", "H", 20)]:
                self.series(sid, 5, grain, [prefix + str(i) for i in range(1, 4)], phase=1, hour=hour)
                for i, values in enumerate([(50,10,10,40,40,25),(50,20,30,30,70,25),(30,10,40,20,90,15)], 1):
                    self.db.execute("INSERT INTO op2_launch VALUES(?,?,?,?,?,?,?,?)", (sid, i, *values))

    def test_auto_uses_only_published_families_and_excel_is_independent(self):
        first, fallback = ORDER_FILES[0], ORDER_FILES[1]
        for name in [first, first.replace(".xlsx", "_2021-2025.xlsx"), fallback]:
            (self.orders / name).touch()
        self.seed()
        with self.db:
            self.db.execute("DELETE FROM op2_head WHERE report_id=2")
        chosen = {p.name: p for p in forecast_source_files(self.orders)}
        self.assertEqual(len(chosen), 5)
        self.assertIsInstance(chosen[first], PublishedReport)
        self.assertEqual(chosen[fallback], self.orders/fallback)
        os.environ["ORDER_SOURCE_MODE"] = "sqlite"
        with self.assertRaisesRegex(SourceError, fallback):
            forecast_source_files(self.orders)
        os.environ["ORDER_SOURCE_MODE"] = "excel"
        with patch("core.order_source.catalog", side_effect=AssertionError):
            self.assertEqual(set(forecast_source_files(self.orders)), set(self.orders.iterdir()))

    def test_no_excel_input_created_and_reference_summary_matches_counts(self):
        self.seed()
        fixture = fixtures.SourceBackfillEndToEndTests()
        self.addCleanup(fixture.doCleanups)
        os.environ["ORDER_SOURCE_MODE"] = "sqlite"
        result = fixture.build(daily=False, hourly=True)
        fixture.assert_complete(result)
        master = table_records(result, MASTER_SHEET)[0]
        self.assertEqual((master["首销期留存大定"], master["首销期锁单"]), (117, 65))
        self.assertFalse(any(self.orders.iterdir()))
        self.assertFalse((Path(os.environ["SALES_FORECAST_DATA_DIR"])/".order-source").exists())

    def test_logical_rows_keep_nulls_zero_and_exclude_rolling_and_total(self):
        self.seed()
        with self.db:
            self.db.execute("UPDATE op2_mix SET quantity=0 WHERE series_id=0 AND period_no=1")
            self.db.execute("INSERT INTO op2_period VALUES(0,5,'last28','2026-08-07 00:00:00','observed')")
            self.db.execute("UPDATE op2_report SET period_count=5 WHERE report_id=1")
            self.db.execute("UPDATE op2_report SET series_count=2,period_count=5,fact_count=5 WHERE report_id=3")
            self.series(7, 2, "week", ["2026-W36"])
            self.db.execute("INSERT INTO op2_mix_item VALUES(7,1,'kpi','交车锁单','')")
            self.db.execute("INSERT INTO op2_mix VALUES(7,1,1,65)")
        with closing(WorkbookStore(self.orders)) as store:
            store.load(data_only_view=True)
            small = store.find("小订选配比例").workbook[self.model + " by天"]
            self.assertEqual([v.value for v in small[2]][3:], [0, 60, None])
            week = store.find("锁单选配比例").workbook[self.model + " by周"]
            self.assertEqual((week.cell(1,4).value, week.cell(2,4).value), ("26WK36", 65))
            hourly = store.find("小订退订分析").workbook[self.model + "_小订分时退订"]
            self.assertEqual([v.value for v in hourly[2]][1:], [18, 10, 3])

    def test_wal_revision_rejects_stale_selection_and_invalidates_all_signatures(self):
        self.seed()
        self.enterContext(patch("core.live_server.edition_signature", return_value=("id", 1, "aa")))
        probe = InputProbe(self.orders, ())
        source = self.orders.parent/"mapping.xlsx"
        source.touch()
        args = source, source, self.orders, "2026-09-05"

        def snapshots():
            live = scan_inputs(self.orders)
            check_workbooks(live, None)
            return probe(), live, refresh.forecast_signature(*args), refresh.forecast_database_signature(*args)

        selected = next(p for p in forecast_source_files(self.orders) if p.name == ORDER_FILES[0])
        before = snapshots()
        self.db.execute("UPDATE op2_report SET revision=? WHERE report_id=1", ("a"*32,))
        self.assertEqual(before, snapshots())
        self.db.commit()
        for prior, current in zip(before, snapshots()):
            self.assertNotEqual(prior, current)
        with self.assertRaisesRegex(SourceError, "更新"):
            selected.read()

    def test_invalid_catalog_and_incomplete_report_fail_without_excel_fallback(self):
        self.seed()
        (self.orders/ORDER_FILES[0]).touch()
        with self.db:
            self.db.execute("DELETE FROM op2_mix WHERE series_id=0")
        selected = next(p for p in forecast_source_files(self.orders) if p.name == ORDER_FILES[0])
        with self.assertRaisesRegex(SourceError, "不完整"):
            selected.read()
        with self.db:
            self.db.execute("DROP VIEW op2_contract")
        with self.assertRaises(SourceError):
            forecast_source_files(self.orders)

    def test_auto_probe_ignores_covered_order_excels_and_watches_fallbacks(self):
        self.seed()
        probe = InputProbe(self.orders, ())
        covered = self.orders / ORDER_FILES[0]
        archive = self.orders / ORDER_FILES[0].replace(".xlsx", "_2021-2025.xlsx")
        alias = self.orders / "鸿蒙智行首销订单节奏.xlsx"
        unpublished = self.orders / ORDER_FILES[4]
        auxiliary = self.orders / "辅助输入.xlsx"

        # 1. Covered families, year archive, and alias do not wake InputProbe in auto mode.
        baseline = probe()
        for path, payload in ((covered, b"v1"), (archive, b"a1"), (alias, b"l1")):
            path.write_bytes(payload)
        self.assertEqual(probe(), baseline)
        for path, payload in ((covered, b"v2-longer"), (archive, b"a2-longer"), (alias, b"l2-longer")):
            path.write_bytes(payload)
        self.assertEqual(probe(), baseline)

        # 2. Unpublished order family changes wake InputProbe in auto mode.
        unpublished.write_bytes(b"u1")
        after_unpublished = probe()
        self.assertNotEqual(after_unpublished, baseline)
        unpublished.write_bytes(b"u2-longer")
        after_unpublished_edit = probe()
        self.assertNotEqual(after_unpublished_edit, after_unpublished)

        # 3. Non-order auxiliary workbook changes wake InputProbe in auto mode.
        auxiliary.write_bytes(b"x1")
        after_aux = probe()
        self.assertNotEqual(after_aux, after_unpublished_edit)
        auxiliary.write_bytes(b"x2-longer")
        after_aux_edit = probe()
        self.assertNotEqual(after_aux_edit, after_aux)

        # 4. Removing a published family from op2_head wakes probe and resumes watching its Excel.
        with self.db:
            self.db.execute("DELETE FROM op2_head WHERE report_id=1")
        after_drop = probe()
        self.assertNotEqual(after_drop, after_aux_edit)
        covered.write_bytes(b"v3-much-longer")
        after_fallback_edit = probe()
        self.assertNotEqual(after_fallback_edit, after_drop)

        # 5. database (sqlite) mode ignores unpublished order Excel, still watches auxiliary.
        with patch.dict(os.environ, {"ORDER_SOURCE_MODE": "database"}):
            db_base = probe()
            unpublished.write_bytes(b"u3-much-longer")
            self.assertEqual(probe(), db_base)
            auxiliary.write_bytes(b"x3-much-longer")
            self.assertNotEqual(probe(), db_base)

        # 6. auto mode handles busy/broken database without raising.
        self.db.close()
        probe.order_db.write_bytes(b"broken")
        broken_snap = probe()
        self.assertIsInstance(broken_snap, tuple)
        self.assertEqual(broken_snap[3][-1], "busy")
