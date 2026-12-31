const assert=require('node:assert/strict');
const {test}=require('node:test');
const {relativeWeek,paired,isQuick,isScoringPoint,diagnostics}=require('../comparison.js');

test('relative weeks at year boundary, weekly origins independent of dates',()=>{
  assert.equal(relativeWeek('2025-12-31','2025-12-31'),1);
  assert.equal(relativeWeek('2025-12-31','2026-01-04'),1);
  assert.equal(relativeWeek('2025-12-31','2026-01-05'),2);
  assert.equal(relativeWeek('2024-07-01','2024-07-08'),2);
  assert.equal(relativeWeek('2026-01-04','2026-01-05'),2);
});
test('paired sample is identical across 3 plans, excludes unsettled and missing records',()=>{
  const rows=[
    {actual:100,p:[120,109,101]}, {actual:300,p:[270,327,296]},
    {actual:1000,p:[1000,900,null]}, {actual:0,p:[0,0,0]},
    {actual:null,p:[27,27,27]}, {actual:500,p:[70,80,90],pending:true}
  ];
  const pick=(r,i)=>r.p[i];
  const result=paired(rows,[0,1,2],pick);
  assert.equal(result.count,3);
  assert.deepEqual(result.values[0],{accuracy:87.5,bias:-10});
  assert.equal(result.checks[0].wape,12.5);
  assert.equal(paired([{actual:1,p:[4]}],[0],pick).checks[0].wape,300);
  assert.deepEqual(result.values[1],{accuracy:91,bias:36});
  assert.equal(paired(rows,[0,2],pick).values[1].accuracy,98.75);
  assert.deepEqual(paired([{actual:0,p:[5]}],[0],pick).values[0],{accuracy:null,bias:5});
  assert.deepEqual(paired([],[0],pick).values[0],{accuracy:null,bias:null});
});
test('preview retains long campaigns and separates intraday and missing time slots',()=>{
  for(const day of [1,3,7,14,21,28])assert.equal(isQuick({stage:'launch',day}),true);
  for(const day of [2,29,35])assert.equal(isQuick({stage:'small',day}),false);
  assert.equal(isQuick({stage:'small',day:1,hourEnd:0}),false);
  assert.equal(isQuick({stage:'small',day:1,hourEnd:null,hours:3}),false);
  assert.equal(isQuick({stage:'steady',week:4,day:22}),true);
  assert.equal(isQuick({stage:'steady',week:5,day:30}),false);
});

test('deduplicate by activity and count gain, tie, loss and the last five settlements',()=>{
  const rows=[500,10,-10,2,-1,0].map((d,j)=>({
    activity:String(j),settled:'2026-01-0'+(j+1),actual:100,p:[100+Math.max(0,d),100+Math.max(0,-d)]
  }));
  const result=paired([...rows,rows[0],{...rows[0],activity:'bad',mismatch:true}],[0,1],(r,i)=>r.p[i]);
  assert.equal(result.count,6);
  const check=result.checks[1];
  assert.deepEqual([check.win,check.tie,check.loss],[3,1,2]);
  assert.equal(check.recent,97.8);
  assert.equal(check.stable,'均有改善');
  rows[1].p[0]=100;
  assert.equal(paired(rows,[0,1],(r,i)=>r.p[i]).checks[1].stable,'依赖个别活动');
  assert.equal(paired(rows.slice(0,2),[0,1],(r,i)=>r.p[i]).checks[1].stable,null);
  assert.equal(paired(rows.slice(2),[0,1],(r,i)=>r.p[i]).checks[1].stable,'未改善');
});

const script=require('node:fs').readFileSync(require.resolve('../lab_replay.js'),'utf8');
const {trendShape,ownWeight}=require('node:vm').runInNewContext(script+'; ComparisonReplay');
test('retained weekly growth is damped without changing the baseline or its anchor',()=>{
  const shape=(ratio,d,retention)=>trendShape(ratio,Math.pow(ratio,1/7),d,retention);
  for(const ratio of [.8,1,1.2]){
    for(const i of [-1,0,6,7,13,14,27])assert.equal(shape(ratio,i,100),Math.pow(Math.pow(ratio,1/7),i));
    assert.equal(shape(ratio,27,0),1);
    const delta=ratio-1;
    const expected=[1,.5,.25,.125].reduce((v,x)=>v*(1+delta*x),1);
    assert.ok(Math.abs(shape(ratio,28,50)-expected)<1e-10);
  }
  assert.equal(shape(1.2,-1,50),shape(1.2,-1,100));
});
test('weekly blend reaches 100% after four complete weeks while window stays 14 days',()=>{
  assert.deepEqual([7,14,21,28,35].map(n=>ownWeight(Math.min(n,14),0,n,4)),[.25,.5,.75,1,1]);
  assert.equal(ownWeight(5,0,5,4),5/28);
  assert.equal(ownWeight(14,0,42),1);
  assert.equal(ownWeight(0,1,7),.5);
  assert.equal(ownWeight(7,0,7,1),1);
});

