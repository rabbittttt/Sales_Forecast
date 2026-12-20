const assert=require('assert'),fs=require('fs'),path=require('path');
const script=require('./template_source.cjs').readTemplate(path.join(__dirname,'../templates/dashboard.js'));
const section=(start,end)=>script.slice(script.indexOf(start),script.indexOf(end,script.indexOf(start)));
const brand=new Function(section('  const referenceBrand=','  function renderLifecycleReferenceCard(')+';return {referenceBrand,lifecycleUnavailable};')();
assert.equal(brand.referenceBrand({model:'RX 2027款',generation:'智界 RX 2027款',brand:'界'}),'智界');
assert.equal(brand.referenceBrand({model:'理想 L9',brand:'理想'}),'理想');
assert.equal(brand.referenceBrand({model:'外部车型',brand:'未维护'}),'其他');
assert.equal(brand.lifecycleUnavailable('hourly',{small_hourly_curve:[]}),true);
assert.equal(brand.lifecycleUnavailable('hourly',{small_hourly_curve:[null,.2,1]}),false);
const root={querySelector:()=>({value:'0'})},data={target:{small_end_date:'2026-10-01'}};
const small=new Function('root','data','todayIso','sameModel',section('    const scoringSmall=','    const targetState=')+';return scoringSmall;')(root,data,()=> '2026-09-28',(a,b)=>a===b);
root._smallForecastResult={name:'智界 RX 2027款',date:'2026-09-28',total:18000,error:null};
assert.deepEqual(small('智界 RX 2027款',{small:0,small_end_date:'2026-09-27'},'2026-09-28'),{value:18000,estimated:true});
root._smallForecastLinked=true;
assert.equal(small('智界 RX 2027款',{small:0},'2026-09-28').value,18000);
root._smallForecastResult.error='缺少分时数据';
assert(Number.isNaN(small('智界 RX 2027款',{small:123},'2026-09-28').value));
root._smallForecastResult.error=null;
assert(Number.isNaN(small('另一车型',{small:123},'2026-09-28').value));
assert.equal(small('智界 RX 2027款',{small:123,small_end_date:'2026-10-01'},'2026-09-27').value,123);
// Exercise the scoring functions used by both the ranking table and reference controls.
const ForecastMath=require('../templates/forecast-math.js');
const target={name:'智界 RX 2027款',tier:'中大型SUV',energy:'增程',node:'全新发布',period:'未维护',
  launchDate:'2026-11-13',endDate:'2026-12-17',days:35,small:18000,smallEstimated:true};
const reference={model:'历史参考',tier:target.tier,energy:target.energy,node:target.node,launch_weekday:'周五',
  launch_period:'下午',days:35,small:20000,conversion:.5,direct_share:.2,
  small_progress:[.6,1],direct_progress:[.5,1],d1_small:5400,d1_small_share:.8,d1_direct_share:.2};
const historyList=[reference,{...reference,model:'终值缺失',direct_share:null},{...reference,model:'终值异常',direct_share:1}];
let asOf='2026-11-09',d1,d2;
const {scoreSummary:score,scoredForTask,rankedForTask}=new Function(
  'window','sameModel','actualSignals','absoluteStage','calendarProfile','calendarSimilarity','fmt',
  'adaptationText','rebasedForecastCompletionCurve','historyList','todayIso',
  `const root={},DATA={meta:{}},bridgeSettings=()=>({factors:{workday:1}}),
     calendarType=(date,index)=>({date,type:'workday'}),
     dayIndexForDate=(start,date)=>Math.round((Date.parse(date)-Date.parse(start))/86400000);`+
  section('    const observed=window.ForecastMath.observedQuantity','    const updateWeightSummary=')+
  section('    const minimumScoreCoverage=','    const renderScoreDashboard=')+
  ';return {scoreSummary,scoredForTask,rankedForTask};')(
  {ForecastMath},(a,b)=>a===b,()=>({days:[d1,d2].filter(Boolean),d1,d2}),
  candidate=>ForecastMath.launchStage(candidate,asOf),()=>({}),()=>NaN,String,
  ()=>'',(item,task)=>item[task],historyList,()=>asOf);

// Reading a pre-upgrade publication does not reset or overwrite the saved task.
const savedConversion=Object.freeze({series:.05,price:.08,dnSmallShape:.1001,recentDailySlope:.2999,
  earlyCancel:.02,final:.01,earlySmall:.165,smallSlope:.145,tier:.04,energy:.02,days:.02,size:.05});
const published={groups:{'launch.conversion':savedConversion}};
const migration=new Function('publishedWeights',
  'const sandboxMode=false,weightAdmin=true,officialTasks=new Map();'+
  section('  function compatibleScoreWeights(', '  function bindSandboxControls(')+
  ';return {compatibleScoreWeights,sandboxWeights,officialTasks};')(published);
