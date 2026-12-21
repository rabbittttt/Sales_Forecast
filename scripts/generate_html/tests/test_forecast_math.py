from __future__ import annotations
from core.score_weights import FIELDS
from core.template_assets import read_template

import json
import shutil
import subprocess
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]


@unittest.skipUnless(shutil.which("node"), "Node.js is required for forecast math numeric tests")
class ForecastMathTests(unittest.TestCase):
    def test_disclosure_anchors_both_small_order_phases_without_restarting_d1(self):
        cases = self.run_node("""(() => {
          const daily=[15,10,8,7,6,100,60,40,30,25,20,16,14,12];
          const item={small_start_date:'2026-08-01',schedule:{blind_start:'2026-08-01',reveal:'2026-08-06'},
            days:14,daily_orders:daily};
          const target={smallStartDate:'2026-09-01',schedule:{blind_start:'2026-09-01',reveal:'2026-09-10'}};
          const fit=m.adaptSmallDailyOrders(item,14,()=>1,target);
          const extra=m.smallExtensionRows({start:'2026-09-01',originalEnd:'2026-09-04',end:'2026-09-05',
            reveal:'2026-09-03',today:'2026-09-05',daily:[],originalRows:[1,2,100,40].map((orders,i)=>
               ({orders,actual:true,date:'2026-09-0'+(i+1)}))});
          return [fit,m.adaptSmallDailyOrders(item,14),extra.minimum];
        })()""")
        fit, base, minimum = cases
        self.assertEqual(base.index(max(base)), 5)
        self.assertEqual(fit.index(max(fit)), 9)
        self.assertAlmostEqual(sum(fit[:9]),sum(base[:5]))
        self.assertAlmostEqual(sum(fit[9:]),sum(base[5:]))
        self.assertEqual(minimum,40)

    def test_extended_small_order_window_replaces_estimates_with_dated_observations(self):
        cases = self.run_node('''(() => {
          const base = {start:'2026-09-01',originalEnd:'2026-09-03',end:'2026-09-07',
            today:'2026-09-05',originalRows:[{orders:17,actual:true},{orders:5,actual:true},{orders:2,actual:false}],
            daily:[{date:'2026-09-04',orders:0}],todayFloor:9};
          return [m.smallExtensionRows(base),m.smallExtensionRows({...base,daily:[]}),
            m.smallExtensionRows({...base,originalRows:[{orders:0,actual:true}]}),
            m.smallExtensionRows({...base,today:'2026-08-31',originalRows:[{orders:4},{orders:2}]}),
            m.smallExtensionRows({...base,end:'2026-09-02'})];
        })()''')
        self.assertEqual([r['orders'] for r in cases[0]['rows']], [0, 9, 5, 5])
        self.assertEqual([r['actual'] for r in cases[0]['rows']], [True, False, False, False])
        self.assertIn('2026-09-04', cases[1]['error'])
        self.assertEqual(cases[2]['minimum'], 0)
        self.assertEqual([r['orders'] for r in cases[3]['rows']], [2, 2, 2, 2])
        self.assertIn('截止', cases[4]['error'])

    def test_extended_launch_uses_dated_facts_then_minimum_for_both_methods(self):
        cases = self.run_node('''(() => {
          const scenario={available:true,rows:[{date:'2026-10-01',gross:50,actual:true,cumulative_small:20,cumulative_direct:30},
            {date:'2026-10-02',gross:10,actual:true,cumulative_small:24,cumulative_direct:36}],
            small:24,direct:36,gross:60,lock:20,share:.6};
          const options={start:'2026-10-01',originalEnd:'2026-10-02',end:'2026-10-06',today:'2026-10-04',
            originalRows:scenario.rows,observations:[{date:'2026-10-03',gross:1,small_to_big:0,direct:1,lock:1},
              {date:'2026-10-04',gross:20,direct:19,lock:12},{date:'2026-10-06',gross:900}],
            hasSmall:true,lockRate:.5};
          const extend=share=>m.extendLaunchScenario(scenario,m.launchExtensionRows({...options,share}),100);
          const missing=m.launchExtensionRows({...options,observations:[]});
          const noSplit=m.launchExtensionRows({...options,observations:[{date:'2026-10-03',gross:0,lock:0}]});
          return [extend(.6),extend(.75),missing,m.extendLaunchScenario(scenario,noSplit,100),
            m.launchExtensionRows({...options,hasSmall:false}),m.launchExtensionRows({...options,end:'2027-12-01'}),
            m.launchExtensionRows({...options,end:'2026-10-01'}),m.launchExtensionRows({...options,end:''})];
        })()''')
        left, right, missing, no_split, direct, too_long, early, cleared = cases
        for result in (left, right):
            self.assertEqual([row['daily_gross'] for row in result['rows'][2:]], [1, 20, 10, 10])
            self.assertEqual([row['actual'] for row in result['rows'][2:]], [True, False, False, False])
            self.assertEqual(result['gross'], 101)
            self.assertEqual(result['lock'], 43)
            self.assertEqual(result['small'] + result['direct'], 101)
            self.assertEqual(result['rows'][3]['direct'], 19)
            self.assertEqual(result['rows'][-1]['cumulative_direct'], result['direct'])
            self.assertEqual(result['rows'][-1]['small_completion'], 1)
        self.assertNotEqual(left['direct'], right['direct'])
        self.assertIn('2026-10-03', missing['error'])
        self.assertEqual(no_split['rows'][2]['daily_gross'], 0)
        self.assertIsNone(no_split['rows'][2]['small_to_big'])
        self.assertIsNone(no_split['small'])
        self.assertTrue(all(row['direct'] == row['gross'] for row in direct['rows']))
        self.assertTrue(too_long['error'] and early['error'])
        self.assertFalse(cleared['rows'] or cleared['error'])

    def test_extended_launch_before_start_uses_each_methods_lowest_daily_estimate(self):
        cases = self.run_node('''(() => {
          const options={start:'2026-10-01',originalEnd:'2026-10-02',end:'2026-10-04',today:'2026-09-30',
            observations:[],hasSmall:false,lockRate:.5};
          return [m.launchExtensionRows({...options,originalRows:[{gross:8},{gross:3}]}),
            m.launchExtensionRows({...options,originalRows:[{gross:0},{gross:9}]}),
            m.launchExtensionRows({...options,originalRows:[]})];
        })()''')
        self.assertEqual([row['gross'] for row in cases[0]['rows']], [3, 3])
        self.assertEqual([row['gross'] for row in cases[1]['rows']], [0, 0])
        self.assertTrue(cases[2]['error'])

    def test_extended_launch_caps_estimated_conversion_by_remaining_reservations(self):
        cases = self.run_node('''(() => {
          const scenario={rows:[{gross:10,date:'2026-10-01',actual:true}],gross:10,small:8,direct:2,lock:5};
          const options={start:'2026-10-01',originalEnd:'2026-10-01',end:'2026-10-04',today:'2026-10-03',
            originalRows:scenario.rows,hasSmall:true,share:.2,lockRate:.5,observations:[{date:'2026-10-02',gross:5,small_to_big:2,direct:3,lock:5}]};
          const calc=(input,cap)=>m.extendLaunchScenario(scenario,m.launchExtensionRows(input),cap);
          return [calc(options,12),calc(options,10),
            calc({...options,observations:[{date:'2026-10-02',gross:5,lock:5}]},12),
            calc({...options,originalEnd:'2026-10-02',observations:[{date:'2026-10-03',gross:11,small_to_big:4,direct:7}]},10)];
        })()''')
        capped, spent, unknown, observed = cases
        self.assertEqual([r['small_to_big'] for r in capped['rows'][1:]], [2, 2, 0])
        self.assertEqual(capped['conversion'], 1)
        self.assertEqual(spent['direct'] + spent['small'], spent['gross'])
        self.assertEqual([r['direct'] for r in spent['rows'][2:]], [10, 10])
        self.assertIsNone(unknown['rows'][-1]['small_to_big'])
        self.assertIsNone(unknown['rows'][-1]['direct'])
        self.assertEqual(observed['rows'][1]['small_to_big'], 4)
        self.assertEqual(observed['rows'][2]['small_to_big'], 0)

    def test_blind_order_flag_requires_an_explicit_value(self):
        from modules.sales_forecast import _blind_order_flag

        self.assertIsNone(_blind_order_flag({'车型': '测试盲订'}))
        self.assertTrue(_blind_order_flag({}, {'是否盲订': '有'}))
        self.assertFalse(_blind_order_flag({'是否盲订': False}, {'是否盲订': True}))

    def test_missing_primary_conversion_does_not_dilute_valid_auxiliary(self):
        from modules.sales_forecast import _history_item
        primary = _history_item({'传播名':'X6M', '小订转化率':None}, True)
        auxiliary = _history_item({'传播名':'V9', '小订转化率':.413}, True)
        rows = [{'item':primary, 'weight':70}, {'item':auxiliary, 'weight':30}]
        result = self.run_node(f"m.referenceParameter({json.dumps(rows)}, 'conversion')")
        self.assertAlmostEqual(result['value'], .413)
        self.assertEqual(result['used'][0]['effectiveWeight'], 1)
        self.assertEqual(result['excluded'][0]['item']['model'], 'X6M')

    def test_reference_rates_skip_missing_and_invalid_without_discarding_zero(self):
        for field in ('conversion', 'direct_share', 'lock_rate', 'net_rate', 'cancel_rate'):
            for missing in ('null', 'undefined', "''", 'NaN', '-1', '1.1'):
                expression = f"m.referenceParameter([{{item:{{{field}:{missing}}},weight:70}},{{item:{{{field}:.6}},weight:30}}],'{field}').value"
                self.assertAlmostEqual(self.run_node(expression), .6)
        self.assertAlmostEqual(self.run_node("m.referenceParameter([{item:{conversion:0},weight:70},{item:{conversion:.4},weight:30}],'conversion').value"), .12)
        self.assertIsNone(self.run_node("m.referenceParameter([{item:{conversion:null},weight:70}],'conversion',.5).value"))
        self.assertAlmostEqual(self.run_node("m.referenceParameter([{item:{conversion:.4,quality_issues:'小订转化率不一致'},weight:70},{item:{conversion:.6},weight:30}],'conversion').value"), .6)
        self.assertAlmostEqual(self.run_node("m.referenceParameter([{item:{direct_share:.98},weight:70},{item:{direct_share:.96},weight:30}],'direct_share').value"), .974)
        self.assertIsNone(self.run_node("m.referenceParameter([{item:{direct_share:1},weight:70}],'direct_share').value"))

    def test_weighted_observations_distinguish_blank_and_zero(self):
        self.assertEqual(self.run_node("m.weightedObserved([{value:null,weight:70},{value:10,weight:30}])"), 10)
        self.assertEqual(self.run_node("m.weightedObserved([{value:0,weight:70},{value:10,weight:30}])"), 3)

    def test_editable_windows_derive_ends_and_keep_unmodified_explicit_dates(self):
        configured = {'launch_date':'2026-09-01', 'days':30, 'end_date':'2026-09-30',
                      'small_start_date':'2026-08-01', 'small_days':20, 'small_end_date':'2026-08-20'}
        original = self.run_node(f'm.forecastWindows({json.dumps(configured)})')
        self.assertEqual(original['endDate'], '2026-09-30')
        self.assertFalse(original['launchChanged'])
        edited = self.run_node(f'm.forecastWindows({json.dumps(configured)},{{days:10,smallStartDate:"2026-08-02",smallDays:5}})')
        self.assertEqual(edited['endDate'], '2026-09-10')
        self.assertEqual(edited['steadyStartDate'], '2026-09-11')
        self.assertEqual(edited['smallEndDate'], '2026-08-06')
        self.assertTrue(edited['launchChanged'])
        self.assertTrue(edited['smallChanged'])
        empty = self.run_node(f'm.forecastWindows({json.dumps(configured)},{{days:""}})')
        self.assertEqual(empty['endDate'], '')
        self.assertEqual(empty['steadyStartDate'], '')

    def test_hourly_reference_priority_and_tiny_recent_share(self):
        result = self.run_node('''(() => {
          const item={small_start_hour:0,small_hourly_curve:Array.from({length:24},(_,i)=>
            i<4?.2+.00001*i:.20003+.79997*(i-3)/20)};
          const hours=[100,1,1,1].map((orders,hour)=>({hour,orders}));
          const fit=m.smallHourlyForecast({hours,startHour:0,references:[{item,weight:1}]});
          const late={small_start_hour:19,small_hourly_curve:Array.from({length:24},(_,i)=>i<19?0:(i-18)/5)};
          const exhausted=m.smallHourlyForecast({hours:[{hour:13,orders:100}],startHour:9,references:[{item:late,weight:1}]});
          return [fit.total,fit.observed,exhausted.total,
            [9,8,11].map(h=>m.hourlyDistance({release_start_hour:h},9))];
        })()''')
        self.assertEqual(result, [515, 103, None, [0, 1, 2]])

    def test_later_publication_time_never_discards_real_observations(self):
        result = self.run_node("m.smallHourlyForecast({hours:[{hour:18,orders:40},{hour:19,orders:40},{hour:20,orders:0}],startHour:20,references:[{item:{small_start_hour:18,small_hourly_curve:[...Array(18).fill(null),.2,.4,.6,.8,.9,1]},weight:100}]})")
        self.assertEqual(result['observed'], 80)
        self.assertEqual(result['start'], 20)
        self.assertEqual(result['total'], 80 + result['remaining'])
        self.assertAlmostEqual(result['actual'][20], 80 / result['total'])
        self.assertAlmostEqual(result['forecast'][-1], 1)

    def test_release_period_priority_and_positive_hour_fallback(self):
        result = self.run_node("(()=>{const h=[{hour:23,orders:2},{hour:8,orders:0},{hour:17,orders:3},{hour:9,orders:null}];return ['上午','下午','晚上','','未维护'].map(p=>m.releaseStartHour(p,h))})()")
        self.assertEqual(result, [9, 14, 19, 17, 17])
        self.assertEqual(self.run_node("m.releaseStartHour('',[{hour:0,orders:1}])"), 0)
        self.assertEqual(self.run_node("m.releaseStartHour('',[{hour:9,orders:0},{hour:25,orders:1}])"), -1)
        self.assertEqual(self.run_node("m.releaseStartHour('',[{hour:8,gross:0},{hour:13,gross:2}], 'gross')"), 13)

    def test_summary_hour_is_consumed_unless_user_changes_date_or_period(self):
        result = self.run_node("(()=>{const t={smallStartDate:'2026-01-01',smallPeriod:'未维护',releaseDefaults:{small_start_date:'2026-01-01',small_period:'未维护',small_release_start_hour:0}},h=[{hour:13,orders:3}];return [m.releaseHourForTarget(t,'small',h),m.releaseHourForTarget({...t,smallPeriod:'晚上'},'small',h),m.releaseHourForTarget({...t,smallStartDate:'2026-01-02'},'small',h),m.smallHourlyStart({release_start_hour:0,small_start_hour:13}),m.smallHourlyStart(m.launchHourlyItem({release_start_hour:17,launch_period:'未维护'}))]})()")
        self.assertEqual(result, [0, 19, 13, 0, 17])

    def test_maintained_reference_period_has_priority_for_both_stages(self):
        result = self.run_node("(()=>{const curve=[...Array(13).fill(0),...Array(11).fill(1)];return [m.smallHourlyStart({launch_period:'上午',small_start_hour:13,small_hourly_curve:curve}),m.smallHourlyStart(m.launchHourlyItem({launch_period:'晚上',hourly_curve:curve})),m.smallHourlyStart(m.launchHourlyItem({hourly_curve:curve})),m.smallHourlyCurve({launch_period:'上午',small_start_hour:13,small_hourly_curve:curve})[9]]})()")
        self.assertEqual(result, [9, 19, 13, 0])

    def test_inferred_summary_period_does_not_snap_exact_hour_to_period_anchor(self):
        result = self.run_node("(()=>{const t={smallStartDate:'2026-01-01',launchDate:'2026-01-02',smallPeriod:'下午',period:'晚上',releaseDefaults:{small_start_date:'2026-01-01',launch_date:'2026-01-02',small_period:'下午',launch_period:'晚上',small_release_start_hour:17,launch_release_start_hour:23}};return [m.releaseHourForTarget(t,'small'),m.releaseHourForTarget(t,'launch'),m.smallHourlyStart({release_start_hour:17,launch_period:'下午'}),m.smallHourlyStart(m.launchHourlyItem({release_start_hour:23,launch_period:'晚上'})),m.releaseHourForTarget({...t,smallPeriod:'上午'},'small')]})()")
        self.assertEqual(result, [17, 23, 17, 23, 9])

    def test_await_maintained_release_does_not_silently_move_it_earlier(self):
        result = self.run_node("m.smallHourlyForecast({hours:[{hour:18,orders:40}],startHour:19})")
        self.assertIsNone(result['total'])
        self.assertEqual(result['observed'], 40)
        self.assertIn('发布时段', result['error'])

    def test_completion_stretch_preserves_four_edge_days_and_middle_mass(self):
        source = [.2, .3, .35, .42, .5, .58, .65, .75, .85, 1]
        for length in (5, 8, 10, 18, 90):
            result = self.run_node(f"m.stretchCompletion({json.dumps(source)},{length})")
            self.assertEqual(len(result), length)
            self.assertEqual(result[:2], source[:2])
            self.assertAlmostEqual(result[-2], .85)
            self.assertAlmostEqual(result[-1], 1)
            self.assertAlmostEqual(result[-3], .75)
            self.assertTrue(all(a <= b for a, b in zip(result, result[1:])))

    def test_completion_stretch_rejects_incompatible_short_or_missing_curves(self):
        self.assertEqual(self.run_node("m.stretchCompletion([.2,.4,.8,1],8)"), [])
        self.assertEqual(self.run_node("m.stretchCompletion([.2,.4,.8,1],4)"), [.2,.4,.8,1])
        self.assertEqual(self.run_node("m.stretchCompletion([.1,.2,null,.8,1],10)"), [])
        self.assertEqual(self.run_node("m.stretchCompletion([.1,.4,.3,.8,1],10)"), [])

    def test_full_launch_baseline_retains_early_and_middle_observations(self):
        result = self.run_node("(()=>{const rows=Array.from({length:30},(_,i)=>({date:'2026-09-'+String(i+1).padStart(2,'0'),direct:i===0?300:30,gross:500,lock:400}));const args={rows,launchDate:'2026-09-01',endDate:'2026-09-30',today:'2026-10-01'};const a=m.launchDirectBaseline(args);rows[10].direct=400;return [a,m.launchDirectBaseline(args)];})()")
        self.assertEqual(result[0]['days'], 30)
        self.assertNotEqual(result[0]['level'], result[1]['level'])
        self.assertNotEqual(result[0]['ratio'], result[1]['ratio'])

    def test_steady_reference_compares_shape_not_absolute_sales(self):
        result = self.run_node("(()=>{const base={tier:'SUV',energy:'增程',node:'新车',lock_rate:.8,direct_curve:[10,8,6,4,2],steady_curve:[5,4,3]};const target={tier:'SUV',energy:'增程',node:'新车'},current={...base,launch_days:5};return [m.steadyReferenceScore(base,target,current),m.steadyReferenceScore({...base,direct_curve:base.direct_curve.map(v=>v*100),steady_curve:base.steady_curve.map(v=>v*100)},target,current),m.steadyReferenceScore({...base,direct_curve:[2,4,6,8,10]},target,current)];})()")
        self.assertTrue(result[0]['eligible'])
        self.assertAlmostEqual(result[0]['score'], result[1]['score'])
        self.assertGreater(result[0]['score'], result[2]['score'])

    def test_launch_hourly_adapter_preserves_release_hour_and_absolute_invariance(self):
        result = self.run_node("(()=>{const hours=[{hour:18,orders:40},{hour:19,orders:40}],curve=[...Array(18).fill(0),.2,.4,.6,.8,.9,1];return [100,100000].map(d1_gross=>m.smallHourlyForecast({hours,references:[{item:m.launchHourlyItem({hourly_curve:curve,d1_gross}),weight:100}]}));})()")
        self.assertEqual(result[0], result[1])
        self.assertEqual(result[0]['total'], 200)
        self.assertTrue(all(v is None for v in result[0]['actual'][:18]))

    def test_shared_import_keeps_separate_small_and_gross_columns(self):
        importer = json.dumps(str(ROOT / "templates" / "forecast-import.js"))
        result = self.run_node(f"require({importer}).normalize([['车型','日期','预测小订','预测大定'],['A','2026-09-01',0,120],['A','2026-09-02','',150]])")
        self.assertEqual(result, [{'model':'A','date':'2026-09-01','small':0,'gross':120},{'model':'A','date':'2026-09-02','gross':150}])


    def test_small_hourly_prediction_uses_shape_and_freezes_observations(self):
        expression = "(()=>{const item={small_start_hour:18,small_hourly_curve:[...Array(18).fill(null),.2,.4,.6,.8,.9,1]},hours=[{hour:18,orders:40},{hour:19,orders:40}];return [100,100000].map(total=>m.smallHourlyForecast({hours,references:[{item:{...item,total,d1_gross:total},weight:100}]}))})()"
        low, high = self.run_node(expression)
        self.assertEqual(low, high)
        self.assertEqual(low['observed'], 80)
        self.assertEqual(low['total'], 200)
        self.assertEqual(low['remaining'], 120)
        self.assertEqual(sum(value or 0 for value in low['predictedHours']), 120)
        self.assertTrue(all(value is None for value in low['actual'][:18]))
        self.assertEqual(low['forecast'][-1], 1)

    def test_small_hourly_score_ignores_absolute_size_and_prefers_shape_time(self):
        result = self.run_node("(()=>{const curve=[...Array(18).fill(null),.2,.4,.6,.8,.9,1],current={hours:[{hour:18,orders:40},{hour:19,orders:40}],startHour:18};return {same:m.smallHourlyReferenceScore({total:1,small_start_hour:18,small_hourly_curve:curve},current),huge:m.smallHourlyReferenceScore({total:100000,small_start_hour:18,small_hourly_curve:curve},current),different:m.smallHourlyReferenceScore({small_start_hour:8,small_hourly_curve:[...Array(8).fill(null),.8,...Array(15).fill(1)]},current)}})()")
        self.assertEqual(result['same']['score'], result['huge']['score'])
        self.assertGreater(result['same']['score'], result['different']['score'])
        self.assertEqual({part['key'] for part in result['same']['parts']}, {'release_hour', 'hour_slope', 'hour_progress'})

    def test_intraday_missing_components_conserve_observed_gross(self):
        for snapshot in ("{gross:100}", "{gross:100,small_to_big:0,direct:0}", "{gross:100,small_to_big:60,direct:40}"):
            result = self.run_node(f"m.intradayComponents({snapshot},.5,.6)")
            self.assertEqual(result['gross'], 200)
            self.assertEqual(result['small'] + result['direct'], 200)
            self.assertEqual(result['observedSmall'] + result['observedDirect'], 100)
        result = self.run_node("m.intradayComponents({gross:100,small_to_big:0},.5,.6)")
        self.assertEqual(result['observedSmall'], 0)
        self.assertEqual(result['observedDirect'], 100)
        self.assertEqual(self.run_node("m.intradayComponents(null,1,.6).gross"), 0)

    def test_hourly_same_day_denominator_and_duplicate_hours(self):
        result = self.run_node("m.hourlyComparison({date:'2026-09-01',hours:[{hour:8,gross:20},{hour:8,gross:30},{hour:9,gross:50}]},{today:'2026-09-02',dailyTotal:200})")
        self.assertEqual(result['actual'][8], .25)
        self.assertEqual(result['actual'][9], .5)
        self.assertIsNone(result['actual'][23])
        self.assertTrue(all(value is None for value in result['forecast']))
        future = self.run_node("m.hourlyComparison({date:'2026-09-03',hours:[{hour:8,gross:100}]},{today:'2026-09-02'})")
        self.assertTrue(all(value is None for value in future['actual']))

    def test_intraday_estimates_never_replace_observed_components(self):
        for snapshot, known_small, known_direct, observed in (
            ('{gross:100,small_to_big:70,direct:20}', 70, 20, 100),
            ('{gross:100,small_to_big:70,direct:40}', 70, 40, 110),
            ('{small_to_big:70,direct:20}', 70, 20, 90),
        ):
            with self.subTest(snapshot=snapshot):
                result = self.run_node(f'm.intradayComponents({snapshot},.9,.1)')
                self.assertGreaterEqual(result['observedSmall'], known_small)
                self.assertGreaterEqual(result['observedDirect'], known_direct)
                self.assertGreaterEqual(result['small'], known_small)
                self.assertGreaterEqual(result['direct'], known_direct)
                self.assertEqual(result['observedSmall'] + result['observedDirect'], observed)
                self.assertEqual(result['small'] + result['direct'], result['gross'])

    def test_intraday_floor_conserves_remaining_or_raises_to_actual(self):
        result = self.run_node("m.applyObservedFloor([10,20,30],40)")
        self.assertEqual(result['values'][0], 40)
        self.assertEqual(sum(result['values']), 60)
        self.assertEqual(result['raised'], 0)
        self.assertEqual(self.run_node("m.applyObservedFloor([10,20,30],90)"), {'values':[90,0,0], 'raised':30})

    def test_intraday_reference_uses_completed_non_d1_same_calendar_days(self):
        result = self.run_node("m.intradayReference({today:'2026-09-05',launchDate:'2026-09-01',dayType:d=>['2026-09-03','2026-09-05'].includes(d)?'holiday':'workday',days:[1,2,3,4,5].map(n=>({date:'2026-09-0'+n,gross:100})),buckets:[1,2,3,4,5].map(n=>({date:'2026-09-0'+n,hours:[{hour:n,gross:100}]}))})")
        self.assertEqual(result['days'], 1)
        self.assertTrue(result['sameType'])
        self.assertEqual(result['curve'][:5], [0,0,0,1,1])
        self.assertEqual(result['curve'][-1], 1)

    def run_node(self, expression: str):
        module = json.dumps(str(ROOT / "templates" / "forecast-math.js"))
        result = subprocess.run(
            ["node", "-e", f"const m=require({module});console.log(JSON.stringify({expression}))"],
            check=True,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
        )
        return json.loads(result.stdout)

    def test_default_bridge_weights_are_bounded_for_any_horizon(self):
        self.assertEqual(self.run_node("m.defaultBridgeWeights(0)"), [])
        self.assertEqual(self.run_node("m.defaultBridgeWeights(1)"), [0])
        self.assertEqual(self.run_node("m.defaultBridgeWeights(2)"), [0, .5])
        self.assertEqual(self.run_node("m.defaultBridgeWeights(30)"), [0, .5] + [1] * 28)

    def test_partial_bridge_weights_override_only_supplied_days(self):
        cases = [
            ('', [0, .5, 1, 1]),
            ('2', [2, .5, 1, 1]),
            ('0， 2', [0, 2, 1, 1]),
            ('0.75 0.4, 0 2', [.75, .4, 0, 2]),
        ]
        for text, expected in cases:
            with self.subTest(text=text):
                result = self.run_node(f"m.resolveBridgeWeights({json.dumps(text)}, 4)")
                self.assertEqual(result, {'weights': expected, 'error': ''})
        for text in ['x', '-1', 'Infinity', '0,,1', '0,', ',1', '1,2,3,4,5']:
            with self.subTest(text=text):
                result = self.run_node(f"m.resolveBridgeWeights({json.dumps(text)}, 4)")
                self.assertTrue(result['error'])

    def test_launch_direct_baseline_uses_completed_direct_orders(self):
        result = self.run_node("m.launchDirectBaseline({launchDate:'2026-09-01',endDate:'2026-09-03',today:'2026-09-03',rows:[{date:'2026-09-01',direct:40,gross:100,lock:80},{date:'2026-09-02',direct:60,gross:100,lock:80},{date:'2026-09-03',direct:999,gross:999,lock:999}]})")
        self.assertTrue(result['available'])
        self.assertEqual(result['days'], 2)
        self.assertAlmostEqual(result['level'], 50)
        self.assertEqual((result['first'],result['last']),('2026-09-01','2026-09-02'))
        self.assertEqual(result['ratio'], 1)

    def test_launch_direct_lock_missing_is_not_zero_or_historical(self):
        result = self.run_node("m.launchDirectBaseline({launchDate:'2026-09-01',endDate:'2026-09-03',today:'2026-09-02',rows:[{date:'2026-09-01',direct:null,gross:100,lock:80}]})")
        self.assertFalse(result['available'])
        self.assertIsNone(result['level'])

    def test_steady_daily_uses_even_one_actual_day_and_keeps_zero(self):
        for value in (0, 150):
            result = self.run_node("m.recentSteadyBaseline({startDate:'2026-09-01',today:'2026-09-02',factor:()=>1.5,rows:[{date:'2026-09-01',lock:" + str(value) + "},{date:'2026-09-02',lock:999}]})")
            self.assertTrue(result['available'])
            self.assertEqual(result['level'], value / 1.5)
            self.assertEqual(result['days'], 1)

    def test_steady_daily_does_not_bridge_missing_yesterday(self):
        result = self.run_node("m.recentSteadyBaseline({startDate:'2026-09-01',today:'2026-09-03',rows:[{date:'2026-09-01',lock:100},{date:'2026-09-02',lock:null}]})")
        self.assertFalse(result['available'])

    def test_daily_slope_is_adjacent_change_and_preserves_gaps(self):
        result = self.run_node("m.dailySlope([100,80,0,50,null,60,90])")
        self.assertIsNone(result[0])
        self.assertAlmostEqual(result[1], -.2)
        self.assertEqual(result[2], -1)
        self.assertEqual(result[3:6], [None, None, None])
        self.assertEqual(result[6], .5)

    def test_bounded_bridge_matches_example_and_keeps_tail_shape(self):
        result = self.run_node("m.anchoredAllocate({remaining:350,anchor:100,shapes:[1,.8,.6,.4],factors:[1,1,1,1],weights:m.defaultBridgeWeights(4)})")
        self.assertEqual(result['values'], [100,100,90,60])
        self.assertEqual(sum(result['values']), 350)

    def test_small_days_need_only_completed_dates_not_final_total(self):
        result = self.run_node("m.completedSmallOrderDays('2026-09-01','2026-09-10','2026-09-03',[{date:'2026-09-01',orders:100},{date:'2026-09-02',orders:0},{date:'2026-09-03',orders:999}])")
        self.assertEqual(result['expected'], 2)
        self.assertEqual(result['missing'], [])
        self.assertEqual([row['orders'] for row in result['rows']], [100, 0])

    def test_small_days_do_not_compress_gaps_or_turn_null_into_zero(self):
        result = self.run_node("m.completedSmallOrderDays('2026-09-01','2026-09-10','2026-09-04',[{date:'2026-09-01',orders:null},{date:'2026-09-03',orders:30}])")
        self.assertEqual(result['missing'], ['D1', 'D2'])
        self.assertEqual(result['rows'][0]['label'], 'D3')

    def test_small_days_fallback_is_by_absolute_date(self):
        result = self.run_node("m.completedSmallOrderDays('2026-09-01','2026-09-10','2026-09-03',[{date:'2026-09-01',orders:100}],[{date:'2026-09-01',orders:900},{date:'2026-09-02',orders:200}])")
        self.assertEqual([row['orders'] for row in result['rows']], [100, 200])
        self.assertEqual(result['missing'], [])

    def test_small_d1_does_not_require_completed_days(self):
        result = self.run_node("m.completedSmallOrderDays('2026-09-01','2026-09-10','2026-09-01',[])")
        self.assertEqual(result['expected'], 0)
        self.assertEqual(result['missing'], [])

    def test_bridge_preserves_first_day_and_total(self):
        result = self.run_node("m.anchoredAllocate({remaining:3600,anchor:1000,anchorShape:1,shapes:[.9,.8,.7,.6],factors:[1,1,1,1],weights:[0,20,35,45]})")
        self.assertEqual(result['values'][0],900)
        self.assertEqual(sum(result['values']),3600)
        self.assertEqual(result['error'],'')

    def test_bridge_calendar_removes_anchor_factor_before_applying_future_factor(self):
        result = self.run_node("m.anchoredAllocate({remaining:1900,anchor:1200,anchorFactor:1.2,anchorShape:1,shapes:[.9,.8],factors:[1.2,1],weights:[0,1]})")
        self.assertEqual(result['values'],[1080,820])

    def test_bridge_negative_difference_never_creates_negative_days(self):
        result = self.run_node("m.anchoredAllocate({remaining:200,anchor:1000,shapes:[.9,.8,.7],factors:[1,1,1],weights:[0,1,2]})")
        self.assertEqual(sum(result['values']),200)
        self.assertTrue(all(value>=0 for value in result['values']))
        self.assertTrue(result['warnings'])

    def test_manual_bridge_weights_change_distribution_not_total(self):
        a = self.run_node("m.anchoredAllocate({remaining:2000,anchor:1000,shapes:[.9,.8],factors:[1,1],weights:[0,1]})")
        b = self.run_node("m.anchoredAllocate({remaining:2000,anchor:1000,shapes:[.9,.8],factors:[1,1],weights:[1,0]})")
        self.assertEqual(a['values'],[900,1100])
        self.assertEqual(b['values'],[1200,800])

    def test_bridge_rejects_all_zero_adjustment_weights(self):
        result = self.run_node("m.anchoredAllocate({remaining:2000,anchor:1000,shapes:[.9,.8],factors:[1,1],weights:[0,0]})")
        self.assertTrue(result['error'])

    def test_bridge_last_day_absorbs_remaining_with_warning(self):
        result = self.run_node("m.anchoredAllocate({remaining:300,anchor:1000,shapes:[.9],factors:[1],weights:[0]})")
        self.assertEqual(result['values'],[300])
        self.assertTrue(result['warnings'])

    def test_completion_floor_is_transparent(self):
        result = self.run_node("m.protectCompletion(0.002)")
        self.assertTrue(result["valid"])
        self.assertTrue(result["clamped"])
        self.assertEqual(result["raw"], 0.002)
        self.assertEqual(result["applied"], 0.005)

    def test_normal_completion_is_not_modified(self):
        result = self.run_node("m.protectCompletion(0.35)")
        self.assertFalse(result["clamped"])
        self.assertEqual(result["applied"], 0.35)

    def test_integer_distribution_preserves_total(self):
        result = self.run_node("m.distributeInteger(101,[1,2,3])")
        self.assertEqual(sum(result), 101)
        self.assertEqual(len(result), 3)

    def test_unmaintained_attributes_are_not_valid_evidence(self):
        result = self.run_node("[m.isKnownAttribute('未维护'),m.isKnownAttribute('待维护'),m.isKnownAttribute('SUV')]")
        self.assertEqual(result, [False, False, True])

    def test_small_reference_requires_three_valid_evidence_items(self):
        insufficient = self.run_node(
            "m.smallReferenceScore({tier:'SUV',energy:'增程',total:100},"
            "{tier:'SUV',energy:'增程',node:'未维护',smallDays:0},{total:0},3)"
        )
        eligible = self.run_node(
            "m.smallReferenceScore({tier:'SUV',energy:'增程',node:'年度换代',total:100},"
            "{tier:'SUV',energy:'增程',node:'年度换代',smallDays:0},{total:0},3)"
        )
        self.assertEqual(insufficient["evidenceCount"], 2)
        self.assertFalse(insufficient["eligible"])
        self.assertEqual(eligible["evidenceCount"], 3)
        self.assertTrue(eligible["eligible"])

    def score_small_history(self, cases):
        # The target and the completed historical event start in different months.
        history = {
            'tier': 'SUV', 'energy': '纯电', 'node': '新车', 'days': 3,
            'small_start_date': '2026-08-01', 'daily_actual': True, 'total': 1050,
            'dates': ['2026-08-01', '2026-08-02', '2026-08-03'],
            'daily_orders': [100, 50, 900],
        }
        target = {'tier': 'SUV', 'energy': '纯电', 'node': '新车', 'smallDays': 3,
                  'smallStartDate': '2026-11-10'}
        return self.run_node(
            f"({json.dumps(cases)}).map(([changes,current])=>"
            f"m.smallReferenceScore({{...{json.dumps(history)},...changes}},{json.dumps(target)},current,3))"
        )

    def test_small_observation_uses_only_consecutive_completed_days(self):
        result = self.run_node("""(()=>{
          const target={smallStartDate:'2026-11-10',smallEndDate:'2026-11-14',smallDays:5};
          const daily=[{date:'2026-11-10',orders:100},{date:'2026-11-11',orders:50},
                       {date:'2026-11-12',orders:700}];
          const observe=rows=>m.smallScoreObservation(target,'2026-11-12',{small_daily_days:rows},
            {total:9999,daily_actual:false},'2026-11-12T15:30:00').completedOrders;
          return [observe(daily),observe([daily[0],daily[2]]),observe([daily[1],daily[2]])];
        })()""")
        self.assertEqual(result, [[100, 50], [100], []])

    def test_small_d1_observation_excludes_the_unfinished_hour_and_day_snapshot(self):
        result = self.run_node("""(()=>{
          const start='2026-11-10',target={smallStartDate:start,smallEndDate:'2026-11-14',
            smallDays:5,smallPeriod:'晚上',releaseDefaults:{small_period:'晚上',
              small_start_date:start,small_release_start_hour:18}};
          const actual={small_daily_days:[{date:start,orders:9999}],small_hourly_days:[{
            date:start,hours:[{hour:18,orders:90},{hour:19,orders:30},{hour:20,orders:700}],
            orders:820,last_hour:20}]};
          return m.smallScoreObservation(target,start,actual,{total:88888},start+'T20:30:00');
        })()""")
        self.assertEqual(result['completedOrders'], [])
        self.assertEqual(result['d1Hours']['elapsed'], 2)
        self.assertEqual(result['d1Hours']['orders'], 120)

    def test_reference_price_and_generation_similarity(self):
        result = self.run_node("""(() => {
            const target = {name:'问界 M9 2026款',price_yuan:400000};
            const match = (model, price_yuan, primary_generation) =>
                m.vehicleMatch(target, {model, price_yuan, primary_generation});
            return [
                match('问界 ｍ９ 2025年款', 360000),
                match('问界 M9 2025款 增程版', 500000, '问界 M9 2025款'),
                match('问界 M9T 2025款', 0),
                match('其他 M9 2025款', null),
                match('问界 M9', -1),
                m.vehicleMatch({name:'享界 S9 2026款'}, {model:'享界 S9T 2025款',price_yuan:300000})
            ];
        })()""")
        self.assertEqual([r['sameSeriesYear'] for r in result], [True, True, False, False, False, False])
        self.assertEqual([r['parts'][0]['value'] for r in result], [1, 1, 0, 0, .65, 0])
        self.assertEqual([p['value'] for r in result for p in r['parts'] if p['key'] == 'price'], [.9, .8])

    def test_default_reference_weights_allocate_five_percent_to_series(self):
        script = read_template(ROOT / "templates/dashboard.js")
        start = script.index("    const scoreSpecs=")
        end = script.index("    const calendarByTarget=", start)
        daily = script[script.index("    const dailyDefaults="):script.index("    const calendarRule=")]
        weights = self.run_node("(()=>{const window={ForecastMath:m},defaults=m.smallScoreWeights;" + daily + script[start:end] + """
            const groups = Object.fromEntries(Object.entries(scoreSpecs).map(([task, specs]) =>
                [task, Object.fromEntries(specs.map(([,key,w]) => [key,w]))]));
            return {...groups, small:m.smallScoreWeights, small_hourly:m.smallHourlyScoreWeights,
                    small_daily:dailyDefaults, steady:m.steadyScoreWeights};
        })()""")
        expected = {
            'small': dict(d1=.205, size=.165, slope=.40),
            'small_daily': dict(d1=.1025, size=.0825, slope=.40, days=.1125, calendar=.0925),
            'hourly': dict(hour_slope=.435, hour_progress=.275, release_hour=.16),
            'small_progress': dict(earlySmall=.165, smallSlope=.145, dnSmallShape=.12, recentDailySlope=.30),
            'direct_progress': dict(earlyDirect=.165, directSlope=.145, dnDirectShape=.12, recentDailySlope=.30),
            'conversion': dict(earlySmall=.165, smallSlope=.145, dnSmallShape=.05, recentDailySlope=.15, cumulativeConversion=.20),
            'direct_share': dict(earlyDirect=.165, directSlope=.145, dnDirectShape=.05, recentDailySlope=.15, cumulativeDirectShare=.20),
            'lock': dict(earlyCancel=.107, recentDailySlope=.15, cumulativeLock=.25, cumulativeRetention=.155),
            'daily': dict(recentDailySlope=.47),
            'daily_slope': dict(dailySlopeMatch=.39),
            'scale': dict(size=.31),
            'steady': dict(launch_shape=.515, steady_shape=.235),
        }
        expected['small_hourly'] = expected['hourly']
        self.assertEqual(weights.keys(), expected.keys())
        field_sets = {k if k in {"small", "steady"} else k.replace("_", ".") if k in {"small_hourly", "small_daily"}
                      else "launch." + k: set(v) for k, v in weights.items()}
        self.assertEqual(field_sets, FIELDS)
        for task, changes in expected.items():
            with self.subTest(task=task):
                self.assertAlmostEqual(sum(weights[task].values()), 1)
                for key, value in dict(series=.05, price=.08, **changes).items():
                    self.assertAlmostEqual(weights[task][key], value, key)

    def test_vehicle_contributions_are_capped_with_missing_observations(self):
        cases = self.run_node("""(() => {
            const target={name:'问界 M7 2027款',tier:'SUV',energy:'增程',price_yuan:300000};
            const item={model:'问界 M7 2024款',tier:'SUV',energy:'增程',price_yuan:300000,
                small_start_hour:18,daily_orders:[100],direct_curve:[10,5,1]};
            return [
                m.smallReferenceScore(item,target,{completedOrders:[100]}),
                m.smallHourlyReferenceScore(item,{startHour:18,target,hours:[{hour:18,orders:100}]}),
                m.steadyReferenceScore(item,target,{direct_curve:[10,5,1]}),
                m.scoredEvidence([{key:'series',value:1,weight:.05},{key:'d1',value:NaN,weight:.40}]),
                m.scoredEvidence([{key:'series',value:1,weight:.25},{key:'d1',value:0,weight:.75}]),
                m.scoredEvidence([{key:'series',value:1,weight:0},{key:'d1',value:1,weight:0}]),
            ];
        })()""")
        for case in cases[:3]:
            parts = {p['key']: p for p in case['parts']}
            self.assertAlmostEqual(parts['series']['contribution'], 5)
            self.assertAlmostEqual(parts['price']['contribution'], 8)
            self.assertAlmostEqual(sum(p['appliedWeight'] for p in case['parts']), 1)
            self.assertAlmostEqual(sum(p['contribution'] for p in case['parts']), 100 * case['score'])
        self.assertAlmostEqual(cases[3]['score'], .05)
        self.assertAlmostEqual(cases[4]['score'], .25)
        self.assertEqual(cases[5]['score'], 0)
        self.assertFalse(cases[5]['eligible'])

    def test_reference_similarity_changes_rank_with_other_evidence_equal(self):
        results = self.run_node("""(() => {
            const common = {tier:'大型SUV', energy:'增程', node:'改款', days:21,
                release_weeks:[{week:6,level:120},{week:7,level:100},{week:8,level:90}]};
            const target = {...common, name:'问界 M9 2026款', price_yuan:400000};
            const rows = [{model:'问界 M9 2025款', price_yuan:390000},
                          {model:'问界 M8 2025款', price_yuan:390000},
                          {model:'问界 M8 2024款', price_yuan:200000}];
            return [m.smallReferenceScore, m.steadyReferenceScore].map(score =>
                rows.map(item => score({...common,...item}, target, common)));
        })()""")
        for same, near, far in results:
            self.assertTrue(all(row['eligible'] for row in (same, near, far)))
            self.assertGreater(same['score'], near['score'])
            self.assertGreater(near['score'], far['score'])
            parts = {p['key']: p['weight'] for p in same['parts']}
            self.assertAlmostEqual(parts['series'], .05)
            self.assertAlmostEqual(parts['price'], .08)
        self.assertIn('steady_shape', parts)

    def test_small_score_compares_same_elapsed_days_and_separates_d1(self):
        observed = {'completedOrders': [100, 50], 'total': 888888}
        baseline, future, different_d1, first_day = self.score_small_history([
            [{}, observed],
            [{'daily_orders': [100, 50, 5], 'total': 155}, observed],
            [{'daily_orders': [50, 100, 900]}, observed],
            [{}, {'completedOrders': [100]}],
        ])
        self.assertEqual(baseline, future, 'Historical D3 and final total cannot affect a D2 score')
        parts = {part['key']: part for part in different_d1['parts']}
        self.assertEqual({key: part['weight'] for key, part in parts.items()},
                         {'d1': .205, 'size': .165, 'tier': .04, 'node': .025, 'energy': .015, 'days': .02})
        self.assertEqual(parts['d1']['value'], .5)
        self.assertEqual(parts['size']['value'], 1)
        self.assertAlmostEqual(baseline['score'], 1)
        self.assertAlmostEqual(different_d1['score'], (.205*.5 + .265)/.47)
        first_keys = {part['key'] for part in first_day['parts']}
        self.assertIn('d1', first_keys)
        self.assertNotIn('size', first_keys, 'Do not count the first day twice')

    def test_small_score_stretches_only_closed_history_middle(self):
        result = self.run_node("""(()=>{
          const target={smallDays:8,smallStartDate:'2026-11-01'};
          const item={days:6,small_start_date:'2026-10-01',daily_actual:true,daily_orders:[60,40,20,20,30,50]};
          const get=(completedOrders, extra={}, asOf='2026-11-08')=>m.smallReferenceScore(
            {...item,...extra},target,{completedOrders,asOf}).parts.find(p=>p.key==='size');
          return [2,3,4,5,6,7,8].map(n=>get([60,40,10,10,10,10,30,50].slice(0,n)))
            .concat([get([60,40,10],{total_complete:false}),get([60,40,10],{},'2026-10-05'),
                     get([60,40,10],{daily_orders:[60,40,null,20,30,50]})]);
        })()""")
        for row in result[:7]:
            self.assertAlmostEqual(row["value"], 1)
        self.assertIn("6→8天折算", result[5]["evidence"])
        self.assertEqual(result[7:], [None]*3)

    def test_small_slope_compares_completed_observations_with_calendar_and_closing_alignment(self):
        results=self.run_node("""(()=>{
          const ref={days:6,small_start_date:'2026-10-01',daily_actual:true,daily_orders:[10,20,10,20,10,40]};
          const target={smallDays:8,smallStartDate:'2026-11-01'};
          const observed=[10,20,20,20,99,20,10,40];
          const calc=(count,factor,orders=observed,weights=m.smallScoreWeights)=>m.smallReferenceScore(
            ref,target,{completedOrders:orders.slice(0,count),factor},3,weights);
          const factor=(date,index)=>date===target.smallStartDate && index===2?2:1;
          const get=(...args)=>calc(...args).parts.find(p=>p.key==='slope');
          return [get(1,factor),get(2,factor),get(3,factor),get(4,factor),get(4,()=>1),get(4,factor,[10,0,20,20]),get(8,factor),
            calc(4,()=>1,observed,{...m.smallScoreWeights,slope:1,d1:0,size:0,days:0}).score];
        })()""")
        insufficient, first, second, aligned, unadjusted, zero, closing, custom = results
        self.assertIsNone(insufficient)
        self.assertEqual(first['value'], 1)
        self.assertIn('D2', first['evidence'])
        self.assertEqual(second['value'], 1)
        self.assertAlmostEqual(zero['value'], .5)  # D2 drops to zero, D3 has no denominator, D4 matches.
        self.assertNotIn('D3', zero['evidence'])
        self.assertAlmostEqual(aligned['value'], 1)
        self.assertEqual(aligned['weight'], .40)
        self.assertAlmostEqual(unadjusted['value'], 2/3)
        self.assertAlmostEqual(closing['value'], 1)
        self.assertIn('D7', closing['evidence'])
        self.assertIn('D5', closing['evidence'])
        self.assertAlmostEqual(custom, 2/3)

    def test_small_slope_uses_the_opening_and_every_valid_pair_with_extra_recent_weight(self):
        results = self.run_node("""(()=>{
          const target={smallDays:10, smallStartDate:'2026-11-01'};
          const current={completedOrders:[10,10,10,10,10,10,10], factor:()=>1};
          const score=(daily_orders, observation=current, days=10)=>m.smallReferenceScore(
            {days,small_start_date:'2026-10-01',daily_actual:true,daily_orders},target,observation
          ).parts.find(part=>part.key==='slope');
          return [score([10,10,10,10,10,10,10]),score([20,10,10,10,10,10,10]),
                  score([10,10,10,10,10,10,20]),score([10,10,null,20,10,20,10]),
                  score([10,10],{completedOrders:[10,10],factor:()=>1},2),
                  score([0,10],{completedOrders:[0,10],factor:()=>1})];
        })()""")
        exact, early, recent, gap, short, no_base = results
        self.assertEqual(exact['value'], 1)
        self.assertAlmostEqual(early['value'], 1 - .5/9)
        self.assertAlmostEqual(recent['value'], 1 - 1/9)
        self.assertIn('D2', early['evidence'])
        self.assertIn('D7', early['evidence'])
        self.assertEqual(gap['value'], 1)
        self.assertNotIn('D4', gap['evidence'])
        self.assertEqual(short['value'], 1)
        self.assertIsNone(no_base)

    def test_daily_slope_evidence_normalizes_each_events_multipliers(self):
        results = self.run_node("""(()=>{
          const calc=(current,reference,factors,refFactors)=>m.recentDailySlopeEvidence({
            current,reference,currentDays:8,referenceDays:8,
            currentFactor:i=>factors[i],referenceFactor:i=>refFactors[i]});
          // Both have a flat underlying daily quantity; their workdays, weekends
          // and holidays occur on different release days.
          return [calc([100,100,120,150],[200,300,200,240],[1,1,1.2,1.5],[1,1.5,1,1.2]),
                  calc([100,100,120,150],[200,300,200,240],[1,1,1,1],[1,1,1,1]),
                  calc([100,100,120,150],[200,300,200,240],[1,1,0,1.5],[1,1.5,1,1.2])];
        })()""")
        self.assertEqual(results[0]['value'], 1)
        self.assertEqual(results[0]['current'], 'D3 0.0%、D4 0.0%')
        self.assertEqual(results[0]['reference'], results[0]['current'])
        self.assertLess(results[1]['value'], 1)
        self.assertIsNone(results[2])

    def test_daily_slope_evidence_uses_only_complete_adjacent_observations(self):
        flat, missing, zero, zero_drop = self.run_node("""(()=>{
          const calc=(current,reference=current)=>m.recentDailySlopeEvidence({
            current,reference,currentDays:8,referenceDays:8,currentFactor:()=>1,referenceFactor:()=>1});
          return [calc([8,8,8,8,null,700,1,900]),calc([8,8,8,8],[8,8,null,8,8,8]),
                  calc([8,0,1,2]),calc([8,8,8,0])];
        })()""")
        self.assertEqual(flat['current'], 'D3 0.0%、D4 0.0%')
        self.assertIsNone(missing)
        self.assertIsNone(zero)
        self.assertEqual(zero_drop['value'], 1)
        self.assertIn('D4 -100.0%', zero_drop['current'])

    def test_small_slope_requires_dated_evidence_and_normalizes_each_calendar(self):
        from datetime import date, timedelta
        from core.china_calendar import classify_day

        starts = ('2026-01-01', '2025-12-18')
        # The target includes a holiday followed by an adjusted Sunday workday.
        # The reference spans an ordinary weekend.
        calendars = {start: [classify_day(date.fromisoformat(start) + timedelta(days=i))['type']
                             for i in range(5)] for start in starts}
        result = self.run_node('''(()=>{
          const calendars=CALENDARS, weights={workday:1,weekend:1.2,holiday:1.4};
          const [targetStart,historyStart]=Object.keys(calendars);
          const volume=(start,base)=>calendars[start].map(type=>Math.round(base*weights[type]));
          const ref={days:8,small_start_date:historyStart,daily_actual:true,daily_orders:volume(historyStart,200)};
          const target={smallDays:8,smallStartDate:targetStart};
          const factor=(date,i)=>weights[calendars[date]?.[i]] || 1;
          const current={asOf:'2026-01-06',completedOrders:volume(targetStart,100),factor};
          const score=(item,state,obs)=>m.smallReferenceScore(item,state,obs).parts.find(p=>p.key==='slope')?.value;
          return [score(ref,target,current),score(ref,target,{...current,factor:()=>1}),
            score({...ref,small_start_date:null},target,current),
            score(ref,{...target,smallStartDate:'2026-02-30'},current),
            score(ref,target,{...current,factor:undefined}),
            score({...ref,small_start_date:null,dates:['2025-12-18','2025-12-19','2025-12-20','2025-12-21','2025-12-22']},target,current)];
        })()'''.replace('CALENDARS', json.dumps(calendars)))
        corrected, raw, no_history_date, invalid_target_date, no_calendar, dated_rows = result
        self.assertAlmostEqual(corrected, 1)
        self.assertLess(raw, corrected)
        self.assertEqual([no_history_date, invalid_target_date, no_calendar], [None]*3)
        self.assertAlmostEqual(dated_rows, 1)

    def test_small_reference_closing_alignment_excludes_unfinished_and_undated_days_in_replay(self):
        results = self.run_node('''(()=>{
          const target={smallStartDate:'2026-01-01',smallEndDate:'2026-01-06',smallDays:6};
          const history={small_start_date:'2026-01-03',days:10,daily_actual:true,daily_orders:Array(10).fill(10)};
          const days=['01','02','03','04','05','06'];
          const actual={small_daily_days:days.map(d=>({date:'2026-01-'+d,orders:10}))};
          const get=(today,stamp,item=history)=>{
            const observation=m.smallScoreObservation(target,today,actual,null,stamp);
            observation.factor=()=>1;
            return Object.fromEntries(m.smallReferenceScore(item,target,observation).parts.map(p=>[p.key,p.evidence]));
          };
          return [get('2026-01-11','2026-02-01 12:00'),get('2026-02-01','2026-01-12 12:00'),
            get('2026-01-13','2026-02-01 12:00'),
            get('2026-01-13','2026-02-01 12:00',{...history,small_start_date:'',days:6,small_hourly_total:30})];
        })()''')
        no_end, penultimate, complete, undated = results
        self.assertIn('D2', no_end['slope'])
        self.assertNotIn('D9', no_end['slope'])
        self.assertNotIn('D10', no_end['slope'])
        self.assertIn('D9', penultimate['slope'])
        self.assertNotIn('D10', penultimate['slope'])
        self.assertIn('D10', complete['slope'])
        self.assertFalse({'slope','d1','size'} & undated.keys())

    def test_small_score_d1_partial_compares_the_same_hours_since_release(self):
        history = {'release_start_hour': 18, 'daily_orders': [300, 50, 900],
                   'small_hourly_curve': [0]*18 + [.1, .4, .6, .8, .95, 1]}
        first_hours = {'completedOrders': [], 'd1Hours': {'elapsed': 2, 'orders': 120}}
        matching, different, early_sales, missing, past_midnight = self.score_small_history([
            [history, first_hours],
            [history, {'completedOrders': [], 'd1Hours': {'elapsed': 2, 'orders': 60}}],
            [{**history, 'small_hourly_curve': [0]*17 + [.1, .3, .5, .6, .8, .95, 1]}, first_hours],
            [{**history, 'small_hourly_curve': []}, first_hours],
            [history, {'completedOrders': [], 'd1Hours': {'elapsed': 7, 'orders': 120}}],
        ])
        for row, expected in [(matching, 1), (different, .5), (early_sales, 1)]:
            parts = {part['key']: part for part in row['parts']}
            self.assertAlmostEqual(parts['d1']['value'], expected)
            self.assertNotIn('size', parts)
        self.assertIn('120', next(p['evidence'] for p in matching['parts'] if p['key'] == 'd1'))
        for row in [missing, past_midnight]:
            self.assertFalse(row['eligible'])
            self.assertFalse({'size', 'd1'} & {part['key'] for part in row['parts']})

    def test_small_score_gaps_zero_and_missing_observations(self):
        observed = {'completedOrders': [100, 50]}
        no_actuals, future_only, missing_date, true_zero, both_zero = self.score_small_history([
            [{}, {'completedOrders': [], 'total': 1050}],
            [{'daily_actual': False}, observed],
            [{'dates': ['2026-08-01', '2026-08-03'], 'daily_orders': [100, 900]}, observed],
            [{}, {'completedOrders': [0, 50]}],
            [{'daily_orders': [0, 0, 100]}, {'completedOrders': [0, 0]}],
        ])
        for row in [no_actuals, future_only]:
            self.assertFalse({'size','d1'} & {part['key'] for part in row['parts']})
        gap_keys = {part['key'] for part in missing_date['parts']}
        self.assertIn('d1', gap_keys)
        self.assertNotIn('size', gap_keys, 'Missing D2 must not be replaced with D3 or final total')
        zeros = {part['key']: part['value'] for part in true_zero['parts']}
        self.assertEqual(zeros['d1'], 0)
        self.assertAlmostEqual(zeros['size'], 50/150)
        double_zero = {part['key']: part['value'] for part in both_zero['parts']}
        self.assertEqual((double_zero['d1'], double_zero['size']), (1, 1))
        self.assertTrue(no_actuals['eligible'])
        self.assertFalse(missing_date['eligible'])

    def test_small_score_renormalizes_and_ranks_observed_sales_ahead_of_metadata(self):
        observed = {'completedOrders': [100, 50]}
        volumes_match, metadata_match, no_volume = self.score_small_history([
            [{'tier': '轿车', 'node': '改款', 'energy': '纯电'}, observed],
            [{'daily_orders': [10, 5, 900]}, observed],
            [{'tier': '轿车', 'node': '改款'}, {'completedOrders': []}],
        ])
        self.assertGreater(volumes_match['score'], metadata_match['score'])
        self.assertAlmostEqual(no_volume['score'], (.04*.45 + .025*.62 + .015 + .02)/.10)

    def test_steady_reference_requires_three_valid_evidence_items(self):
        insufficient = self.run_node(
            "m.steadyReferenceScore({tier:'SUV',energy:'增程'},"
            "{tier:'SUV',energy:'增程',node:'未维护'},{},3)"
        )
        eligible = self.run_node(
            "m.steadyReferenceScore({tier:'SUV',energy:'增程',node:'年度换代'},"
            "{tier:'SUV',energy:'增程',node:'年度换代'},{},3)"
        )
        self.assertEqual(insufficient["evidenceCount"], 2)
        self.assertFalse(insufficient["eligible"])
        self.assertEqual(eligible["evidenceCount"], 3)
        self.assertFalse(eligible["eligible"])  # Metadata alone cannot establish a trend match.


    def launch_daily(self, expression, values=None):
        item = {'days': 40, 'launch_date': '2026-09-01', 'end_date': '2026-10-10',
                'daily_orders': [100]+[10]*39}
        item.update(values or {})
        return self.run_node(expression.replace('ITEM', json.dumps(item)))

    def test_partial_launch_daily_curve_is_not_stretched_into_full_cycle(self):
        result = self.launch_daily("m.launchDailyReference(ITEM,'2026-10-11')", {'daily_orders':[100]+[10]*19})
        self.assertFalse(result['available'])
        self.assertEqual(len(result['observed']), 20)
        self.assertEqual(result['orders'], [])
        self.assertEqual(self.launch_daily("m.adaptLaunchDailyOrders(ITEM,40,'2026-10-11')", {'daily_orders':[100]+[10]*19}), [])

    def test_ongoing_launch_is_excluded_even_if_future_cells_have_values(self):
        result = self.launch_daily("m.launchDailyReference(ITEM,'2026-09-21')")
        self.assertFalse(result['available'])
        self.assertEqual(result['reason'], '首销期尚未结束')
        self.assertEqual(len(result['observed']), 20)
        self.assertEqual(self.launch_daily("m.adaptLaunchDailyOrders(ITEM,40,'2026-09-21')"), [])

    def test_launch_final_day_is_not_yet_a_completed_reference(self):
        result = self.launch_daily("m.launchDailyReference(ITEM,'2026-10-10')")
        self.assertFalse(result['available'])
        self.assertEqual(len(result['observed']), 39)
        self.assertTrue(self.launch_daily("m.launchDailyReference(ITEM,'2026-10-11')")['available'])

    def test_complete_daily_reference_preserves_edge_days_mass_and_zeros(self):
        item = {'days':8, 'launch_date':'2026-09-01', 'end_date':'2026-09-08', 'daily_orders':[100,20,0,10,15,5,25,35]}
        same = self.launch_daily("m.adaptLaunchDailyOrders(ITEM,8,'2026-09-09')", item)
        for value, expected in zip(same, item['daily_orders']):
            self.assertAlmostEqual(value, expected)
        stretched = self.launch_daily("m.adaptLaunchDailyOrders(ITEM,12,'2026-09-09')", item)
        self.assertAlmostEqual(sum(stretched), sum(item['daily_orders']))
        for actual, expected in zip(stretched[:2]+stretched[-2:], [100,20,25,35]):
            self.assertAlmostEqual(actual, expected)

    def test_daily_reference_rejects_gaps_invalid_counts_and_bad_windows(self):
        for value in (None, '', -1, True):
            with self.subTest(value=value):
                self.assertFalse(self.launch_daily("m.launchDailyReference(ITEM,'2026-10-11')", {'daily_orders':[100,value]+[10]*38})['available'])
        for change in ({'days':0}, {'days':39}, {'launch_date':''}, {'end_date':''}, {'end_date':'2026-02-30'}):
            self.assertFalse(self.launch_daily("m.launchDailyReference(ITEM,'2026-10-11')", change)['available'])

    def daily_runtime(self, expression):
        script = read_template(ROOT / "templates/dashboard.js")
        declarations = [next(line.strip() for line in script.splitlines() if line.strip().startswith('const '+name+'='))
                        for name in ('adaptedDailyOrders', 'naturalDailyOrders', 'dailyUnavailable', 'dailyShape')]
        start = script.index('    const scoreEligibility=')
        ranking = script[start:script.index('    const renderScoreDashboard=', start)]
        valid = {'model':'完整参考', 'days':40, 'launch_date':'2026-09-01', 'end_date':'2026-10-10',
                 'daily_orders':[100]+[10]*39}
        partial = dict(valid, model='未收齐参考', daily_orders=[100]+[10]*19)
        return self.run_node("(()=>{const window={ForecastMath:m},todayIso=()=> '2026-10-11',minimumScoreCoverage=.45;"
            + 'const valid='+json.dumps(valid)+',partial='+json.dumps(partial)+';'
            + "const historyList=[partial,valid],scoredForTask=()=>historyList.map(item=>({item,summary:{coverage:1}}));"
            + "const historicalFactor=()=>1,slotWeight=index=>index===0?.7:.3,genericDailyShape=m.genericDailyShape;"
            + ''.join(declarations) + ranking + 'return '+expression+';})()')

    def test_page_recommendation_excludes_partial_daily_reference(self):
        result = self.daily_runtime("rankedForTask('daily',{days:40}).map(row=>row.item.model)")
        self.assertEqual(result, ['完整参考'])

    def test_stale_manual_partial_reference_does_not_dilute_valid_daily_shape(self):
        result = self.daily_runtime("[dailyShape([partial,valid],5,40),dailyShape([valid],5,40),adaptedDailyOrders(partial,40)]")
        self.assertAlmostEqual(result[0], result[1])
        self.assertEqual(result[2], [])


if __name__ == "__main__":
    unittest.main()
