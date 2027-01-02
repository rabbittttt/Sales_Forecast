const assert=require('node:assert/strict');
const {test}=require('node:test');
const {timeline,breakdown,references,referenceTasks,referenceCompare}=require('../car_insights.js');

const record={id:'a',activity:'old',model:'甲',stage:'launch',metric:'gross',method:'参数法',actual:10000,
  cutoff:'2026-04-20',label:'D3 收盘',plan:[12000,10400,10600],source:'现有汇总回算',params:'v3'};
const amount=(row,id)=>row.plan[id];

test('chart preserves zeros and gaps and keeps a single-car edit isolated from adjacent cutoffs',()=>{
  const first={...record,id:'b',label:'D1 +1h',plan:[0,null,12100]};
  const pending={...record,id:'c',label:'D4 收盘',pending:true,plan:[null,100,200]};
  const different=[{activity:'x'},{method:'进度法'},{metric:'lock'},{stage:'small'}].map(override=>({...record,...override}));
  const series=timeline({record,cutoffs:[first,...different,record,pending],ids:[0,2],amount,entries:[{}, {prediction:10001}],
    trial:(row,id)=>row===record&&id===2});
  assert.equal(series.selected,1);
  assert.deepEqual(series.labels,['D1 +1h','D3 收盘','D4 收盘']);
  assert.deepEqual(series.values,[[10000,10000,null],[0,12000,null],[12100,10001,200]]);
  assert.deepEqual(series.isolated[2],[false,true,false]);
});

test('rolling weeks use the actual lock count for their own window',()=>{
  const wk={...record,stage:'steady',metric:'4W',label:'W1',actual:0};
  const next={...wk,id:'b',label:'W2',actual:600};
  const data=timeline({record:wk,cutoffs:[wk,next,{...wk,id:'c',metric:'W2',actual:22}],ids:[0],amount});
  assert.deepEqual(data.values[0],[0,600]);
  assert.deepEqual(data.labels,['W1','W2']);
});

test('A retains only the exact stored sequence and accounts for the residual',()=>{
  const raw={...record,prediction:12000,steps:[
    {name:'小订转化率',before:12000,after:10500,contribution:1500},
    {name:'直接大定占比',before:10500,after:10100,contribution:400}]};
  const opts={record,raw,active:0,ids:[0,1],amount};
  const d=breakdown(opts);
  assert.equal(d.error,2000);
  assert.deepEqual(d.steps,raw.steps);
  assert.equal(d.unexplained,100);
  for(const change of [{id:'other'},{prediction:12100},{actual:9900},{steps:[raw.steps[1]]}]){
    const stale=breakdown({...opts,raw:{...raw,...change}});
    assert.equal(stale.unexplained,2000);
    assert.deepEqual(stale.steps,[]);
  }
  const trial=breakdown({...opts,active:1});
  assert.deepEqual(trial.steps,[]);
  assert.equal(trial.unexplained,400);
});

test('C reconciles only like-for-like component predictions with matching actuals',()=>{
  const siblings=[{...record,metric:'small_to_big',actual:4000},{...record,metric:'direct',actual:6000}];
  const opts={record,ids:[0,2],active:2,amount,siblings,
    entries:[null,{prediction:10700}],results:[{}, {
      '参数法/small_to_big':{prediction:3800},'参数法/direct':{prediction:6900}}]};
  const d=breakdown(opts);
  assert.equal(d.error,700);
  assert.deepEqual(d.steps.map(t=>t.contribution),[-200,900]);
  assert.equal(d.unexplained,0);
  for(const change of [{method:'进度法'},{pending:true},{hourEnd:8},{actual:0},{params:'v2'},{actual:null},{mismatch:true}]){
    const missing=breakdown({...opts,siblings:[siblings[0],{...siblings[1],...change}]});
    assert.equal(missing.unexplained,700);
    assert.deepEqual(missing.steps,[]);
  }
  assert.equal(breakdown({...opts,record:{...record,pending:true}}).error,null);
  assert.equal(breakdown({...opts,entries:[null,{prediction:null}]}).error,null);
});

test('reference labels follow actual ordered tasks, including no reservation and locks',()=>{
  const lock={...record,metric:'lock'};
  assert.deepEqual(references(lock,'[["A","B"],["C"],["D"]]'),
    ['小订转化率　A / B','直接大定占比　C','锁单率　D']);
  assert.deepEqual(references({...lock,method:'进度法'},'[["C"],["D"]]'),['直接大定进度　C','锁单率　D']);
  assert.deepEqual(references(record,'bad'),[]);
  assert.deepEqual(references(record,'[[null]]'),[]);
});

test('reference helpers clean raw event IDs and highlight swaps across plans',()=>{
  const small={...record,stage:'small',metric:'small_orders',method:'小订预测'};
  const rawKey='[["small|智界s72025|智界s72025|2024-11-12|小订首销平销by天","small|问界m52024|问界m52024|2024-04-17|小订首销平销by天"]]';
  const resolver=t=>t.includes('智界s72025')?'智界 S7 2025款':t.includes('问界m52024')?'问界 M5 2024款':t;
  assert.deepEqual(references(small,rawKey),['小订进度　智界s72025 / 问界m52024']);
  assert.deepEqual(references(small,rawKey,resolver),['小订进度　智界 S7 2025款 / 问界 M5 2024款']);
  assert.equal(referenceTasks(small,rawKey,resolver)[0].models[0],'智界 S7 2025款');

  const swapped='[["small|智界r72024|智界r72024|2024-09-10|小订首销平销by天","small|问界m52024|问界m52024|2024-04-17|小订首销平销by天"]]';
  const htmlSwap=referenceCompare({
    record:{...small,referenceKey:rawKey},ids:[0,1],codes:['A','B','C'],inks:['#111','#222','#333'],
    entries:[null,{referenceKey:swapped}],resolveName:resolver,escape:String
  });
  assert.match(htmlSwap,/智界 S7 2025款/);
  assert.match(htmlSwap,/已换车/);
  const htmlSame=referenceCompare({
    record:{...small,referenceKey:rawKey},ids:[0,1],codes:['A','B','C'],inks:['#111','#222','#333'],
    entries:[null,{referenceKey:rawKey}],resolveName:resolver,escape:String
  });
  assert.match(htmlSame,/各方案参考车型一致/);
  const steady={...record,stage:'steady',metric:'W1',method:'滚动平销'};
  assert.deepEqual(referenceTasks(steady,'[["steady|问界 M7|2025-01-01"]]').map(t=>({task:t.task,models:t.models})),
    [{task:'平销参考',models:['问界 M7']}]);
});

test('timeline groups link contiguous same-config single-car trials while isolating distinct ones',()=>{
  const r1={...record,id:'1',label:'D1 收盘'};
  const r2={...record,id:'2',label:'D3 收盘'};
  const r3={...record,id:'3',label:'D7 收盘'};
  const series=timeline({
    record:r1,cutoffs:[r1,r2,r3],ids:[0,1],amount,
    trial:(_,id)=>id===1,
    trialGroup:(row,id)=>id===1?(row.id==='3'?'cfgB':'cfgA'):''
  });
  assert.deepEqual(series.groups[2],['cfgA','cfgA','cfgB']);
  assert.deepEqual(series.isolated[2],[true,true,true]);
});