const project=migration.compatibleScoreWeights;
const converted=project('launch.conversion',savedConversion);
const points=group=>Object.fromEntries(Object.entries(group).map(([key,value])=>[key,Math.round(value*10000)]));
const bp=points(converted);
assert.equal(bp.series,500);
assert.equal(bp.price,800);
assert.equal(bp.earlyCancel,300);
assert.equal(bp.cumulativeConversion,2001);
assert(!('final' in converted));
assert.equal(Object.values(bp).reduce((sum,n)=>sum+n,0),10000);
const defaults={...converted,cumulativeConversion:.2,earlySmall:.1651};
assert.deepEqual(migration.sandboxWeights('launch.conversion',defaults),converted);
assert.deepEqual(migration.officialTasks.get('launch.conversion').base,defaults);
assert.equal(savedConversion.final,.01);
assert.equal(project('launch.conversion',{...converted,cumulativeConversion:0}).cumulativeConversion,0);
assert.deepEqual(points(project('launch.direct_share',{dnDirectShape:.1,recentDailySlope:.3})),
  {dnDirectShape:500,recentDailySlope:1500,cumulativeDirectShare:2000});
assert.deepEqual(points(project('launch.daily',{curve:.1,days:.14,holiday:.08})),{days:1900,holiday:1300});
assert.deepEqual(points(project('launch.small_progress',{curve:.02,dnSmallShape:.1})),{dnSmallShape:1200});
assert.deepEqual(points(project('launch.direct_progress',{curve:.02,dnDirectShape:.1})),{dnDirectShape:1200});
const migratedLock=project('launch.lock',{earlyCancel:.107,lock:.12,recentDailySlope:.435});
assert.deepEqual(points(migratedLock),{earlyCancel:1070,cumulativeLock:2500,cumulativeRetention:1550,recentDailySlope:1500});
assert.deepEqual(project('launch.lock',migratedLock),migratedLock);
const noTrend=project('launch.lock',{lock:.1001,recentDailySlope:0});
assert.equal(noTrend.recentDailySlope,0);
assert.equal(Object.values(points(noTrend)).reduce((sum,n)=>sum+n,0),1001);
const odd=project('launch.lock',{lock:.0123,recentDailySlope:.3941});
assert.equal(Object.values(points(odd)).reduce((sum,n)=>sum+n,0),4064);

for (const date of ['2026-11-09', '2026-11-12']) {
  asOf=date;
  const beforeShare=score(reference,'direct_share',target);
  // Pre-launch: exclude the unobserved slope, unavailable price and post-launch metrics.
  assert.equal(Math.round(beforeShare.configuredWeight*100),19);
  assert.equal(Math.round(beforeShare.effectiveWeight*100),19);
  assert(!beforeShare.parts.some(part=>part.key==='price'));
  const pricedTarget={...target,price_yuan:400000};
  const near=score({...reference,model:'智界 RX 2026款',price_yuan:380000},'direct_share',pricedTarget);
  const other=score({...reference,model:'智界 R7 2026款',price_yuan:380000},'direct_share',pricedTarget);
  const far=score({...reference,model:'智界 R7 2026款',price_yuan:220000},'direct_share',pricedTarget);
  assert(near.score>other.score && other.score>far.score);
  assert.equal(near.parts.find(part=>part.key==='price').value,.95);
  assert.equal(near.parts.find(part=>part.key==='series').value,1);
  assert.equal(Math.round(near.configuredWeight*100),27);
  assert(beforeShare.parts.some(part=>part.key==='size'&&part.label.includes('小订预测')));
  assert.deepEqual(rankedForTask('direct_share',target).map(row=>row.item.model),[reference.model]);
  for(const task of ['small_progress','direct_progress']){
    assert.deepEqual(score(reference,task,target).parts,[]);
    assert.deepEqual(scoredForTask(task,target),[]);
    assert.deepEqual(rankedForTask(task,target),[]);
  }
}

const conversion=score(reference,'conversion',target);
assert(conversion.coverage>=.45);
assert(conversion.parts.some(part=>part.key==='size'&&part.label.includes('小订预测')));
assert(rankedForTask('conversion',{...target,small:NaN,smallEstimated:false}).length>0);

