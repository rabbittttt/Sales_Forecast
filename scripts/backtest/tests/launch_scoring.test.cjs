const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const read = name => fs.readFileSync(path.resolve(__dirname, name), 'utf8');
const math = read('../../generate_html/templates/forecast-math.js')
  .replace('    recentDailySlopeEvidence,', '    dailySlopePairs, recentDailySlopeEvidence,');
const ForecastMath = new Function('globalThis', math + '\nreturn globalThis.ForecastMath;')({});
const launch = read('../../generate_html/templates/launch-workspace.js');
const research = read('../launch_scoring.js');

// Exercise the actual Dn cutoff, stage specs, raw evidence and official summary.
const bind = new Function('window', 'DATA', 'actual', 'config', 'specialDay',
  'const root={}, findActual=()=>actual, sameModel=(a,b)=>a===b, fmt=String,' +
  'calendarProfile=()=>({}), calendarSimilarity=()=>1, adaptationText=()=>"", dailyUnavailable=()=>false,' +
  'observedDailyPrefix=rows=>rows,bridgeSettings=()=>({factors:{regular:1,special:2}}),' +
  'calendarType=(date,index)=>({date,type:specialDay(date,index)?"special":"regular"}),' +
  'dayIndexForDate=(start,date)=>Math.round((Date.parse(date)-Date.parse(start))/86400000);' +
  launch.slice(launch.indexOf('    const configuredAsOfDate='), launch.indexOf('    const updateWeightSummary=')) +
  research + '\nreturn {scoreSummary,scoreSpecs,scoreSpecsForStage,scoreParts,actualSignals,absoluteStage,researchLaunchScore};');
const date = n => new Date(Date.UTC(2026, 0, n)).toISOString().slice(0, 10);
const targetBase = {name:'智界 RX 2027款', tier:'中大型SUV', energy:'增程', node:'全新发布', period:'下午',
  launchDate:date(1), days:14, small:1000, price_yuan:300000};
const repeat = value => Array(14).fill(value);
const history = {model:'智界 RX 2024款', tier:targetBase.tier, energy:targetBase.energy, node:targetBase.node,
  launch_period:'下午', launch_date:'2025-01-01', days:14, small:1000, price_yuan:300000,
  small_progress:[.6,1], direct_progress:[.6,1], daily_small:repeat(60), daily_direct:repeat(40),
  daily_orders:repeat(100), d1_small:60, d1_small_share:.6, d2_small_share:.6, small_d2_d1:1, small_d1_d12:.5,
  d1_direct_share:.4, d2_direct_share:.4, direct_d2_d1:1, direct_d1_d12:.5,
  d1_cancel_rate:0, d2_cancel_rate:0, d12_cancel_rate:0, conversion:.84, direct_share:.4, lock_rate:.7};
function run(scoring, task, n, {reference={}, target={}, rows={}, specialDay=()=>false, weights={}}={}) {
  const current = {...targetBase, ...target}, item = {...history, ...reference};
  const actual = {days:repeat(null).map((_,i)=>({date:date(i+1), small_to_big:60, direct:40, gross:100,
    daily_cancel:0, ...rows[i+1]}))};
  const app = bind({ForecastMath}, {config:{forecast_as_of_date:date(n+1)}}, actual, {scoring}, specialDay);
  for (const spec of app.scoreSpecs[task]) if (spec[1] in weights) spec[2] = weights[spec[1]];
  if (scoring === 'official') {
    const {text, ...result} = app.scoreSummary(item, task, current);
    return {...result, eligible:true};
  }
  const before = ['conversion','direct_share','lock'].includes(task) && !app.actualSignals(current).d1;
  const specs = app.scoreSpecsForStage(task, before ? 'before' : app.absoluteStage(current).key, current);
  const rawParts = app.scoreParts(item, task, current, specs);
  specs.forEach(Object.freeze);
  rawParts.forEach(Object.freeze);
  return app.researchLaunchScore({item, task, target:current, specs, rawParts});
}
const find = (result,key) => result.parts.find(p => p.key === key);
const close = (a,b) => assert.ok(Math.abs(a-b)<1e-10, a+' != '+b);

