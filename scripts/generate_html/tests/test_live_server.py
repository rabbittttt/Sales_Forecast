"""Fast checks for immediate publication and the local forecast HTTP service."""
from __future__ import annotations

import dataclasses
from contextlib import ExitStack, closing
from datetime import date
import hashlib
import http.client
import io
import json
import os
import shutil
import sqlite3
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import threading
from unittest import TestCase, skipUnless
from unittest.mock import MagicMock, Mock, patch
from urllib.parse import quote, urljoin
from urllib.error import URLError

from core import live_server
from core.campaign_source import CampaignNotPublished
from core.data_paths import FORECAST_SUMMARY_NAME
from core.live_inputs import InputProbe, check_workbooks
from core.live_server import ForecastServer, InputSnapshot, LiveMonitor, scan_inputs
from core.score_weights import weights_path
from core.renderer import FORECAST_PAGE_NAME


class FakeClock:
    def __init__(self):
        self.now = 0.0

    def __call__(self):
        return self.now

    def advance(self, seconds):
        self.now += seconds


def snapshot(day="2026-11-11", files=(("orders.xlsx", 100, 10),)):
    return InputSnapshot(day=day, files=files)


class InputSnapshotTests(TestCase):
    def setUp(self):
        temporary = TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.project = self.root / "销量预测"
        self.orders = self.root / "自定义订单"
        self.references = self.root / "工作台数据" / "shared" / "订单汇总"
        self.models = self.root / "工作台数据" / "shared" / "车型信息"
        self.config = self.project / "scripts" / "generate_html" / "config.json"
        self.orders.mkdir(parents=True)
        self.references.mkdir(parents=True)
        self.models.mkdir(parents=True)
        self.config.parent.mkdir(parents=True)
        self.config.write_text("{}", encoding="utf-8")
        data_root = self.root / "工作台数据"
        self.database = data_root / "database/vehicle-config/campaigns/campaigns.sqlite3"
        self.database.parent.mkdir(parents=True)
        with closing(sqlite3.connect(self.database)) as db, db:
            db.execute("CREATE TABLE draft (id INTEGER, published_revision INTEGER, data TEXT)")
            db.execute("CREATE TABLE publications (revision INTEGER PRIMARY KEY, data TEXT)")
            db.execute("INSERT INTO draft VALUES (1,1,'')")
            db.execute("INSERT INTO publications VALUES (1,?)", (json.dumps({"sheets": [{"name": "车型汇总"}]}),))
        environment = patch.dict(os.environ, {"SHARED_DATA_ROOT": "", "PLANHUB_DATA_ROOT": str(data_root),
                                              "VEHICLE_CONFIG_CAMPAIGN_SNAPSHOT": ""})
        environment.start()
        self.addCleanup(environment.stop)

    def scan(self, input_dir=None):
        return scan_inputs(input_dir or self.orders, project_root=self.project)

    def live(self):
        self.enterContext(patch.dict(os.environ, {
            "ORDER_SOURCE_MODE":"excel", "SALES_FORECAST_DATA_DIR":str(self.root / "data"),
            "VEHICLE_CONFIG_CAMPAIGN_DB":""}))
        clock = FakeClock()
        build = Mock(return_value=b"first")
        watch = InputProbe(self.orders, (), self.project)
        monitor = LiveMonitor(self.scan, build, clock=clock, probe=watch,
                              validate=check_workbooks, scan_interval=60)
        monitor.tick()
        self.assertEqual(monitor.status()["state"], "ready")
        return monitor, build

    def test_wal_publication_and_official_weights_wake_monitor_without_clock_advance(self):
        monitor, build = self.live()
        with closing(sqlite3.connect(self.database)) as db:
            db.execute("PRAGMA journal_mode=WAL")
            db.execute("UPDATE draft SET data='draft only'")
            db.commit()
            monitor.tick()
            build.assert_called_once()
            db.execute("INSERT INTO publications SELECT 2,data FROM publications WHERE revision=1")
            db.execute("UPDATE draft SET published_revision=2")
            monitor.tick()
            build.assert_called_once()
            db.commit()
            monitor.tick()
            self.assertEqual(build.call_count, 2)
        weight_file = weights_path(self.project)
        weight_file.parent.mkdir(parents=True, exist_ok=True)
        with closing(sqlite3.connect(weight_file)) as db, db:
            db.execute("CREATE TABLE weights (revision INTEGER PRIMARY KEY, settings TEXT)")
            db.execute("INSERT INTO weights VALUES (1, ?)", (json.dumps({"steady":{"price":1}}),))
        monitor.tick()
        self.assertEqual(build.call_count, 3)
        self.config.write_text('{"forecast_as_of_date":"2025-12-01"}', encoding="utf-8")
        monitor.tick()
        self.assertEqual(build.call_count, 4)
        monitor.tick()
        self.assertEqual(build.call_count, 4)

    def test_incomplete_excel_keeps_previous_result_and_completed_file_wakes_immediately(self):
        from openpyxl import Workbook
        monitor, build = self.live()
        source = self.orders / "订单.xlsx"
        source.write_bytes(b"PK")
        with self.assertLogs(live_server.LOGGER, level="INFO") as logs:
            monitor.tick()
        self.assertFalse(any(record.levelname == "ERROR" for record in logs.records))
        self.assertEqual(monitor.status()["state"], "stabilizing")
        self.assertEqual(monitor.status()["error"], "")
        self.assertEqual(monitor.page()[0], b"first")
        self.assertTrue(monitor.status()["previous_result"])
        build.assert_called_once()
        source.write_bytes(b"PK\x03\x04")
        with self.assertNoLogs(live_server.LOGGER, level="INFO"):
            monitor.tick()
        self.assertEqual(monitor.status()["state"], "stabilizing")
        Workbook().save(source)
        build.return_value = b"new orders"
        monitor.tick()
        self.assertEqual(monitor.page()[0], b"new orders")
        self.assertEqual(monitor.status()["state"], "ready")
        self.assertEqual(build.call_count, 2)
        (self.orders / "~$订单.xlsx").touch()
        (self.references / FORECAST_SUMMARY_NAME).touch()
        (self.references / "小订及首销数据整理.xlsx").touch()
        monitor.tick()
        self.assertEqual(build.call_count, 2)
        source.replace(self.models / "车型基本信息.xlsx")
        monitor.tick()
        self.assertEqual(build.call_count, 3)
        (self.models / "车型基本信息.xlsx").unlink()
        monitor.tick()
        self.assertEqual(build.call_count, 4)

    def test_broken_subject_only_workbooks_do_not_block_orders_and_repair_wakes_monitor(self):
        from openpyxl import Workbook
        from tools import refresh_sales_forecast_data as refresh
        monitor, build = self.live()
        sku = self.orders / "鸿蒙智行SKU收敛度报告.xlsx"
        sku.touch()
        (self.orders / "鸿蒙智行选配金统计.xlsx").write_bytes(b"PK")
        (self.orders / "订单7级转化报表_2021-2025.xlsx").touch()
        orders = self.orders / "鸿蒙智行大定选配比例分析.xlsx"
        Workbook().save(orders)
        with self.assertLogs("core.live_inputs", level="WARNING") as logs:
            monitor.tick()
        self.assertIn("0 字节", " ".join(logs.output))
        self.assertEqual(monitor.status()["state"], "ready")
        self.assertEqual(build.call_count, 2)
        with patch.object(refresh, "visible_target_names", return_value=[]), self.assertLogs(refresh.LOGGER, "WARNING"):
            metadata = refresh.forecast_page_metadata(None, self.orders, {})
        self.assertEqual((metadata["source_count"], metadata["load_errors"]), (1, []))
        Workbook().save(sku)
        monitor.tick()
        self.assertEqual(build.call_count, 3)
        self.assertEqual(monitor.status()["state"], "ready")
        with patch.object(refresh, "visible_target_names", return_value=[]), self.assertLogs(refresh.LOGGER, "WARNING"):
            metadata = refresh.forecast_page_metadata(None, self.orders, {})
        self.assertEqual(metadata["source_count"], 2)
        orders.write_bytes(b"")
        with self.assertLogs(live_server.LOGGER, "INFO") as logs:
            monitor.tick()
        self.assertFalse(any(record.levelname == "ERROR" for record in logs.records))
        self.assertEqual(monitor.status()["state"], "stabilizing")
        self.assertTrue(monitor.status()["previous_result"])
        self.assertEqual(build.call_count, 3)

    def test_persistent_incomplete_excel_escalates_to_error_after_stabilize_timeout(self):
        from openpyxl import Workbook
        self.enterContext(patch.dict(os.environ, {
            "ORDER_SOURCE_MODE": "excel", "SALES_FORECAST_DATA_DIR": str(self.root / "data"),
            "VEHICLE_CONFIG_CAMPAIGN_DB": ""}))
        clock = FakeClock()
        build = Mock(side_effect=[b"first", b"recovered"])
        watch = InputProbe(self.orders, (), self.project)
        monitor = LiveMonitor(self.scan, build, clock=clock, probe=watch,
                              validate=check_workbooks, scan_interval=60, stabilize_timeout=15.0)
        monitor.tick()
        self.assertEqual(monitor.status()["state"], "ready")
        source = self.orders / "订单.xlsx"
        source.write_bytes(b"PK")
        with self.assertLogs(live_server.LOGGER, level="INFO") as logs:
            monitor.tick()
        self.assertFalse(any(record.levelname == "ERROR" for record in logs.records))
        self.assertEqual(monitor.status()["state"], "stabilizing")
        clock.advance(5.0)
        with self.assertNoLogs(live_server.LOGGER, level="INFO"):
            monitor.tick()
        self.assertEqual(monitor.status()["state"], "stabilizing")
        clock.advance(11.0)
        with self.assertLogs(live_server.LOGGER, level="ERROR"):
            monitor.tick()
        self.assertEqual(monitor.status()["state"], "error")
        self.assertTrue(monitor.status()["previous_result"])
        Workbook().save(source)
        monitor.tick()
        self.assertEqual(monitor.status()["state"], "ready")
        self.assertEqual(monitor.page()[0], b"recovered")

    def test_same_length_and_timestamp_replacement_still_wakes_forecast(self):
        from zipfile import ZipFile, ZIP_STORED
        first = self.orders / "订单.xlsx"
        second = self.orders / ".upload.xlsx"
        for target, marker in ((first, b"1"), (second, b"2")):
            with ZipFile(target, "w", compression=ZIP_STORED) as book:
                book.writestr("xl/workbook.xml", b"<workbook>" + marker + b"</workbook>")
        info = first.stat()
        os.utime(second, ns=(info.st_atime_ns, info.st_mtime_ns))
        monitor, build = self.live()
        second.replace(first)
        self.assertEqual(first.stat().st_mtime_ns, info.st_mtime_ns)
        self.assertEqual(first.stat().st_size, info.st_size)
        monitor.tick()
        self.assertEqual(build.call_count, 2)
        self.assertIn("输入工作簿变化", monitor.status()["refresh_reason"])

    def test_snapshot_is_frozen_and_covers_orders_references_models_and_config(self):
        for folder, name in ((self.orders, "订单.xlsx"),
                             (self.references, "小订及首销数据整理.xlsx"),
                             (self.models, "车型基本信息.xlsx")):
            (folder / name).write_bytes(b"stat-only fixture")
        result = self.scan()
        self.assertEqual(result.day, date.today().isoformat())
        self.assertIsInstance(result.files, tuple)
        self.assertEqual({Path(row[0]).name for row in result.files},
                         {"订单.xlsx", "campaigns.sqlite3", "车型基本信息.xlsx", "config.json"})
        self.assertTrue(all(isinstance(row, tuple) and len(row) == 3 for row in result.files))
        self.assertEqual(result, self.scan())
        with self.assertRaises(dataclasses.FrozenInstanceError):
            result.day = "2026-11-12"

    def test_monitor_observes_publication_but_ignores_draft_and_legacy(self):
        first = self.scan()
        (self.references / "小订及首销数据整理.xlsx").touch()
        with closing(sqlite3.connect(self.database)) as db, db:
            db.execute("UPDATE draft SET data='draft only'")
        self.assertEqual(self.scan(), first)
        with closing(sqlite3.connect(self.database)) as db, db:
            db.execute("INSERT INTO publications SELECT 2,data FROM publications WHERE revision=1")
            db.execute("UPDATE draft SET published_revision=2")
        self.assertNotEqual(self.scan(), first)

    def test_added_deleted_and_changed_workbooks_change_the_snapshot(self):
        first = self.scan()
        source = self.orders / "订单.xlsx"
        source.write_bytes(b"before")
        added = self.scan()
        self.assertNotEqual(first, added)
        source.write_bytes(b"changed workbook bytes")
        modified = self.scan()
        self.assertNotEqual(added, modified)
        source.unlink()
        self.assertEqual(self.scan(), first)

    def test_mtime_change_with_equal_size_is_observed(self):
        source = self.orders / "订单.xlsx"
        source.write_bytes(b"same size")
        before = self.scan()
        previous = source.stat()
        os.utime(source, ns=(previous.st_atime_ns, previous.st_mtime_ns + 2_000_000_000))
        self.assertNotEqual(before, self.scan())

    def test_config_and_model_changes_are_observed(self):
        before = self.scan()
        self.config.write_text('{"forecast_as_of_date":"2026-11-12"}', encoding="utf-8")
        configured = self.scan()
        self.assertNotEqual(before, configured)
        self.assertEqual(configured.day, "2026-11-12")
        source = self.models / "车型基本信息.xlsx"
        source.write_bytes(b"model dates")
        self.assertNotEqual(configured, self.scan())

    def test_config_change_with_unchanged_length_and_mtime_is_observed(self):
        self.config.write_text('{"forecast_as_of_date":"2026-11-12"}', encoding="utf-8")
        before = self.scan()
        info = self.config.stat()
        self.config.write_text('{"forecast_as_of_date":"2026-11-13"}', encoding="utf-8")
        os.utime(self.config, ns=(info.st_atime_ns, info.st_mtime_ns))
        self.assertNotEqual(before, self.scan())

    def test_mixed_case_extension_is_scanned_and_xlsx_directory_is_ignored(self):
        source = self.orders / "orders.XlSx"
        source.write_bytes(b"orders")
        (self.orders / "folder.xlsx").mkdir()
        paths = [name for name, _, _ in self.scan().files]
        self.assertIn(str(source.resolve()), paths)
        self.assertNotIn(str((self.orders / "folder.xlsx").resolve()), paths)

    def test_reinstalling_identical_config_does_not_trigger_a_refresh(self):
        baseline = self.scan()
        self.config.write_text('{ // same effective settings\n}', encoding="utf-8")
        self.assertEqual(self.scan(), baseline)

    def test_moved_release_with_identical_config_restores_previous_checkpoint(self):
        clock = FakeClock()
        builder = Mock(return_value=b"published")
        output = self.root / "external-runtime" / FORECAST_PAGE_NAME
        first = LiveMonitor(self.scan, builder, clock=clock, output_file=output)
        first.tick()
        first.tick()
        self.assertEqual(first.status()["state"], "ready")
        moved_project = self.root / "relaunched"
        moved_config = moved_project / self.config.relative_to(self.project)
        moved_config.parent.mkdir(parents=True)
        moved_config.write_bytes(self.config.read_bytes())
        os.utime(moved_config, (1_800_000_000, 1_800_000_000))
        second = LiveMonitor(lambda: scan_inputs(self.orders, moved_project), builder, output_file=output)
        self.assertTrue(second.restore())
        second.tick()
        self.assertEqual(second.status()["state"], "ready")
        self.assertEqual(second.status()["last_success_at"], first.status()["last_success_at"])
        builder.assert_called_once()

    def test_derived_locked_hidden_and_non_workbook_files_do_not_trigger(self):
        before = self.scan()
        for folder in (self.orders, self.references, self.models):
            for name in (FORECAST_SUMMARY_NAME, "~$订单.xlsx", ".订单.xlsx", "notes.txt", "temp.tmp"):
                (folder / name).write_bytes(b"ignored")
        self.assertEqual(before, self.scan())
        (self.references / FORECAST_SUMMARY_NAME).write_bytes(b"freshly generated summary")
        self.assertEqual(before, self.scan(), "publishing the summary must not cause a rebuild loop")

    def test_project_output_and_cache_files_are_not_inputs(self):
        before = self.scan()
        output = self.project / "output_file"
        cache = output / ".cache" / "excel"
        cache.mkdir(parents=True)
        (output / "export.xlsx").write_bytes(b"report")
        (output / FORECAST_PAGE_NAME).write_text("<html>old page</html>", encoding="utf-8")
        (cache / "cache.xlsx").write_bytes(b"cache")
        self.assertEqual(before, self.scan())

    def test_overlapping_default_order_and_reference_roots_are_deduplicated(self):
        source = self.references / "订单.xlsx"
        source.write_bytes(b"orders")
        result = self.scan(self.references)
        self.assertEqual(sum(Path(row[0]).name == source.name for row in result.files), 1)

    def test_missing_directories_are_not_created(self):
        project = self.root / "missing" / "销量预测"
        orders = self.root / "missing-orders"
        with self.assertRaises(FileNotFoundError):
            scan_inputs(orders, project_root=project)
        self.assertFalse(project.exists())
        self.assertFalse(orders.exists())
        self.assertFalse((project.parent / "工作台数据" / "shared").exists())

    def test_wall_day_rollover_respects_a_fixed_review_date(self):
        with patch.object(live_server, "date") as wall_date:
            wall_date.today.return_value = date(2026, 11, 11)
            first = self.scan()
            wall_date.today.return_value = date(2026, 11, 12)
            tomorrow = self.scan()
            self.assertEqual(first.files, tomorrow.files)
            self.assertNotEqual(first.day, tomorrow.day)
            self.config.write_text('{"forecast_as_of_date":"2026-11-09"}', encoding="utf-8")
            fixed = self.scan()
            wall_date.today.return_value = date(2026, 11, 13)
            self.assertEqual(self.scan(), fixed)
            self.assertEqual(fixed.day, "2026-11-09")


