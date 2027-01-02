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

test('bounded multi-step and pairwise candidates retain every group total and disabled fields',()=>{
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
        assert.ok(v>=0&&Math.abs(v-input[group][key])<=20.001);
      }
    }
    assert.equal(candidate.scores['launch.direct_share']?.off??0,0);
  }
  const trio=WeightSearch.candidates({g:{a:40,b:35,c:25,off:0}});
  assert.ok(trio.some(c=>{
    const g=c.scores.g;
    return g?.a===30&&g?.b===45&&g?.c===25&&g?.off===0;
  }),'expected direct pairwise transfer from a to b keeping c unchanged');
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
  assert.equal(result.rounds,2);
  assert.equal(result.tried,6);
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

test('count activities independently of model names and break ties by minimal perturbation',async()=>{
  const sample=rows().map(r=>({...r,model:'同一车型'}));
  assert.equal(WeightSearch.split(sample).train.length,5);
  assert.match(WeightSearch.split([...sample.slice(1),sample[1]]).reason,/不足 8 场/);
  assert.match(WeightSearch.split(sample.map(r=>({...r,settled:'2026-01-01'}))).reason,/结算/);
  const tied=await search({rows:sample,predict:async()=>100});
  assert.equal(tied.tied,6);
  assert.equal(tied.complete,6);
  assert.equal(tied.rounds,2);
  // Round 2 introduces level 55 (L1 shift 5%), closer to baseline 50 than 60 (10%) or 70 (20%).
  assert.equal(level(tied.config),55);
});

test('two-round refinement reaches optima beyond round 1 while validating only once',async()=>{
  const seen=[];
  const result=await search({
    predict:async(r,cfg)=>{
      seen.push([r.id,level(cfg)]);
      if(level(cfg)===75)return 100;
      if(level(cfg)===70)return 112;
      return 125;
    }
  });
  assert.equal(result.ok,true);
  assert.equal(result.rounds,2);
  assert.equal(level(result.config),75);
  assert.equal(result.validation.accuracy,100);
  assert.deepEqual(seen.slice(-3),[['r5',75],['r6',75],['r7',75]]);
  assert.equal(seen.filter(([id])=>id==='r5').length,1);
});

test('equal-weight objective prevents one huge activity from dominating smaller ones',async()=>{
  const skewed=Array.from({length:10},(_,i)=>{
    const month='2025-'+String(i+1).padStart(2,'0');
    const isHuge=i===0||i===7;
    const actual=isHuge?100000:2000;
    const basePred=isHuge?120000:2400;
    return {id:'s'+i,activity:'a'+i,stage:'launch',metric:'gross',method:'参数法',label:'D3 收盘',
      cutoff:month+'-03',asOf:month+'-04',settled:month+'-20',actual,prediction:basePred,baseline:basePred};
  });
  const skewedPredict=async(r,cfg)=>{
    const l=level(cfg);
    const isHuge=r.actual===100000;
    if(l===60)return isHuge?110000:2600; // Helps huge (+10k), hurts each small (-200)
    if(l===40)return isHuge?125000:2000; // Hurts huge (-5k), fixes each small (+400)
    return r.baseline;
  };
  const byVolume=await WeightSearch.run({rows:skewed,scores,predict:skewedPredict,objective:'volume',rounds:1});
  const byEqual=await WeightSearch.run({rows:skewed,scores,predict:skewedPredict,objective:'equal',rounds:1});
  assert.equal(level(byVolume.candidate),60);
  assert.equal(level(byEqual.candidate),40);
  assert.equal(byEqual.ok,true);
  assert.ok(byEqual.validation.equalGain>0);
  assert.equal(byEqual.validation.scoreAccuracy,byEqual.validation.equalAccuracy);
});

