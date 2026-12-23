const {test}=require('node:test');
const assert=require('node:assert/strict');
const {create,renderSample}=require('../saved_plans.js');
const fmt={
  num:n=>Number.isFinite(n)?String(n):'—',
  pct:n=>Number.isFinite(n)?n+'%':'—',
  delta:n=>Number.isFinite(n)?(n>0?'+':'')+n:'—'
};

test('only a trial configuration may be saved, list remains available',()=>{
  let current={slot:'',config:null};
  const ui=create({context:()=>current});
  assert.match(ui.button(),/data-saved-open/);
  assert.doesNotMatch(ui.button(),/data-saved-save/);
  current={slot:'A',config:{}};
  assert.doesNotMatch(ui.button(),/data-saved-save/);
  current={slot:'C',config:{scores:{}}};
  assert.match(ui.button(),/保存 C/);
  current.config=null;
  assert.doesNotMatch(ui.button(),/data-saved-save/);
});

test('paired results show accuracy changes in points and separately report bias',()=>{
  const stats={count:3,total:400,base:87.5,accuracy:92.6,baseBias:-10,bias:20,
    wins:1,losses:2,ties:0,pending:2,missing:1};
  const html=renderSample('全部历史',stats,fmt);
  assert.match(html,/87\.5%/);
  assert.match(html,/92\.6%/);
  assert.match(html,/improved">\+5\.1</);
  assert.match(html,/A 偏差 -10 台/);
  assert.match(html,/净偏差（台）">\+20</);
  assert.match(html,/待结算 2 场/);
  assert.match(html,/不可比 1 场/);
  assert.match(renderSample('保存后新开',{...stats,accuracy:80},fmt),/worse">-7\.5</);
});

test('future activities with no comparable result never show a fabricated improvement',()=>{
  const absent=renderSample('保存后新开',{count:0,base:0,accuracy:90,bias:1,total:0},fmt);
  assert.match(absent,/暂无可比活动/);
  assert.doesNotMatch(absent,/%|improved|worse|\+1/);
  const zero=renderSample('全部历史',{count:1,total:0,base:null,accuracy:null,baseBias:10,
    bias:20,wins:0,losses:1,ties:0},fmt);
  assert.match(zero,/实绩合计为零/);
  assert.match(zero,/\+20</);
  assert.doesNotMatch(zero,/%|improved|worse/);
});