test('A matches production and B changes only the two parameters from D3', () => {
  for (const task of ['conversion','direct_share','small_progress','direct_progress','lock','scale','daily','daily_slope']) {
    for (const n of [-1,1,2,3,5]) {
      const baseline = run('official',task,n);
      assert.deepEqual(run('current',task,n),baseline);
      if (n<3 || !['conversion','direct_share'].includes(task)) assert.deepEqual(run('levels',task,n),baseline);
    }
  }
});
test('B measures same-age levels independently of normalized shape and terminal ratios', () => {
  const normal = run('levels','conversion',3);
  const lower = run('levels','conversion',3,{reference:{daily_small:repeat(30)}});
  close(find(lower,'dnSmallShape').value,1);
  close(find(lower,'cumulativeConversion').value,.5);
  close(find(lower,'cumulativeConversion').weight,.05);
  assert.ok(normal.score > lower.score);
  const other = run('levels','direct_share',4,{reference:{daily_direct:repeat(20), direct_share:.95}});
  close(find(other,'cumulativeDirectShare').value,.5);
  close(find(other,'cumulativeDirectShare').weight,.20);
  const custom = run('levels','conversion',4,{weights:{dnSmallShape:.2,recentDailySlope:.12}});
  close(find(custom,'cumulativeConversion').weight,.16);
  close(find(custom,'earlySmall').weight,.165);
  close(find(custom,'smallSlope').weight,.145);
});
for (const mode of ['levels','adaptive']) {
  test(mode + ' rejects short, missing or invalid prefixes and preserves observed zero', () => {
    for (const options of [{target:{small:0}}, {reference:{small:null}}, {reference:{daily_small:[60,60]}},
      {reference:{daily_small:[60,null,60]}}, {reference:{days:2}}, {reference:{d1_valid:false}},
      {reference:{launch_date:date(2)}}, {rows:{3:{small_to_big:null}}}]) {
      assert.ok(!find(run(mode,'conversion',3,options),'cumulativeConversion'));
    }
    for (const options of [{reference:{daily_orders:[0,0,0],daily_direct:[0,0,0]}},
      {reference:{daily_orders:[100,100,null]}}, {rows:{2:{direct:101}}}]) {
      assert.ok(!find(run(mode,'direct_share',3,options),'cumulativeDirectShare'));
    }
    close(find(run(mode,'conversion',3,{reference:{daily_small:[0,0,0]}}),'cumulativeConversion').value,0);
    const later = {rows:{4:{direct:999,gross:999}},reference:{daily_direct:[40,40,40,999]}};
    assert.deepEqual(run(mode,'direct_share',3,later),run(mode,'direct_share',3));
  });
}
test('C keeps pre-open fallback but requires observable order evidence after opening', () => {
  assert.equal(run('adaptive','conversion',-1).eligible,true);
  assert.equal(run('adaptive','conversion',1,{reference:{d1_valid:false}}).eligible,false);
  const unavailable = run('adaptive','conversion',1,{rows:{1:{small_to_big:null}}});
  assert.equal(unavailable.eligible,true);
  close(unavailable.coverage,1);
  const zero = run('adaptive','conversion',1,{rows:{1:{small_to_big:0}},reference:{d1_valid:false}});
  assert.equal(zero.eligible,false);
  const noVolume = run('adaptive','conversion',3,{rows:{1:{small_to_big:0},2:{small_to_big:0},3:{small_to_big:0}}});
  close(find(noVolume,'cumulativeConversion').value,0);
  assert.ok(!find(noVolume,'dnSmallShape'));
  const first = run('adaptive','conversion',1);
  close(first.coverage,1);
  close(find(first,'series').contribution,5);
  close(find(first,'price').contribution,8);
  assert.ok(!find(first,'final'));
  for (const task of ['daily','small_progress','direct_progress']) assert.ok(!find(run('adaptive',task,1),'curve'));
  assert.ok(find(run('adaptive','lock',1),'lock'));
});
test('C enters gradually, retains older changes and adjusts each calendar separately', () => {
  for (const n of [3,4,5,6]) {
    const result = run('adaptive','conversion',n);
    close(find(result,'recentDailySlope').weight,Math.min(3,n-2)*.05);
    close(find(result,'cumulativeConversion').weight,.05+Math.min(3,n-2)*.05);
  }
  const lower = {reference:{daily_small:[60,60,30,30,30,30,30]}};
  close(find(run('adaptive','small_progress',6,lower),'recentDailySlope').value,6.5/7);
  const special = {reference:{daily_small:[60,60,120,60]},specialDay:(date,i)=>date===history.launch_date && i===2};
  close(find(run('adaptive','small_progress',4,special),'recentDailySlope').value,1);
  close(find(run('adaptive','small_progress',6,{reference:{daily_small:[60,60,30,null]}}),'recentDailySlope').weight,.10);
});
test('C scores mixed energy types symmetrically', () => {
  const part = (a,b) => find(run('adaptive','conversion',1,{target:{energy:a},reference:{energy:b}}),'energy');
  close(part('增程/纯电','增程').value,part('增程','增程/纯电').value);
  close(part('增程/纯电','纯电/增程').value,1);
});

test('C reserves neutral weight for a missing historical prefix without counting it as evidence',()=>{
  const full=run('adaptive','conversion',4);
  const partial=run('adaptive','conversion',4,{reference:{daily_small:[60,60,60,null]}});
  assert.ok(partial.eligible);
  assert.ok(partial.coverage<full.coverage);
  assert.ok(partial.score<full.score);
  assert.ok(!find(partial,'missingSignal'));
  close(find(partial,'earlySmall').appliedWeight,find(full,'earlySmall').appliedWeight);
});