class PublishedPageFallbackTests(TestCase):
    def publish(self, version, content, modified, *, schema=1, revision=None):
        version.mkdir(parents=True)
        page = version / FORECAST_PAGE_NAME
        page.write_bytes(content)
        checkpoint = page.with_name(page.name + ".state.json")
        checkpoint.write_text(json.dumps({
            "schema_version": schema,
            "revision": revision or hashlib.sha256(content).hexdigest(),
        }), encoding="utf-8")
        os.utime(checkpoint, (modified, modified))
        return page

    def test_uses_the_newest_verified_page_even_when_newer_attempts_are_incomplete(self):
        with TemporaryDirectory() as folder:
            source = Path(folder).resolve() / "source-key"
            current = source / ("a" * 64)
            self.publish(source / ("b" * 64), b"old valid", 1_700_000_000)
            self.publish(source / ("c" * 64), b"newest valid", 1_700_000_001)
            missing_page = self.publish(source / ("d" * 64), b"interrupted", 1_700_000_002)
            missing_page.unlink()
            self.publish(source / ("e" * 64), b"corrupt", 1_700_000_003, revision="f" * 64)
            self.publish(source / ("f" * 64), b"unsupported schema", 1_700_000_004, schema=999)

            self.assertEqual(live_server.previous_published_page(current), b"newest valid")

    def test_other_input_keys_and_current_version_are_not_previous_results(self):
        with TemporaryDirectory() as folder:
            root = Path(folder).resolve()
            current = root / "source-key" / ("a" * 64)
            self.publish(current, b"current version", 1_700_000_000)
            self.publish(root / "other-source-key" / ("b" * 64), b"other input", 1_700_000_001)

            self.assertIsNone(live_server.previous_published_page(current))


