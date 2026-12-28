"""Read-only access to published backtests through the dynamic forecast server."""

from datetime import datetime
from http.client import HTTPConnection
import json
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch
from urllib.parse import quote

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from core import live_server
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'backtest'))
from report_job import ReportJob


class ReportRouteTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.project = Path(directory.name).resolve()
        self.report = self.project / "analysis_outputs" / "预测回测"
        root = patch.object(live_server, "PROJECT_ROOT", self.project)
        root.start()
        self.addCleanup(root.stop)
        server = live_server.ForecastServer(("127.0.0.1", 0), None, public_prefix="/forecast/")
        self.server = server
        self.address = server.server_address
        self.addCleanup(server.server_close)
        thread = threading.Thread(target=server.serve_forever, args=(0.01,), daemon=True)
        thread.start()
        self.addCleanup(thread.join, 2)
        self.addCleanup(server.shutdown)

    def request(self, path, method="GET", headers=None):
        client = HTTPConnection(*self.address, timeout=4)
        try:
            client.request(method, quote(path, safe="/?=&%"), headers=headers or {})
            response = client.getresponse()
            return response.status, response.headers, response.read()
        finally:
            client.close()

    def test_prefix_redirect_report_and_head(self):
        self.report.mkdir(parents=True)
        data = "<title>回测</title>".encode("utf-8")
        (self.report / "回测报告.html").write_bytes(data)
        for base in ("/forecast/backtest", "/backtest"):
            with self.subTest(base=base):
                status, headers, _ = self.request(base + "?stage=launch")
                self.assertEqual(status, 308)
                self.assertEqual(headers["Location"], "backtest/?stage=launch")
                for method in ("GET", "HEAD"):
                    status, headers, body = self.request(base + "/?stage=launch", method)
                    self.assertEqual(status, 200)
                    self.assertEqual(headers["Content-Type"], "text/html; charset=utf-8")
                    self.assertEqual(headers["Cache-Control"], "no-store")
                    self.assertEqual(int(headers["Content-Length"]), len(data))
                    self.assertEqual(body, data if method == "GET" else b"")

    def test_private_plan_scope_and_post_only(self):
        self.report.mkdir(parents=True)
        index = self.report / '回测报告.html'
        original = b'<html><head></head><body>shared</body></html>'
        index.write_bytes(original)
        job = self.server.report_job = ReportJob(index, plans_path=self.project / 'plans.sqlite3')
        scope = 'a' * 64
        headers = {'X-PlanHub-Forecast-Storage': scope, 'Content-Type': 'application/json',
                   'X-Forecast-Report': 'plans'}
        for base in ('/', '/forecast/'):
            status, _, body = self.request(base + 'backtest/', headers=headers)
            self.assertEqual(status, 200)
            self.assertIn(scope.encode(), body)
            self.assertEqual(self.request(base + 'backtest/')[2], original)
            self.assertEqual(index.read_bytes(), original)
            for expected, other in ((403, 'b' * 64), (200, scope)):
                data = dict(action='list', token='f' * 64, scope=other)
                client = HTTPConnection(*self.address, timeout=4)
                try:
                    client.request('POST', base+'api/backtest', body=json.dumps(data), headers=headers)
                    response = client.getresponse()
                    self.assertEqual(response.status, expected)
                    self.assertNotIn(data['token'].encode(), response.read())
                finally:
                    client.close()
        self.assertFalse(job.plans.path.exists())

    def test_missing_report_does_not_create_files(self):
        status, headers, body = self.request("/forecast/backtest/")
        self.assertEqual(status, 404)
        self.assertIn("暂无历史预测回测报告", body.decode())
        self.assertIn('href="../"', body.decode())
        self.assertEqual(self.request("/backtest/回测明细.csv")[0], 404)
        self.assertFalse(self.report.parent.exists())

    def test_missing_report_can_be_built_once_from_portal_without_affecting_downloads(self):
        job = self.server.report_job = ReportJob(self.report / '回测报告.html')
        self.addCleanup(job.close)
        start = {'X-Forecast-Report': 'start'}
        with patch('report_job.subprocess.Popen') as launch, patch.object(job, '_watch'):
            for prefix in ('/forecast/', '/'):
                path = prefix + 'backtest/'
                api = prefix + 'api/backtest'
                self.assertEqual(self.request(path, 'HEAD')[0], 404)
                self.assertEqual(self.request(path + '回测明细.csv')[0], 404)
                status, headers, body = self.request(path + '?section=tuning')
                self.assertEqual((status, headers['Cache-Control']), (202, 'no-store'))
                self.assertIn(b'../api/backtest', body)
                self.assertEqual(self.request(api, 'POST')[0], 403)
                self.assertEqual(self.request(api, 'POST', {**start, 'Sec-Fetch-Site': 'cross-site'})[0], 403)
                self.assertEqual(json.loads(self.request(api)[2])['state'], 'idle')
            launch.assert_not_called()
            for api in ('/forecast/api/backtest', '/api/backtest'):
                self.assertEqual(json.loads(self.request(api, 'POST', start)[2])['state'], 'building')
            launch.assert_called_once()
            self.assertIn('--if-missing', launch.call_args.args[0])
            self.report.mkdir(parents=True)
            job.report.write_bytes(b'complete')
            self.assertEqual(json.loads(self.request(api, 'POST', start)[2])['state'], 'ready')
            self.assertEqual(self.request('/forecast/backtest/?section=overview')[2], b'complete')
            launch.assert_called_once()

    def test_node_path_does_not_mask_the_report_failure(self):
        from io import StringIO
        from unittest.mock import MagicMock
        job = ReportJob(self.report / '回测报告.html')
        for error, expected in (
                ("code: 'ERR_STRING_TOO_LONG'", '回测数据超过单次处理的长度上限'),
                ("Error: 回测输入分块读取失败 pool-0", '回测方案输入读取失败'),
                ('Error: browserType.launch: Executable not found', '回测浏览器环境不可用'),
                ("Error: Cannot find module 'playwright'", '回测浏览器环境不可用'),
                ('回测发布重试超时，步骤=批次目录改名，WinError 5', '回测发布超时，文件被占用或访问被拒绝'),
                ('Error: unrelated', '回测报告生成失败')):
            with self.subTest(error=error), self.assertLogs('report_job', 'ERROR'):
                process = MagicMock(returncode=1)
                process.stdout = StringIO(error+'\nCalledProcessError: /playwright/driver/node.exe verify.js\n')
                job._watch(process)
                self.assertEqual(job.status()['message'], expected)

    def test_failed_report_job_is_logged_and_requires_explicit_retry(self):
        job = self.server.report_job = ReportJob(self.report / '回测报告.html')
        self.addCleanup(job.close)
        with patch('report_job.subprocess.Popen', side_effect=OSError('private path')) as launch:
            with self.assertLogs('report_job', 'ERROR') as logs:
                for action in ('start', 'start', 'retry'):
                    _, _, body = self.request('/forecast/api/backtest', 'POST', {'X-Forecast-Report': action})
                    self.assertEqual(json.loads(body)['state'], 'error')
                    self.assertNotIn(b'private path', body)
            self.assertIn('private path', logs.output[0])
            self.assertEqual(launch.call_count, 2)

    def existing_report(self):
        self.report.mkdir(parents=True)
        job = self.server.report_job = ReportJob(self.report / '回测报告.html')
        self.addCleanup(job.close)
        fields = dict(signature='orders', params='formulas', generated_at='2026-12-10T02:10:15',
                      cutoff='2026-12-09', revision='yesterday')
        job.report.write_text('<!--forecast-run ' + json.dumps(fields, separators=(',', ':')) + ' -->', encoding='utf-8')
        return job

    def test_daily_check_from_one_am_and_persists_across_restarts(self):
        job = self.existing_report()
        with patch('report_job.current_versions', return_value=('orders','formulas')) as read, \
             patch.object(ReportJob, '_launch') as launch:
            job.check_daily(datetime(2026, 12, 11, 0, 59, 59))
            read.assert_not_called()
            job.check_daily(datetime(2026, 12, 11, 1))
            read.assert_called_once()
            job.check_daily(datetime(2026, 12, 11, 4))
            ReportJob(job.report).check_daily(datetime(2026, 12, 11, 12))
            read.assert_called_once()
            launch.assert_not_called()
            read.return_value = ('orders', 'new formulas')
            job.check_daily(datetime(2026, 12, 12, 8))
            launch.assert_called_once_with(refresh=True)
            read.return_value = ('new orders', 'formulas')
            job.check_daily(datetime(2026, 12, 13, 1))
            self.assertEqual(launch.call_count, 2)

    def test_manual_refresh_retains_old_report_on_failure_and_coalesces(self):
        job = self.existing_report()
        initial = job.report.read_bytes()
        api = '/forecast/api/backtest'
        info = json.loads(self.request(api)[2])
        self.assertEqual(info['cutoff'], '2026-12-09')
        self.assertEqual(info['generated_at'], '2026-12-10T02:10:15')
        self.assertNotIn('signature', info)
        with patch('report_job.subprocess.Popen') as launch, patch('report_job.threading.Thread.start') as start:
            # Test with a direct status call while thread startup is patched.
            self.assertEqual(job.status(refresh=True)['state'], 'building')
            start.assert_called_once()
        result = json.loads(self.request(api, 'POST', {'X-Forecast-Report': 'refresh'})[2])
        self.assertEqual((result['state'], result['revision']), ('building', 'yesterday'))
        launch.assert_called_once()
        self.assertNotIn('--if-missing', launch.call_args.args[0])
        self.assertEqual(self.request('/forecast/backtest/')[2], initial)
        launch.return_value.returncode = 1
        with self.assertLogs('report_job', 'ERROR'):
            job._watch(launch.return_value)
        self.assertEqual(job.status()['state'], 'error')
        self.assertEqual(self.request('/forecast/backtest/')[2], initial)

    def test_legacy_report_uses_batch_time_instead_of_file_modification_time(self):
        job = self.existing_report()
        job.report.write_text('<p>数据判定日 2026-12-10</p><a href="批次/20261210-194021-aabbccdd/方法对比.csv">', encoding='utf-8')
        self.assertEqual(job.status()['generated_at'], '2026-12-10T19:40:21')
        self.assertEqual(job.status()['cutoff'], '2026-12-09')

    def test_compact_view_and_chunks_stay_on_published_batch(self):
        folder = '批次/20261201-100000-0011abcd/'
        batch = self.report / folder
        batch.mkdir(parents=True)
        marker = b'<!--forecast-run {"revision":"20261201-100000-0011abcd"} -->'
        (self.report / "回测报告.html").write_bytes(marker + b'offline')
        (batch / 'online.html').write_bytes(marker + b'compact')
        self.assertEqual(self.request('/forecast/backtest/')[2], marker + b'compact')
        for category in ('pool', 'points', 'curves', 'details'):
            name = category + '-0.json'
            (batch / name).write_bytes(b'[0]')
            status, headers, body = self.request('/forecast/backtest/' + folder + name)
            self.assertEqual((status, body), (200, b'[0]'))
            self.assertIn('application/json', headers['Content-Type'])
            self.assertNotIn('Content-Disposition', headers)
        for name in ('other.json', 'online.html', 'pool-0.json.tmp'):
            self.assertEqual(self.request('/backtest/' + folder + name)[0], 404)

    def test_current_and_batched_downloads(self):
        for folder in ("", "批次/20261201-100000-0011abcd/"):
            destination = self.report / folder
            destination.mkdir(parents=True)
            for name in ("方法对比.csv", "分时点汇总.csv", "回测明细.csv"):
                path = "/forecast/backtest/" + folder + name
                with self.subTest(path=path):
                    (destination / name).write_bytes(b"a,b")
                    status, headers, body = self.request(path)
                    self.assertEqual((status, body), (200, b"a,b"))
                    self.assertEqual(headers["Content-Type"], "text/csv; charset=utf-8")
                    self.assertIn(quote(name), headers["Content-Disposition"])
                    status, headers, body = self.request(path, "HEAD")
                    self.assertEqual((status, headers["Content-Length"], body), (200, "3", b""))

    def test_reject_other_outputs_traversal_and_redirected_paths(self):
        self.report.mkdir(parents=True)
        for name in ("cache.json", "其他.csv", "批次/20261201-100000-invalid1/方法对比.csv",
                     "批次/20261201-100000-0011abcd/回测报告.html", "../方法对比.csv"):
            target = self.report / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(b"private")
            self.assertEqual(self.request("/backtest/" + name)[0], 404)
        for path in ("%2e%2e%2f方法对比.csv", "..%5c方法对比.csv", "方法对比.csv%00"):
            self.assertEqual(self.request("/backtest/" + path)[0], 404)
        # Model a symlink/junction even on Windows hosts without symlink privileges.
        (self.report / "方法对比.csv").write_bytes(b"private")
        with patch.object(Path, "resolve", return_value=self.report.parent / "方法对比.csv"):
            self.assertEqual(self.request("/backtest/方法对比.csv")[0], 404)
        self.assertEqual(self.request("/backtest/", "POST")[0], 404)
