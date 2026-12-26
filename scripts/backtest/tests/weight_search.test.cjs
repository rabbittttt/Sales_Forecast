'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const WeightSearch=require('../weight_search.js');

const scores={'launch.conversion':{level:50,slope:50}};
const rows=(count=8)=>Array.from({length:count},(_,i)=>{
  const month='2025-'+String(i+1).padStart(2,'0');
  return {id:'r'+i,activity:'a'+i,stage:'launch',metric:'gross',method:'参数法',label:'D3 收盘',
    cutoff:month+'-03',asOf:month+'-04',settled:month+'-20',actual:100,prediction:120,baseline:120};
});
const level=config=>config.scores['launch.conversion'].level;
const predict=async(_,cfg)=>level(cfg)===60?110:125;
const search=overrides=>WeightSearch.run({rows:rows(),scores,predict,...overrides});

test('bounded, deterministic shifts retain every group total and disabled fields',()=>{
  const input={...scores,'launch.direct_share':{level:17.123,slope:27.456,size:55.421,off:0}};
  const original=structuredClone(input),choices=WeightSearch.candidates(input);
  assert.deepEqual(input,original);
  assert.deepEqual(choices,WeightSearch.candidates(input));
  assert.ok(choices.length>1);
  assert.equal(choices.length,new Set(choices.map(v=>JSON.stringify(v))).size);
  for(const candidate of choices){
    for(const [group,values] of Object.entries(candidate.scores)){
      assert.equal(Object.values(values).reduce((s,n)=>s+Math.round(n*1000),0),100000);
      for(const [key,v] of Object.entries(values)){
        assert.ok(v>=0&&Math.abs(v-input[group][key])<=10.001);
      }
    }
    assert.equal(candidate.scores['launch.direct_share']?.off??0,0);
  }
  assert.ok(WeightSearch.candidates({a:Object.fromEntries(Array.from({length:100},(_,i)=>[i,1]))}).length<=48);
  assert.deepEqual(WeightSearch.candidates({a:{single:100,other:0}}),[]);
});

test('compare one original row per activity, retain zeros, reject mixed tasks and unreliable data',async()=>{
  const batch=rows();
  batch[0].actual=0;
  const invalid=[{pending:true},{actual:null},{settled:null},{mismatch:true},{skip:'无输入'},{source:'当日留档'},
    {prediction:null},{baseline:null},{baseline:99},{settled:'2025-99-99'}];
  const list=[...batch,...invalid.map((v,i)=>({...batch[0],activity:'x'+i,...v})),batch[0]];
  const progress=[];
  const result=await search({rows:list.reverse(),progress:p=>progress.push(p)});
  assert.equal(result.ok,true);
  assert.equal(level(result.config),60);
  assert.equal(result.train.total,400);
  assert.equal(result.train.count,5);
  assert.equal(result.validation.count,3);
  assert.deepEqual(result.train.ids,['r0','r1','r2','r3','r4']);
  assert.deepEqual(result.validation.activityKeys,['a5','a6','a7']);
  assert.equal(result.cutoffBoundary,'2025-05-20');
  assert.equal(result.validation.base,80);
  assert.equal(result.validation.accuracy,90);
  assert.equal(result.validation.gain,10);
  assert.equal(result.validation.win,3);
  assert.equal(result.validation.changed,3);
  assert.deepEqual(result.validation.predictions,[110,110,110]);
  assert.equal(result.tried,2);
  assert.equal(progress[0].done,0);
  assert.equal(progress.at(-1).done,progress.at(-1).total);
  for(const v of [{label:'D4 收盘'},{stage:'small'},{metric:'lock'},{method:'进度法'}]){
    assert.equal((await search({rows:[...batch,{...batch[0],...v}]})).ok,false);
  }
});

