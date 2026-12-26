// Research-only, deterministic local search. The caller supplies the same
// as-of replay as the A/B/C comparison; this file never writes a plan.
const WeightSearch=(()=>{
  'use strict';
  const MIN_TRAIN=5, MIN_VALIDATION=3, MAX_CANDIDATES=48;
  const quantity=x=>Number.isSafeInteger(x)&&x>=0;
  const sum=values=>values.reduce((a,b)=>a+b,0);
  const base=r=>Object.hasOwn(r,'baseline')?r.baseline:r.prediction;
  const iso=d=>typeof d==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(d)&&
    Number.isFinite(Date.parse(d))&&new Date(d).toISOString().slice(0,10)===d;

  // The report editor represents weights in percentage points to 3 decimals.
  // Preserve each group's total in those units, including rounding residuals.
  function shift(group,key,sign){
    const weights=Object.entries(group).map(([k,v])=>[k,Math.round(v*1000)]);
    const total=sum(weights.map(([,v])=>v)),focus=weights.find(([k])=>k===key)?.[1];
    if(!focus||focus===total)return null;
    const rest=total-focus;
    const delta=sign*Math.floor(Math.min(total/10,focus/2,rest/2));
    if(!delta)return null;
    const others=weights.filter(([k,v])=>k!==key&&v>0).map(([k,v])=>{
      const exact=v*(rest-delta)/rest;
      return {k,value:Math.floor(exact),fraction:exact-Math.floor(exact)};
    }).sort((a,b)=>b.fraction-a.fraction);
    const left=rest-delta-sum(others.map(o=>o.value));
    const next={...group,[key]:(focus+delta)/1000};
    others.forEach(({k,value},i)=>{next[k]=(value+(i<left?1:0))/1000});
    return next;
  }
  function candidates(scores){
    const groups=Object.entries(scores||{});
    const fields=new Set();
    for(const [,group] of groups){
      for(const [key,v] of Object.entries(group)){
        if(!Number.isFinite(v)||v<0)return [];
        if(v>0)fields.add(key);
      }
    }
    const result=[],seen=new Set();
    for(const key of fields){
      for(const sign of [1,-1]){
        const changed={};
        for(const [name,group] of groups){
          const weights=shift(group,key,sign);
          if(weights)changed[name]=weights;
        }
        const signature=JSON.stringify(changed);
        if(!Object.keys(changed).length||seen.has(signature))continue;
        seen.add(signature);
        result.push({scores:changed});
        if(result.length===MAX_CANDIDATES)return result;
      }
    }
    return result;
  }

  function split(rows){
    const unique=new Map(),columns=new Set();
    for(const r of rows){
      if(!r.activity||r.source==='当日留档'||r.pending||r.skip||r.mismatch||!quantity(r.actual)||!quantity(base(r))||
         !iso(r.asOf)||!iso(r.settled)||r.settled<r.asOf||
         Object.hasOwn(r,'prediction')&&base(r)!==r.prediction)continue;
      columns.add(JSON.stringify([r.stage,r.metric,r.method,r.label]));
      if(!unique.has(r.activity))unique.set(r.activity,r);
    }
    if(columns.size>1)return {train:[],validation:[],reason:'请分别选择同一阶段、目标、方法和起报时点'};
    const sample=[...unique.values()].sort((a,b)=>a.asOf.localeCompare(b.asOf));
    // An asOf date denotes the first business day of the forecast. Daily
    // closes use the NEXT day; intraday points use the day itself. Outcomes
    // settling on the first validation date must not feed training.
    const target=Math.max(MIN_VALIDATION,Math.ceil(sample.length/3));
    let best=null;
    for(let i=MIN_TRAIN;i<=sample.length-MIN_VALIDATION;i++){
      if(sample[i-1].asOf===sample[i].asOf)continue;
      const distance=Math.abs(sample.length-i-target);
      if(best&&distance>=best.distance)continue;
      const train=sample.slice(0,i).filter(r=>r.settled<sample[i].asOf);
      if(train.length>=MIN_TRAIN)best={train,validation:sample.slice(i),distance};
    }
    if(best)return {...best,eligible:sample.length};
    const boundary=sample[Math.max(sample.length-target,0)]?.asOf;
    const train=sample.filter(r=>r.settled<boundary),validation=sample.filter(r=>r.asOf>=boundary);
    const reason=sample.length<MIN_TRAIN+MIN_VALIDATION
      ?'可比活动不足 8 场，同一场活动只计一次'
      :'起报日期重叠或前序活动尚未结算，无法按时间分组';
    return {train,validation,eligible:sample.length,reason:reason+'。需要至少 5 场先结算、随后 3 场独立验证'};
  }
  const accuracy=(error,total)=>total?Math.max(0,100*(1-error/total)):null;
  function describe(rows){
    const total=sum(rows.map(r=>r.actual)),error=sum(rows.map(r=>Math.abs(base(r)-r.actual)));
    return {count:rows.length,ids:rows.map(r=>r.id),activityKeys:rows.map(r=>r.activity),
      from:rows[0]?.asOf||null,to:rows.at(-1)?.asOf||null,total,error,base:accuracy(error,total),
      accuracy:null,gain:null,win:0,loss:0,tie:0};
  }
  function evaluate(summary,rows,results){
    let error=0,maxGain=0;
    rows.forEach((r,i)=>{
      const d=Math.abs(results[i]-r.actual),gain=Math.abs(base(r)-r.actual)-d;
      if(gain>0)summary.win++;else if(gain<0)summary.loss++;else summary.tie++;
      error+=d;
      if(gain>maxGain){maxGain=gain;summary.largest=r.model||r.activity}
    });
    summary.predictions=results;
    summary.changed=rows.filter((r,i)=>results[i]!==base(r)).length;
    summary.accuracy=accuracy(error,summary.total);
    summary.gain=summary.accuracy-summary.base;
    // Leave one activity out. No claim if dropping one row exhausts volume.
    summary.stable=summary.error-error>maxGain&&rows.every(r=>summary.total>r.actual);
  }

  async function run({rows,scores,predict,progress=()=>{},cancelled=()=>false}){
    const check=()=>{
      if(cancelled())throw Object.assign(new Error('已取消寻优'),{name:'AbortError'});
    };
    check();
    const parts=split(rows),train=describe(parts.train),validation=describe(parts.validation);
    const cutoffBoundary=parts.train.reduce((date,r)=>date>r.settled?date:r.settled,null);
    const result={train,validation,cutoffBoundary,ok:false,reason:'',config:null,tried:0,eligible:parts.eligible,complete:0,tied:0};
    if(parts.reason)return {...result,reason:parts.reason};
    if(!train.total)return {...result,reason:'训练集实绩合计为零，无法比较加权准确率'};
    const choices=candidates(scores);
    if(!choices.length)return {...result,reason:'当前评分组缺少可调整的正权重'};
    const total=choices.length+1;
    let last=Date.now();
    async function replay(batch,config){
      const values=[];
      for(const r of batch){
        if(Date.now()-last>=32){
          await new Promise(resolve=>setTimeout(resolve,0));
          last=Date.now();
        }
        check();
        const v=await predict(r,config);
        check();
        // Never let a difficult case vanish from the denominator of a trial.
        if(!quantity(v))return null;
        values.push(v);
      }
      return values;
    }
    let best=null,bestError=train.error;
    progress({done:0,total});
    for(const config of choices){
      const values=await replay(parts.train,config);
      if(values){
        result.complete++;
        const error=sum(parts.train.map((r,i)=>Math.abs(values[i]-r.actual)));
        if(error<bestError){bestError=error;best={config,values};result.tied=1}
        else if(best&&error===bestError)result.tied++;
      }
      progress({done:++result.tried,total});
    }
    if(!best){
      progress({done:total,total});
      return {...result,reason:result.complete?'训练集未找到误差更低的权重，未生成候选方案':'候选权重均未在训练集完整出数'};
    }
    evaluate(train,parts.train,best.values);
    // Retain the train winner for inspection even if validation vetoes it.
    result.candidate=best.config;
    // Validate exactly once. Never use the later outcomes to choose a runner-up.
    if(!validation.total){
      progress({done:total,total});
      return {...result,reason:'验证集实绩合计为零，无法比较加权准确率'};
    }
    const heldOut=await replay(parts.validation,best.config);
    progress({done:total,total});
    if(!heldOut)return {...result,reason:'候选权重在验证集未完整出数'};
    evaluate(validation,parts.validation,heldOut);
    if(validation.gain<=0)return {...result,reason:'后续验证集加权准确率未改善'};
    if(!validation.stable)return {...result,reason:'验证改善依赖个别活动，建议维持现行权重'};
    return {...result,ok:true,config:best.config};
  }
  return {run,candidates,split};
})();
if(typeof module!=='undefined'&&module.exports)module.exports=WeightSearch;