class LiveMonitorTests(TestCase):
    def setUp(self):
        self.clock = FakeClock()
        self.current = snapshot()
        self.scan = Mock(side_effect=lambda: self.current)
        self.build = Mock(return_value=b"<html>fresh</html>")
        self.monitor = LiveMonitor(self.scan, self.build, clock=self.clock,
                                   scan_interval=300)

    def tick_after(self, seconds):
        self.clock.advance(seconds)
        self.monitor.tick()

    def publish_initial(self):
        self.monitor.tick()
        self.assertEqual(self.build.call_count, 1)
        return self.monitor.page()

    def test_initial_build_starts_on_first_scan(self):
        self.monitor.tick()
        self.assertEqual(self.build.call_count, 1)
        body, revision = self.monitor.page()
        self.assertEqual(body, b"<html>fresh</html>")
        self.assertIsInstance(revision, str)
        self.assertTrue(revision)
        self.assertEqual(self.monitor.status()["revision"], revision)

    def test_new_version_renders_current_summary_immediately_then_resumes_normal_updates(self):
        with TemporaryDirectory() as directory:
            output = Path(directory) / FORECAST_PAGE_NAME
            rendered = b"<html>new version using existing summary</html>"
            reuse = Mock(return_value=rendered)
            self.monitor = LiveMonitor(self.scan, self.build, clock=self.clock, output_file=output,
                                       build_from_current_summary=reuse)

            self.monitor.tick()
            self.assertEqual(self.monitor.status()["state"], "ready")
            self.assertEqual(self.monitor.page()[0], rendered)
            self.assertEqual(output.read_bytes(), rendered)
            self.build.assert_not_called()

            self.current = snapshot(day="2026-11-12")
            self.tick_after(0.5)
            self.assertEqual(self.monitor.status()["state"], "ready")
            self.build.assert_called_once_with()
            self.assertEqual(output.read_bytes(), self.build.return_value)
            reuse.assert_called_once_with()

    def test_unusable_startup_summary_immediately_rebuilds(self):
        reuse = Mock(return_value=None)
        self.monitor = LiveMonitor(self.scan, self.build, clock=self.clock, build_from_current_summary=reuse)
        self.monitor.tick()
        self.assertEqual(self.monitor.status()["state"], "ready")
        self.assertEqual(self.monitor.page()[0], self.build.return_value)
        self.build.assert_called_once_with()
        reuse.assert_called_once_with()

    def test_input_changes_during_startup_render_discard_the_page_and_restart_immediately(self):
        def reuse_summary():
            self.clock.advance(20)
            self.current = snapshot(files=(("orders.xlsx", 200, 11),))
            return b"<html>page built from changing inputs</html>"

        reuse = Mock(side_effect=reuse_summary)
        with TemporaryDirectory() as directory:
            output = Path(directory) / FORECAST_PAGE_NAME
            self.monitor = LiveMonitor(self.scan, self.build, clock=self.clock, output_file=output,
                                       build_from_current_summary=reuse)

            self.monitor.tick()
            self.assertEqual(self.monitor.status()["state"], "waiting")
            self.assertIsNone(self.monitor.page()[0])
            self.assertFalse(output.exists())
            self.monitor.tick()
            self.assertEqual(output.read_bytes(), self.build.return_value)
            self.build.assert_called_once_with()
            reuse.assert_called_once_with()

    def test_minute_scans_wait_for_a_stable_snapshot_and_reset_on_change(self):
        self.monitor = LiveMonitor(self.scan, self.build, clock=self.clock,
                                   scan_interval=60, stable_seconds=60)
        old = self.publish_initial()
        scans = self.scan.call_count
        self.current = snapshot(files=(("orders.xlsx", 2, 12),))
        self.tick_after(59)
        self.assertEqual(self.scan.call_count, scans)
        self.tick_after(1)
        self.current = snapshot(files=(("orders.xlsx", 3, 13),))
        self.tick_after(60)
        self.tick_after(59)
        self.assertEqual(self.monitor.page(), old)
        self.build.assert_called_once()
        self.tick_after(1)
        self.assertEqual(self.build.call_count, 2)
        self.tick_after(60)
        self.assertEqual(self.build.call_count, 2)

    def test_change_while_building_waits_another_minute(self):
        self.monitor = LiveMonitor(self.scan, self.build, clock=self.clock,
                                   scan_interval=60, stable_seconds=60)
        old = self.publish_initial()
        self.current = snapshot(files=(("orders.xlsx", 2, 12),))
        self.tick_after(60)
        def replace_input():
            self.current = snapshot(files=(("orders.xlsx", 4, 14),))
            return b"stale"
        self.build.side_effect = replace_input
        self.tick_after(60)
        self.build.side_effect = None
        self.tick_after(59)
        self.assertEqual(self.monitor.page(), old)
        self.assertEqual(self.build.call_count, 2)
        self.tick_after(1)
        self.assertEqual(self.build.call_count, 3)

    def test_probe_bypasses_deep_scan_timer_and_coalesces_changes(self):
        signal = [1]
        self.monitor = LiveMonitor(self.scan, self.build, clock=self.clock, scan_interval=60,
                                   probe=lambda:signal[0])
        self.publish_initial()
        scans = self.scan.call_count
        self.tick_after(0.5)
        self.assertEqual(self.scan.call_count, scans)
        signal[0] += 1
        self.tick_after(0.5)
        self.build.assert_called_once()
        self.current = snapshot(files=(("orders.xlsx", 200, 12),))
        signal[0] += 2
        self.tick_after(0.5)
        self.assertEqual(self.build.call_count, 2)
        self.tick_after(60)
        self.assertEqual(self.build.call_count, 2)

    def test_idle_ticks_do_not_scan_or_rebuild_until_the_poll_interval(self):
        published = self.publish_initial()
        scans = self.scan.call_count
        self.tick_after(5)
        self.tick_after(50)
        self.assertEqual(self.scan.call_count, scans)
        self.assertEqual(self.build.call_count, 1)
        self.tick_after(300)
        self.assertGreater(self.scan.call_count, scans)
        self.assertEqual(self.build.call_count, 1)
        self.assertEqual(self.monitor.page(), published)

    def test_file_addition_deletion_and_modification_rebuild_on_detection(self):
        variants = [snapshot(files=()),
                    snapshot(files=(("orders.xlsx", 101, 10),)),
                    snapshot(files=(("orders.xlsx", 100, 10), ("new.xlsx", 200, 4)))]
        for changed in variants:
            with self.subTest(files=changed.files):
                self.setUp()
                original = self.publish_initial()
                self.current = changed
                self.build.return_value = b"<html>changed</html>"
                self.tick_after(300)
                self.assertEqual(self.build.call_count, 2)
                body, revision = self.monitor.page()
                self.assertEqual(body, b"<html>changed</html>")
                self.assertNotEqual(revision, original[1])

    def test_calculation_update_alone_refreshes_immediately(self):
        self.publish_initial()
        self.current = dataclasses.replace(self.current, calculation="new-rule")
        self.tick_after(300)
        self.assertIn("后台计算代码变化", self.monitor.status()["refresh_reason"])
        self.assertEqual(self.build.call_count, 2)
        self.tick_after(300)
        self.assertEqual(self.build.call_count, 2)

    def test_calendar_day_change_rebuilds_without_file_changes(self):
        old = self.publish_initial()
        self.current = snapshot(day="2026-11-12")
        self.build.return_value = b"<html>next day</html>"
        self.tick_after(300)
        self.assertNotEqual(self.monitor.page(), old)
        self.assertEqual(self.build.call_count, 2)
        self.assertEqual(self.monitor.page()[0], b"<html>next day</html>")

    def test_new_input_interrupts_failure_backoff(self):
        self.monitor = LiveMonitor(self.scan, self.build, clock=self.clock, scan_interval=60,
                                   probe=lambda:self.current)
        self.build.side_effect = [RuntimeError("incomplete"), b"new"]
        with self.assertLogs(live_server.LOGGER, level="ERROR"):
            self.monitor.tick()
        self.tick_after(0.5)
        self.build.assert_called_once()
        self.current = snapshot(day="2026-12-01")
        self.tick_after(0.5)
        self.assertEqual(self.monitor.page()[0], b"new")

    def test_build_failure_keeps_the_old_page_and_retries_after_scan_interval(self):
        self.monitor.seed(b"<html>last good</html>")
        old = self.monitor.page()
        self.build.side_effect = [RuntimeError("test build failed"), b"<html>recovered</html>"]
        with self.assertLogs(live_server.LOGGER, level="ERROR"):
            self.monitor.tick()
        self.assertEqual(self.monitor.page(), old)
        self.assertIn("test build failed", self.monitor.status()["error"])
        self.tick_after(299)
        self.assertEqual(self.build.call_count, 1)
        self.tick_after(1)
        self.tick_after(60)
        self.assertEqual(self.build.call_count, 2)
        self.assertEqual(self.monitor.page()[0], b"<html>recovered</html>")
        self.assertNotEqual(self.monitor.page()[1], old[1])
        self.assertFalse(self.monitor.status()["error"])

    def test_scan_failure_keeps_the_old_page_and_retries(self):
        self.monitor.seed(b"<html>last good</html>")
        old = self.monitor.page()
        self.scan.side_effect = FileNotFoundError("shared inputs unavailable")
        with self.assertLogs(live_server.LOGGER, level="ERROR"):
            self.monitor.tick()
        self.assertEqual(self.monitor.page(), old)
        self.build.assert_not_called()
        self.assertIn("shared inputs unavailable", self.monitor.status()["error"])
        scans = self.scan.call_count
        self.tick_after(299)
        self.assertEqual(self.scan.call_count, scans)
        self.scan.side_effect = lambda: self.current
        self.tick_after(1)
        self.assertEqual(self.build.call_count, 1)
        self.assertEqual(self.monitor.page()[0], b"<html>fresh</html>")
        self.assertFalse(self.monitor.status()["error"])

    def test_failed_output_write_keeps_disk_page_and_revision(self):
        with TemporaryDirectory() as directory:
            output = Path(directory) / FORECAST_PAGE_NAME
            output.write_bytes(b"<html>last good</html>")
            monitor = LiveMonitor(self.scan, self.build, clock=self.clock,
                                  scan_interval=300, output_file=output)
            monitor.seed(output.read_bytes())
            old = monitor.page()
            with patch.object(live_server, "_write_text_atomic", side_effect=OSError("replace denied")), \
                 self.assertLogs(live_server.LOGGER, level="ERROR"):
                monitor.tick()
            self.assertEqual(output.read_bytes(), old[0])
            self.assertEqual(monitor.page(), old)
            self.assertIn("replace denied", monitor.status()["error"])
            self.clock.advance(300)
            monitor.tick()
            self.clock.advance(60)
            monitor.tick()
            self.assertEqual(output.read_bytes(), b"<html>fresh</html>")
            self.assertEqual(monitor.page()[0], output.read_bytes())
            self.assertNotEqual(monitor.page()[1], old[1])

    def test_inputs_changed_during_build_are_not_published(self):
        self.monitor.seed(b"<html>last good</html>")
        old = self.monitor.page()

        def build():
            self.current = snapshot(files=(("orders.xlsx", 200, 11),))
            return b"<html>built from mixed inputs</html>"

        self.build.side_effect = build
        self.monitor.tick()
        self.assertEqual(self.monitor.page(), old)
        self.assertEqual(self.build.call_count, 1)
        self.build.side_effect = None
        self.build.return_value = b"<html>stable inputs</html>"
        self.monitor.tick()
        self.assertEqual(self.build.call_count, 2)
        self.assertEqual(self.monitor.page()[0], b"<html>stable inputs</html>")

    def test_input_diagnostics_explain_workbook_and_business_date_without_paths(self):
        self.publish_initial()
        self.current = snapshot("2026-11-12", (("/private/内部车型-大定选配比例.xlsx", 95, 20),))
        self.tick_after(300)
        status = self.monitor.status()
        self.assertFalse(status["previous_result"])
        self.assertIn("业务日期", status["refresh_reason"])
        self.assertIn("2 份输入工作簿", status["refresh_reason"])
        self.assertIn("大定选配比例", status["refresh_reason"])
        self.assertNotIn("private", status["refresh_reason"])
        self.assertNotIn("内部车型", status["refresh_reason"])
        self.tick_after(60)
        self.assertTrue(self.monitor.status()["last_success_at"])
        self.assertFalse(self.monitor.status()["previous_result"])

    def test_visual_config_update_reuses_current_summary_immediately(self):
        self.current = snapshot(files=(("config.json", 1, 1),))
        reuse = Mock(return_value=b"first")
        monitor = LiveMonitor(self.scan, self.build, clock=self.clock, build_from_current_summary=reuse)
        monitor.tick()
        self.current = snapshot(files=(("config.json", 1, 2),))
        self.clock.advance(300)
        self.assertEqual(reuse.call_count, 1)
        reuse.return_value = b"second"
        monitor.tick()
        self.assertEqual(monitor.page()[0], b"second")
        self.assertEqual(monitor.status()["refresh_reason"], "预测配置变化")
        self.build.assert_not_called()

    def test_old_page_remains_readable_while_build_is_running(self):
        self.monitor.seed(b"<html>last good</html>")
        old = self.monitor.page()
        entered, release, read_finished = threading.Event(), threading.Event(), threading.Event()
        observed = []

        def build():
            entered.set()
            if not release.wait(5):
                raise TimeoutError("test did not release build")
            return b"<html>finished</html>"

        def read():
            observed.append(self.monitor.page())
            read_finished.set()

        self.build.side_effect = build
        worker = threading.Thread(target=self.monitor.tick)
        reader = threading.Thread(target=read)
        worker.start()
        try:
            self.assertTrue(entered.wait(2))
            reader.start()
            self.assertTrue(read_finished.wait(1), "HTTP readers must not wait for the generator")
            self.assertEqual(observed, [old])
        finally:
            release.set()
            worker.join(5)
            if reader.ident is not None:
                reader.join(5)
        self.assertFalse(worker.is_alive())
        self.assertEqual(self.monitor.page()[0], b"<html>finished</html>")