test('earlier settlements only, preserve same-day origins and separate intraday from daily closes',()=>{
  const batch=rows(10);
  batch[4].settled='2025-07-04';
  batch[5].settled='2025-07-03';
  batch[7].asOf=batch[6].asOf;
  const daily=WeightSearch.split(batch);
  assert.deepEqual(daily.train.map(r=>r.id),['r0','r1','r2','r3','r5']);
  assert.equal(daily.validation.length,4);
  assert.equal(daily.validation[0].asOf,daily.validation[1].asOf);
  const hourly=rows(10);
  hourly[5].settled=hourly[6].cutoff;
  const intraday=WeightSearch.split(hourly.map(r=>({...r,asOf:r.cutoff,hourEnd:11,label:'D1 +1h'})));
  assert.ok(intraday.train.every(r=>r.settled<intraday.validation[0].asOf));
  assert.ok(!intraday.train.some(r=>r.id==='r5'));
});

test('count activities independently of model names and distinguish settlement overlap',async()=>{
  const sample=rows().map(r=>({...r,model:'同一车型'}));
  assert.equal(WeightSearch.split(sample).train.length,5);
  assert.match(WeightSearch.split([...sample.slice(1),sample[1]]).reason,/不足 8 场/);
  assert.match(WeightSearch.split(sample.map(r=>({...r,settled:'2026-01-01'}))).reason,/结算/);
  const tied=await search({rows:sample,predict:async()=>100});
  assert.equal(tied.tied,2);
  assert.equal(tied.complete,2);
  assert.equal(level(tied.config),60);
});
test('future outcomes can veto but never choose the candidate or trigger a second validation',async()=>{
  const seen=[];
  const replay=async(r,cfg)=>{
    seen.push([r.id,level(cfg)]);
    return predict(r,cfg);
  };
  const first=await search({predict:replay});
  const trace=seen.splice(0);
  const future=rows().map((r,i)=>i<5?r:{...r,actual:125});
  const second=await search({predict:replay,rows:future});
  assert.equal(first.ok,true);
  assert.equal(second.ok,false);
  assert.equal(second.config,null);
  assert.deepEqual(second.candidate,first.config);
  assert.deepEqual(first.train,second.train);
  assert.deepEqual(trace,seen);
  assert.deepEqual(trace.slice(-3),[['r5',60],['r6',60],['r7',60]]);
  assert.equal(trace.filter(([id])=>id==='r5').length,1);
  const zero=await search({rows:rows().map((r,i)=>i<5?r:{...r,actual:0})});
  assert.deepEqual(zero.train,first.train);
  assert.equal(zero.ok,false);
  assert.equal(zero.validation.accuracy,null);
});

test('never improve by dropping unissued forecasts or by one influential case',async()=>{
  const incomplete=await search({predict:(r,cfg)=>r.id==='r0'?null:predict(r,cfg)});
  assert.equal(incomplete.ok,false);
  assert.match(incomplete.reason,/未.*完整出数/);
  const missingHoldout=await search({predict:(r,cfg)=>r.id==='r6'?undefined:predict(r,cfg)});
  assert.equal(missingHoldout.ok,false);
  assert.equal(missingHoldout.validation.accuracy,null);
  const fragile=await search({predict:(r,cfg)=>['r5','r7'].includes(r.id)?120:predict(r,cfg)});
  assert.equal(fragile.ok,false);
  assert.ok(fragile.validation.gain>0);
  assert.equal(fragile.validation.stable,false);
  assert.equal(fragile.validation.tie,2);
  assert.equal(fragile.config,null);
  assert.equal(level(fragile.candidate),60);
});

test('short history, zero volume, no better weights and cancellation stop without a recommendation',async()=>{
  for(const batch of [[],rows(7),rows().map(r=>({...r,actual:0})),rows().map(r=>({...r,settled:'2026-12-01'}))]){
    const result=await search({rows:batch,predict:()=>assert.fail('unusable cohorts must not replay')});
    assert.equal(result.ok,false);
    assert.equal(result.config,null);
    assert.equal(result.tried,0);
  }
  const equal=await search({predict:()=>120});
  assert.equal(equal.ok,false);
  assert.equal(equal.validation.accuracy,null);
  let calls=0;
  await assert.rejects(search({cancelled:()=>calls>1,predict:()=>{calls++;return 100}}),{name:'AbortError'});
  assert.equal(calls,2);
});
