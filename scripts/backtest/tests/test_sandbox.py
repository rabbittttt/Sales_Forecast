"""Guard the response boundary, not just the visible labels."""
import sys
from pathlib import Path
import unittest
import tempfile
from datetime import date
from types import SimpleNamespace
from unittest.mock import patch
import json

sys.path[:0]=[str(Path(__file__).resolve().parents[1]),str(Path(__file__).resolve().parents[2]/'generate_html')]
from sandbox import Research, archive_path, reveal, trial, cache_path


class StudyTests(unittest.TestCase):
    def setUp(self):
        self.case=dict(stage='launch', model='A', start='2026-01-01', end='2026-01-10',
                       day=3, cutoff='2026-01-03',asOf='2026-01-04',label='D3 收盘',activity='launch|A|2026-01-01')
        self.edition=SimpleNamespace(as_of=date(2026,2,1),terminal=lambda *_:1000,
            masters={'A':{'首销开始':'2026-01-01','首销结束':'2026-01-10'}},
            terminal_days={('A','gross'):{date(2026,1,i):i*20 for i in range(1,11)}})

    def test_reveal_is_signed_and_requires_complete_truth(self):
        self.assertEqual(reveal(self.edition,self.case,'gross',1200),{'actual':1000,'error':200,'absolute':200})
        with self.assertRaises(ValueError):
            reveal(self.edition,self.case,'gross',-1)
        self.edition.terminal=lambda *_:0
        self.assertEqual(reveal(self.edition,self.case,'gross',0)['actual'],0)
        self.edition.terminal=lambda *_:None
        self.assertNotIn('actual',reveal(self.edition,self.case,'gross',100))
        self.edition.as_of=date(2026,1,10)
        self.assertEqual(reveal(self.edition,self.case,'gross',100)['reason'],'周期未结束')

    def test_visible_trial_excludes_future(self):
        v=trial(self.edition,self.case,'gross',1200,1000)
        self.assertNotIn('actual',str(v))
        self.assertEqual(v['observed'],120)
        self.assertEqual(set(v), {'observed', 'rows'})
        self.assertEqual([r['method'] for r in v['rows']], ['进度法', '参数法'])
        self.edition.terminal=lambda *_:999999
        self.edition.terminal_days['A','gross'][date(2026,1,4)]=999999
        self.assertEqual(v,trial(self.edition,self.case,'gross',1200,1000))

    def test_launch_component_has_its_own_observed_quantity_and_truth(self):
        self.edition.terminal_days[('A','direct')]={date(2026,1,i):i for i in range(1,4)}
        visible=trial(self.edition,self.case,'direct',90,80)
        self.assertEqual(visible['observed'],6)
        self.assertEqual(visible['rows'][0]['prediction'],90)
        self.edition.terminal=lambda _,metric: 60 if metric=='direct' else 1000
        self.assertEqual(reveal(self.edition,self.case,'direct',80)['error'],20)

    def test_archive_must_be_same_day_and_is_not_an_intraday_snapshot(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder=Path(tmp)
            reader=Research(SimpleNamespace(slices_dir=folder))
            reader.signature='test'
            reader.cases={'id':self.case}
            reader.edition=self.edition
            query=dict(key='id',edition='test',metric='gross',action='reveal',locked='1200')
            self.assertFalse(reader.read(query)['hasArchive'])
            path=folder/'2026-01-03.html'
            path.write_text('<html><head></head></html>',encoding='utf-8')
            self.assertTrue(reader.read(query)['hasArchive'])
            self.assertIsNone(archive_path(folder,dict(self.case,hourEnd=9)))
            self.assertIn(b'forecast-slice-date',reader.read(dict(query,action='archive')))
            with self.assertRaises(KeyError):
                reader.read({k:v for k,v in query.items() if k!='locked'})
            with self.assertRaises(ValueError):
                reader.read(dict(query,edition='other'))

    def test_only_settled_reveal_can_include_cached_original_method_steps(self):
        self.edition.terminal=lambda _,metric: {'gross':1000,'small_to_big':600,'direct':400}[metric]
        reader=Research(SimpleNamespace(slices_dir=None))
        reader.signature='test'
        reader.cases={'id':self.case}
        reader.edition=self.edition
        query=dict(action='reveal',edition='test',key='id',metric='gross',locked='1200',breakdown='1')
        with tempfile.TemporaryDirectory() as tmp:
            folder=Path(tmp)
            self.enterContext(patch('sandbox.study.training_dir',return_value=folder))
            self.enterContext(patch('sandbox.cache_directory',return_value=folder))
            self.assertEqual(reader.read(query)['breakdown'],[])
            rows=[dict(method=m,metric=k,prediction=p,observedParts={'small_to_big':350,'direct':250},
                       progress={'small_to_big':.5,'direct':.5}) for m in ['进度法','参数法']
                  for k,p in [('small_to_big',700),('direct',500),('gross',1200)]]
            cache_path(folder,self.case).write_text(json.dumps(rows),encoding='utf-8')
            result=reader.read(query)
            self.assertEqual(result['error'],200)
            progress,parameters=result['breakdown']
            self.assertEqual([s['contribution'] for s in progress['steps']],[100,100])
            self.assertEqual(progress['unexplained'],0)
            self.assertEqual(parameters['unexplained'],200)
            self.assertNotIn('breakdown',reader.read(dict(query,breakdown='0')))
            self.edition.as_of=date(2026,1,5)
            self.assertNotIn('breakdown',reader.read(query))