class ForecastHTTPTests(TestCase):
    def setUp(self):
        self.clock = FakeClock()
        self.build = Mock(return_value=b"<html>fresh page</html>")
        self.monitor = LiveMonitor(lambda: snapshot(), self.build, clock=self.clock,
                                   scan_interval=300)
        self.server = ForecastServer(("127.0.0.1", 0), self.monitor)
        self.worker = threading.Thread(target=self.server.serve_forever,
                                       kwargs={"poll_interval": .01}, daemon=True)
        self.worker.start()
        self.addCleanup(self.close_server)

    def close_server(self):
        self.server.shutdown()
        self.server.server_close()
        self.worker.join(3)

    def get(self, target):
        connection = http.client.HTTPConnection(*self.server.server_address, timeout=3)
        try:
            connection.request("GET", target)
            response = connection.getresponse()
            return response.status, dict(response.getheaders()), response.read()
        finally:
            connection.close()

    def test_reload_uses_current_templates_and_published_data_without_building(self):
        with TemporaryDirectory() as directory:
            templates = Path(directory) / "templates"
            shutil.copytree(live_server.CLIENT_PATH.parent, templates)
            self.server.source_page = live_server.SourcePage(templates)
            self.server.public_prefix = "/forecast/"
            payloads = (b'<script>window.DASHBOARD_DATA_B64="eA==";</script>'
                        b'<script>window.DASHBOARD_BLOCKS_B64={"sample":"eQ=="};</script>')
            self.monitor.seed(payloads)
            initial = self.get("/forecast/")[2]
            self.assertIn(b"function renderWorkspacePage(", initial)
            self.assertNotIn(b"function renderChannelPanel(", initial)
            self.assertNotIn(b".channel-history-grid", initial)
            self.assertNotIn(b"@endlegacy", initial)
            css = templates / "forecast-navigation.css"
            css.write_text(css.read_text(encoding="utf-8") + "/* edited-source-css */", encoding="utf-8")
            changed = self.get("/forecast/")[2]
            self.assertNotIn(b"edited-source-css", initial)
            self.assertIn(b"edited-source-css", changed)
            self.assertIn(b'window.DASHBOARD_BLOCKS_B64={"sample":"eQ=="};', changed)
            self.assertEqual(self.monitor.page()[0], payloads)
            self.assertEqual(json.loads(self.get("/forecast/api/status")[2])["revision"],
                             hashlib.sha256(payloads).hexdigest())
            css.unlink()
            with self.assertLogs(live_server.LOGGER, level="WARNING"):
                self.assertEqual(self.get("/forecast/")[2], changed)
            self.build.assert_not_called()

    def test_root_and_encoded_forecast_route_serve_the_published_page(self):
        self.monitor.seed(b"<!doctype html><html><body>published forecast</body></html>")
        pages = []
        for target in ("/", "/" + quote(FORECAST_PAGE_NAME) + "?subject=test&forecastStage=launch"):
            with self.subTest(target=target):
                status, headers, body = self.get(target)
                self.assertEqual(status, 200)
                self.assertIn("text/html", headers.get("Content-Type", ""))
                self.assertIn(b"published forecast", body)
                self.assertEqual(body.count(b'src="__forecast_live.js"'), 1)
                self.assertIn(('data-revision="' + self.monitor.page()[1] + '"').encode(), body)
                self.assertRegex(body, rb'<script[^>]*src="__forecast_live.js"[^>]*\bdefer\b')
                self.assertEqual(headers.get("Cache-Control"), "no-store")
                pages.append(body)
        self.assertEqual(pages[0], pages[1])
        self.build.assert_not_called()

    def test_pending_campaign_is_public_and_retries_without_exposing_exception_details(self):
        self.monitor.scan = Mock(side_effect=CampaignNotPublished("private path"))
        self.monitor.tick()
        status = json.loads(self.get("/api/status")[2])
        self.assertEqual(status["state"], "awaiting_publication")
        self.assertEqual(status["refresh_reason"], CampaignNotPublished.message)
        self.assertEqual(status["error"], "")
        self.assertNotIn("private path", json.dumps(status))
        self.assertIn(CampaignNotPublished.message.encode(), self.get("/")[2])
        self.assertEqual(self.get("/readyz")[0], 503)
        self.monitor.scan = lambda: snapshot()
        self.clock.advance(self.monitor.scan_interval)
        self.monitor.tick()
        self.assertNotEqual(self.monitor.status()["state"], "awaiting_publication")

    def test_unbuilt_page_waits_while_readiness_distinguishes_missing_data(self):
        status, _, waiting = self.get("/")
        self.assertEqual(status, 200)
        self.assertIn("正在生成销量预测", waiting.decode("utf-8"))
        self.assertIn(b"setTimeout(()=>location.reload(),15000)", waiting)
        self.assertEqual(self.get("/healthz")[0], 200)
        self.assertFalse(json.loads(self.get("/healthz")[2])["ready"])
        self.assertEqual(self.get("/readyz")[0], 503)
        status, headers, body = self.get("/api/status")
        self.assertEqual(status, 200)
        self.assertIn("application/json", headers.get("Content-Type", ""))
        self.assertEqual(headers.get("Cache-Control"), "no-store")
        result = json.loads(body)
        for key in ("state", "revision", "error"):
            self.assertIn(key, result)
        self.assertEqual(result["revision"], self.monitor.page()[1])
        self.build.assert_not_called()

    def test_initial_generation_failure_is_visible_without_disclosing_backend_details(self):
        self.server.public_prefix = "/forecast/"
        self.monitor._set_state("error", "fixture backend path")
        status, _, body = self.get("/forecast/")

        self.assertEqual(status, 200)
        self.assertIn("销量预测生成失败", body.decode("utf-8"))
        self.assertIn(b"setTimeout(()=>location.reload(),15000)", body)
        self.assertNotIn(b"fixture backend path", body)

    def test_previous_page_remains_available_until_the_new_version_publishes(self):
        self.server.public_prefix = "/forecast/"
        self.monitor.seed(b"<html><body>previous publication</body></html>", previous=True)
        initial = json.loads(self.get("/forecast/api/status")[2])
        self.assertTrue(initial["previous_result"])
        body = self.get("/forecast/")[2]
        self.assertIn(b"previous publication", body)
        self.assertIn(b'data-previous-result="true"', body)
        self.assertIn(b'src="__forecast_live.js"', body)

        self.build.assert_not_called()
        self.assertTrue(json.loads(self.get("/forecast/api/status")[2])["previous_result"])
        self.monitor.tick()
        self.build.assert_called_once_with()
        current = json.loads(self.get("/forecast/api/status")[2])
        self.assertFalse(current["previous_result"])
        self.assertNotEqual(current["revision"], initial["revision"])
        body = self.get("/forecast/")[2]
        self.assertIn(b"fresh page", body)
        self.assertNotIn(b"data-previous-result", body)

    def test_status_api_revision_changes_only_after_successful_publication(self):
        self.monitor.seed(b"<html>last good</html>")
        old = json.loads(self.get("/api/status")[2])["revision"]
        self.build.side_effect = RuntimeError("fixture failure")
        with self.assertLogs(live_server.LOGGER, level="ERROR"):
            self.monitor.tick()
        failed = json.loads(self.get("/api/status")[2])
        self.assertEqual(failed["revision"], old)
        self.assertIn(b"last good", self.get("/")[2])
        self.build.side_effect = None
        self.clock.advance(300)
        self.monitor.tick()
        self.clock.advance(60)
        self.monitor.tick()
        self.assertNotEqual(json.loads(self.get("/api/status")[2])["revision"], old)
        self.assertIn(b"fresh page", self.get("/")[2])

    def test_sandbox_date_serves_only_selected_archive_or_read_only_replay(self):
        self.monitor.seed(b"<html><head></head><body>current</body></html>")
        with TemporaryDirectory() as folder:
            self.monitor.slices_dir = Path(folder)
            (Path(folder) / "2026-01-01.html").write_bytes(b"<head></head>archived")
            self.server.replay = Mock(return_value=b"<head></head>rebuilt")
            self.assertEqual(json.loads(self.get("/api/slices")[2]), ["2026-01-01"])
            status, _, page = self.get("/?sandbox=1&slice=2026-01-01")
            self.assertEqual(status, 200)
            self.assertIn(b"archived", page)
            self.assertNotIn(b"__forecast_live.js", page)
            self.assertNotIn(b"forecast-import-api", page)
            self.assertEqual(self.get("/?sandbox=1&slice=2026-01-02")[0], 404)
            self.assertEqual(self.get("/?sandbox=1&replay=invalid")[0], 400)
            self.assertIn(b"rebuilt", self.get("/?sandbox=1&replay=2026-01-02")[2])
            self.server.replay.assert_called_once_with("2026-01-02")
            self.assertIn(b"current", self.get("/")[2])

    def test_live_client_is_served_as_javascript(self):
        status, headers, body = self.get("/__forecast_live.js")
        self.assertEqual(status, 200)
        self.assertIn("javascript", headers.get("Content-Type", ""))
        self.assertTrue(body.strip())
        self.build.assert_not_called()

    def test_session_mount_survives_script_status_and_redirect(self):
        self.server.public_prefix = "/forecast/"
        self.monitor.seed(b"<html><head></head><body>published</body></html>")
        outer = "https://portal.test/hima-apps/session/forecast/"
        for target in ("/", "/forecast/"):
            status, _, body = self.get(target)
            self.assertEqual(status, 200)
            script = body.split(b'<script src="', 1)[1].split(b'"', 1)[0].decode()
            self.assertEqual(urljoin(outer, script), outer + "__forecast_live.js")
            self.assertEqual(urljoin(urljoin(outer, script), "api/status"), outer + "api/status")
        redirect = self.get("/forecast?subject=test")[1]["Location"]
        self.assertEqual(urljoin(outer.rstrip("/"), redirect), outer + "?subject=test")

    def test_storage_scope_is_per_response_not_cached_or_an_admin_grant(self):
        self.server.public_prefix = "/forecast/"
        original = b"<html><head></head><body>published</body></html>"
        self.monitor.seed(original)
        for target in ("/", "/forecast/?sandbox=1"):
            for scope in ("a" * 64, "b" * 64, "invalid"):
                connection = http.client.HTTPConnection(*self.server.server_address, timeout=3)
                try:
                    connection.request("GET", target, headers={"X-PlanHub-Forecast-Storage": scope})
                    response = connection.getresponse()
                    body = response.read()
                    self.assertEqual(response.status, 200)
                    self.assertEqual(int(response.getheader("Content-Length")), len(body))
                finally:
                    connection.close()
                if scope == "invalid":
                    self.assertNotIn(b"forecast-storage-scope", body)
                else:
                    self.assertIn(f'name="forecast-storage-scope" content="{scope}"'.encode(), body)
                self.assertNotIn(b'data-admin="1"', body)
                self.assertEqual(self.monitor.page()[0], original)
                self.assertNotIn(b"forecast-storage-scope", self.get(target)[2])

    def test_public_prefix_keeps_script_status_assets_and_head_scoped(self):
        self.server.public_prefix = "/forecast/"
        self.monitor.seed(b"<html><body>published</body></html>")
        for target in ("/", "/forecast/"):
            status, headers, body = self.get(target)
            self.assertEqual(status, 200)
            self.assertIn(b'src="__forecast_live.js"', body)
            self.assertNotIn("X-Frame-Options", headers)
            self.assertNotIn("frame-ancestors", headers.get("Content-Security-Policy", ""))
        self.assertEqual(self.get("/forecast/__forecast_live.js")[0], 200)
        self.assertEqual(json.loads(self.get("/forecast/api/status")[2])["revision"], self.monitor.page()[1])
        self.assertEqual(self.get("/forecast/readyz")[0], 200)
        self.monitor._set_state("error", "fixture failure")
        self.assertEqual(self.get("/forecast/healthz")[0], 200)
        self.assertEqual(self.get("/forecast/readyz")[0], 503)
        self.assertNotIn(b"fixture failure", self.get("/forecast/healthz")[2])
        self.assertEqual(self.get("/forecast?x=1")[:2][0], 308)
        self.assertEqual(self.get("/forecast?x=1")[1]["Location"], "forecast/?x=1")
        self.assertEqual(self.get("/another/api/status")[0], 404)
        connection = http.client.HTTPConnection(*self.server.server_address, timeout=3)
        try:
            connection.request("HEAD", "/forecast/healthz")
            response = connection.getresponse()
            self.assertEqual(response.status, 200)
            self.assertEqual(response.read(), b"")
        finally:
            connection.close()
        with TemporaryDirectory() as folder:
            self.server.asset_dir = Path(folder)
            asset = "raw-" + "a" * 64 + ".js"
            (Path(folder) / asset).write_bytes(b"fixture asset")
            self.assertEqual(self.get("/forecast/forecast_assets/" + asset)[2], b"fixture asset")
            self.assertEqual(self.get("/forecast/forecast_assets/../secret.json")[0], 404)
        for prefix in ('//evil/', '/forecast/../', '/x?y', '/x"bad', 'forecast'):
            with self.assertRaises(ValueError):
                live_server.normalize_prefix(prefix)

    def test_unlisted_files_and_traversal_paths_are_not_served(self):
        self.monitor.seed(b"<html>page</html>")
        for target in ("/config.json", "/orders.xlsx", "/.git/config",
                       "/..%2fconfig.json", "/%2e%2e/%2e%2e/secret", "/unknown"):
            with self.subTest(target=target):
                self.assertEqual(self.get(target)[0], 404)