test('reference-car swap tracking records swapped count and candidate references',async()=>{
  const batch=rows().map(r=>({...r,referenceKey:'[["老参考"]]'}));
  const result=await search({
    rows:batch,
    predict:async(_,cfg)=>level(cfg)===60
      ?{prediction:110,referenceKey:'[["新参考"]]'}
      :{prediction:125,referenceKey:'[["老参考"]]'}
  });
  assert.equal(result.ok,true);
  assert.equal(result.train.swapped,5);
  assert.equal(result.validation.swapped,3);
  assert.deepEqual(result.validation.references,['[["新参考"]]','[["新参考"]]','[["新参考"]]']);
});

test('joint multi-checkpoint search splits by activity and weights each activity equally',async()=>{
  const jointRows=[];
  for(let i=0;i<8;i++){
    const month='2025-'+String(i+1).padStart(2,'0');
    const labels=i===0?['D1 收盘','D3 收盘','D7 收盘']:['D3 收盘'];
    for(const label of labels){
      jointRows.push({
        id:`${i}-${label}`,activity:'a'+i,model:'车'+i,stage:'launch',metric:'gross',method:'参数法',label,
        cutoff:month+'-03',asOf:month+'-04',settled:month+'-20',actual:100,prediction:120,baseline:120
      });
    }
  }
  const split=WeightSearch.splitJoint(jointRows);
  assert.equal(split.train.length,5);
  assert.equal(split.validation.length,3);
  assert.equal(split.trainRows.length,7);
  const result=await WeightSearch.run({rows:jointRows,scores,predict,joint:true,rounds:1});
  assert.equal(result.ok,true);
  assert.equal(result.train.count,5);
  assert.equal(result.train.checkpoints,7);
  assert.equal(result.validation.count,3);
  assert.equal(result.train.win,5);
  assert.equal(result.train.base,80);
  assert.equal(result.train.accuracy,90);
});

