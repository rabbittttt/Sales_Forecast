'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
require('../../generate_html/templates/forecast-math.js');
require('../tune_launch.js');

const checkpoint = {stage:'launch',model:'车型甲 2026款',cutoff:'2026-04-03',asOf:'2026-04-04',day:3};

function fixture() {
  const name = checkpoint.model;
  const items = [
    ['车型乙',.20,.60,.30,.20,.50],
    ['车型丙',.40,.40,.50,.40,.30],
    ['车型丁',.80,.20,.40,.30,.10],
  ].map(([model,small_progress,direct_progress,conversion,direct_share,d1]) =>
    ({model,small_progress,direct_progress,conversion,direct_share,d1,end_date:'2026-02-01'}));
  const rows = items.map((item,i) => ({
    item, summary:{score:[.82,.81,.71][i],coverage:1,configuredWeight:1,effectiveWeight:1,
      parts:[{key:'price',value:[.3,1,.6][i],weight:.1}]},
  }));
  const tasks = ['small_progress','direct_progress','conversion','direct_share','daily'];
  const c = {
    target:{name,days:14},stageInfo:{key:'active'},effectiveDays:3,historyComplete:true,
    hasSmall:true,componentsReady:true,small:1000,actualSmall:52,actualDirect:92,actualGross:144,
    anchorSmall:52,anchorDirect:92,directD1:80,
    refs:Object.fromEntries(tasks.map(task=>[task,items.slice(0,2)])),
    actualSignals:()=>({d1:true}),scoreSpecsForStage:()=>[['价格','price',.1]],
    scoredForTask:()=>rows,scoreEligibility:(t,g,i,s)=>({eligible:s.coverage>=.45}),
    slotWeight:i=>[.7,.3][i],rebasedForecastCompletion:(item,task)=>({value:item[task]}),
    adaptedDailyOrders:item=>[item.d1,1-item.d1],
  };
  const scenarios = {
    progress:{available:true,small:200,direct:170,gross:370},
    parameter:{available:true,small:360,direct:126,gross:486},
  };
  const root = {_tuneLaunch:()=>c,_forecastComparison:{name,scenarios}};
  return {root,c,items,rows,scenarios,run:()=>globalThis.tuneLaunch(root,checkpoint)};
}

test('replay uses both original formulas, rounding components before adding them',()=>{
  const {run,scenarios,rows,c}=fixture();
  const before=JSON.stringify({scenarios,rows,refs:c.refs});
  const result=run();
  assert.equal(result.进度法.gross['参考车 70/30'],370);
  assert.equal(result.参数法.gross['参考车 70/30'],486);
  assert.equal(result.进度法.gross['参考车 60/40'],Math.round(52/.28)+Math.round(92/.52));
  assert.equal(result.参数法.gross['参考车 60/40'],528);
  assert.equal(result.参数法.gross['参考车 前三等权'],571);
  assert.equal(result.进度法.small_to_big['参考车 按评分比例'],Math.round(52*(.82+.81)/(.82*.2+.81*.4)));
  assert.equal(result.进度法.gross['价格权重 ×1.5'],353);
  assert.equal(result.参数法.gross['价格权重 ×1.5'],667);
  assert.equal(result.参数法.gross['全程斜率权重 ×1.5'],null);
  assert.equal(JSON.stringify({scenarios,rows,refs:c.refs}),before);
});

test('a future terminal cannot affect ranking or candidate forecasts',()=>{
  const {rows,run}=fixture();
  const before=run();
  const future={...rows[0].item,model:'未结束',end_date:checkpoint.asOf,conversion:.99};
  rows.unshift({item:future,summary:{...rows[0].summary,score:1}});
  assert.deepEqual(run(),before);
  future.direct_share=.99;
  assert.deepEqual(run(),before);
});

test('missing price and too few references do not produce fictitious test values',()=>{
  const {run,rows}=fixture();
  rows.pop();
  for(const r of rows) r.summary.parts=[];
  const result=run();
  assert.equal(result.进度法.gross['价格权重 ×1.5'],null);
  assert.equal(result.参数法.gross['参考车 前三等权'],null);
  assert.equal(result.参数法.gross['参考车 60/40'],528);
});

test('only a reproduced baseline can participate, including an existing 80/20 same-series boost',()=>{
  const {run,rows,c,scenarios}=fixture();
  rows[0].item.model='车型甲 2025款';
  assert.deepEqual(run(),{});
  c.slotWeight=i=>[.8,.2][i];
  Object.assign(scenarios.progress,{small:217,direct:164,gross:381});
  const result=run();
  assert.equal(result.进度法.gross['参考车 70/30'],370);
  assert.equal(result.参数法,undefined);
  c.partial={};
  assert.deepEqual(run(),{});
});

test('no reservation uses the launch-day ratio, never inventing a conversion',()=>{
  const {run,c,scenarios}=fixture();
  Object.assign(c,{hasSmall:false,actualSmall:0,actualGross:92,anchorSmall:0});
  Object.assign(scenarios.progress,{small:0,gross:170});
  Object.assign(scenarios.parameter,{small:0,direct:182,gross:182});
  const result=run();
  assert.equal(result.进度法.small_to_big['参考车 60/40'],null);
  assert.equal(result.参数法.gross['参考车 60/40'],190);
  assert.equal(result.参数法.direct['参考车 60/40'],190);
});

test('zero direct orders remain a valid forecast and invalid windows do not get tuned',()=>{
  const {c,run,scenarios}=fixture();
  Object.assign(c,{actualDirect:0,anchorDirect:0,actualGross:52});
  Object.assign(scenarios.progress,{direct:0,gross:200});
  assert.equal(run().进度法.direct['参考车 60/40'],0);
  c.historyComplete=false;
  assert.deepEqual(run(),{});
});
