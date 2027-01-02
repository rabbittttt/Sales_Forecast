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

test('bounded scan escapes a poor baseline anchor via alternating refinement and pair swap',async()=>{
  const ids=[...'ABCDEFGH'];
  // Pairing with A's #1 ('A') looks bad; pairing with A's aux ('B') lets H stand out,
  // and alternating refinement finds the true optimal [G, H] (error 0) from [H, G] (error 2).
  const forecast=(m,a)=>{
    if(m==='A'&&a==='B')return 120;
    if(m==='G'&&a==='H')return 100;
    if(m==='H'&&a==='G')return 102;
    if(m==='H'&&a==='B')return 105;
    if(a==='B')return 118;
    if(a==='H')return 112;
    return 120;
  };
  const inspect=async()=>mount({ids,forecast});
  const res=await WeightSearch.run(args(inspect,{predict:async()=>120}));
  assert.deepEqual(res.reference.cases[0].groups[0].target,['车型G','车型H']);
  assert.equal(res.reference.cases[0].q,100);
  // Swap check alone also turns [H, G] -> [G, H] even when error > 0 initially.
  const swapOnly=async()=>mount({ids,forecast:(m,a)=>{
    if(m==='A'&&a==='B')return 120;
    if(m==='H'&&a==='G')return 104;
    if(m==='G'&&a==='H')return 101;
    if(m==='G'&&a==='B')return 119;
    if(m==='H'&&a==='B')return 108;
    return 120;
  }});
  const swapRes=await WeightSearch.run(args(swapOnly,{predict:async()=>120}));
  assert.deepEqual(swapRes.reference.cases[0].groups[0].target,['车型G','车型H']);
  assert.equal(swapRes.reference.cases[0].q,101);
});

test('multi-regime sharper fit flips a misranked target even when easy pairs already pass',async()=>{
  const w={a:34,b:33,c:33,off:0};
  const baseRows=rows().map((r,i)=>({...r,actual:i<4?100:100,prediction:i<4?100:140,baseline:i<4?100:140}));
  const inspect=async(point,cfg)=>{
    const idx=+point.activity.slice(1);
    const ids=['X','Y','Z'];
    const options=ids.map(v=>({value:v,textContent:'车型'+v,disabled:false}));
    const cur=cfg.scores?.[group];
    // For the hard case (idx===4), X wins over Y only when a exceeds 46% (needs sharp push past easy satisfied pairs).
    const initial=idx===4&&cur&&cur.a>=46?['X','Z']:idx<4?['Y','Z']:['Y','Z'];
    const selects=initial.map(value=>({value,options}));
    const parts=id=>{
      if(idx<4){
        // Easy pairs where Y already clearly dominates X on b/c or ties favorably.
        return [{key:'a',weight:.34,value:id==='Y'?0.9:0.1},
                {key:'b',weight:.33,value:id==='Y'?0.9:0.2},
                {key:'c',weight:.33,value:id==='Y'?0.9:0.2}];
      }
      // Hard case: X beats Y strongly on a, slightly worse on b/c.
      return [{key:'a',weight:.34,value:id==='X'?1.0:0.0},
              {key:'b',weight:.33,value:id==='X'?0.35:0.75},
              {key:'c',weight:.33,value:id==='X'?0.35:0.75}];
    };
    const history=ids.map(model=>({item:{model},summary:{parts:parts(model)}}));
    const current=()=>selects.map(s=>s.value);
    const forecast=(m)=>idx<4?(m==='Y'?100:102):(m==='X'?100:140);
    return {
      tasks:{[group]:()=>ReferenceSearch.selector(history,selects,it=>it.model,()=>{})},
      read:()=>({'参数法/gross':{prediction:forecast(...current())}})
    };
  };
  const res=await WeightSearch.run({
    rows:baseRows,scores:{[group]:w},allowSmallSample:true,
    inferReferences:opts=>ReferenceSearch.infer({...opts,inspect}),
    predict:async(r,cfg)=>{
      const idx=+r.id.slice(1);
      const cur=cfg.scores?.[group];
      if(idx===4)return cur&&cur.a>=46?100:140;
      if(idx>=5)return cur&&cur.a>=46?100:120;
      return 100;
    }
  });
  assert.equal(res.ok,true);
  const out=res.candidate.scores[group];
  assert.ok(out.a>=46&&out.a<=64);
  assert.equal(Math.round((out.a+out.b+out.c)*1000),100000);
  assert.equal(out.off,0);
});

