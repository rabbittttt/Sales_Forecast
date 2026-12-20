const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const read = name => fs.readFileSync(path.resolve(__dirname, name), 'utf8');
const ForecastMath = require('../../generate_html/templates/forecast-math.js');
const launch = read('../../generate_html/templates/launch-workspace.js');
const python = require('../../generate_html/tests/shared_python.cjs')(process.env.PYTHON);
const trial = require('node:child_process').execFileSync(python, ['-c',
  'import lab_engine, sys; sys.stdout.buffer.write(lab_engine.bundle().encode("utf-8"))'],
  {cwd:path.resolve(__dirname,'..'),encoding:'utf8',maxBuffer:4*1024*1024});

// Exercise the actual Dn cutoff, stage specs, raw evidence and official summary.
const compile = source => new Function('window', 'DATA', 'actual', 'config', 'specialDay',
  'const root={}, findActual=()=>actual, sameModel=(a,b)=>a===b, fmt=String,' +
  'calendarProfile=()=>({}), calendarSimilarity=()=>1, adaptationText=()=>"", dailyUnavailable=()=>false,' +
  'observedDailyPrefix=rows=>rows,bridgeSettings=()=>({factors:{regular:1,special:2}}),' +
  'calendarType=(date,index)=>({date,type:specialDay(date,index)?"special":"regular"}),' +
  'dayIndexForDate=(start,date)=>Math.round((Date.parse(date)-Date.parse(start))/86400000);' +
  source.slice(source.indexOf('    const configuredAsOfDate='), source.indexOf('    const updateWeightSummary=')) +
  '\nreturn {scoreSummary,scoreSpecs};');
const official=compile(launch), research=compile(trial);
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
  const bind = scoring === 'official' ? official : research;
  const app = bind({ForecastMath}, {config:{forecast_as_of_date:date(n+1)}}, actual, {scoring}, specialDay);
  for (const spec of app.scoreSpecs[task]) if (spec[1] in weights) spec[2] = weights[spec[1]];
  const {text, ...result} = app.scoreSummary(item, task, current);
  return result;
}
const find = (result,key) => result.parts.find(p => p.key === key);
const close = (a,b) => assert.ok(Math.abs(a-b)<1e-10, a+' != '+b);

