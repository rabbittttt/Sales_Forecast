// Research-only, deterministic local search. The caller supplies the same
// as-of replay as the A/B/C comparison; this file never writes a plan.
const WeightSearch=(()=>{
  'use strict';
  const MIN_TRAIN=5, MIN_VALIDATION=3, MAX_CANDIDATES=48, MAX_REFINE=24;
  const MAX_TOTAL_SHIFT=30000, EPS=1e-9;
  const STEADY_DEFAULTS={trend:100,blendWeeks:2,calendar:{workday:1,weekend:1.15,holiday:1.3}};
  const quantity=x=>Number.isSafeInteger(x)&&x>=0;
  const sum=values=>values.reduce((a,b)=>a+b,0);
  const base=r=>Object.hasOwn(r,'baseline')?r.baseline:r.prediction;
  const iso=d=>typeof d==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(d)&&
    Number.isFinite(Date.parse(d))&&new Date(d).toISOString().slice(0,10)===d;
  const round2=x=>Math.round(x*100)/100;

  // The report editor represents weights in percentage points to 3 decimals.
  // Preserve each group's total in those units, including rounding residuals.
  function shift(group,key,sign,ratio=0.1,maxFrac=0.5){
    const weights=Object.entries(group).map(([k,v])=>[k,Math.round(v*1000)]);
    const total=sum(weights.map(([,v])=>v)),focus=weights.find(([k])=>k===key)?.[1];
    if(!focus||focus===total)return null;
    const rest=total-focus;
    const posOthers=weights.filter(([k,v])=>k!==key&&v>0);
    let step=Math.floor(Math.min(total*ratio,focus*maxFrac,rest*maxFrac));
    if(sign<0)step=Math.min(step,focus-1);
    else step=Math.min(step,rest-posOthers.length);
    if(step<=0)return null;
    const delta=sign*step;
    const others=posOthers.map(([k,v])=>{
      const exact=v*(rest-delta)/rest;
      return {k,value:Math.floor(exact),fraction:exact-Math.floor(exact)};
    }).sort((a,b)=>b.fraction-a.fraction);
    const left=rest-delta-sum(others.map(o=>o.value));
    const next={...group,[key]:(focus+delta)/1000};
    others.forEach(({k,value},i)=>{next[k]=(value+(i<left?1:0))/1000});
    return next;
  }

  function transfer(group,fromKey,toKey,ratio=0.1){
    if(fromKey===toKey)return null;
    const weights=Object.entries(group).map(([k,v])=>[k,Math.round(v*1000)]);
    const total=sum(weights.map(([,v])=>v));
    const fromVal=weights.find(([k])=>k===fromKey)?.[1];
    const toVal=weights.find(([k])=>k===toKey)?.[1];
    if(!fromVal||!toVal)return null;
    const delta=Math.min(Math.floor(Math.min(total*ratio,fromVal*0.5)),fromVal-1);
    if(delta<=0)return null;
    return {...group,[fromKey]:(fromVal-delta)/1000,[toKey]:(toVal+delta)/1000};
  }

  function withinBaseline(changed,baseline){
    if(!baseline)return true;
    for(const [name,group] of Object.entries(changed)){
      const orig=baseline[name];
      if(!orig)continue;
      for(const [k,v] of Object.entries(group)){
        if(Math.abs(Math.round(v*1000)-Math.round(orig[k]*1000))>MAX_TOTAL_SHIFT)return false;
      }
    }
    return true;
  }

  function weightDistance(scores,baseline){
    let dist=0;
    for(const [name,orig] of Object.entries(baseline||{})){
      const group=scores?.[name];
      for(const [k,v] of Object.entries(orig)){
        const cur=group&&Object.hasOwn(group,k)?group[k]:v;
        dist+=Math.abs(Math.round(cur*1000)-Math.round(v*1000));
      }
    }
    return dist;
  }

  function candidates(scores,options={}){
    const {limit=MAX_CANDIDATES,ratios=[[0.1,0.5],[0.2,0.75]],pairwise=true,baseline=null,seen=new Set()}=options;
    const groups=Object.entries(scores||{});
    const fields=new Set();
    for(const [,group] of groups){
      for(const [key,v] of Object.entries(group)){
        if(!Number.isFinite(v)||v<0)return [];
        if(v>0)fields.add(key);
      }
    }
    const result=[];
    const accept=changed=>{
      if(!Object.keys(changed).length||!withinBaseline(changed,baseline))return false;
      const signature=JSON.stringify(changed);
      if(seen.has(signature))return false;
      seen.add(signature);
      result.push({scores:changed});
      return result.length>=limit;
    };
    for(const [ratio,maxFrac] of ratios){
      for(const key of fields){
        for(const sign of [1,-1]){
          const changed={};
          for(const [name,group] of groups){
            const weights=shift(group,key,sign,ratio,maxFrac);
            if(weights)changed[name]=weights;
          }
          if(accept(changed))return result;
        }
      }
    }
    if(pairwise){
      for(const [name,group] of groups){
        const top=Object.entries(group).filter(([,v])=>v>0)
          .sort((a,b)=>b[1]-a[1]||a[0].localeCompare(b[0])).slice(0,6).map(([k])=>k);
        for(const fromKey of top){
          for(const toKey of top){
            const weights=transfer(group,fromKey,toKey,0.1);
            if(weights&&accept({[name]:weights}))return result;
          }
        }
      }
    }
    return result;
  }

  function cleanSteadyConfig(raw={}){
    const cfg={};
    const trend=Number.isFinite(raw.trend)?Math.round(Math.max(0,Math.min(100,raw.trend))):STEADY_DEFAULTS.trend;
    const blendWeeks=Number.isFinite(raw.blendWeeks)?Math.round(Math.max(1,Math.min(13,raw.blendWeeks))):STEADY_DEFAULTS.blendWeeks;
    const cal={
      workday:round2(Number.isFinite(raw.calendar?.workday)?Math.max(0.01,Math.min(5,raw.calendar.workday)):STEADY_DEFAULTS.calendar.workday),
      weekend:round2(Number.isFinite(raw.calendar?.weekend)?Math.max(0.01,Math.min(5,raw.calendar.weekend)):STEADY_DEFAULTS.calendar.weekend),
      holiday:round2(Number.isFinite(raw.calendar?.holiday)?Math.max(0.01,Math.min(5,raw.calendar.holiday)):STEADY_DEFAULTS.calendar.holiday),
    };
    if(trend!==STEADY_DEFAULTS.trend)cfg.trend=trend;
    if(blendWeeks!==STEADY_DEFAULTS.blendWeeks)cfg.blendWeeks=blendWeeks;
    if(cal.workday!==STEADY_DEFAULTS.calendar.workday||cal.weekend!==STEADY_DEFAULTS.calendar.weekend||cal.holiday!==STEADY_DEFAULTS.calendar.holiday){
      cfg.calendar=cal;
    }
    return cfg;
  }

  function steadySignature(cfg){
    return JSON.stringify([
      cfg?.trend??STEADY_DEFAULTS.trend,
      cfg?.blendWeeks??STEADY_DEFAULTS.blendWeeks,
      cfg?.calendar?.workday??STEADY_DEFAULTS.calendar.workday,
      cfg?.calendar?.weekend??STEADY_DEFAULTS.calendar.weekend,
      cfg?.calendar?.holiday??STEADY_DEFAULTS.calendar.holiday,
    ]);
  }

  function steadyDistance(cfg={}){
    return Math.abs((cfg.trend??STEADY_DEFAULTS.trend)-STEADY_DEFAULTS.trend)/100+
      Math.abs((cfg.blendWeeks??STEADY_DEFAULTS.blendWeeks)-STEADY_DEFAULTS.blendWeeks)/10+
      Math.abs((cfg.calendar?.workday??STEADY_DEFAULTS.calendar.workday)-STEADY_DEFAULTS.calendar.workday)*2+
      Math.abs((cfg.calendar?.weekend??STEADY_DEFAULTS.calendar.weekend)-STEADY_DEFAULTS.calendar.weekend)*2+
      Math.abs((cfg.calendar?.holiday??STEADY_DEFAULTS.calendar.holiday)-STEADY_DEFAULTS.calendar.holiday)*2;
  }

  function steadyCandidates(seed={},options={}){
    const {hasEarly=true,round=1,seen=new Set(),limit=round===1?24:12}=options;
    const baseCfg=cleanSteadyConfig(seed);
    const result=[];
    const accept=raw=>{
      const cfg=cleanSteadyConfig(raw);
      if(!Object.keys(cfg).length)return false;
      const sig=steadySignature(cfg);
      if(seen.has(sig))return false;
      seen.add(sig);
      result.push(cfg);
      return result.length>=limit;
    };
    const withCal=(baseObj,patch)=>({...baseObj,calendar:{...STEADY_DEFAULTS.calendar,...baseObj.calendar,...patch}});
    if(round===1){
      for(const trend of [0,20,40,50,60,75,85,95])if(accept({...baseCfg,trend}))return result;
      if(hasEarly)for(const blendWeeks of [1,3,4,6,8])if(accept({...baseCfg,blendWeeks}))return result;
      for(const weekend of [1.0,1.05,1.1,1.2,1.25])if(accept(withCal(baseCfg,{weekend})))return result;
      for(const holiday of [1.1,1.2,1.4,1.5])if(accept(withCal(baseCfg,{holiday})))return result;
    }else{
      const curTrend=baseCfg.trend??STEADY_DEFAULTS.trend;
      for(const off of [-10,-5,5,10]){
        const trend=Math.max(0,Math.min(100,curTrend+off));
        if(accept({...baseCfg,trend}))return result;
      }
      for(const weekend of [1.0,1.1,1.2])if(accept(withCal(baseCfg,{weekend})))return result;
      for(const holiday of [1.15,1.25,1.4])if(accept(withCal(baseCfg,{holiday})))return result;
      if(hasEarly)for(const blendWeeks of [1,3,4])if(accept({...baseCfg,blendWeeks}))return result;
    }
    return result;
  }

  const eligibleRow=r=>Boolean(
    r.activity&&r.source!=='当日留档'&&!r.pending&&!r.skip&&!r.mismatch&&
    quantity(r.actual)&&quantity(base(r))&&
    iso(r.asOf)&&iso(r.settled)&&r.settled>=r.asOf&&
    !(Object.hasOwn(r,'prediction')&&base(r)!==r.prediction)
  );

  // An asOf date denotes the first business day of the forecast. Daily
  // closes use the NEXT day; intraday points use the day itself. Outcomes
  // settling on the first validation date must not feed training.
  function temporalSplit(sample){
    const target=Math.max(MIN_VALIDATION,Math.ceil(sample.length/3));
    let best=null;
    for(let i=MIN_TRAIN;i<=sample.length-MIN_VALIDATION;i++){
      if(sample[i-1].asOf===sample[i].asOf)continue;
      const distance=Math.abs(sample.length-i-target);
      if(best&&distance>=best.distance)continue;
      const train=sample.slice(0,i).filter(r=>r.settled<sample[i].asOf);
      if(train.length>=MIN_TRAIN)best={train,validation:sample.slice(i),distance};
    }
    if(best)return {train:best.train,validation:best.validation,eligible:sample.length};
    const boundary=sample[Math.max(sample.length-target,0)]?.asOf;
    return {
      train:sample.filter(r=>r.settled<boundary),
      validation:sample.filter(r=>r.asOf>=boundary),
      eligible:sample.length,
      failed:true
    };
  }

  function split(rows){
    const unique=new Map(),columns=new Set();
    for(const r of rows){
      if(!eligibleRow(r))continue;
      columns.add(JSON.stringify([r.stage,r.metric,r.method,r.label]));
      if(!unique.has(r.activity))unique.set(r.activity,r);
    }
    if(columns.size>1)return {train:[],validation:[],reason:'请分别选择同一阶段、目标、方法和起报时点'};
    const sample=[...unique.values()].sort((a,b)=>a.asOf.localeCompare(b.asOf));
    const res=temporalSplit(sample);
    if(!res.failed)return res;
    const reason=sample.length<MIN_TRAIN+MIN_VALIDATION
      ?'可比活动不足 8 场，同一场活动只计一次'
      :'起报日期重叠或前序活动尚未结算，无法按时间分组';
    return {train:res.train,validation:res.validation,eligible:sample.length,
      reason:reason+'。需要至少 5 场先结算、随后 3 场独立验证'};
  }

  function splitJoint(rows){
    const byActivity=new Map(),columns=new Set();
    for(const r of rows){
      if(!eligibleRow(r))continue;
      columns.add(JSON.stringify([r.stage,r.metric,r.method]));
      if(!byActivity.has(r.activity))byActivity.set(r.activity,new Map());
      const byLabel=byActivity.get(r.activity);
      if(!byLabel.has(r.label))byLabel.set(r.label,r);
    }
    if(columns.size>1)return {train:[],validation:[],trainRows:[],validationRows:[],units:true,
      reason:'请分别选择同一阶段、目标和方法'};
    const sample=[...byActivity.entries()].map(([activity,map])=>{
      const actRows=[...map.values()].sort((a,b)=>a.asOf.localeCompare(b.asOf)||a.label.localeCompare(b.label,'zh-CN'));
      const asOf=actRows.reduce((d,r)=>!d||r.asOf<d?r.asOf:d,null);
      const settled=actRows.reduce((d,r)=>!d||r.settled>d?r.settled:d,null);
      return {activity,model:actRows[0].model,id:actRows[0].id,asOf,settled,actual:actRows[0].actual,rows:actRows};
    }).sort((a,b)=>a.asOf.localeCompare(b.asOf)||a.activity.localeCompare(b.activity));
    const res=temporalSplit(sample);
    const trainRows=res.train.flatMap(u=>u.rows),validationRows=res.validation.flatMap(u=>u.rows);
    if(!res.failed)return {train:res.train,validation:res.validation,trainRows,validationRows,eligible:sample.length,units:true};
    const reason=sample.length<MIN_TRAIN+MIN_VALIDATION
      ?'可比活动不足 8 场，同一场活动只计一次'
      :'起报日期重叠或前序活动尚未结算，无法按时间分组';
    return {train:res.train,validation:res.validation,trainRows,validationRows,eligible:sample.length,units:true,
      reason:reason+'。需要至少 5 场先结算、随后 3 场独立验证'};
  }

  function splitSteadyWindows(rows){
    const byCar=new Map(),columns=new Set();
    for(const r of rows){
      if(!eligibleRow(r)||r.stage!=='steady')continue;
      columns.add(JSON.stringify([r.metric,r.method]));
      if(!byCar.has(r.activity))byCar.set(r.activity,[]);
      byCar.get(r.activity).push(r);
    }
    if(columns.size>1)return {train:[],validation:[],reason:'请分别选择同一平销目标和方法'};
    const blocks=[];
    for(const list of byCar.values()){
      list.sort((a,b)=>a.asOf.localeCompare(b.asOf)||String(a.id).localeCompare(String(b.id)));
      let prevEnd='';
      for(const r of list){
        if(!prevEnd||r.asOf>prevEnd){
          blocks.push(r);
          prevEnd=r.settled;
        }
      }
    }
    blocks.sort((a,b)=>a.asOf.localeCompare(b.asOf)||a.activity.localeCompare(b.activity)||String(a.id).localeCompare(String(b.id)));
    const res=temporalSplit(blocks);
    if(!res.failed)return res;
    const reason=blocks.length<MIN_TRAIN+MIN_VALIDATION
      ?'可比独立 4 周窗口不足 8 个'
      :'窗口起报日期重叠或前序尚未结算，无法按时间分组';
    return {train:res.train,validation:res.validation,eligible:blocks.length,
      reason:reason+'。需要至少 5 个先结算、随后 3 个独立验证'};
  }

  const accuracy=(error,total)=>total?Math.max(0,100*(1-error/total)):null;
  const toUnits=(items,isUnits)=>isUnits?items:items.map(r=>({
    activity:r.activity,model:r.model,id:r.id,asOf:r.asOf,settled:r.settled,actual:r.actual,rows:[r]
  }));
  const unitActual=u=>u.rows.length===1?u.rows[0].actual:sum(u.rows.map(r=>r.actual))/u.rows.length;
  const meanAbs=(rows,getter)=>rows.length?sum(rows.map(r=>Math.abs(getter(r)-r.actual)))/rows.length:0;

  function weightsFor(units){
    const actuals=units.map(unitActual);
    const pos=actuals.filter(a=>a>0);
    const posMean=pos.length?sum(pos)/pos.length:1;
    return actuals.map(a=>a>0?1/a:1/posMean);
  }

  function describe(units,objective='volume'){
    const allRows=units.flatMap(u=>u.rows);
    const actuals=units.map(unitActual);
    const total=sum(actuals);
    const baseAbs=units.map(u=>meanAbs(u.rows,r=>base(r)));
    const error=sum(baseAbs);
    const w=weightsFor(units);
    const equalErr=units.length?sum(baseAbs.map((e,i)=>w[i]*e))/units.length:null;
    const equalBase=equalErr===null?null:Math.max(0,100*(1-equalErr));
    const volBase=accuracy(error,total);
    return {
      count:units.length,checkpoints:allRows.length,
      ids:allRows.map(r=>r.id),activityKeys:units.map(u=>u.activity),
      from:units[0]?.asOf||null,to:units.at(-1)?.asOf||null,
      total,error,base:volBase,equalBase,
      scoreBase:objective==='equal'?equalBase:volBase,
      accuracy:null,gain:null,equalAccuracy:null,equalGain:null,
      scoreAccuracy:null,scoreGain:null,
      win:0,loss:0,tie:0,swapped:0,changed:0
    };
  }

  function evaluate(summary,units,results,refs,objective='volume'){
    const allRows=units.flatMap(u=>u.rows);
    const actuals=units.map(unitActual);
    const w=weightsFor(units);
    let cursor=0,candError=0,candWeighted=0,totalGain=0,maxGain=0;
    units.forEach((u,ui)=>{
      const slice=results.slice(cursor,cursor+u.rows.length);
      cursor+=u.rows.length;
      const baseAbs=meanAbs(u.rows,r=>base(r));
      const candAbs=u.rows.length?sum(u.rows.map((r,j)=>Math.abs(slice[j]-r.actual)))/u.rows.length:0;
      const rawGain=baseAbs-candAbs;
      const objGain=(objective==='equal'?w[ui]:1)*rawGain;
      if(rawGain>EPS)summary.win++;else if(rawGain<-EPS)summary.loss++;else summary.tie++;
      candError+=candAbs;
      candWeighted+=w[ui]*candAbs;
      totalGain+=objGain;
      if(objGain>maxGain){maxGain=objGain;summary.largest=u.model||u.activity}
    });
    summary.predictions=results;
    summary.references=refs;
    summary.changed=allRows.filter((r,i)=>results[i]!==base(r)).length;
    summary.swapped=allRows.filter((r,i)=>refs[i]!=null&&r.referenceKey!=null&&refs[i]!==r.referenceKey).length;
    summary.accuracy=accuracy(candError,summary.total);
    summary.gain=summary.accuracy===null||summary.base===null?null:summary.accuracy-summary.base;
    summary.equalAccuracy=units.length?Math.max(0,100*(1-candWeighted/units.length)):null;
    summary.equalGain=summary.equalAccuracy===null||summary.equalBase===null?null:summary.equalAccuracy-summary.equalBase;
    summary.scoreAccuracy=objective==='equal'?summary.equalAccuracy:summary.accuracy;
    summary.scoreGain=objective==='equal'?summary.equalGain:summary.gain;
    // Leave one unit out. Under volume objective, ensure dropping one row never exhausts volume.
    summary.stable=objective==='equal'
      ?(totalGain>maxGain+EPS&&units.length>=2)
      :(totalGain>maxGain+EPS&&units.every((u,i)=>summary.total>actuals[i]));
  }

  function unitLoss(units,results,objective){
    const w=weightsFor(units);
    let cursor=0,total=0;
    units.forEach((u,ui)=>{
      const slice=results.slice(cursor,cursor+u.rows.length);
      cursor+=u.rows.length;
      const absErr=u.rows.length?sum(u.rows.map((r,j)=>Math.abs(slice[j]-r.actual)))/u.rows.length:0;
      total+=(objective==='equal'?w[ui]:1)*absErr;
    });
    return total;
  }

  async function run({rows,scores,predict,mode='weights',objective='volume',joint=false,rounds=2,progress=()=>{},cancelled=()=>false}){
    const check=()=>{
      if(cancelled())throw Object.assign(new Error('已取消寻优'),{name:'AbortError'});
    };
    check();
    const isSteady=mode==='steady';
    const parts=isSteady?splitSteadyWindows(rows):joint?splitJoint(rows):split(rows);
    const trainUnits=toUnits(parts.train,!!parts.units);
    const valUnits=toUnits(parts.validation,!!parts.units);
    const trainRows=trainUnits.flatMap(u=>u.rows);
    const valRows=valUnits.flatMap(u=>u.rows);
    const train=describe(trainUnits,objective),validation=describe(valUnits,objective);
    const cutoffBoundary=parts.train.reduce((date,r)=>date>r.settled?date:r.settled,null);
    const result={train,validation,cutoffBoundary,ok:false,reason:'',config:null,
      tried:0,eligible:parts.eligible,complete:0,tied:0,rounds:0,mode,objective,joint:!!joint};
    if(parts.reason)return {...result,reason:parts.reason};
    if(objective==='volume'&&!train.total)return {...result,reason:'训练集实绩合计为零，无法比较加权准确率'};
    const seen=new Set();
    let choices=[];
    const hasEarly=isSteady&&[...trainRows,...valRows].some(r=>(Number.isFinite(r.week)&&r.week<=8)||(Number.isFinite(r.day)&&r.day<=56));
    if(isSteady){
      seen.add(steadySignature({}));
      choices=steadyCandidates({},{hasEarly,round:1,seen,limit:24});
    }else{
      if(scores)seen.add(JSON.stringify(scores));
      choices=candidates(scores,{limit:joint?32:MAX_CANDIDATES,ratios:[[0.1,0.5],[0.2,0.75]],pairwise:true,seen});
    }
    if(!choices.length)return {...result,reason:isSteady?'没有可调整的平销参数候选':'当前评分组缺少可调整的正权重'};
    const distOf=cfg=>isSteady?steadyDistance(cfg):weightDistance(cfg.scores,scores);
    const baseLoss=unitLoss(trainUnits,trainRows.map(base),objective);
    let total=choices.length+1;
    let last=Date.now();
    async function replay(batch,config){
      const values=[],refs=[];
      for(const r of batch){
        if(Date.now()-last>=32){
          await new Promise(resolve=>setTimeout(resolve,0));
          last=Date.now();
        }
        check();
        const out=await predict(r,config);
        check();
        const v=out&&typeof out==='object'?out.prediction:out;
        const ref=out&&typeof out==='object'?(out.referenceKey??null):null;
        // Never let a difficult case vanish from the denominator of a trial.
        if(!quantity(v))return null;
        values.push(v);
        refs.push(ref);
      }
      return {values,refs};
    }
    let best=null,bestLoss=baseLoss,bestDist=Infinity;
    async function tryBatch(batch){
      for(const config of batch){
        const out=await replay(trainRows,config);
        if(out){
          result.complete++;
          const loss=unitLoss(trainUnits,out.values,objective);
          const dist=distOf(config);
          if(loss<bestLoss-EPS){
            bestLoss=loss;bestDist=dist;best={config,values:out.values,refs:out.refs};result.tied=1;
          }else if(best&&Math.abs(loss-bestLoss)<=EPS){
            result.tied++;
            if(dist<bestDist-EPS){bestDist=dist;best={config,values:out.values,refs:out.refs}}
          }
        }
        progress({done:++result.tried,total});
      }
    }
    progress({done:0,total});
    result.rounds=1;
    await tryBatch(choices);
    if(best&&rounds>=2){
      const refine=isSteady
        ?steadyCandidates(best.config,{hasEarly,round:2,seen,limit:12})
        :candidates(best.config.scores,{limit:joint?12:MAX_REFINE,ratios:[[0.05,0.5],[0.1,0.5]],pairwise:false,baseline:scores,seen});
      if(refine.length){
        result.rounds=2;
        total+=refine.length;
        progress({done:result.tried,total});
        await tryBatch(refine);
      }
    }
    if(!best){
      progress({done:total,total});
      return {...result,reason:result.complete?'训练集未找到误差更低的候选，未生成候选方案':'候选参数均未在训练集完整出数'};
    }
    evaluate(train,trainUnits,best.values,best.refs,objective);
    // Retain the train winner for inspection even if validation vetoes it.
    result.candidate=best.config;
    // Validate exactly once. Never use the later outcomes to choose a runner-up.
    if(objective==='volume'&&!validation.total){
      progress({done:total,total});
      return {...result,reason:'验证集实绩合计为零，无法比较加权准确率'};
    }
    const heldOut=await replay(valRows,best.config);
    progress({done:total,total});
    if(!heldOut)return {...result,reason:'候选参数在验证集未完整出数'};
    evaluate(validation,valUnits,heldOut.values,heldOut.refs,objective);
    if(validation.scoreGain<=EPS)return {...result,reason:objective==='equal'?'后续验证集场均准确率未改善':'后续验证集加权准确率未改善'};
    if(!validation.stable)return {...result,reason:'验证改善依赖个别'+(isSteady?'窗口':'活动')+'，建议维持现行参数'};
    return {...result,ok:true,config:best.config};
  }
  return {run,candidates,steadyCandidates,split,splitJoint,splitSteadyWindows};
})();
if(typeof module!=='undefined'&&module.exports)module.exports=WeightSearch;