test('overlapping launch reuses ranks only with identical small-order evidence',()=>{
  const tested=script.replace('return {calculate,schemas};','return {ranker};');
  const {ranker}=require('node:vm').runInNewContext(tested+'; ComparisonReplay').create({});
  const point={stage:'launch',activity:'A',asOf:'2026-03-02',cutoff:'2026-03-01'};
  const history=[{id:1},{id:2}];
  let calls=0;
  const evaluate=(config,small=900)=>ranker(point,config,true)('launch.conversion',history,()=>{
    calls++;
    return [{item:history[0],eligible:true,score:77}];
  },{small,smallEstimated:true})[0].score;
  assert.equal(evaluate({}),77);
  assert.equal(evaluate({main:80}),77);
  assert.equal(calls,1);
  evaluate({cumulative:70});
  evaluate({scores:{small:{size:10}}});
  evaluate({scores:{'small.hourly':{size:10}}});
  evaluate({},910);
  assert.equal(calls,5);
  evaluate({scoring:'levels'});
  evaluate({scoring:'adaptive'});
  evaluate({scoring:'adaptive',main:80});
  assert.equal(calls,7);
  evaluate({scores:{'small.daily':{calendar:20}}});
  evaluate({scores:{'small.daily':{calendar:20}},main:80});
  assert.equal(calls,8);
});

test('saved plan comparisons cover key scoring points',()=>{
  for(const day of [1,2,3,4,6,7,13,14,20,21,27,28])assert.ok(isScoringPoint({stage:'launch',day}));
  assert.ok(isScoringPoint({stage:'small',preOpen:true,day:0}));
  assert.ok(!isScoringPoint({stage:'small',day:1,hourEnd:8}));
});

test('coverage counts non-forecasts, switches require matched consecutive closes in all plans',()=>{
  const before={actual:100,p:[100,120,100],ref:['A','A','A']};
  const closed={stage:'launch',day:4,actual:100,p:[100,100,100],ref:['B','A','B'],before};
  const rows=[closed,closed,{...closed,actual:0,p:[0,null,0]},
    {...closed,actual:null},{...closed,pending:true},{...closed,mismatch:true},
    {...closed,before:null},{...closed,before:{...before,ref:['A','A',null]}}];
  const summary=diagnostics(rows,[0,1,2],(r,i)=>r.p[i],r=>r.before,(r,i)=>r.ref[i]);
  assert.deepEqual(summary.map(t=>[t.produced,t.total,t.changed,t.comparable]),[[4,4,1,1],[3,4,0,1],[4,4,1,1]]);
});

test('launch comparison tracks actual selections per target, no lock rate means no lock forecast',()=>{
  const {extract}=require('node:vm').runInNewContext(script.replace('pointKey,ownWeight};','pointKey,ownWeight,extract};')+'; ComparisonReplay');
  const scenario={available:true,gross:120,small:70,direct:50,rows:[]};
  const root={_forecastComparison:{name:'M',scenarios:{progress:scenario,parameter:{...scenario,lock:0}}},
    querySelectorAll:s=>[{value:s.split('"')[1]}],querySelector:()=>null};
  const out=extract(root,{stage:'launch',model:'M',hasSmall:true});
  assert.equal(out['进度法/lock'].prediction,null);
  assert.match(out['进度法/lock'].reason,/锁单率/);
  assert.equal(out['参数法/lock'].prediction,0);
  assert.equal(out['进度法/gross'].prediction,120);
  assert.deepEqual(JSON.parse(out['进度法/gross'].referenceKey),[['small_progress'],['direct_progress']]);
  assert.deepEqual(JSON.parse(out['参数法/lock'].referenceKey),[['conversion'],['direct_share'],['lock']]);
  assert.deepEqual(JSON.parse(out['参数法/small_to_big'].referenceKey),[['conversion']]);
});

test('weekly extraction preserves opening week, missing weeks and observed zero',()=>{
  const {extract}=require('node:vm').runInNewContext(script.replace('pointKey,ownWeight};','pointKey,ownWeight,extract};')+'; ComparisonReplay');
  const date=i=>new Date(Date.UTC(2026,0,7+i)).toISOString().slice(0,10);
  const ws={_steadyDaily:Array.from({length:26},(_,i)=>({date:date(i),lock:i===0?0:2})),querySelector:()=>null};
  function totals(){
    const rows=extract({querySelector:()=>ws},{stage:'steady',asOf:date(0)});
    return ['W1','W2','W3','W4','4W'].map(w=>rows['滚动平销/'+w].prediction);
  }
  assert.deepEqual(totals(),[8,14,14,14,50]);
  ws._steadyDaily.splice(10,1);
  assert.deepEqual(totals(),[8,null,14,14,null]);
});

test('validation matches reordered settings but not changed values or reordered arrays',()=>{
  const {sameConfig,mergeTarget}=require('../comparison.js');
  const first={scores:{direct:{a:40,b:60},small:{a:0,b:100}},trend:0};
  const reordered={trend:0,scores:{small:{b:100,a:0},direct:{b:60,a:40}}};
  assert.equal(sameConfig(first,reordered),true);
  assert.equal(sameConfig(first,{...reordered,trend:100}),false);
  assert.equal(sameConfig(first,{scores:reordered.scores}),false);
  assert.equal(sameConfig([0,1],[1,0]),false);
  assert.equal(mergeTarget({configs:[{},{}],drafts:[null,{}]},1),undefined);
  assert.equal(mergeTarget({configs:[{},first],drafts:[null,{}]},1),first);
  assert.equal(mergeTarget({configs:[{},first],drafts:[null,{main:0}]},1).main,0);
});
