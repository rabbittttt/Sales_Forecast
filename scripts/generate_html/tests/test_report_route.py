"""Read-only access to published backtests through the dynamic forecast server."""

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
