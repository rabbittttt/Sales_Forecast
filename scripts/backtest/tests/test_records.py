from pathlib import Path
import sys
import tempfile
import os
import unittest
from unittest.mock import patch

sys.path[:0]=[str(Path(__file__).resolve().parents[1]),str(Path(__file__).resolve().parents[2]/'generate_html')]
import records
import base64
import json
import gzip


def pack(value):
    return base64.b64encode(gzip.compress(json.dumps(value).encode())).decode()


class SnapshotTests(unittest.TestCase):
    def test_new_archives_cannot_mask_the_starting_daily_slice(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            folder = root / 'daily-slices'
            folder.mkdir()
            day = '2026-02-05'
            tag = pack({'meta': {'generated_at': day + 'T18:00:00'}})
            page = f'window.DASHBOARD_DATA_B64="{tag}";'.encode()
            daily = folder / (day + '.html')
            daily.write_bytes(page)
            os.utime(daily, (1000000000, 1000000000))
            later = records.preserve(folder, day, page, 'later', 'v1')
            os.utime(later, (1900000000, 1900000000))
            self.assertEqual([r[0] for r in records.snapshots(root, day, '2026-02-06T01:00:00')], [daily])
            self.assertEqual([r[0] for r in records.snapshots(root, day)], [later])

    def test_publish_retry_is_idempotent_and_does_not_mix_sources(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)
            folder=root/'daily-slices'
            folder.mkdir()
            tag=pack({'meta':{'generated_at':'2026-02-05T18:00:00'}})
            page=f'<script>window.DASHBOARD_DATA_B64="{tag}";</script>'.encode()
            first=records.preserve(folder,'2026-02-05',page,'a','v1')
            records.preserve(folder,'2026-02-05',page,'a','v1')
            (folder/'2026-02-05.html').write_bytes(page)
            self.assertTrue(first.exists())
            self.assertEqual(len(list(records.snapshots(root,'2026-02-05'))),1)
            row=dict(source='现有汇总回算',model='A',brand='智界',start='2026-02-03',method='进度法',metric='gross',baseline='进度法',
                     actual=1000,stage='launch',activity='launch|A|2026-02-03',cutoff='2026-02-05',
                     label='D3 收盘',params='v1',batch='b',periodStart='',periodEnd='',prediction=1100)
            def replay(path,html,batch,cases):
                yield cases[0],[dict(method='进度法',metric='gross',prediction=1200)]
            with patch.object(records,'extract',replay):
                archived=records.archived_rows([row], root)
            self.assertEqual(len(archived),1)
            self.assertEqual(archived[0]['error'],200)
            self.assertEqual(archived[0]['label'], 'D3 留档')
            self.assertEqual(archived[0]['brand'], '智界')
            self.assertEqual(archived[0]['start'], '2026-02-03')
            self.assertEqual(archived[0]['stamp'], '2026-02-05T18:00:00')
            self.assertEqual(row['label'], 'D3 收盘')
            self.assertEqual(row['prediction'],1100)
            both=[*archived,row,dict(row,label='D4 收盘',cutoff='2026-02-06')]
            records.assign_ids(both)
            self.assertEqual(len({r['id'] for r in both}),3)
