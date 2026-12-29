"""A view-only refresh must never publish a new historical result."""
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import report


class ReportViewTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name).resolve() / '回测报告.html'
        self.enterContext(patch.object(report, 'REPORT', self.path))
        self.meta = '数据判定日 2026-01-02　·　收盘日序 1,2,3'
        self.links = ''.join(f'<a href="批次/20260103-011213-0123abcd/{file}.csv">{file}</a>'
                             for file in ('方法对比', '分时点汇总', '回测明细'))
        self.payload = json.dumps(dict(
            stages={}, metrics={}, summary=[], steadyPairs=[], archived=[],
            rows=[dict(prediction=0, actual=None, params='v0')],
            timing=dict(rules=[], points=[], comparisons=[], decisions=[], cases=[])),
            indent=2).replace('\n', '\r\n')
        self.stamp = '<!--forecast-run {"revision":"sample"} -->'
        self.old = (self.stamp + f'<body><p class="muted">{self.meta}</p>'
                    f'<details><summary>口径与样本</summary>旧口径</details>{self.links}'
                    f'{report.DATA_TAG}{self.payload}</script><script>oldView()</script></body>')

    def test_report_stage_reclaims_only_abandoned_report_files(self):
        import os
        from run import report_stage
        batches = self.path.parent / '批次'
        batches.mkdir()
        old, legacy, recent, custom, published = [
            batches / name for name in ('.backtest-a1234567', 'tmpbbbbbbbb', 'tmp12345678',
                                         'tmpcccccccc', '20261217-012345-0123abcd')]
        for folder in (old, legacy, recent, custom, published):
            folder.mkdir()
            (folder / '回测明细.csv').touch()
            (folder / 'details-0.json').touch()
        (custom / 'user.xlsx').touch()
        for folder in (legacy, custom, published):
            for item in [*folder.iterdir(), folder]:
                os.utime(item, (1000000000, 1000000000))
        with report_stage(batches) as stage:
            self.assertFalse(old.exists())
            self.assertFalse(legacy.exists())
            self.assertTrue(stage.name.startswith('.backtest-'))
            (stage / '回测报告.html').write_bytes(b'new')
            current = batches / '20261217-023456-abcdef01'
            stage.rename(current)
        with report_stage(batches):
            for folder in (recent, custom, published):
                self.assertTrue((folder / '回测明细.csv').exists())
            self.assertEqual((current / '回测报告.html').read_bytes(), b'new')

    def test_refresh_old_and_new_shells_preserves_results_and_provenance(self):
        self.path.write_bytes(self.old.encode())
        report.refresh_view()
        updated = self.path.read_bytes().decode()
        self.assertIn('<body class="report-page">', updated)
        self.assertLess(updated.index('id="filters"'), updated.index('class="report-status"'))
        self.assertIn(f'<p class="report-meta">{self.meta}</p>', updated)
        self.assertIn(self.links, updated)
        self.assertIn(self.stamp, updated)
        self.assertIn('旧口径', updated)
        self.assertIn(report.DATA_TAG + self.payload + '</script>', updated)
        self.assertNotIn('oldView()', updated)
        report.refresh_view()
        self.assertEqual(self.path.read_bytes(), updated.encode())
        self.assertEqual(list(self.path.parent.iterdir()), [self.path])

    def test_legacy_brand_mapping_uses_only_the_frozen_name(self):
        data = json.loads(self.payload)
        data['rows'] = [{'model': '智界 S7 2025款'}, {'model': '问界 M9', 'brand': ''}]
        payload = json.dumps(data)
        self.path.write_bytes(self.old.replace(self.payload, payload).encode())
        report.refresh_view()
        html = self.path.read_bytes().decode()
        self.assertIn('const legacyBrands={"智界 S7 2025款":"智界"};', html)
        self.assertIn(report.DATA_TAG + payload + '</script>', html)

    def test_all_days_label_does_not_relabel_a_partial_replay(self):
        full = self.old.replace('收盘日序 1,2,3', '收盘日序 all')
        self.path.write_bytes(full.encode())
        report.refresh_view()
        view = self.path.read_bytes().decode()
        self.assertIn('全周期逐日收盘', view)
        self.assertIn(report.DATA_TAG + self.payload + '</script>', view)
        self.path.write_bytes(self.old.encode())
        report.refresh_view()
        self.assertIn('收盘日序 1,2,3', self.path.read_bytes().decode())

    def test_refresh_separates_old_guide_from_frozen_results(self):
        old = self.old.replace('旧口径', '择优规则<code>batch-id</code>').replace(
            self.links, '<details><summary>原分时点汇总与敏感度</summary>典型进度</details>' + self.links)
        current = json.loads(self.payload)
        del current['steadyPairs']
        for source in (old, self.old.replace(self.payload, json.dumps(current))):
            self.path.write_bytes(source.encode())
            report.refresh_view()
            view = self.path.read_bytes().decode()
            self.assertIn('预测准确率', view)
            self.assertIn(self.links, view)
            self.assertNotIn('择优规则', view)
            self.assertNotIn('典型进度', view)
            self.assertNotIn('对照基准', view)
            if source == old:
                self.assertIn('<code>batch-id</code>', view)
                self.assertIn(self.payload, view)

    def test_refresh_preserves_inline_blocks_and_excludes_them_from_online_shell(self):
        data = json.loads(self.payload)
        data['inputs'] = dict(points={}, poolChunkSize=64, poolChunks=2)
        html = self.old.replace(self.payload, json.dumps(data)).replace(
            report.DATA_TAG, '\n    ' + report.DATA_TAG)
        chunks = [b'["QUJD","REVG"]', b'["QUJD"]']
        report.write_offline(self.path, html, chunks)
        online = self.path.parent / '批次' / '20260103-011213-0123abcd' / 'online.html'
        online.parent.mkdir(parents=True)
        online.write_text(report.DATA_TAG+'{"chunkSize":64}</script>', encoding='utf-8')
        for _ in range(2):
            report.refresh_view()
            raw = self.path.read_bytes()
            for i, block in enumerate(chunks):
                self.assertIn(report.POOL_TAG + str(i).encode() + b'">' + block + b'</script>', raw)
            self.assertNotIn(report.POOL_TAG, online.read_bytes())
        self.path.write_bytes(raw.replace(b'id="pool-1"', b'id="pool-3"'))
        with self.assertRaisesRegex(ValueError, '分块'):
            report.refresh_view()

    def test_incompatible_reports_leave_previous_index_intact(self):
        for value in ('<html>旧报告</html>', self.old.replace(self.payload, '{}'),
                      self.old.replace('0123abcd/回测明细', '0123ffff/回测明细'),
                      self.old.replace(self.payload, 'not json')):
            with self.subTest(size=len(value)):
                self.path.write_bytes(value.encode())
                with self.assertRaises(ValueError):
                    report.refresh_view()
                self.assertEqual(self.path.read_bytes(), value.encode())

    def test_concurrent_publication_is_not_replaced(self):
        self.path.write_bytes(self.old.encode())
        with patch.object(report, 'render_view', side_effect=lambda *a: self.publish_other()):
            with self.assertRaisesRegex(ValueError, '其他任务'):
                report.refresh_view()
        self.assertEqual(self.path.read_bytes(), b'new publication')

    def publish_other(self):
        self.path.write_bytes(b'new publication')
        return 'stale presentation'

    def test_view_version_meta_and_ensure_view_current(self):
        self.path.write_bytes(self.old.encode())
        self.assertIsNone(report.read_view_version(self.path))
        self.assertTrue(report.ensure_view_current(self.path))
        current_digest = report.view_version()
        self.assertEqual(report.read_view_version(self.path), current_digest)
        saved_bytes = self.path.read_bytes()
        self.assertFalse(report.ensure_view_current(self.path))
        self.assertEqual(self.path.read_bytes(), saved_bytes)
        with patch.object(report, 'view_version', return_value='0123456789abcdef'):
            self.assertTrue(report.ensure_view_current(self.path))
            self.assertEqual(report.read_view_version(self.path), '0123456789abcdef')

    def test_report_job_refreshes_outdated_view_and_skips_missing_or_incompatible(self):
        from report_job import ReportJob
        missing_job = ReportJob(self.path.parent / 'missing.html')
        self.assertFalse(missing_job.refresh_view_if_needed())
        self.path.write_bytes(b'<html>broken</html>')
        bad_job = ReportJob(self.path)
        self.assertFalse(bad_job.refresh_view_if_needed())
        self.assertEqual(self.path.read_bytes(), b'<html>broken</html>')
        self.path.write_bytes(self.old.encode())
        job = ReportJob(self.path)
        job._file_key = ('stale',)
        self.assertTrue(job.refresh_view_if_needed())
        self.assertIsNone(job._file_key)
        self.assertEqual(report.read_view_version(self.path), report.view_version())
        self.assertFalse(job.refresh_view_if_needed())
