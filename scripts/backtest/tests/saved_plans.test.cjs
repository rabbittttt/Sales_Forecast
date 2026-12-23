const {test}=require('node:test');
const assert=require('node:assert/strict');
const {create,renderSample,scopeLabels}=require('../saved_plans.js');
const Portfolio=require('../portfolio.js');
const {paired}=require('../comparison.js');
const {readFileSync}=require('node:fs');
const {runInNewContext}=require('node:vm');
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
  assert.match(renderSample('全部历史',{...stats,ties:undefined},fmt),/未留存分场对比/);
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

function openStorage(localStorage,options={}){
  const source=readFileSync(require.resolve('../plan_storage.js'),'utf8');
  return runInNewContext(source+'\nPlanStorage;',{
    Portfolio,localStorage,URL,setTimeout,crypto:require('node:crypto').webcrypto,
    location:new URL('file:///report.html'),document:{querySelector:()=>null},...options
  });
}
class Store{
  getItem(k){return this[k]??null}
  setItem(k,v){this[k]=v}
}
test('posting the visible plan filters keeps them separate from the browser credential scope',async()=>{
  const scope={brand:'问界',year:'2026',model:'问界 M6'};
  const account='a'.repeat(64);
  let body;
  const client=openStorage(new Store(),{
    location:new URL('https://example.invalid/forecast/backtest/'),
    document:{querySelector:q=>q.startsWith('meta')?{content:account}:null},
    fetch:async(_,opts)=>{body=JSON.parse(opts.body);return {ok:true,json:()=>({plans:[]})}}
  }).client({rows:[],data:{},context:()=>({scope,config:{}}),freeze:async()=>({})});
  await client('save',{name:'本品牌验证'});
  assert.equal(body.scope,account);
  assert.deepEqual(body.planScope,scope);
  assert.match(scopeLabels({}).history,/全品牌/);
  assert.match(scopeLabels({scope}).history,/问界 M6 · 2026/);
  assert.equal(scopeLabels({scope}).future,'问界 · 不限年度和车型');
});
test('offline validation keeps the saved target year and model, future activities only inherit the brand',async()=>{
  const selected={stage:'steady',method:'滚动平销',metric:'4W',label:'W1'};
  const row=(model,brand,start,periodStart)=>({...selected,model,brand,start,periodStart,
    activity:model,actual:100,baseline:120,prediction:120});
  const rows=[
    row('旧款','问界','2025-12-30','2026-01-02'),
    row('同期','问界','2026-01-10','2026-01-12'),
    row('其他品牌','智界','2027-01-01','2027-01-01'),
    row('新款','问界','2027-01-04','2027-01-04'),
    row('更正日期','问界','2027-01-09','2027-01-11')
  ];
  const store=new Store();
  const key='forecast-plans-v1//report.html/';
  const plan={...selected,config:{},createdAt:'2026-09-10T12:30:00',knownActivities:['更正日期'],history:[]};
  const scopes=[{brand:'问界',year:'2026',model:'旧款'},{brand:'问界',year:'2026'},undefined,{brand:'尊界'}];
  for(const [id,scope] of scopes.entries())store.setItem(key+id,JSON.stringify({...plan,id,scope}));
  const request=openStorage(store).client({data:{inputs:{key:'new'}},rows,paired,
    predict:async r=>r.model==='同期'?120:r.model==='其他品牌'?150:100});
  for(let i=0;i<100;i++){
    await new Promise(r=>setTimeout(r,5));
    if((await request('list')).plans.every(p=>p.status==='done'))break;
  }
  const results=scopes.map((_,id)=>JSON.parse(store.getItem(key+id)).history[0]);
  assert.deepEqual(results.map(h=>[h.all.count,h.future.count]),[[1,1],[2,1],[5,2],[0,0]]);
  assert.deepEqual(results.map(({all:s})=>[s.wins,s.ties,s.losses]),[[1,0,0],[1,1,0],[3,1,1],[0,0,0]]);
  assert.equal(results[0].future.accuracy,100);
  assert.equal(results[3].future.accuracy,null);
});
