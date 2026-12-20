"""Exercise the actual dashboard scorer, not a reimplementation of its formula."""
import json
import shutil
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


@unittest.skipUnless(shutil.which('node'), 'Node.js required')
class ForecastEvidenceTests(unittest.TestCase):
    def score(self, item, days, task='conversion', *, today='2026-11-20', generated_at=''):
        script = r'''
const fs=require('fs'),m=require('./templates/forecast-math.js');
const source=require('./tests/template_source.cjs').readTemplate('templates/dashboard.js');
const start=source.indexOf('    const observed=window.ForecastMath.observedQuantity'),end=source.indexOf('    const scoreSummary=',start);
if(start<0||end<=start)throw Error('Dashboard scoring block not found');
const calendarStart=source.indexOf('    const isoDate='),calendarEnd=source.indexOf('    const chosen=',calendarStart);
if(calendarStart<0||calendarEnd<=calendarStart)throw Error('Dashboard calendar block not found');
const payload=JSON.parse(fs.readFileSync(0,'utf8'));
const calculate=new Function('window','payload',`
const {item,days,task,today}=payload, DATA={meta:{generated_at:payload.generated_at}};
const data={china_calendar:{holidays:{'2026-11-16':'测试假期','2026-10-12':'测试假期'},
  adjusted_workdays:['2026-11-15','2026-10-17'],published_years:[2026]}};
${source.slice(calendarStart,calendarEnd)}
const root={}, bridgeSettings=()=>({factors:{workday:1,weekend:2,holiday:3}}), todayIso=()=>today;
const target={name:'target',small:1000,days:10,launchDate:'2026-11-13'};
const actualSignals=()=>({days,d1:days[0],d2:days[1]}),sameModel=(a,b)=>a===b;
const adaptationText=()=>'',dailyUnavailable=()=>'',fmt=String;
${source.slice(start,end)}
return scoreParts(item,task,target,scoreSpecsForStage(task,'active',target));`);
console.log(JSON.stringify(calculate({ForecastMath:m},payload)));
'''
        payload = dict(item={'model': 'reference', 'small': 1000, 'days': 10, 'launch_date': '2026-11-13', **item},
                       task=task, days=days, today=today, generated_at=generated_at)
        result = subprocess.run(['node', '-e', script], cwd=ROOT, input=json.dumps(payload), capture_output=True, encoding='utf-8')
        self.assertEqual(result.returncode, 0, result.stderr)
        return {part['key']: part for part in json.loads(result.stdout)}

    def test_missing_reference_metrics_never_score_as_matching_zero(self):
        item = dict.fromkeys(('d1_small','d1_small_share','d2_small_share','small_d2_d1','small_d1_d12','d1_cancel_rate','d2_cancel_rate','d12_cancel_rate'))
        item['daily_small'] = [10, None, 10]
        days = [{'gross':10, 'small_to_big':value, 'direct':10-value, 'cancel':0, 'daily_cancel':0} for value in (0,0,10)]
        parts = self.score(item, days)
        self.assertTrue({'earlySmall','smallSlope','dnSmallShape','earlyCancel'}.isdisjoint(parts), parts)

    def test_missing_target_components_do_not_create_scoring_evidence(self):
        days = [{'gross':10,'small_to_big':None,'direct':None,'cancel':None,'daily_cancel':None} for _ in range(3)]
        item = {'d1_small':0,'d1_small_share':0,'d2_small_share':0,'small_d2_d1':0,'small_d1_d12':0,
                'd1_direct_share':0,'d2_direct_share':0,'direct_d2_d1':0,'direct_d1_d12':0,
                'daily_small':[1,2,3],'daily_direct':[1,2,3]}
        for task, keys in [('conversion', {'earlySmall','smallSlope','dnSmallShape'}),
                           ('direct_share', {'earlyDirect','directSlope','dnDirectShape'})]:
            self.assertTrue(keys.isdisjoint(self.score(item, days, task)))

    def test_observed_zero_and_complete_curves_remain_valid_evidence(self):
        days = [{'gross':10,'small_to_big':value,'direct':10-value,'cancel':0,'daily_cancel':0} for value in (0,5,10)]
        parts = self.score({'d1_small':0,'d1_small_share':0,'d1_cancel_rate':0,'d2_cancel_rate':0,
                            'd12_cancel_rate':0,'daily_small':[0,5,10],'conversion':0}, days)
        self.assertNotIn('final', parts)
        for key in ('earlySmall','earlyCancel','dnSmallShape','cumulativeConversion'):
            self.assertEqual(parts[key]['value'], 1, key)

    def test_lock_compares_only_real_same_age_outcomes(self):
        item = dict(net_rate=.95, lock_rate=.6, daily_orders=[10, 5], daily_lock=[0, 7], daily_net=[9, 5])
        rows = [dict(gross=10, lock=0, net=9), dict(gross=5, lock=7, net=5)]
        self.assertNotIn('lock', self.score(item, [], 'lock'))
        self.assertNotIn('cumulativeLock', self.score(item, [], 'lock'))
        for n in (1, 2):
            scored = self.score(item, rows[:n], 'lock')
            for key in ('cumulativeLock', 'cumulativeRetention'):
                self.assertEqual(scored[key]['value'], 1)
        self.assertNotIn('cumulativeLock', self.score({**item, 'daily_lock': [None, 7]}, rows, 'lock'))
        self.assertNotIn('cumulativeRetention', self.score(item, [{**rows[0], 'net': None}], 'lock'))

    def test_each_launch_method_scores_its_own_calendar_adjusted_order_stream(self):
        # Target starts on Friday, reference on Sunday. Both windows include a weekday holiday
        # and a weekend worked in lieu of a weekday, on different days of the launch.
        current_factors = [1, 2, 1, 3, 1, 1, 1]
        reference_factors = [2, 3, 1, 1, 1, 1, 1]
        small = [20, 10, 20, 60, 30, 10, 80]
        direct = [30, 20, 10, 20, 60, 30, 10]
        gross = [left + right for left, right in zip(small, direct)]
        current = [dict(small_to_big=s * factor, direct=d * factor, gross=g * factor)
                   for s, d, g, factor in zip(small, direct, gross, current_factors)]
        item = {'launch_date': '2026-10-11'}
        for field, series in [('daily_small', small), ('daily_direct', direct), ('daily_orders', gross)]:
            item[field] = [value * factor for value, factor in zip(series, reference_factors)]
        for task, field in [('small_progress', 'daily_small'), ('conversion', 'daily_small'),
                            ('direct_progress', 'daily_direct'), ('direct_share', 'daily_direct'),
                            ('lock', 'daily_orders'), ('daily', 'daily_orders')]:
            with self.subTest(task=task):
                parts = self.score(item, current, task)
                slope = parts['recentDailySlope']
                self.assertAlmostEqual(slope['value'], 1)
                expected = {'conversion': .1725, 'direct_share': .1725, 'lock': .15, 'daily': .47}
                self.assertAlmostEqual(slope['weight'], expected.get(task, .30 * .48 / .42))
                self.assertIn('D7', slope['current'])
                # Flatten only this reference stream after calendar adjustment.
                flat = {**item, field: [100 * factor for factor in reference_factors]}
                self.assertLess(self.score(flat, current, task)['recentDailySlope']['value'], .8)

        # Early ratios and cumulative shapes must handle the same calendar differences.
        for stream, task, early_key, shape_key in [
            ('small', 'conversion', 'smallSlope', 'dnSmallShape'),
            ('direct', 'direct_share', 'directSlope', 'dnDirectShape'),
        ]:
            d1, d2 = item['daily_' + stream][:2]
            ref = {**item, stream + '_d2_d1': d2 / d1, stream + '_d1_d12': d1 / (d1 + d2)}
            early = self.score(ref, current[:4], task)
            for key in ('recentDailySlope', early_key, shape_key):
                self.assertAlmostEqual(early[key]['value'], 1, msg=key)

    def test_launch_slope_ramps_with_closed_comparisons_and_a_dated_reference(self):
        rows = [{'gross': 10, 'small_to_big': 5, 'direct': 5}] * 6
        item = {'daily_small': [5] * 10}
        self.assertNotIn('recentDailySlope', self.score(item, rows[:2]))
        for n, weight in [(3, .05), (4, .10), (5, .15 * .43 / .4), (6, .15 * .445 / .4)]:
            self.assertAlmostEqual(self.score(item, rows[:n])['recentDailySlope']['weight'], weight)
        partial = self.score(item, rows, generated_at='2026-11-16 15:00:00')
        self.assertNotIn('cumulativeConversion', partial)
        self.assertAlmostEqual(partial['recentDailySlope']['weight'], .05 * .445 / .4)
        for launch_date in ('', '2026-02-30', '2026-11-18', '2026-11-21'):
            with self.subTest(launch_date=launch_date):
                self.assertNotIn('recentDailySlope', self.score({**item, 'launch_date': launch_date}, rows))

    def test_python_history_to_actual_js_score_preserves_missing_evidence(self):
        from modules.sales_forecast import _history_item
        fields = ('d1_small','d1_small_share','d2_small_share','small_d2_d1','small_d1_d12',
                  'd1_direct_share','d2_direct_share','direct_d2_d1','direct_d1_d12',
                  'd1_cancel_rate','d2_cancel_rate','d12_cancel_rate')
        for processed in (False, True):
            item = _history_item({'传播名':'reference','总小订':1000,'D1大定':10}, processed)
            for field in fields:
                self.assertIsNone(item[field], field)
            days = [{'gross':10,'small_to_big':0,'direct':10,'cancel':0,'daily_cancel':0} for _ in range(3)]
            self.assertTrue({'earlySmall','smallSlope','earlyCancel'}.isdisjoint(self.score(item, days)))
        zero = _history_item({'传播名':'reference','D1小转大':0,'D1大定':10,'D1退订率':0}, True)
        self.assertEqual(zero['d1_small'], 0)
        self.assertEqual(zero['d1_small_share'], 0)
        self.assertEqual(zero['d1_cancel_rate'], 0)
        ratio_only = _history_item({'传播名':'reference','D1小转大/D1大定':.4}, True)
        self.assertEqual(ratio_only['d1_small_share'], .4)