@skipUnless(shutil.which("node"), "Node.js required")
class LiveClientTests(TestCase):
    def run_client(self, scenario):
        harness = r"""
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(process.argv[1], 'utf8');
const flush = () => new Promise(resolve => setImmediate(resolve));
const reply = (revision, ok=true, status={}) => ({ok, json:async () => ({revision, ...status})});
function client(initial, hidden=false, previous=false) {
  const queue = [initial], requests = [], handlers = new Map(), labels = [];
  const toolbar = {append: label => labels.push(label)};
  const document = {
    hidden, currentScript:{src:'https://portal.test/hima-apps/session/forecast/__forecast_live.js',
      dataset:{revision:'published', previousResult:previous ? 'true' : undefined}},
    addEventListener:(name, callback) => handlers.set(name, callback),
    head:{append() {}},
    querySelector:selector => selector === '.topbar' ? toolbar : null,
    createElement:() => ({textContent:'', style:{}, setAttribute() {}, remove() {
      labels.splice(labels.indexOf(this), 1);
    }})
  };
  let poll, interval, reloads=0, unexpected=0;
  vm.runInNewContext(source, {
    document, URL,
    location:{reload:() => {reloads += 1}},
    setInterval:(callback, milliseconds) => {poll=callback;interval=milliseconds;return 1},
    fetch:async (url, options) => {
      requests.push({url, options});
      if (!queue.length) {unexpected += 1;throw Error('unexpected request')}
      const response = queue.shift();
      if (response instanceof Error) throw response;
      return response;
    }
  }, {filename:process.argv[1]});
  return {document, queue, requests, handlers, labels,
    poll:() => poll(),
    get reloads() {return reloads},
    get interval() {return interval},
    verifyRequests() {
      assert.equal(unexpected,0);
      for (const request of requests) {
        assert.equal(request.url,'https://portal.test/hima-apps/session/forecast/api/status');
        assert.equal(request.options.cache,'no-store');
      }
    }
  };
}
"""
        script = harness + "\n(async () => {\n" + scenario + "\n})().catch(error => {console.error(error);process.exitCode=1});"
        result = subprocess.run([shutil.which("node"), "-e", script, str(live_server.CLIENT_PATH)],
                                capture_output=True, text=True, encoding="utf-8", timeout=10)
        self.assertEqual(result.returncode, 0, result.stderr or result.stdout)

    def test_new_published_revision_reloads_the_page(self):
        self.run_client("""
const current = client(reply('published'));
await flush();
assert.equal(current.requests.length,1);
assert.equal(current.reloads,0);
current.queue.push(reply('new-publication'));
await current.poll();
assert.equal(current.reloads,1);
assert.equal(current.requests.length,2);
current.verifyRequests();
""")

    def test_open_dialog_defers_reload_until_edit_is_complete(self):
        self.run_client("""
const current = client(reply('published'));
await flush();
current.document.querySelector = selector => selector.includes('dialog[open]') ? {} : null;
current.queue.push(reply('new-page'));
await current.poll();
assert.equal(current.reloads,0);
current.document.querySelector = () => null;
current.queue.push(reply('new-page'));
await current.poll();
assert.equal(current.reloads,1);
""")

    def test_same_or_empty_revision_keeps_the_current_page(self):
        self.run_client("""
const current = client(reply('published'));
await flush();
assert.equal(current.interval,15000);
for (const revision of ['published','',null]) {
  current.queue.push(reply(revision));
  await current.poll();
}
assert.equal(current.requests.length,4);
assert.equal(current.reloads,0);
current.verifyRequests();
""")

    def test_previous_result_notice_follows_refresh_state_without_reloading_the_same_revision(self):
        self.run_client("""
const previous = previous_result => reply('published', true, {previous_result, state: 'waiting'});
const current = client(previous(true), false, true);
assert.match(current.labels[0].textContent,/后台数据刷新中/);
await flush();
assert.equal(current.labels.length,1);
current.queue.push(reply('published', true, {previous_result: true, state: 'error'}));
await current.poll();
assert.match(current.labels[0].textContent,/后台数据刷新失败.*重试/);
current.queue.push(reply('published', true, {previous_result: true, state: 'awaiting_publication'}));
await current.poll();
assert.match(current.labels[0].textContent,/等待小订与首销首次发布/);
current.queue.push(reply('published', true, {previous_result: false, state: 'ready'}));
await current.poll();
assert.equal(current.labels.length,0);
assert.equal(current.reloads,0);
current.verifyRequests();
""")

    def test_network_http_and_invalid_json_failures_keep_page_and_allow_retry(self):
        self.run_client("""
const current = client(new Error('local server temporarily unavailable'));
await flush();
assert.equal(current.reloads,0);
current.queue.push(reply('new-publication',false));
await current.poll();
assert.equal(current.reloads,0);
current.queue.push({ok:true,json:async () => {throw new SyntaxError('invalid status')}});
await current.poll();
assert.equal(current.reloads,0);
current.queue.push(reply('new-publication'));
await current.poll();
assert.equal(current.reloads,1);
assert.equal(current.requests.length,4);
current.verifyRequests();
""")

    def test_hidden_page_defers_polling_and_checks_on_becoming_visible(self):
        self.run_client("""
const current = client(reply('new-publication'),true);
await flush();
assert.equal(current.requests.length,0);
assert.equal(current.reloads,0);
await current.poll();
await current.handlers.get('visibilitychange')();
assert.equal(current.requests.length,0);
current.document.hidden=false;
await current.handlers.get('visibilitychange')();
assert.equal(current.requests.length,1);
assert.equal(current.reloads,1);
current.verifyRequests();
""")


