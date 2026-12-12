'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {run} = require('../steady.cjs');

// The two controls below are the isolated replay's reference slots. Only
// the browser boundary is substituted. run() performs the normal aggregation.
async function replay({own = 0, gap = false, fail = false} = {}) {
  const checkpoint = {asOf:'2026-01-05'};
  const options = ['A','B'].map(value=>({value}));
  const selects = options.map(({value})=>({value,options,selectedOptions:[{dataset:{model:value}}]}));
  const weights = [{value:'80'},{value:'20'}];
  const ranked = () => [
    {eligible:false,item:{model:'excluded'},score:1},
    {eligible:true,item:{model:'A'},score:.75,parts:[{key:'series',weight:1,value:.75}]},
    {eligible:true,item:{model:'B'},score:.25,parts:[{key:'series',weight:1,value:.25}]}
  ];
  const page = {
    _steadyBasis:{actualWeight:own}, querySelector:()=>null, querySelectorAll:()=>selects
  };
  function update() {
    const value = Number(weights[0].value);
    if (fail && value===60) throw new Error('trial interrupted');
    page._steadyDaily = Array.from({length:28},(_,i)=>({
      date:new Date(Date.UTC(2026,0,5+i)).toISOString().slice(0,10),
      lock:gap && i===7 && value===60 ? null : value
    }));
  }
  update();
  const root = {querySelector:()=>page,_tuneSteady:{
    ranked,selects,weights,update,itemKey:item=>item.model
  }};
  const key = require.resolve('../workspace.cjs');
  const saved = require.cache[key];
  require.cache[key] = {loaded:true,exports:{evaluate:(_,read)=>read(root)}};
  try {
    return await run({data:{},target:{steady_start_date:checkpoint.asOf},checkpoint});
  } finally {
    if (saved) require.cache[key]=saved;
    else delete require.cache[key];
    assert.deepEqual(weights.map(w=>w.value),['80','20']);
    assert.deepEqual(selects.map(s=>s.value),['A','B']);
    assert.equal(page._steadyDaily[0].lock,80);
  }
}

test('平销各方案分别汇总未来四周，不覆盖原预测和权重',async()=>{
  const rows=await replay();
  assert.deepEqual(rows.map(r=>r.prediction),[560,560,560,560,2240]);
  assert.deepEqual(rows.map(r=>r.variants['参考车 60/40']),[420,420,420,420,1680]);
  assert.equal(rows.at(-1).variants['参考车 按评分比例'],2100);
  assert.equal(rows.at(-1).variants['参考车 70/30'],1960);
  assert.equal(rows.at(-1).variants['价格权重 ×1.5'],undefined);
});

test('平销缺日只影响该方案对应周和汇总，自身实绩完全主导时跳过参考车试算',async()=>{
  const rows=await replay({gap:true});
  assert.deepEqual(rows.map(r=>r.variants['参考车 60/40']),[420,null,420,420,null]);
  assert.equal(rows.at(-1).prediction,2240);
  assert.deepEqual((await replay({own:1}))[0].variants,{});
  await assert.rejects(replay({fail:true}),/trial interrupted/);
});
