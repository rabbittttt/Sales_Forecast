'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const WeightSearch=require('../weight_search.js');
const ReferenceSearch=require('../reference_search.js');

const group='launch.conversion';
const scores={[group]:{level:50,slope:50,off:0}};
const rows=()=>Array.from({length:8},(_,i)=>{
  const m='2025-0'+(i+1);
  return {id:'r'+i,activity:'a'+i,model:'M'+i,stage:'launch',metric:'gross',method:'参数法',label:'D3 收盘',
    cutoff:m+'-03',asOf:m+'-04',settled:m+'-20',actual:100,prediction:120,baseline:120};
});
const better=cfg=>cfg.scores?.[group]?.level>50;
function mount({initial=['A','B'],ids=['A','B'],distances={},disabled=[],forecast,observe=()=>{}}={}){
  const options=ids.map(value=>({value,textContent:'车型'+value,disabled:disabled.includes(value)}));
  const selects=initial.map(value=>({value,options}));
  const parts=id=>['level','slope'].map(key=>({key,weight:.5,value:Number((id==='B')===(key==='level'))}));
  const history=ids.map(model=>({item:{model},summary:{parts:parts(model)}}));
  const current=()=>selects.map(s=>s.value);
  return {
    tasks:{[group]:()=>ReferenceSearch.selector(history,selects,it=>it.model,()=>observe(current()),it=>distances[it.model]??0)},
    read:()=>({'参数法/gross':{prediction:forecast?forecast(...current()):current()[0]==='B'?100:120}})
  };
}
const args=(inspect,extra={})=>({rows:rows(),scores,allowSmallSample:true,
  inferReferences:opts=>ReferenceSearch.infer({...opts,inspect}),
  predict:async(r,cfg)=>better(cfg)?100:120,...extra});

test('inverse ranking trains only on earlier cutoffs and cannot save retrospective choices',async()=>{
  const seen=[],holdout=[];
  const inspect=async(point,cfg)=>{
    assert.ok(!Object.hasOwn(point,'actual')&&!Object.hasOwn(point,'baseline'));
    seen.push(point.activity);
    return mount({initial:better(cfg)?['B','A']:['A','B']});
  };
  const options=args(inspect,{predict:async(r,cfg)=>{
    if(+r.id.slice(1)>=5)holdout.push(r.id);
    assert.deepEqual(Object.keys(cfg),['scores']);
    return better(cfg)?100:120;
  }});
  const res=await WeightSearch.run(options);
  assert.equal(res.ok,true);
  assert.deepEqual([...new Set(seen)],['a0','a1','a2','a3','a4']);
  assert.deepEqual(holdout,['r5','r6','r7']);
  assert.equal(res.reference.improved,5);
  assert.equal(res.reference.tried,10);
  assert.equal(res.reference.matches,5);
  assert.equal(res.reference.compared,5);
  assert.deepEqual(res.reference.cases[0].groups[0].chosen,['车型B','车型A']);
  const weights=res.candidate.scores[group];
  assert.ok(weights.level>50);
  assert.equal(weights.level+weights.slope,100);
  assert.equal(weights.off,0);
  options.rows.slice(5).forEach(r=>r.actual=150);
  const later=await WeightSearch.run(options);
  assert.equal(later.ok,false);
  assert.deepEqual(later.candidate,res.candidate);
  assert.deepEqual(later.reference,res.reference);
});

test('a perfect hindsight pair cannot replace an unchanged automatic forecast',async()=>{
  const res=await WeightSearch.run(args(async()=>mount(),{predict:async()=>120}));
  assert.equal(res.reference.improved,5);
  assert.equal(res.candidate,undefined);
  assert.equal(res.ok,false);
  assert.equal(res.validation.accuracy,null);
});

test('no interchangeable references or indifferent outcomes do not produce fake candidates',async()=>{
  for(const settings of [{disabled:['B']},{distances:{B:1}},{forecast:()=>120},{forecast:a=>a==='A'?120:null}]){
    const res=await WeightSearch.run(args(async()=>mount(settings)));
    assert.equal(res.ok,false);
    assert.equal(res.reference.improved,0);
    assert.equal(res.tried,0);
  }
});

test('intraday primary stays in its own hour tier while eligible auxiliaries can change',async()=>{
  const tried=[];
  const inspect=async()=>mount({ids:['A','B','C','D'],distances:{B:1,C:1,D:2},
    observe:x=>tried.push(x),forecast:(_,b)=>b==='C'?100:120});
  const res=await WeightSearch.run(args(inspect,{predict:async()=>120}));
  assert.deepEqual(res.reference.cases[0].groups[0].target,['车型A','车型C']);
  assert.ok(tried.every(([a,b])=>a==='A'&&['B','C'].includes(b)));
});

test('bounded scan reaches a low-ranked primary and then refines its auxiliary',async()=>{
  const inspect=async()=>mount({ids:[...'ABCDEFGH'],forecast:(a,b)=>a==='H'?(b==='G'?100:110):120});
  const res=await WeightSearch.run(args(inspect,{predict:async()=>120}));
  assert.equal(res.reference.bounded,5);
  assert.deepEqual(res.reference.cases[0].groups[0].target,['车型H','车型G']);
  assert.ok(res.reference.tried<=5*16);
});

test('small sample stays a trial, baseline mismatch fails closed and cancellation is honored',async()=>{
  const res=await WeightSearch.run(args(async(_,cfg)=>mount({initial:better(cfg)?['B','A']:['A','B']}),{rows:rows().slice(0,3)}));
  assert.equal(res.smallSample,true);
  assert.equal(res.ok,false);
  assert.ok(res.candidate.scores[group].level<=60);
  await assert.rejects(WeightSearch.run(args(async()=>mount({forecast:()=>0}))),/核对不一致/);
  let stop=false;
  await assert.rejects(WeightSearch.run(args(async()=>mount(),{progress:p=>stop=p.probing,cancelled:()=>stop})),{name:'AbortError'});
});

test('reservation selectors may swap the two slots but cannot pick a disabled third option',()=>{
  const selects=['A','B'].map((value,i)=>({value,hasAttribute:attr=>attr==='data-small-ref',
    options:['A','B','C'].map(v=>({textContent:v,value:v,disabled:v!==value}))}));
  const control=ReferenceSearch.selector(['A','B','C'].map(model=>({item:{model},parts:[]})),selects,x=>x.model,()=>{});
  assert.deepEqual([...control.pool.keys()],['A','B']);
  control.choose(['B','A']);
  assert.deepEqual(control.current(),['B','A']);
  assert.throws(()=>control.choose(['C','A']));
});

test('borrowed cases can teach the ranking but never enter improvement counts, cases or holdout',async()=>{
  const all=rows().map((r,i)=>({...r,brand:[2,7].includes(i)?'智界':'问界'}));
  const inspect=async(_,cfg)=>mount({initial:better(cfg)?['B','A']:['A','B']});
  const res=await WeightSearch.run(args(inspect,{rows:all,brand:'智界',focusBrand:'智界',borrowRows:all}));
  assert.equal(res.smallSample,true);
  assert.equal(res.borrowed,6);
  assert.deepEqual(res.train.ids,['r2']);
  assert.deepEqual(res.validation.ids,['r7']);
  assert.equal(res.reference.improved,1);
  assert.equal(res.reference.compared,1);
  assert.equal(res.reference.cases.length,1);
  assert.equal(res.validation.win,1);
  assert.equal(res.ok,false);
});