class ForcedSummaryRefreshTests(TestCase):
    def test_force_refresh_flag_is_forwarded_to_the_summary_process(self):
        import main as generator

        with TemporaryDirectory() as directory:
            root = Path(directory)
            summary = root / FORECAST_SUMMARY_NAME
            for force in (False, True):
                with self.subTest(force=force), \
                     patch.object(generator, "forecast_summary_path", return_value=summary), \
                     patch.object(generator.subprocess, "Popen") as spawn:
                    process = MagicMock()
                    process.stdout = []
                    process.wait.return_value = 0
                    spawn.return_value.__enter__.return_value = process
                    generator.refresh_sales_forecast_data({
                        "refresh_sales_forecast_data_before_build": True,
                        "force_sales_forecast_data_refresh": force,
                    }, root / "inputs")
                    spawn.assert_called_once()
                    command = spawn.call_args.args[0]
                    self.assertEqual(command.count("--force"), int(force))
                    self.assertEqual(command[command.index("--orders") + 1], str((root / "inputs").resolve()))
                    self.assertEqual(command[command.index("--output") + 1], str(summary.resolve()))

    def test_dynamic_generator_distinguishes_startup_reuse_from_forced_refresh(self):
        import server as entry

        with TemporaryDirectory() as directory:
            root = Path(directory)
            live_dir = root / "dynamic"
            rendered = b"<html>generated page</html>"

            def generate(command, *, cwd):
                output = Path(command[command.index("--output") + 1])
                output.parent.mkdir(parents=True, exist_ok=True)
                output.write_bytes(rendered)
                return SimpleNamespace(returncode=0)

            with patch.object(entry.subprocess, "run", side_effect=generate) as run:
                self.assertEqual(entry.build_page(root / "orders", live_dir, reuse_summary_only=True), rendered)
                self.assertEqual(entry.build_page(root / "orders", live_dir), rendered)
            self.assertIn("--reuse-summary-only", run.call_args_list[0].args[0])
            self.assertNotIn("--force-refresh", run.call_args_list[0].args[0])
            self.assertIn("--force-refresh", run.call_args_list[1].args[0])
            self.assertNotIn("--reuse-summary-only", run.call_args_list[1].args[0])

            self.assertEqual(list(live_dir.glob(".build-*")), [])
            # An unavailable summary must enter the wait.
            with patch.object(entry.subprocess, "run", return_value=SimpleNamespace(returncode=3)):
                self.assertIsNone(entry.build_page(root / "orders", live_dir, reuse_summary_only=True))
                with self.assertRaises(RuntimeError):
                    entry.build_page(root / "orders", live_dir)
            with patch.object(entry.subprocess, "run", return_value=SimpleNamespace(returncode=1)):
                with self.assertRaises(RuntimeError):
                    entry.build_page(root / "orders", live_dir, reuse_summary_only=True)
            self.assertEqual(list(live_dir.glob(".build-*")), [])


