"""Keep sandbox parameter trials isolated by batch, formula and checkpoint."""
from datetime import date
from pathlib import Path
from tempfile import TemporaryDirectory
import sys
from types import SimpleNamespace
from unittest import TestCase
from unittest.mock import patch

sys.path[:0]=[str(Path(__file__).resolve().parents[1]),str(Path(__file__).resolve().parents[2]/'generate_html')]
import study
import tuning
from sandbox import Research


class ParameterTrials(TestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.enterContext(patch.object(study, 'STORE', Path(folder.name)))
        self.enterContext(patch.dict('os.environ', {'FORECAST_BACKTEST_TEST_DATA': '1'}))
        self.version = study.version()
        self.row = dict(model='A',stage='launch',activity='launch|A|2026-01-01',
                        label='D3 收盘',method='进度法',metric='gross',cutoff='2026-01-03',
                        start='2026-01-01',end='2026-01-10',day=3,asOf='2026-01-04',
                        settled='2026-01-10',periodStart='',periodEnd='',node='年度换代',
                        prediction=1200,actual=1000,variants={'参考车 60/40':1100,'价格权重 ×1.5':None})

    def test_current_options_and_blind_boundary(self):
        study.remember([self.row],'one',self.version)
        self.assertTrue(study.test_batch('one'))
        self.assertFalse(study.test_batch('two'))
        current=study.parameter_point('one',self.version,self.row)
        self.assertNotIn('actual',current)
        self.assertNotIn('settled',current)
        self.assertEqual(current['segments'],['年度换代','改款或换代'])
        for batch,version,changes in [('two',self.version,{}),('one','new',{}),
                                      ('one',self.version,dict(label='D2 收盘')),
                                      ('one',self.version,dict(method='参数法'))]:
            self.assertIsNone(study.parameter_point(batch,version,dict(self.row,**changes)))
        self.assertEqual(list(study.previous('one',self.version,'launch','2026-01-10','D3 收盘')),[])
        result=tuning.advice([],current,1200)
        self.assertEqual(result['options'],{'参考车 60/40':1100})
        self.assertFalse(result['recommended'])
        self.assertNotIn('options',tuning.advice([],current,1201))

    def test_live_endpoint_never_sends_current_actual(self):
        study.remember([self.row],'one',self.version)
        r=Research(SimpleNamespace(slices_dir=None))
        r.signature='one'
        r.cases={'case':{k:self.row[k] for k in ('model','stage','activity','label','cutoff','day','asOf','start','end')}}
        r.edition=SimpleNamespace(as_of=date(2026,2,1),masters={'A':{'首销开始':'2026-01-01','首销结束':'2026-01-10'}},
                                  terminal_days={('A','gross'):{date(2026,1,i):i*20 for i in range(1,11)}})
        query=dict(key='case',edition='one',metric='gross',action='trial',primary='1200',second='900')
        response=r.read(query)
        self.assertNotIn('actual',str(response))
        self.assertTrue(response['testBatch'])
        trial=next(row for row in response['rows'] if row['method']=='进度法')
        self.assertEqual(trial['tuning']['options']['参考车 60/40'],1100)
        r.edition.terminal_days['A','gross'][date(2026,1,4)]=999999
        self.assertEqual(response,r.read(query))

    def test_pending_can_try_but_not_train(self):
        study.remember([dict(self.row,actual=None)],'one',self.version)
        self.assertTrue(study.parameter_point('one',self.version,self.row)['variants'])
        self.assertFalse(list(study.previous('one',self.version,'launch','2026-02-01','D3 收盘')))

    def test_no_backfill_or_duplicate_candidates(self):
        rows=[self.row,dict(self.row,method='典型进度'),dict(self.row,method='择优规则')]
        result=tuning.report(rows,'2026-01-11')
        self.assertEqual(result['support']['launch'],dict(activities=1,prices=0,blind=0))
        self.assertNotIn('variants',rows[1])
        self.assertNotIn('variants',rows[2])
        self.assertTrue(all(row['method']=='进度法' for row in result['summary']))
        self.assertNotIn('有盲订',rows[0]['segments'])
        self.assertIn('有盲订',tuning.segments(dict(self.row,blindFlag=True)))
        with self.assertRaises(ValueError):
            tuning.clean(dict(self.row,variants={'无效':float('nan')}))
