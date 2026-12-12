'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const math=require('../../generate_html/templates/forecast-math.js');
global.window={ForecastMath:math};
require('../tune_small.js');

function replay() {
  const model='甲 2026款', date='2026-03-04';
  const checkpoint={model,stage:'small',day:3,asOf:date,cutoff:'2026-03-03'};
  const rows=['甲 2025款','乙','丙'].map((model,i)=>({
    item:{model,total_complete:true,small_end_date:'2026-02-01',share:[.5,.25,.75][i]},
    eligible:true,score:[.55,.5,.25][i],
    parts:[{key:'series',value:i===0?1:0,weight:.5},{key:'slope',value:[.1,1,.5][i],weight:.5}]
  }));
  const inputs={
    actualTotal:90,checked:{expected:3},targetDays:14,target:{name:model},
    ranked:()=>rows,stageEligible:()=>true,
    selectedRefs:()=>rows.slice(0,2).map(({item},i)=>({item,weight:i?20:80})),
    rebasedForecastCompletionCurve:item=>[item.share],
    rebasedForecastCompletion:item=>({value:item.share})
  };
  const forecast={stage:'active',name:model,date,total:200};
  const root={_tuneSmallInputs:inputs,_smallForecastResult:forecast};
  const tune=()=>window.tuneSmall(root,checkpoint)['小订预测'].small_orders;
  return {inputs,forecast,rows,checkpoint,tune};
}

test('小订收盘重排保留同车系跨年款默认加权，显式权重候选独立计算',()=>{
  const {tune,rows}=replay();
  const before=structuredClone(rows), results=tune();
  assert.equal(results['参考车 60/40'],225);
  assert.equal(results['参考车 70/30'],212);
  assert.equal(results['参考车 前三等权'],180);
  assert.equal(results['参考车 按评分比例'],Math.round(90*(.55+.5)/(.55*.5+.5*.25)));
  assert.equal(results['车系年款权重 ×1.5'],200);
  assert.equal(results['全程斜率权重 ×1.5'],277);
  assert.equal(results['价格权重 ×1.5'],undefined);
  assert.deepEqual(rows,before);
  assert.deepEqual(tune(),results);
});

test('真实零有效，缺历史、基准不一致、错时点或未结算参考均不出建议',()=>{
  const {tune,rows,forecast,inputs,checkpoint}=replay();
  rows.pop();
  assert.equal(tune()['参考车 前三等权'],null);
  forecast.total=inputs.actualTotal=0;
  assert.equal(tune()['参考车 60/40'],0);
  inputs.actualTotal=null;
  assert.deepEqual(tune(),{});
  inputs.actualTotal=90;
  assert.deepEqual(tune(),{});
  forecast.total=200;
  checkpoint.day=2;
  assert.deepEqual(tune(),{});
  checkpoint.day=3;
  rows[0].item.small_end_date=checkpoint.asOf;
  assert.deepEqual(tune(),{});
});

function hourly(last=5,floor=0) {
  const f=replay(), {rows,checkpoint,forecast,inputs}=f;
  const hours=[10,10,10,30,30,30].slice(0,last+1).map((orders,hour)=>({hour,orders}));
  for (const {item} of rows) {
    item.share=.5;
    item.release_start_hour=0;
    item.small_hourly_curve=Array.from({length:24},(_,i)=>i===23?1:(i+1)*.04);
  }
  inputs.hourlyContext=()=>({hours,startHour:0});
  inputs.hourly=math.smallHourlyForecast({...inputs.hourlyContext(),references:inputs.selectedRefs()});
  inputs.actualTotal=Math.max(floor,inputs.hourly.observed);
  Object.assign(checkpoint,{hourEnd:last,day:1,cutoff:checkpoint.asOf});
  Object.assign(forecast,{stage:'d1',total:2*Math.max(inputs.hourly.total,floor)});
  return f;
}

test('D1 仅调整剩余小时估计，保留已发生下限，前三小时不虚构两套信号',()=>{
  const key='累计/近3小时 70/30';
  const {tune,forecast}=hourly();
  assert.equal(forecast.total,1190);
  assert.equal(tune()[key],1114);
  assert.equal(tune()['累计/近3小时 30/70'],1266);
  assert.equal(hourly(5,610).tune()[key],1220);
  assert.equal(hourly(2).tune()[key],undefined);
  const {checkpoint,tune:wrongHour}=hourly();
  checkpoint.hourEnd=4;
  assert.deepEqual(wrongHour(),{});
});