test('steady rolling parameter search splits non-overlapping 4-week windows and optimizes params',async()=>{
  const steadyRows=[];
  for(let w=0;w<10;w++){
    const start=new Date(Date.UTC(2025,0,6+w*14)).toISOString().slice(0,10);
    const settled=new Date(Date.UTC(2025,0,6+w*14+27)).toISOString().slice(0,10);
    steadyRows.push({
      id:'w'+w,activity:'steady|车A|2024-10-01',model:'车A',stage:'steady',metric:'4W',method:'滚动平销',
      label:'W'+(w*2+1),week:w*2+1,asOf:start,settled,actual:100,prediction:120,baseline:120
    });
  }
  const split=WeightSearch.splitSteadyWindows(steadyRows);
  // Every 2nd biweekly start is non-overlapping (14*2 = 28 days > 27 days settled delta) -> 5 windows -> insufficient
  assert.equal(split.eligible,5);
  assert.match(split.reason,/不足 8 个/);

  // Two cars x 5 non-overlapping 4-week windows = 10 windows
  const twoCars=[];
  for(const car of ['车A','车B']){
    for(let b=0;b<5;b++){
      const asOf=new Date(Date.UTC(2025,0,6+b*35)).toISOString().slice(0,10);
      const settled=new Date(Date.UTC(2025,0,6+b*35+27)).toISOString().slice(0,10);
      twoCars.push({
        id:`${car}-${b}`,activity:`steady|${car}|2024-10-01`,model:car,stage:'steady',metric:'4W',method:'滚动平销',
        label:'W'+(b*5+1),week:b*5+1,asOf,settled,actual:100,prediction:120,baseline:120
      });
    }
  }
  const res=await WeightSearch.run({
    rows:twoCars,mode:'steady',
    predict:async(_,cfg)=>cfg.trend===45?100:cfg.trend===50?108:125
  });
  assert.equal(res.ok,true);
  assert.equal(res.mode,'steady');
  assert.equal(res.rounds,2);
  assert.equal(res.config.trend,45);
  assert.equal(res.validation.accuracy,100);
  assert.ok(res.train.count>=5&&res.validation.count>=3);
  const suite=await WeightSearch.run({
    rows:twoCars,mode:'steadySuite',scores:{steady:{tier:50,node:50}},
    predict:(_,cfg)=>120-(cfg.trend===40?10:0)-(cfg.scores?.steady?.tier>50?10:0)
  });
  assert.equal(suite.ok,true);
  assert.equal(suite.config.trend,40);
  assert.ok(suite.config.scores.steady.tier>50);
  assert.equal(suite.validation.accuracy,100);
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

test('small-sample mode allows conservative 2+1 temporal splits without granting formal validation',async()=>{
  const four=rows(4);
  const res=await search({rows:four,allowSmallSample:true});
  assert.equal(res.smallSample,true);
  assert.equal(res.ok,false);
  assert.equal(res.config,null);
  assert.equal(res.rounds,1);
  assert.equal(res.train.count,2);
  assert.equal(res.validation.count,2);
  assert.equal(level(res.candidate),60);
  assert.match(res.reason,/小样本试算/);

  // Conservative single-round ±10% should not jump to ±20% (level 70).
  const capped=await search({
    rows:four,allowSmallSample:true,
    predict:async(_,cfg)=>level(cfg)===70?100:125
  });
  assert.equal(capped.candidate,undefined);
  assert.equal(capped.ok,false);

  // Overlapping 8 activities that cannot form 5+3 fall back to a leak-free 2+1 split.
  const overlap=rows(8).map((r,i)=>({...r,settled:i<3?'2025-05-20':'2026-01-01'}));
  const fallback=await search({rows:overlap,allowSmallSample:true});
  assert.equal(fallback.smallSample,true);
  assert.ok(fallback.train.count>=2&&fallback.validation.count>=1);
  assert.equal(fallback.ok,false);

  // Fewer than 3 activities still cannot split.
  const tiny=await search({rows:rows(2),allowSmallSample:true,predict:()=>assert.fail('must not replay <3 rows')});
  assert.equal(tiny.ok,false);
  assert.equal(tiny.tried,0);
  assert.match(tiny.reason,/不足 3 场/);
});

test('focusBrand boost weights target-brand training error and reports brand focus breakdown',async()=>{
  const mixed=rows(9).map((r,i)=>({...r,brand:i===2||i===7?'尊界':'智界'}));
  // Train has indices 0..5 (5 智界, 1 尊界 at index 2). Val has 6..8 (2 智界, 1 尊界 at index 7).
  const boostPredict=async(r,cfg)=>{
    const l=level(cfg),isTarget=r.brand==='尊界';
    if(l===60)return isTarget?135:110; // Improves 智界 (+10 each), hurts 尊界 (-15)
    if(l===40)return isTarget?100:122; // Slightly hurts 智界 (-2 each), fixes 尊界 (+20)
    return r.baseline;
  };
  const plain=await WeightSearch.run({rows:mixed,scores,predict:boostPredict,rounds:1});
  const boosted=await WeightSearch.run({rows:mixed,scores,predict:boostPredict,rounds:1,focusBrand:'尊界',focusWeight:3});
  assert.equal(level(plain.candidate),60);
  assert.equal(level(boosted.candidate),40);
  assert.equal(boosted.focusBrand,'尊界');
  assert.equal(boosted.focusWeight,3);
  assert.equal(boosted.focus.trainCount,1);
  assert.equal(boosted.focus.valCount,1);
  assert.equal(boosted.focus.count,2);
  assert.equal(boosted.focus.win,2);
  assert.equal(boosted.focus.base,80);
  assert.equal(boosted.focus.accuracy,100);
});

test('whole-method search keeps the other groups, uses one holdout and excludes sibling brands from training',async()=>{
  const own=rows().map(r=>({...r,brand:'智界'}));
  const siblings=rows().map((r,i)=>({...r,id:'q'+i,activity:'b'+i,brand:'问界'}));
  const seen=[],held=[];
  const groups={...scores,'launch.direct_share':{level:50,slope:50},'launch.lock':{level:50,slope:50}};
  const predict=(row,cfg)=>{
    seen.push(row.id);
    if(row.brand==='问界')return 130;
    if(row.id>='r5')held.push(structuredClone(cfg));
    return 120-(cfg.scores['launch.conversion']?.level>50?10:0)-
      (cfg.scores['launch.direct_share']?.level<50?10:0);
  };
  const result=await search({rows:own,scores:groups,predict,brand:'智界',crossRows:[...own,...siblings]});
  assert.equal(result.ok,true);
  assert.deepEqual(held,[result.config,result.config,result.config]);
  assert.ok(result.config.scores['launch.conversion'].level>50);
  assert.ok(result.config.scores['launch.direct_share'].level<50);
  assert.equal(result.config.scores['launch.lock'],undefined);
  assert.deepEqual(seen.slice(-6),['r5','r6','r7','q5','q6','q7']);
  assert.equal(seen.filter(id=>id.startsWith('q')).length,3);
  assert.equal(result.impact.focus.count,3);
  assert.equal(result.impact.focus.gain,20);
  assert.equal(result.impact.others.gain,-10);
  assert.equal(result.impact.all.gain,5);
  assert.equal(result.impact.byBrand[0].name,'问界');
  assert.equal(result.impact.all.count,6);
});

test('joint impacts count whole activities and report incomplete forecasts and absent brands',async()=>{
  const own=rows().map(r=>({...r,brand:'智界'}));
  const others=own.slice(-2).map((r,i)=>({...r,brand:'问界',activity:'b'+i,id:'q'+i}));
  const pair=list=>list.flatMap(r=>[r,{...r,label:'D7 收盘',id:r.id+'x'}]);
  const result=await search({rows:pair(own),crossRows:pair([...own,...others]),brand:'智界',joint:true,
    predict:(r,cfg)=>r.id==='q1x'?null:predict(r,cfg)});
  assert.equal(result.impact.focus.count,3);
  assert.equal(result.impact.others.eligible,2);
  assert.equal(result.impact.others.count,1);
  assert.equal(result.impact.all.count,4);
  const only=await search({rows:own,crossRows:own,brand:'智界'});
  assert.equal(only.impact.others.count,0);
  assert.equal(only.impact.others.gain,null);
});

test('merge is scoped, keeps manual parameters and a combined replay cannot inherit validation',async()=>{
  const old={main:80,calendar:{holiday:1.5},scores:{'launch.lock':{x:80,y:20},'launch.conversion':{level:30,slope:70}}};
  const result=await search();
  const cfg=WeightSearch.mergeConfig(old,result.config,['launch.conversion']);
  assert.equal(cfg.main,80);
  assert.deepEqual(cfg.calendar,old.calendar);
  assert.deepEqual(cfg.scores['launch.lock'],old.scores['launch.lock']);
  assert.equal(level(cfg),60);
  assert.equal(level(old),30);
  const reviewed=await search({fixed:cfg,predict:(r,c)=>c.main===80?100:120});
  assert.equal(reviewed.ok,false);
  assert.equal(reviewed.merged,true);
  assert.equal(reviewed.validation.accuracy,100);
  assert.equal(reviewed.config,null);
  assert.deepEqual(reviewed.candidate,cfg);
  const steady=WeightSearch.mergeConfig({trend:35,main:70,blendWeeks:5,scores:{steady:{x:60,y:40}}},
    {trend:40},['steady.params']);
  assert.deepEqual(steady,{trend:40,main:70,scores:{steady:{x:60,y:40}}});
});

test('a fleet win does not certify a brand without later observations',async()=>{
  const all=rows().map((r,i)=>({...r,brand:i<2?'智界':'问界'}));
  const result=await search({rows:all,brand:'智界',focusBrand:'智界',crossRows:all});
  assert.equal(result.ok,false);
  assert.equal(result.validation.gain,null);
  assert.equal(result.tried,0);
  assert.equal(result.eligible,2);
  assert.match(result.reason,/可比活动不足/);
});

test('whole-fleet impacts come only from the original holdout and never trigger another prediction',async()=>{
  const all=rows().map((r,i)=>({...r,brand:i<5?'享界':i===5?'智界':'问界'}));
  const held=[];
  const result=await search({rows:all,crossRows:all,predict:(r,cfg)=>{
    if(r.id>='r5')held.push(r.id);
    return r.brand==='智界'?130:predict(r,cfg);
  }});
  assert.deepEqual(held,['r5','r6','r7']);
  assert.equal(result.impact.all.count,3);
  assert.equal(result.impact.all.accuracy,result.validation.accuracy);
  const groups=new Map(result.impact.byBrand.map(x=>[x.name,x]));
  assert.equal(groups.get('智界').gain,-10);
  assert.equal(groups.get('问界').gain,10);
  assert.equal(groups.get('享界').count,0);
  assert.equal(groups.get('享界').gain,null);
});

test('a borrowed fleet cannot veto a brand win or qualify a brand loss',async()=>{
  const own=rows().map(r=>({...r,brand:'智界'}));
  const siblings=rows().map((r,i)=>({...r,id:'q'+i,activity:'s'+i,brand:'问界',baseline:160,prediction:160}));
  const all=[...own,...siblings];
  const opts={rows:all,brand:'智界',focusBrand:'智界',crossRows:all,borrowRows:all};
  const win=await search({...opts,predict:(r,cfg)=>r.brand==='问界'?1000:predict(r,cfg)});
  assert.equal(win.ok,true);
  assert.equal(win.train.count,5);
  assert.equal(win.validation.count,3);
  assert.equal(win.validation.gain,10);
  assert.ok(win.impact.all.gain<0);
  assert.equal(win.borrowed,5);
  const loss=await search({...opts,predict:(r,cfg)=>r.brand==='问界'?100:r.id>='r5'?130:predict(r,cfg)});
  assert.equal(loss.ok,false);
  assert.equal(loss.validation.gain,-10);
  assert.ok(loss.impact.all.gain>0);
  assert.deepEqual(win.candidate,loss.candidate);
  assert.deepEqual(loss.validation.ids,['r5','r6','r7']);
});

test('earlier borrowed samples fit a single target but never count toward independent validation',async()=>{
  const all=rows(),target=all[6];
  all[4].settled=target.asOf;
  const res=await search({rows:[target],borrowRows:all,allowSmallSample:true});
  assert.equal(res.borrowed,5);
  assert.equal(res.ok,false);
  assert.equal(res.smallSample,true);
  assert.equal(res.train.count,0);
  assert.deepEqual(res.validation.ids,[target.id]);
  assert.equal(res.validation.gain,10);
  assert.equal(res.train.accuracy,null);
  assert.equal(res.cutoffBoundary,all[5].settled);
});

test('fittingOnly borrowed search rejects candidates worse than baseline on borrowed history',async()=>{
  const all=rows(),target=all[6];
  const res=await search({
    rows:[target],borrowRows:all,allowSmallSample:true,
    predict:async()=>140
  });
  assert.equal(res.borrowed,6);
  assert.equal(res.ok,false);
  assert.equal(res.candidate,undefined);
  assert.match(res.reason,/训练集未找到误差更低的候选/);
});

test('diagnoseSamples lists train, validation, borrowed helpers and exact exclusion reasons',()=>{
  const baseRows=rows().map((r,i)=>({...r,brand:'智界',model:'智界M'+i}));
  // Make r4 overlap validation start (r5.asOf = 2025-06-04).
  baseRows[4].settled='2025-06-10';
  const extras=[
    {...baseRows[0],id:'p1',activity:'pend1',model:'待结算车',asOf:'2025-09-04',settled:'2025-09-20',pending:true},
    {...baseRows[0],id:'m1',activity:'mis1',model:'异常车',asOf:'2025-09-05',settled:'2025-09-21',mismatch:true},
    {...baseRows[0],id:'na1',activity:'noact1',model:'缺实绩车',asOf:'2025-09-06',settled:'2025-09-22',actual:null},
  ];
  const helperRow={...baseRows[0],id:'h1',activity:'help1',brand:'问界',model:'问界H1',asOf:'2024-11-01',settled:'2024-11-20'};
  const pool=[...baseRows,...extras];
  const sp=WeightSearch.splitScope(pool,{mode:'weights',allowSmallSample:true,brand:'智界',borrowRows:[...pool,helperRow]});
  const diag=WeightSearch.diagnoseSamples(pool,sp,{mode:'weights',joint:false});
  assert.equal(diag.train.length,4);
  assert.equal(diag.validation.length,3);
  assert.equal(diag.helpers.length,1);
  assert.equal(diag.helpers[0].model,'问界H1');
  const byModel=new Map(diag.excluded.map(x=>[x.model,x.reason]));
  assert.match(byModel.get('智界M4'),/时间重叠/);
  assert.equal(byModel.get('待结算车'),'活动尚未结算');
  assert.equal(byModel.get('异常车'),'方案 A 核对异常');
  assert.equal(byModel.get('缺实绩车'),'缺少实绩');
  // Steady windows diagnose train/val plus pending car.
  const steadyRows=[
    {id:'s0',stage:'steady',model:'平销A',activity:'steady|A',brand:'智界',asOf:'2025-01-06',settled:'2025-02-02',label:'W1',method:'滚动平销',metric:'4W',actual:100,prediction:110,baseline:110},
    {id:'s1',stage:'steady',model:'平销A',activity:'steady|A',brand:'智界',asOf:'2025-02-10',settled:'2025-03-09',label:'W6',method:'滚动平销',metric:'4W',actual:100,prediction:110,baseline:110},
    {id:'s2',stage:'steady',model:'平销A',activity:'steady|A',brand:'智界',asOf:'2025-03-17',settled:'2025-04-13',label:'W11',method:'滚动平销',metric:'4W',actual:100,prediction:110,baseline:110},
    {id:'sp1',stage:'steady',model:'平销未结',activity:'steady|P',brand:'智界',asOf:'2025-04-21',settled:'2025-05-18',label:'W1',method:'滚动平销',metric:'4W',actual:null,prediction:100,baseline:100,pending:true},
  ];
  const ssp=WeightSearch.splitScope(steadyRows,{mode:'steady',allowSmallSample:true});
  const sdiag=WeightSearch.diagnoseSamples(steadyRows,ssp,{mode:'steady'});
  assert.equal(sdiag.train.length,2);
  assert.equal(sdiag.validation.length,1);
  assert.equal(sdiag.excluded.find(x=>x.model==='平销未结')?.reason,'4 周窗口尚未结算');
});

test('customSamples lets users assign train, validation, helpers and exclusions honestly',async()=>{
  const baseRows=rows().map((r,i)=>({...r,brand:'智界',model:'智界M'+i}));
  baseRows[4].settled='2025-06-15'; // overlaps validation start (r5.asOf = 2025-06-04)
  const pending={...baseRows[0],id:'p1',activity:'pend1',model:'待结算车',pending:true};
  const pool=[...baseRows,pending];
  // Missing train or missing validation fails clearly.
  const noVal=await search({rows:pool,customSamples:{train:['a0'],validation:[]}});
  assert.equal(noVal.ok,false);
  assert.match(noVal.reason,/验证样本/);
  const noTrain=await search({rows:pool,customSamples:{train:[],validation:['a5']}});
  assert.equal(noTrain.ok,false);
  assert.match(noTrain.reason,/训练样本/);
  // Ineligible pending row is ignored even if passed in customSamples.
  const clean=await search({
    rows:pool,
    customSamples:{train:['a0','a1','a2','pend1'],validation:['a6','a7']}
  });
  assert.equal(clean.customSamples,true);
  assert.equal(clean.timeOverlap,false);
  assert.equal(clean.ok,false);
  assert.deepEqual(clean.train.activityKeys,['a0','a1','a2']);
  assert.deepEqual(clean.validation.activityKeys,['a6','a7']);
  assert.ok(clean.candidate);
  assert.match(clean.reason,/手动选样试算/);
  // Overlapping manual selection still runs, flags timeOverlap, and marks trial.
  const overlap=await search({
    rows:pool,
    customSamples:{train:['a0','a4'],validation:['a5','a6']}
  });
  assert.equal(overlap.customSamples,true);
  assert.equal(overlap.timeOverlap,true);
  assert.equal(overlap.ok,false);
  assert.ok(overlap.candidate);
  assert.match(overlap.reason,/时间重叠/);
});
