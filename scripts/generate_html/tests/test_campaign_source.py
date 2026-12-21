import json
import os
import sqlite3
from contextlib import closing
from datetime import date, datetime
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from core.campaign_source import campaign_batch, check_current_edition, edition_signature, open_source, preferred_source
from core.model_identity import stage_records
from core.data_paths import orders_input_directory


class CampaignSourceTests(unittest.TestCase):
    def test_web_edition_outranks_legacy_and_keeps_batch_stable(self):
        with TemporaryDirectory() as directory, patch.dict(os.environ, {"PLANHUB_DATA_ROOT": directory}):
            root = Path(directory).resolve()
            old = orders_input_directory(root) / "小订及首销数据整理.xlsx"
            database = root / "database/vehicle-config/campaigns/campaigns.sqlite3"
            self.assertEqual(preferred_source(old, root), database)
            with self.assertRaises(FileNotFoundError):
                open_source(database)
            self.assertFalse(database.exists())
            with patch.dict(os.environ, {"VEHICLE_CONFIG_CAMPAIGN_DB": "custom/campaigns.sqlite3"}):
                self.assertEqual(preferred_source(old, root), root / "custom/campaigns.sqlite3")
            database.parent.mkdir(parents=True)
            source = {"schemaVersion": 1, "revision": 1, "sheets": [{
                "name": "车型汇总", "headerRows": [1],
                "rows": [["代际名", "二级代际名", "开始大定日期", "小订转化率"],
                         ["测试 2026款", "版本二", "2026-03-04", 0.25]],
            }]}
            def publish(db, revision):
                db.execute("INSERT INTO publications VALUES (?,?)", (revision, json.dumps(source)))
                db.execute("UPDATE draft SET published_revision=?", (revision,))
                db.commit()
            with closing(sqlite3.connect(database)) as db:
                db.execute("CREATE TABLE draft (id INTEGER PRIMARY KEY, published_revision INTEGER, data TEXT)")
                db.execute("CREATE TABLE publications (revision INTEGER PRIMARY KEY, data TEXT)")
                db.execute("INSERT INTO draft VALUES (1,0,'unpublished')")
                db.commit()
                with self.assertRaisesRegex(ValueError, "尚未发布"):
                    open_source(database)
                publish(db, 1)
            snap = database.with_name("published.json")
            snap.write_text(json.dumps(source), "utf-8")
            self.assertEqual(preferred_source(old, root), database)
            with patch.dict(os.environ, {"VEHICLE_CONFIG_CAMPAIGN_SNAPSHOT": str(snap)}):
                self.assertEqual(preferred_source(old, root), snap)
                self.assertEqual(edition_signature(snap)[1], 1)
            custom = root / "fixture.xlsx"
            self.assertEqual(preferred_source(custom, root), custom)
            with campaign_batch(database):
                first = edition_signature(database)
                check_current_edition(database)
                source["sheets"][0]["rows"][1][1] = "新版本"
                with closing(sqlite3.connect(database)) as db:
                    publish(db, 2)
                with self.assertRaisesRegex(ValueError, "取消旧批次"):
                    check_current_edition(database)
                self.assertEqual(edition_signature(database), first)
                self.assertEqual(stage_records(database)[0]["历史传播名"], "版本二")
                book = open_source(database)
                self.assertEqual(book.active["C2"].value, datetime(2026, 3, 4))
                self.assertEqual(book.active["D2"].number_format, "0.00%")
                book.close()
            self.assertNotEqual(edition_signature(database), first)
            self.assertEqual(stage_records(database)[0]["历史传播名"], "新版本")
            with campaign_batch(database, 1):
                self.assertEqual(stage_records(database)[0]["历史传播名"], "版本二")
            with campaign_batch(custom):
                self.assertEqual(preferred_source(old, root), custom)

    def test_daily_actuals_across_edition_names_never_use_retired_curves(self):
        from modules.sales_forecast import _read_small_order_history

        with TemporaryDirectory() as directory:
            path = Path(directory) / 'published.json'
            for current, daily_present in [(False, True), (True, True), (False, False), (True, False)]:
                with self.subTest(current=current, daily_present=daily_present):
                    summary = '阶段汇总' if current else '车型汇总'
                    daily = '小订进度' if current else '小订by天'
                    sheets = [{'name': summary, 'headerRows': [1],
                               'rows': [['代际名','二级代际名','开始大定日期','小订开始日期','小订结束日期','总小订'],
                                        ['车型甲','阶段甲','2026-03-03','2026-03-01','2026-03-02',7]]}]
                    if daily_present:
                        sheets.append({'name':daily,'headerRows':[1],
                                       'rows':[['代际名','二级代际名','2026-03-01','2026-03-02'],['车型甲','阶段甲',0,7]]})
                    sheets.append({'name':'小订进度（历史）' if current else '小订进度','headerRows':[1],
                                   'rows':[['代际名','二级代际名','D1','D2'],['车型甲','阶段甲',.5,1]]})
                    path.write_text(json.dumps({'schemaVersion':1,'revision':1,'sheets':sheets}),encoding='utf-8')
                    if daily_present:
                        book = open_source(path)
                        self.assertEqual(book[daily]['C1'].value, datetime(2026,3,1))
                        book.close()
                    with patch('modules.sales_forecast._read_model_mapping', return_value={}), \
                         patch('modules.sales_forecast._read_model_master', return_value={}):
                        _, rows = _read_small_order_history(path, today=date(2026,4,1))
                    item, = rows
                    self.assertEqual(item['source_sheet'], daily if daily_present else summary)
                    self.assertEqual(item['reported_total'], 7)
                    self.assertEqual(item['daily_orders'], [0,7] if daily_present else [])

    def test_partial_renames_in_snapshots_and_workbooks(self):
        from modules.sales_forecast import _read_small_order_history

        with TemporaryDirectory() as directory:
            snapshot = Path(directory) / 'published.json'
            excel = snapshot.with_suffix('.xlsx')
            for summary_name, daily_name, add_curve in [
                    ('阶段汇总','小订by天',True), ('车型汇总','小订进度',False),
                    ('阶段汇总',None,True), ('车型汇总',None,True)]:
                sheets = [{'name':summary_name, 'headerRows':[1],
                           'rows':[['代际名','开始大定日期','小订开始日期','小订结束日期','总小订'],
                                   ['甲','2026-03-03','2026-03-01','2026-03-02',8]]}]
                if add_curve:
                    sheets.append({'name':'小订进度','headerRows':[1],
                                   'rows':[['代际名','D1','D2'],['甲',.5,1]]})
                if daily_name:
                    sheets.append({'name':daily_name,'headerRows':[1],
                                   'rows':[['代际名','2026-03-01','2026-03-02'],['甲',0,8]]})
                snapshot.write_text(json.dumps({'schemaVersion':1,'revision':1,'sheets':sheets}),encoding='utf-8')
                workbook = open_source(snapshot)
                workbook.save(excel)
                workbook.close()
                for source in [snapshot,excel]:
                    with self.subTest(summary=summary_name,daily=daily_name,source=source.suffix), \
                         patch('modules.sales_forecast._read_model_mapping',return_value={}), \
                         patch('modules.sales_forecast._read_model_master',return_value={}):
                        _, rows = _read_small_order_history(source,today=date(2026,4,1))
                        item, = rows
                        self.assertEqual(item['daily_orders'], [0,8] if daily_name else [])
                        self.assertEqual(item['source_sheet'], daily_name or summary_name)
                        self.assertEqual(item['reported_total'], 8)