asOf='2026-11-13';
assert.equal(Math.round(score(reference,'direct_share',target).configuredWeight*100),19);
assert(rankedForTask('direct_share',{...target,small:NaN}).length>0);
assert(rankedForTask('small_progress',target).some(row=>row.item===reference));
asOf='2026-11-14';
d1={gross:6750,small_to_big:5400,direct:1350};
assert(score(reference,'direct_share',target).parts.some(part=>part.key==='earlyDirect'));
assert.deepEqual(rankedForTask('direct_share',target).map(row=>row.item.model),[reference.model]);
assert(rankedForTask('small_progress',target).some(row=>row.item===reference));
const chartCode=section('  function renderForecastEvidenceLines(','  function renderLifecycleScorePage(');
const chart=new Function('esc',chartCode+';return renderLifecycleLineChart;')(v=>String(v??''));
const single=chart({series:[{label:'外部预测',values:[1547],color:'#7C3AED'}],labels:['2026-09-28'],unit:'number',ariaLabel:'导入折线'});
assert(single.includes('<circle')&&single.includes('1,547')&&single.includes('2026-09-28'));
const multiple=chart({series:[{label:'外部预测',values:[1547,0,1600],color:'#7C3AED'}],labels:['2026-09-28','2026-09-29','2026-09-30'],unit:'number',ariaLabel:'导入折线'});
assert(multiple.includes('<polyline')&&multiple.includes('2026-09-29')&&multiple.includes('0单'));
console.log('PASS: stage-aware launch ranking, predicted-small scoring, brand classification, hourly eligibility and import charts');

// Size affects ranking but absence during an unfinished small-order phase does not veto references.
assert(score(reference,'direct_share',target).score>score({...reference,small:180000},'direct_share',target).score);
const sizeWeight=score(reference,'direct_share',target).parts.find(p=>p.key==='size').weight;
assert.equal(sizeWeight,.06); // Configured weight stays unchanged when the recent slope is unavailable.

// Same series, different year, no price. Missing D2 and Dn must not boost the series score.
const prior={...reference,model:'智界 RX 2024款',launch_date:'2025-01-01',d2_small_share:.8,d2_direct_share:.2};
const byKey=(result,key)=>result.parts.find(p=>p.key===key);
const d1Only=score(prior,'small_progress',target);
assert.equal(byKey(d1Only,'series').weight,.05);
assert.equal(byKey(d1Only,'series').contribution,5);
assert.equal(byKey(d1Only,'earlySmall').weight,.165);
assert.equal(byKey(d1Only,'earlySmall').appliedWeight,.165);
assert(!byKey(d1Only,'smallSlope'));
assert(!byKey(d1Only,'recentDailySlope'));
assert(score({...prior,model:'其他 RX 2024款'},'small_progress',target).score >
  score({...prior,d1_small:0,d1_small_share:0},'small_progress',target).score);
d2={gross:100,small_to_big:80,direct:20};
asOf='2026-11-15';
for(const task of ['small_progress','direct_progress','conversion','direct_share']){
  const result=score({...prior,price_yuan:300000},task,{...target,price_yuan:300000});
  const direct=task.startsWith('direct');
  assert.equal(byKey(result,'series').contribution,5);
  assert.equal(byKey(result,'price').contribution,8);
  assert.equal(byKey(result,direct?'earlyDirect':'earlySmall').weight,.165);
  assert.equal(byKey(result,direct?'directSlope':'smallSlope').weight,.145);
  assert(Math.abs(result.parts.reduce((sum,p)=>sum+p.contribution,0)+result.neutralPoints-result.score*100)<1e-9);
}
assert(!score(reference,'direct_share',target).parts.some(p=>p.key==='final'));
assert(!score(reference,'direct_share',{...target,tier:'未知',node:'—'}).parts.some(p=>['tier','node'].includes(p.key)));
for(const rate of [0,.5,1,null,'',-1,1.2])assert(!ForecastMath.steadyReferenceScore({lock_rate:rate},{},{lock_rate:rate}).parts.some(p=>p.key==='lock'));
assert.equal(ForecastMath.steadyReferenceStart('2026-05-31'),'2026-02-28');
const cutoff='2026-01-04';
const weeks=ForecastMath.releaseWeeks({launchDate:'2026-01-01',today:'2026-01-22',since:cutoff,
  rows:Array.from({length:21},(_,i)=>({date:'2026-01-'+String(i+1).padStart(2,'0'),lock:10}))});
assert.deepEqual(weeks.map(row=>row.week),[2,3]);
const dates=Array.from({length:28},(_,i)=>new Date(Date.UTC(2026,3,20+i)).toISOString().slice(0,10));
const planned=dates.map((_,i)=>i%7===6?150:100);
const shaped=ForecastMath.steadyMonthlyAllocation(dates,planned);
const sum=(values,lo,hi)=>values.slice(lo,hi).reduce((a,b)=>a+b,0);
assert.equal(sum(shaped,0,11),sum(planned,0,11)); // April, including the partial week.
assert.equal(sum(shaped,11,28),sum(planned,11,28));
assert(sum(shaped,7,11)/4>sum(shaped,0,7)/7);
assert(sum(shaped,21,28)>sum(shaped,14,21));
assert(shaped[20]>shaped[19]); // Source calendar weighting is retained inside each week.
