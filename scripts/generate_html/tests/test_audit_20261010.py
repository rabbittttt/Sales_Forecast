"""Cross-stage baselines must remove the source stage's calendar effect."""
import json
from pathlib import Path
import shutil
import subprocess
import unittest


ROOT = Path(__file__).resolve().parents[1]


@unittest.skipUnless(shutil.which('node'), 'Node.js required')
class StageCalendarWiringTests(unittest.TestCase):
    def baseline(self, launch_factor, steady_factor):
        setup = r'''
const assert=require('assert'),math=require('./templates/forecast-math.js');
const source=require('./tests/template_source.cjs').readTemplate('templates/steady-workspace.js');
const section=(start,end)=>{
  const i=source.indexOf(start),j=source.indexOf(end,i+start.length);
  assert(i>=0&&j>i,start);
  return source.slice(i,j);
};
const target={name:'target',launchDate:'2026-01-01',endDate:'2026-01-03',steadyStartDate:'2026-01-04'};
const rows=[1,2,3].map(day=>({date:'2026-01-0'+day,gross:100,direct:80,lock:50}));
const root={_forecastComparison:{name:target.name,scenarios:{progress:{available:true,rows}}}};
const today='2026-01-04';
const calendar=()=>({type:'weekend'});
const context={calendarType:calendar,findStageActual:()=>({days:rows}),
  factors:stage=>({weekend:stage==='launch'?LAUNCH_FACTOR:STEADY_FACTOR})};
const factor=day=>context.factors('steady')[calendar(day,0).type]||1;
const calculate=new Function('window','context','calendar','target','factor','root','today','steadyNotStarted',
 section('const launchRows=', 'const directFeature=')+
 section('const launchProfile=', 'const hasLaunch=')+
 ';return {actual:launchBaseline,projected:projectedBaseline};');
console.log(JSON.stringify(calculate({ForecastMath:math},context,calendar,target,factor,root,today,true)));
'''
        setup = setup.replace('LAUNCH_FACTOR', str(launch_factor)).replace('STEADY_FACTOR', str(steady_factor))
        result = subprocess.run(['node', '-e', setup], cwd=ROOT, capture_output=True, encoding='utf-8')
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    def test_actual_and_projected_launch_use_launch_calendar(self):
        result = self.baseline(2, 4)
        for kind in ('actual', 'projected'):
            with self.subTest(kind=kind):
                self.assertTrue(result[kind]['available'])
                # The transfer to steady locks is applied after this direct-order baseline.
                self.assertEqual(result[kind]['level'], 40)  # 80 / launch factor 2
                self.assertEqual(result[kind]['curve'], [40, 40, 40])

    def test_steady_calendar_does_not_rewrite_launch_baseline(self):
        self.assertEqual(self.baseline(2, 4), self.baseline(2, 5))

    def test_launch_calendar_control_changes_both_upstream_paths(self):
        first, second = self.baseline(1, 4), self.baseline(2, 4)
        for kind in ('actual', 'projected'):
            self.assertEqual(first[kind]['level'], 80)
            self.assertEqual(second[kind]['level'], 40)

    def test_identical_stage_factors_are_applied_once(self):
        result = self.baseline(1.15, 1.15)
        for kind in ('actual', 'projected'):
            self.assertAlmostEqual(result[kind]['level'], 80 / 1.15)