test('multi-group inverse search selects mixed steps and keeps unhelpful group at baseline',async()=>{
  const g1='launch.small_progress',g2='launch.direct_progress';
  const twoScores={[g1]:{level:50,slope:50},[g2]:{level:50,slope:50}};
  const inspect=async(_,cfg)=>{
    const ids=['A','B'];
    const options=ids.map(v=>({value:v,textContent:'车型'+v,disabled:false}));
    const parts=id=>['level','slope'].map(key=>({key,weight:.5,value:Number((id==='B')===(key==='level'))}));
    const history=ids.map(model=>({item:{model},summary:{parts:parts(model)}}));
    const s1=[(cfg.scores?.[g1]?.level>50?'B':'A'),(cfg.scores?.[g1]?.level>50?'A':'B')].map(value=>({value,options}));
    const s2=[(cfg.scores?.[g2]?.level>50?'B':'A'),(cfg.scores?.[g2]?.level>50?'A':'B')].map(value=>({value,options}));
    const cur=()=>[s1[0].value,s2[0].value];
    return {
      tasks:{
        [g1]:()=>ReferenceSearch.selector(history,s1,it=>it.model,()=>{}),
        [g2]:()=>ReferenceSearch.selector(history,s2,it=>it.model,()=>{})
      },
      read:()=>({'参数法/gross':{prediction:120-(cur()[0]==='B'?15:0)-(cur()[1]==='B'?5:0)}})
    };
  };
  const res=await WeightSearch.run({
    rows:rows(),scores:twoScores,allowSmallSample:true,
    inferReferences:opts=>ReferenceSearch.infer({...opts,inspect}),
    predict:async(_,cfg)=>{
      const g1Up=(cfg.scores?.[g1]?.level||50)>50;
      const g2Changed=Boolean(cfg.scores?.[g2]);
      return 120-(g1Up?15:0)+(g2Changed?10:0);
    }
  });
  assert.equal(res.ok,true);
  assert.ok(res.config.scores[g1].level>50);
  assert.equal(res.config.scores[g2],undefined);
});

test('borrowed-only fitting produces no fake candidates when no borrowed sample improves',async()=>{
  const all=rows();
  const target=all[7];
  const res=await WeightSearch.run(args(async()=>mount({forecast:()=>120}),{
    rows:[target],borrowRows:all,allowSmallSample:true,predict:async()=>120
  }));
  assert.equal(res.ok,false);
  assert.equal(res.tried,0);
  assert.equal(res.candidate,undefined);
  assert.match(res.reason,/借用历史未找到/);
});

test('fittingOnly borrowed search populates helperCases with optimal and fitted reference pairs without polluting in-scope cases',async()=>{
  const all=rows();
  const target=all[7];
  const inspect=async(_,cfg)=>mount({initial:better(cfg)?['B','A']:['A','B']});
  const res=await WeightSearch.run(args(inspect,{rows:[target],borrowRows:all,allowSmallSample:true}));
  assert.equal(res.borrowed,7);
  assert.equal(res.reference.cases.length,0);
  assert.equal(res.reference.compared,0);
  assert.equal(res.reference.matches,0);
  assert.equal(res.reference.helperCases.length,7);
  assert.deepEqual(res.reference.helperCases[0].groups[0].target,['车型B','车型A']);
  assert.deepEqual(res.reference.helperCases[0].groups[0].chosen,['车型B','车型A']);
  assert.equal(res.reference.helperCases[0].groups[0].matched,true);
});