class StartupReuseTests(TestCase):
    def conflict(self, existing, *, no_open=False):
        import server as entry

        with TemporaryDirectory() as directory, ExitStack() as stack:
            root = Path(directory)
            args = SimpleNamespace(host="0.0.0.0", port=8780, input=root / "orders",
                                   no_open=no_open, data_dir=None, public_prefix="/")
            stack.enter_context(patch.object(entry, "PROJECT_ROOT", root / "project"))
            stack.enter_context(patch.object(entry, "parse_args", return_value=args))
            stack.enter_context(patch.object(entry, "runtime_revision", return_value="new-runtime"))
            stack.enter_context(patch.object(entry, "page_revision", return_value="new-page-version"))
            stack.enter_context(patch.object(entry, "dynamic_output_directory", return_value=root / "dynamic"))
            stack.enter_context(patch.object(entry, "orders_input_directory", return_value=root / "shared-orders"))
            stack.enter_context(patch.object(entry, "LiveMonitor"))
            stack.enter_context(patch.object(entry.logging, "basicConfig"))
            stack.enter_context(patch.object(entry.logging, "FileHandler"))
            constructor = stack.enter_context(patch.object(entry, "ForecastServer", side_effect=OSError("address in use")))
            browser = stack.enter_context(patch.object(entry.webbrowser, "open"))
            threads = stack.enter_context(patch.object(entry.threading, "Thread"))
            processes = stack.enter_context(patch.object(entry.subprocess, "run"))
            kill = stack.enter_context(patch.object(entry.os, "kill"))

            def probe(*unused_args, **unused_kwargs):
                if isinstance(existing, Exception):
                    raise existing
                if existing == "invalid-json":
                    return io.BytesIO(b"not status JSON")
                # Ask the actual startup call for its computed identity; never
                # duplicate the production hash or its configuration inputs.
                instance = constructor.call_args.args[3]
                status = {"app": "sales-forecast-live", "instance": instance}
                if existing == "different-instance":
                    status["instance"] = instance + "-other-version-or-config"
                elif existing == "other-app":
                    status["app"] = "another-local-service"
                return io.BytesIO(json.dumps(status).encode("utf-8"))

            lookup = stack.enter_context(patch.object(entry, "urlopen", side_effect=probe))
            with self.assertLogs(entry.LOGGER, level="INFO") as captured:
                result = entry.main()
            constructor.assert_called_once()
            lookup.assert_called_once_with("http://127.0.0.1:8780/api/status", timeout=2)
            threads.assert_not_called()
            processes.assert_not_called()
            kill.assert_not_called()
            if existing == "same-instance" and not no_open:
                browser.assert_called_once_with("http://127.0.0.1:8780")
            else:
                browser.assert_not_called()
            return result, captured.records

    def test_same_app_and_instance_reuses_existing_service(self):
        for no_open in (False, True):
            with self.subTest(no_open=no_open):
                result, records = self.conflict("same-instance", no_open=no_open)
                self.assertEqual(result, 0)
                self.assertFalse(any(record.levelname == "ERROR" for record in records))

    def test_same_app_with_other_instance_requires_stopping_the_old_window(self):
        result, records = self.conflict("different-instance")
        self.assertEqual(result, 1)
        errors = "\n".join(record.getMessage() for record in records if record.levelname == "ERROR")
        self.assertIn("版本或运行配置不同", errors)
        self.assertIn("Ctrl+C", errors)
        self.assertIn("窗口", errors)

    def test_other_application_is_not_reused_even_with_matching_instance(self):
        result, records = self.conflict("other-app")
        self.assertEqual(result, 1)
        errors = "\n".join(record.getMessage() for record in records if record.levelname == "ERROR")
        self.assertIn("端口", errors)
        self.assertIn("8780", errors)
        self.assertNotIn("版本或运行配置不同", errors)

    def test_failed_status_probe_keeps_the_original_port_error(self):
        for failure in (URLError("service cannot be probed"), "invalid-json"):
            with self.subTest(failure=str(failure)):
                result, records = self.conflict(failure)
                self.assertEqual(result, 1)
                errors = "\n".join(record.getMessage() for record in records if record.levelname == "ERROR")
                self.assertIn("端口", errors)
                self.assertIn("8780", errors)
                self.assertNotIn("版本或运行配置不同", errors)
