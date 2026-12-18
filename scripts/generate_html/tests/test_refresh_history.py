"""Refresh history belongs in the private log, including non-publishing attempts."""
from dataclasses import replace
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import Mock

from core import live_server
from core.live_server import InputSnapshot, LiveMonitor


class RefreshHistoryTests(TestCase):
    def setUp(self):
        work = TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.root = Path(work.name)
        self.excel = self.root / "汇总.xlsx"
        self.db = self.root / "sales-summary.sqlite3"
        self.excel.write_bytes(b"summary")
        self.db.write_bytes(b"data")
        self.order = str(self.root / "订单 2026.xlsx")
        self.snapshot = InputSnapshot("2026-12-17", (
            (self.order, 100, 1_800_000_000_000_000_001),
            ("campaigns.sqlite3", 24, 110),
            ("config.json", 33, 210),
        ), "code-old")
        self.now = 0
        self.build = Mock(return_value=b"full page")
        self.reuse = Mock(return_value=b"rendered page")
        self.monitor = self.start()
        self.monitor.tick()

    def start(self, version="app1"):
        return LiveMonitor(lambda: self.snapshot, self.build, clock=lambda: self.now,
                           cache_files=(self.excel, self.db), service_version=version,
                           output_file=self.root / "forecast.html", build_from_current_summary=self.reuse)

    def advance(self, seconds=60):
        self.now += seconds
        self.monitor.tick()

    def history(self, ticks=2):
        with self.assertLogs(live_server.LOGGER, level="INFO") as log:
            for _ in range(ticks):
                self.advance()
        return [entry.getMessage() for entry in log.records if "[刷新历史]" in entry.getMessage()]

    def test_mtime_only_update_reports_exact_times_and_idle_scans_are_silent(self):
        self.snapshot = replace(self.snapshot, files=(
            (self.order, 100, 1_800_000_000_000_000_002), *self.snapshot.files[1:]))
        records = self.history()
        self.assertEqual(len({line.split(" | ")[0] for line in records}), 1)
        change = next(line for line in records if "文件=" in line)
        self.assertIn(self.order, change)
        self.assertEqual(change.count("大小=100字节"), 2)
        self.assertIn(".000000001", change)
        self.assertIn(".000000002", change)
        self.assertIn("结果=成功", records[-1])
        self.assertIn("Excel=重新生成 | SQLite=重新生成 | HTML=重新生成并发布", records[-1])
        self.assertNotIn(self.order, self.monitor.status()["refresh_reason"])
        with self.assertNoLogs(live_server.LOGGER, level="INFO"):
            self.advance(600)
        self.build.assert_called_once()

    def test_added_deleted_and_published_edition_reported_with_code_and_day(self):
        self.snapshot = InputSnapshot("2026-12-18", (("新表.xlsx", 1000, 20),
                                      ("campaigns.sqlite3", 25, 120), self.snapshot.files[2]), "code-new")
        lines = "\n".join(self.history())
        for detail in ("订单 2026.xlsx | 操作=移除", "新表.xlsx | 操作=新增", "之前=发布版本=v24",
                       "之后=发布版本=v25", "业务日期由 2026-12-17 变为 2026-12-18", "code-old → code-new"):
            self.assertIn(detail, lines)

    def test_config_only_reuses_both_artifacts_and_rejection_falls_back(self):
        for digest, reuse in ((211, b"html"), (212, None)):
            self.snapshot = replace(self.snapshot, files=(*self.snapshot.files[:2], ("config.json", 33, digest)))
            self.reuse.return_value = reuse
            lines = self.history()
            self.assertIn("预测配置变化", lines[-1])
            self.assertIn("配置及权重摘要", "\n".join(lines))
            if reuse:
                self.assertIn("Excel=复用 | SQLite=复用 | HTML=重新生成并发布", lines[-1])
            else:
                self.assertIn("未通过复用检查", "\n".join(lines))
                self.assertIn("Excel=重新生成", lines[-1])

    def test_restart_and_artifact_changes_are_traceable(self):
        self.monitor = self.start()
        self.assertTrue(self.monitor.restore())
        resumed = self.history(1)[-1]
        self.assertIn("触发=服务重启", resumed)
        self.assertIn("结果=复用上次页面", resumed)
        self.assertIn("HTML=复用", resumed)
        self.monitor = self.start("app2")
        self.assertTrue(self.monitor.restore())
        self.assertIn("程序版本变化", self.history(1)[-1])
        self.db.write_bytes(b"updated data")
        self.monitor = self.start("app2")
        self.assertTrue(self.monitor.restore())
        lines = self.history(1)
        changed = next(line for line in lines if "sales-summary.sqlite3" in line)
        self.assertIn("之前=大小=4字节", changed)
        self.assertIn("之后=大小=12字节", changed)
        self.assertIn("共享销量汇总已变化", lines[-1])
        self.build.assert_not_called()

    def test_renderer_failure_records_changed_files_and_retry_separately(self):
        def failed():
            self.excel.write_bytes(b"new workbook")
            raise RuntimeError("renderer failed")
        self.snapshot = replace(self.snapshot, day="2026-12-18")
        self.build.side_effect = failed
        failed_lines = self.history()
        self.assertIn("结果=失败", failed_lines[-1])
        self.assertIn("renderer failed", failed_lines[-1])
        self.assertIn("Excel=文件有变化 | SQLite=未更新 | HTML=未发布", failed_lines[-1])
        self.build.side_effect = None
        recovered = self.history()
        self.assertIn("失败重试=是", recovered[-1])
        self.assertIn("结果=成功", recovered[-1])
        self.assertNotEqual(failed_lines[-1].split(" | ")[0], recovered[-1].split(" | ")[0])

    def test_input_reverted_during_wait_or_changed_during_render(self):
        original = self.snapshot
        self.snapshot = replace(self.snapshot, day="2026-12-18")
        self.advance()
        self.snapshot = original
        self.assertIn("取消刷新", self.history(1)[-1])
        self.build.assert_not_called()

        def concurrent_change():
            self.snapshot = replace(self.snapshot, day="2026-12-19")
            return b"discarded"
        self.snapshot = replace(original, day="2026-12-18")
        self.build.side_effect = concurrent_change
        lines = self.history()
        self.assertTrue(any("放弃本次页面" in s and "HTML=已生成未发布" in s for s in lines))
        self.assertEqual(self.monitor.page()[0], b"rendered page")
        self.build.side_effect = None
        self.assertIn("结果=成功", self.history(1)[-1])
