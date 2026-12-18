const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const math = require('../../generate_html/templates/forecast-math.js');
const read = name => fs.readFileSync(path.resolve(__dirname,name),'utf8');
const workspace = read('../../generate_html/templates/small-order-workspace.js');
const launch = read('../../generate_html/templates/launch-workspace.js');
// Exercise the same calendar comparison shared by the two stages.
const context = new Function('calendarType', launch.split('\n')
  .filter(line=>/const calendar(Profile|Similarity)=/.test(line)).join('\n') +
  '\nreturn {calendarType,calendarProfile,calendarSimilarity};')((date,i)=>({
    date, official:!date.startsWith('2023'), type:date.endsWith('02')&&i===0?'holiday':'workday',
  }));
const bind = new Function('window','context','smallReferenceScore','sandboxWeights',
  workspace.slice(workspace.indexOf('    const minimumEvidence='),workspace.indexOf('    const hourlyRules=')) +
  workspace.slice(workspace.indexOf('    const baseScore='),workspace.indexOf('    const smallHourlyBucket=')) +
  '\nreturn {scoreResult,baseScore,dailyWeights};');
const target = {name:'问界 M7 2027款',tier:'中大型SUV',node:'首发',energy:'纯电',
  smallDays:6,smallStartDate:'2026-01-01',price_yuan:300000};
const item = {model:'问界 M7 2026款',tier:target.tier,node:target.node,energy:target.energy,
  days:6,small_start_date:'2025-01-01',price_yuan:300000,daily_actual:true,
  daily_orders:[60,40,20,30,10,10],total_complete:true};
const defaults = math.smallScoreWeights;
const observation = {completedOrders:[],asOf:target.smallStartDate,factor:()=>1};
function scorer(settings={}){
  return bind({ForecastMath:math},context,math.smallReferenceScore,(group,base)=>settings[group]||base);
}
function run(task='progress',{vehicle={},reference={},observed={},settings={}}={}){
  return scorer(settings).scoreResult(
    {...item,...reference},{...target,...vehicle},{...observation,...observed},task);
}
const find=(row,key)=>row.parts.find(p=>p.key===key);
const close=(a,b)=>assert.ok(Math.abs(a-b)<1e-9,a+' != '+b);

test('pre-open uses static weights without inflating tier, series or price',()=>{
  const row=run();
  assert.equal(row.eligible,true);
  close(row.coverage,1);
  close(row.effectiveWeight,.23);
  close(row.configuredWeight,.23);
  close(row.score,.23);
  for(const key of ['tier','series','price'])close(find(row,key).appliedWeight,defaults[key]);
  const changed=run('progress',{reference:{tier:'大型轿车'}});
  close(row.score-changed.score,.04*.55);
  const missing=run('progress',{reference:{price_yuan:null}});
  close(row.score-missing.score,.08*.5);
  close(missing.neutralPoints,4);
  close(missing.score*100,missing.parts.reduce((s,p)=>s+p.contribution,missing.neutralPoints));
  close(missing.coverage,.15/.23);
  assert.equal(find(missing,'price'),undefined);
  close(run('progress',{vehicle:{price_yuan:null}}).coverage,1);
});

test('observed zero counts, pending days do not, missing comparable volumes still disqualify',()=>{
  const observed={completedOrders:[0,0]};
  const row=run('progress',{observed,reference:{daily_orders:[0,0,4]}});
  assert.equal(row.eligible,true);
  for(const key of ['d1','size'])close(find(row,key).value,1);
  close(row.coverage,1);
  assert.equal(find(row,'slope'),undefined);
  assert.equal(run('progress',{observed,reference:{daily_orders:[0,null,4]}}).eligible,false);
  const d1=run('progress',{observed:{completedOrders:[60]}});
  close(d1.coverage,1);
  assert.equal(find(d1,'size'),undefined);
  assert.equal(run('progress',{observed:{d1Hours:{elapsed:2,orders:5}}}).eligible,false);
});

test('daily shifts volume weights to duration and covered calendars only',()=>{
  const observed={completedOrders:[60,40]};
  const daily=run('daily',{observed});
  close(find(daily,'d1').appliedWeight,.1025);
  close(find(daily,'size').appliedWeight,.0825);
  close(find(daily,'days').appliedWeight,.1125);
  close(find(daily,'calendar').appliedWeight,.0925);
  assert.match(find(daily,'calendar').evidence,/假期.* ↔ .*假期/);
  close(Object.values(scorer().dailyWeights).reduce((sum,w)=>sum+w,0),1);
  close(daily.score,1);
  const holiday={observed,reference:{small_start_date:'2025-01-02'}};
  assert.ok(run('daily',holiday).score<daily.score);
  close(run('progress',holiday).score,1);
  const uncovered=run('daily',{observed,vehicle:{smallStartDate:'2023-01-01'}});
  assert.equal(find(uncovered,'calendar'),undefined);
  close(uncovered.coverage,1);
  const missing=run('daily',{observed,reference:{small_start_date:'2023-01-01'}});
  close(missing.missingWeight,.0925);
});

test('cutoff and two independent calendar factors still govern all valid daily slopes',()=>{
  const observed={completedOrders:[60,40],factor:(day,i)=>day===target.smallStartDate&&i===1?2:1};
  const row=run('progress',{observed});
  close(find(row,'slope').value,.5);
  assert.deepEqual(row,run('progress',{observed,reference:{daily_orders:[60,40,999]}}));
  const cutoff={...observed,asOf:'2025-01-02'};
  assert.equal(run('progress',{observed:cutoff}).eligible,false);
  assert.deepEqual(run('slope'),math.smallReferenceScore(item,target,observation,3,defaults));
});

test('manual weights remain independent and energy overlap is symmetric',()=>{
  const weights=Object.freeze({...defaults,d1:0,size:0,days:0,calendar:0,slope:.79});
  const settings={'small.daily':weights};
  const observed={completedOrders:[60,40]};
  const row=run('daily',{settings,observed});
  for(const key of ['d1','size','days','calendar'])assert.equal(find(row,key),undefined);
  close(find(row,'slope').appliedWeight,.79);
  assert.equal(run('daily',{settings,observed,reference:{daily_orders:[0,40]}}).eligible,false);
  close(find(run('progress',{settings,observed}),'d1').appliedWeight,.205);
  close(find(run('daily',{settings:{small:weights},observed}),'d1').appliedWeight,.1025);
  for(const key of ['vehicle','reference']){
    close(find(run('progress',{[key]:{energy:'纯电/增程'}}),'energy').value,.775);
  }
});

test('official pre-open scoring can change the automatic reference without changing old comparison scores',()=>{
  const sameSeries={...item,tier:'中大型轿车'};
  const sameTier={...item,model:'智界 R7 2026款'};
  const official=run('progress',{reference:sameSeries});
  const before=scorer().baseScore;
  assert.ok(before(sameTier,target,observation).score>before(sameSeries,target,observation).score);
  assert.ok(official.score>run('progress',{reference:sameTier}).score);
  close(official.score,.23-.04*.55);
  assert.equal(official.eligible,true);
});