test('A matches production and early decay trial leaves pre-D3 scores intact', () => {
  for (const task of ['conversion','direct_share','small_progress','direct_progress','lock','scale','daily','daily_slope']) {
    for (const n of [-1,1,2,3,5]) {
      const baseline = run('official',task,n);
      assert.deepEqual(run('current',task,n),baseline);
      if (n<3) assert.deepEqual(run('fixedEarly',task,n),baseline);
    }
  }
});
test('Formal parameter scoring uses D1 through Dn levels separately from shape', () => {
  for (const n of [1,2,3,4,5]) {
    const conversion = run('official','conversion',n);
    const share = run('official','direct_share',n);
    if (n<3) {
      assert.ok(!find(conversion,'cumulativeConversion'));
      assert.ok(!find(share,'cumulativeDirectShare'));
      continue;
    }
    const factor=n===5?1+.03/.40:1;
    close(find(conversion,'cumulativeConversion').weight,.20*(n===4?1+.015/.25:factor));
    close(find(share,'cumulativeDirectShare').weight,.20*(n===4?1+.015/.25:factor));
    close(find(conversion,'recentDailySlope').weight,.05*Math.min(n-2,3)*factor);
  }
  const lower = run('official','conversion',3,{reference:{daily_small:repeat(30)}});
  close(find(lower,'dnSmallShape').value,1);
  close(find(lower,'cumulativeConversion').value,.5);
  assert.ok(run('official','conversion',3).score>lower.score);
  assert.match(find(run('official','conversion',3,{target:{smallEstimated:true}}),'cumulativeConversion').current,/预测值/);
});
test('Legacy levels measure same-age levels independently of normalized shape and terminal ratios', () => {
  const normal = run('levels','conversion',3);
  const lower = run('levels','conversion',3,{reference:{daily_small:repeat(30)}});
  close(find(lower,'dnSmallShape').value,1);
  close(find(lower,'cumulativeConversion').value,.5);
  close(find(lower,'cumulativeConversion').weight,.05);
  assert.ok(normal.score > lower.score);
  const other = run('levels','direct_share',4,{reference:{daily_direct:repeat(20), direct_share:.95}});
  close(find(other,'cumulativeDirectShare').value,.5);
  close(find(other,'cumulativeDirectShare').weight,.20);
  const custom = run('levels','conversion',4,{weights:{cumulativeConversion:.16,recentDailySlope:.19}});
  close(find(custom,'cumulativeConversion').weight,.16);
  close(find(custom,'earlySmall').weight,.165);
  close(find(custom,'smallSlope').weight,.145);
});
for (const mode of ['official','levels','adaptive']) {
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
test('Formal scoring keeps pre-open fallback but requires observable order evidence after opening', () => {
  assert.equal(run('official','conversion',-1).eligible,true);
  assert.equal(run('official','conversion',1,{reference:{d1_valid:false}}).eligible,false);
  const unavailable = run('official','conversion',1,{rows:{1:{small_to_big:null}}});
  assert.equal(unavailable.eligible,true);
  close(unavailable.coverage,1);
  const zero = run('official','conversion',1,{rows:{1:{small_to_big:0}},reference:{d1_valid:false}});
  assert.equal(zero.eligible,false);
  const noVolume = run('official','conversion',3,{rows:{1:{small_to_big:0},2:{small_to_big:0},3:{small_to_big:0}}});
  close(find(noVolume,'cumulativeConversion').value,0);
  assert.ok(!find(noVolume,'dnSmallShape'));
  const first = run('official','conversion',1);
  close(first.coverage,1);
  close(find(first,'series').contribution,5);
  close(find(first,'price').contribution,8);
  assert.ok(!find(first,'final'));
  for (const task of ['daily','small_progress','direct_progress']) assert.ok(!find(run('official',task,1),'curve'));
  assert.ok(!find(run('official','lock',1),'lock'));
});
test('Legacy adaptive trial enters gradually, retains older changes and adjusts each calendar separately', () => {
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

test('formal and legacy scores compare against the same observations, not the same budget',()=>{
  const runPre=(mode,reference={})=>run(mode,'conversion',-1,{reference});
  const fresh=runPre('official'), missing=runPre('official',{price_yuan:null});
  close(fresh.score,.26);
  close(fresh.configuredWeight,missing.configuredWeight);
  close(find(fresh,'tier').contribution,4);
  close(find(missing,'size').contribution,5);
  close(missing.score,.22);
  close(missing.neutralPoints,4);
  close(missing.coverage,.18/.26);
  const prior=runPre('previousLaunch');
  close(prior.score,1);
  close(find(prior,'size').appliedWeight,.05*.87/.13);
  close(runPre('previousLaunch',{price_yuan:null}).score,1);
  assert.deepEqual(runPre('fixedEarly'),fresh);
});

test('formal conversion compares at the same cycle position, never stretches unfinished history',()=>{
  const target={small:1400};
  const rows=Object.fromEntries(Array.from({length:7},(_,i)=>[i+1,{small_to_big:40,gross:100,direct:60}]));
  const score=(mode,amount,override={})=>run(mode,'conversion',7,{target,rows,reference:{
    days:28,small:1400,daily_small:Array(28).fill(amount),conversion:amount*28/1400,...override
  }});
  const level=r=>find(r,'cumulativeConversion');
  close(level(score('official',20)).value,1);
  close(level(score('official',40)).value,.5);
  close(level(score('previousLaunch',20)).value,.5);
  close(level(score('previousLaunch',40)).value,1);
  assert.match(level(score('official',20)).reference,/28天→14天/);
  const partial=score('official',20,{terminal_available:false});
  assert.ok(!level(partial));
  assert.ok(!find(partial,'dnSmallShape'));
  assert.ok(!level(score('official',20,{launch_date:date(1)})));
  const short={days:7,daily_small:Array(7).fill(40)};
  assert.ok(level(score('official',40,short)));
  const direct=run('official','direct_share',7,{reference:{days:28,
    daily_orders:Array(28).fill(100),daily_direct:Array(28).fill(20).fill(60,7)}});
  close(find(direct,'cumulativeDirectShare').value,1);
});

test('D1 and D2 decline for both methods, C isolates the effect with the same candidate pool',()=>{
  for(const task of ['conversion','direct_share','small_progress','direct_progress']){
    const direct=task.startsWith('direct'), first=direct?'earlyDirect':'earlySmall', second=direct?'directSlope':'smallSlope';
    for(const [n,w1,w2] of [[3,.165,.145],[7,.13,.12],[14,.09,.08]]){
      const real=run('official',task,n),fixed=run('fixedEarly',task,n);
      close(find(real,first).weight,w1);
      close(find(real,second).weight,w2);
      close(find(fixed,first).weight,.165);
      close(find(fixed,second).weight,.145);
      close(real.configuredWeight,fixed.configuredWeight);
    }
  }
});

test('same-age lock and retention are independent of final rates and future days',()=>{
  const observed={1:{lock:0,net:90},2:{lock:90,net:100},3:{lock:60,net:95}};
  const score=(ref={},rows=observed)=>run('official','lock',3,{rows,reference:{
    daily_lock:[0,90,60],daily_net:[90,100,95],...ref}});
  const full=score();
  close(find(full,'cumulativeLock').contribution,25);
  close(find(full,'cumulativeRetention').contribution,15.5);
  close(find(full,'recentDailySlope').weight,.05);
  assert.deepEqual(full,score({net_rate:.4,lock_rate:.7,daily_lock:[0,90,60,999]},
    {...observed,4:{net:999,lock:999}}));
  const partial=score({daily_lock:[0,null,60]});
  assert.ok(!find(partial,'cumulativeLock'));
  close(partial.neutralPoints,12.5);
  close(find(partial,'cumulativeRetention').contribution,15.5);
  const unknown=score({}, {1:{lock:null,net:90},2:observed[2],3:observed[3]});
  assert.ok(!find(unknown,'cumulativeLock'));
  close(unknown.neutralPoints,0);
  close(unknown.configuredWeight,full.configuredWeight-.25);
  assert.deepEqual(run('official','lock',-1),run('official','lock',-1,{reference:{net_rate:.99}}));
  const previous=run('previousLaunch','lock',-1,{reference:{net_rate:null}});
  close(find(previous,'lock').weight,.12);
  close(find(previous,'lock').appliedWeight,.87*.12/.328);
});
test('Formal scoring scores mixed energy types symmetrically', () => {
  const part = (a,b) => find(run('official','conversion',1,{target:{energy:a},reference:{energy:b}}),'energy');
  close(part('增程/纯电','增程').value,part('增程','增程/纯电').value);
  close(part('增程/纯电','纯电/增程').value,1);
});

test('Formal scoring reserves neutral weight for a missing historical prefix without counting it as evidence',()=>{
  const full=run('official','conversion',4);
  const partial=run('official','conversion',4,{reference:{daily_small:[60,60,60,null]}});
  assert.ok(partial.eligible);
  assert.ok(partial.coverage<full.coverage);
  assert.ok(partial.score<full.score);
  assert.ok(!find(partial,'missingSignal'));
  close(find(partial,'earlySmall').appliedWeight,find(full,'earlySmall').appliedWeight);
});
