// Research-only, deterministic local search. The caller supplies the same
// as-of replay as the A/B/C comparison; this file never writes a plan.
const WeightSearch=(()=>{
  'use strict';
  const MIN_TRAIN=5, MIN_VALIDATION=3, MIN_SMALL_TRAIN=2, MIN_SMALL_VALIDATION=1;
  const MAX_CANDIDATES=48, MAX_REFINE=24;
  const MAX_TOTAL_SHIFT=30000, EPS=1e-9;
  const STEADY_DEFAULTS={trend:100,blendWeeks:2,calendar:{workday:1,weekend:1.15,holiday:1.3}};
  const quantity=x=>Number.isSafeInteger(x)&&x>=0;
  const sum=values=>values.reduce((a,b)=>a+b,0);
  const base=r=>Object.hasOwn(r,'baseline')?r.baseline:r.prediction;
  const brandOf=r=>(r.brand||'').trim()||'未知品牌';
  const unitMatchesBrand=(u,brand)=>Boolean(brand)&&u.rows.some(r=>brandOf(r)===brand);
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
  function temporalSplit(sample,minTrain=MIN_TRAIN,minVal=MIN_VALIDATION){
    const target=Math.max(minVal,Math.ceil(sample.length/3));
    let best=null;
    for(let i=minTrain;i<=sample.length-minVal;i++){
      if(sample[i-1].asOf===sample[i].asOf)continue;
      const distance=Math.abs(sample.length-i-target);
      if(best&&distance>=best.distance)continue;
      const train=sample.slice(0,i).filter(r=>r.settled<sample[i].asOf);
      if(train.length>=minTrain)best={train,validation:sample.slice(i),distance};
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

  function tieredSplit(sample,allowSmallSample=false){
    const formal=temporalSplit(sample,MIN_TRAIN,MIN_VALIDATION);
    if(!formal.failed)return {...formal,smallSample:false};
    if(allowSmallSample){
      const small=temporalSplit(sample,MIN_SMALL_TRAIN,MIN_SMALL_VALIDATION);
      if(!small.failed)return {...small,smallSample:true};
      return {...small,smallSample:false,failed:true};
    }
    return {...formal,smallSample:false,failed:true};
  }

  function split(rows,options={}){
    const {allowSmallSample=false}=options;
    const unique=new Map(),columns=new Set();
    for(const r of rows){
      if(!eligibleRow(r))continue;
      columns.add(JSON.stringify([r.stage,r.metric,r.method,r.label]));
      if(!unique.has(r.activity))unique.set(r.activity,r);
    }
    if(columns.size>1)return {train:[],validation:[],reason:'请分别选择同一阶段、目标、方法和起报时点'};
    const sample=[...unique.values()].sort((a,b)=>a.asOf.localeCompare(b.asOf));
    if(options.sampleOnly)return toUnits(sample,false);
    const res=tieredSplit(sample,allowSmallSample);
    if(!res.failed)return res;
    if(allowSmallSample){
      const reason=sample.length<MIN_SMALL_TRAIN+MIN_SMALL_VALIDATION
        ?'可比活动不足 3 场，无法切分训练与验证'
        :'起报日期重叠或前序活动尚未结算，无法按时间分组';
      return {train:res.train,validation:res.validation,eligible:sample.length,smallSample:false,
        reason:reason+'。至少需要 2 场先结算、随后 1 场独立验证（正式验证需 5+3）'};
    }
    const reason=sample.length<MIN_TRAIN+MIN_VALIDATION
      ?'可比活动不足 8 场，同一场活动只计一次'
      :'起报日期重叠或前序活动尚未结算，无法按时间分组';
    return {train:res.train,validation:res.validation,eligible:sample.length,smallSample:false,
      reason:reason+'。需要至少 5 场先结算、随后 3 场独立验证'};
  }

  function splitJoint(rows,options={}){
    const {allowSmallSample=false}=options;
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
    if(options.sampleOnly)return sample;
    const res=tieredSplit(sample,allowSmallSample);
    const trainRows=res.train.flatMap(u=>u.rows),validationRows=res.validation.flatMap(u=>u.rows);
    if(!res.failed)return {train:res.train,validation:res.validation,trainRows,validationRows,eligible:sample.length,units:true,smallSample:res.smallSample};
    if(allowSmallSample){
      const reason=sample.length<MIN_SMALL_TRAIN+MIN_SMALL_VALIDATION
        ?'可比活动不足 3 场，无法切分训练与验证'
        :'起报日期重叠或前序活动尚未结算，无法按时间分组';
      return {train:res.train,validation:res.validation,trainRows,validationRows,eligible:sample.length,units:true,smallSample:false,
        reason:reason+'。至少需要 2 场先结算、随后 1 场独立验证（正式验证需 5+3）'};
    }
    const reason=sample.length<MIN_TRAIN+MIN_VALIDATION
      ?'可比活动不足 8 场，同一场活动只计一次'
      :'起报日期重叠或前序活动尚未结算，无法按时间分组';
    return {train:res.train,validation:res.validation,trainRows,validationRows,eligible:sample.length,units:true,smallSample:false,
      reason:reason+'。需要至少 5 场先结算、随后 3 场独立验证'};
  }

  function splitSteadyWindows(rows,options={}){
    const {allowSmallSample=false}=options;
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
    if(options.sampleOnly)return toUnits(blocks,false);
    const res=tieredSplit(blocks,allowSmallSample);
    if(!res.failed)return res;
    if(allowSmallSample){
      const reason=blocks.length<MIN_SMALL_TRAIN+MIN_SMALL_VALIDATION
        ?'可比独立 4 周窗口不足 3 个，无法切分训练与验证'
        :'窗口起报日期重叠或前序尚未结算，无法按时间分组';
      return {train:res.train,validation:res.validation,eligible:blocks.length,smallSample:false,
        reason:reason+'。至少需要 2 个先结算、随后 1 个独立验证（正式验证需 5+3）'};
    }
    const reason=blocks.length<MIN_TRAIN+MIN_VALIDATION
      ?'可比独立 4 周窗口不足 8 个'
      :'窗口起报日期重叠或前序尚未结算，无法按时间分组';
    return {train:res.train,validation:res.validation,eligible:blocks.length,smallSample:false,
      reason:reason+'。需要至少 5 个先结算、随后 3 个独立验证'};
  }

  const accuracy=(error,total)=>total?Math.max(0,100*(1-error/total)):null;
  const toUnits=(items,isUnits)=>isUnits?items:items.map(r=>({
    activity:r.activity,model:r.model,id:r.id,asOf:r.asOf,settled:r.settled,actual:r.actual,rows:[r]
  }));
  const unitKey=(u,isSteady)=>isSteady?String(u.id):u.activity;
  const sortUnits=(a,b)=>(a.asOf||'').localeCompare(b.asOf||'')||String(a.activity||'').localeCompare(String(b.activity||''))||String(a.id||'').localeCompare(String(b.id||''));

  // First place the holdout using only the requested population. Earlier
  // outside activities may supply fitting examples, never validation votes.
  function splitScope(rows,{mode='weights',joint=false,allowSmallSample=false,brand='',borrowRows=null,customSamples=null}={}){
    const isSteady=mode==='steady'||mode==='steadySuite';
    const partition=isSteady?splitSteadyWindows:joint?splitJoint:split;
    const target=brand?rows.filter(r=>brandOf(r)===brand):rows;
    if(customSamples){
      const targetUnitsRaw=partition(target,{sampleOnly:true});
      const targetUnits=Array.isArray(targetUnitsRaw)?targetUnitsRaw:[];
      const inScope=new Set(target.map(r=>r.activity));
      const otherRaw=borrowRows?partition(borrowRows.filter(r=>!inScope.has(r.activity)),{sampleOnly:true}):[];
      const otherUnits=Array.isArray(otherRaw)?otherRaw:[];
      const inMap=new Map(targetUnits.map(u=>[unitKey(u,isSteady),u]));
      const outMap=new Map(otherUnits.map(u=>[unitKey(u,isSteady),u]));
      const valSet=new Set(customSamples.validation||[]);
      const trainSet=new Set((customSamples.train||[]).filter(k=>!valSet.has(k)));
      const helperSet=new Set((customSamples.helpers||[]).filter(k=>!valSet.has(k)&&!trainSet.has(k)));
      const train=[...trainSet].map(k=>inMap.get(k)||outMap.get(k)).filter(Boolean).sort(sortUnits);
      const validation=[...valSet].map(k=>inMap.get(k)||outMap.get(k)).filter(Boolean).sort(sortUnits);
      const helpers=[...helperSet].map(k=>outMap.get(k)).filter(Boolean).sort(sortUnits);
      const firstVal=validation[0]?.asOf||null;
      const timeOverlap=Boolean(firstVal&&[...train,...helpers].some(u=>u.settled>=firstVal));
      const reason=!validation.length?'请至少选择 1 个验证样本':!(train.length+helpers.length)?'请至少选择 1 个训练样本':'';
      const smallSample=train.length<MIN_TRAIN||validation.length<MIN_VALIDATION||timeOverlap;
      return {train,validation,helpers,eligible:targetUnits.length,units:true,smallSample,customSamples:true,timeOverlap,reason};
    }
    const parts=partition(target,{allowSmallSample});
    const result={...parts,units:true,helpers:[],customSamples:false,timeOverlap:false,
      train:toUnits(parts.train,!!parts.units),validation:toUnits(parts.validation,!!parts.units)};
    if(!borrowRows||!parts.eligible)return result;
    const inScope=new Set(target.map(r=>r.activity));
    const other=partition(borrowRows.filter(r=>!inScope.has(r.activity)),{sampleOnly:true});
    if(!Array.isArray(other))return result;
    if(parts.reason){
      if(!allowSmallSample)return result;
      // A tiny scope can still have a later real target. Do not split ties
      // or borrow its own activity. It remains a trial regardless of fit size.
      const sample=partition(target,{sampleOnly:true});
      const boundary=sample.at(-1)?.asOf;
      result.train=sample.filter(u=>u.settled<boundary);
      result.validation=sample.filter(u=>u.asOf===boundary);
    }
    const first=result.validation[0]?.asOf;
    result.helpers=other.filter(u=>u.settled<first);
    if(parts.reason&&first&&result.train.length+result.helpers.length>=MIN_SMALL_TRAIN){
      result.reason='';
      result.smallSample=true;
    }
    return result;
  }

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

  function unitLoss(units,results,objective,focusBrand='',focusWeight=1){
    const w=weightsFor(units);
    let cursor=0,total=0;
    units.forEach((u,ui)=>{
      const slice=results.slice(cursor,cursor+u.rows.length);
      cursor+=u.rows.length;
      const absErr=u.rows.length?sum(u.rows.map((r,j)=>Math.abs(slice[j]-r.actual)))/u.rows.length:0;
      const mult=unitMatchesBrand(u,focusBrand)?focusWeight:1;
      total+=mult*(objective==='equal'?w[ui]:1)*absErr;
    });
    return total;
  }

  function summarizeFocus(trainUnits,trainPreds,valUnits,valPreds,focusBrand,focusWeight){
    if(!focusBrand)return null;
    const collect=(units,preds)=>{
      const outUnits=[],outPreds=[];
      let cursor=0;
      for(const u of units){
        const slice=preds.slice(cursor,cursor+u.rows.length);
        cursor+=u.rows.length;
        if(unitMatchesBrand(u,focusBrand)){
          outUnits.push(u);
          outPreds.push(...slice);
        }
      }
      return {units:outUnits,preds:outPreds};
    };
    const tr=collect(trainUnits,trainPreds),va=collect(valUnits,valPreds);
    const allUnits=[...tr.units,...va.units],allPreds=[...tr.preds,...va.preds];
    if(!allUnits.length){
      return {brand:focusBrand,weight:focusWeight,trainCount:0,valCount:0,count:0,total:0,
        base:null,accuracy:null,gain:null,equalBase:null,equalAccuracy:null,equalGain:null,win:0,loss:0,tie:0};
    }
    const summary=describe(allUnits,'volume');
    evaluate(summary,allUnits,allPreds,allPreds.map(()=>null),'volume');
    return {
      brand:focusBrand,weight:focusWeight,trainCount:tr.units.length,valCount:va.units.length,
      count:summary.count,total:summary.total,
      base:summary.base,accuracy:summary.accuracy,gain:summary.gain,
      equalBase:summary.equalBase,equalAccuracy:summary.equalAccuracy,equalGain:summary.equalGain,
      win:summary.win,loss:summary.loss,tie:summary.tie
    };
  }

  // The validation boundary is fixed by the search population. Other brands
  // never take part in choosing a candidate or moving that boundary.
  async function brandImpact(units,brand,objective,known,forecast,brandsInScope){
    const samples=[];
    for(const unit of units){
      const values=[];
      for(const row of unit.rows){
        const key=row.id??row;
        const v=known.has(key)?known.get(key):await forecast(row);
        if(!quantity(v))break;
        values.push(v);
      }
      samples.push({unit,brand:brandOf(unit.rows[0]),values,complete:values.length===unit.rows.length});
    }
    function summary(list){
      const valid=list.filter(x=>x.complete);
      const group=valid.map(x=>x.unit),predictions=valid.flatMap(x=>x.values);
      const stats=describe(group,objective);
      evaluate(stats,group,predictions,[],objective);
      return {count:stats.count,eligible:list.length,base:stats.scoreBase,accuracy:stats.scoreAccuracy,
        gain:stats.scoreGain,stable:stats.stable,win:stats.win,tie:stats.tie,loss:stats.loss};
    }
    const others=samples.filter(s=>s.brand!==brand);
    const brands=[...new Set(brandsInScope)].filter(name=>name!==brand).sort((a,b)=>a.localeCompare(b,'zh-CN'));
    const all=summary(samples);
    const byBrand=brands.map(name=>({name,...summary(others.filter(s=>s.brand===name))}));
    if(!brand)return {all,byBrand};
    return {focus:summary(samples.filter(s=>s.brand===brand)),others:summary(others),all,byBrand};
  }

  // A group that stayed at A in a whole-method search resets only that
  // group's override. Preserve unrelated edits, including manual parameters.
  function mergeConfig(previous,candidate,groups){
    const merged=structuredClone(previous||{});
    const scores={...merged.scores};
    for(const group of groups){
      if(group==='steady.params'){
        for(const k of ['trend','blendWeeks','calendar']){
          if(Object.hasOwn(candidate,k))merged[k]=structuredClone(candidate[k]);
          else delete merged[k];
        }
      }else if(candidate.scores?.[group])scores[group]=structuredClone(candidate.scores[group]);
      else delete scores[group];
    }
    if(Object.keys(scores).length)merged.scores=scores;
    else delete merged.scores;
    return merged;
  }

  async function run({rows,scores,predict,mode='weights',objective='volume',joint=false,rounds=2,allowSmallSample=false,
                      focusBrand='',focusWeight=3,brand='',crossRows=null,borrowRows=null,customSamples=null,fixed=null,inferReferences=null,progress=()=>{},cancelled=()=>false}){
    const check=()=>{
      if(cancelled())throw Object.assign(new Error('已取消寻优'),{name:'AbortError'});
    };
    check();
    const isSteady=mode==='steady'||mode==='steadySuite';
    const partition=isSteady?splitSteadyWindows:joint?splitJoint:split;
    const parts=splitScope(rows,{mode,joint,allowSmallSample,brand,customSamples,
      borrowRows:borrowRows||(focusBrand&&brand?crossRows||rows:null)});
    const isSmall=!!parts.smallSample;
    const multWeight=focusBrand&&Number.isFinite(focusWeight)&&focusWeight>0?focusWeight:1;
    const {train:trainUnits,validation:valUnits,helpers}=parts;
    // With a single target the fit is entirely historical. Rank candidate
    // weights on that history, but never credit it with any in-scope gain.
    const fittingOnly=!trainUnits.length&&helpers.length>0;
    const rankUnits=fittingOnly?helpers:trainUnits;
    const trainRows=rankUnits.flatMap(u=>u.rows);
    const valRows=valUnits.flatMap(u=>u.rows);
    const train=describe(trainUnits,objective),validation=describe(valUnits,objective);
    const cutoffBoundary=[...trainUnits,...helpers].reduce((date,r)=>date>r.settled?date:r.settled,null);
    const result={train,validation,borrowed:helpers.length,cutoffBoundary,ok:false,reason:'',config:null,
      tried:0,eligible:parts.eligible,complete:0,tied:0,rounds:0,mode,objective,joint:!!joint,
      smallSample:isSmall,customSamples:Boolean(parts.customSamples),timeOverlap:Boolean(parts.timeOverlap),
      focusBrand:focusBrand||'',focusWeight:multWeight,focus:null};
    if(parts.reason)return {...result,reason:parts.reason};
    if(objective==='volume'&&!train.total&&!fittingOnly)return {...result,reason:'训练集实绩合计为零，无法比较加权准确率'};
    const tasks=isSteady?['steady.params']:Object.keys(scores||{});
    if(mode==='steadySuite')tasks.push('steady');
    const hasEarly=isSteady&&trainRows.some(r=>(Number.isFinite(r.week)&&r.week<=8)||(Number.isFinite(r.day)&&r.day<=56));
    const distOf=cfg=>weightDistance(cfg.scores,scores)+steadyDistance(cfg)*100000;
    const baseLoss=unitLoss(rankUnits,trainRows.map(base),objective,focusBrand,multWeight);
    let total=1,task=null;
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
          const loss=unitLoss(rankUnits,out.values,objective,focusBrand,multWeight);
          const dist=distOf(config);
          if(loss<bestLoss-EPS){
            bestLoss=loss;bestDist=dist;best={config,values:out.values,refs:out.refs};result.tied=1;
          }else if(best&&Math.abs(loss-bestLoss)<=EPS){
            result.tied++;
            if(dist<bestDist-EPS){bestDist=dist;best={config,values:out.values,refs:out.refs}}
          }
        }
        progress({done:++result.tried,total,task});
      }
    }
    // Coordinate search: freeze other groups at the current training winner
    // for each sweep. Never select or refine a group on the held-out rows.
    const seen=new Set(['{}']);
    const variants=(name,seed,round)=>{
      const steady=name==='steady.params';
      const original=scores?.[name];
      const current=seed.scores?.[name]||original;
      const options=round===2
        ?{limit:joint?12:MAX_REFINE,ratios:[[0.05,0.5],[0.1,0.5]],pairwise:false,baseline:scores}
        :isSmall?{limit:24,ratios:[[0.1,0.5]],pairwise:false}:{limit:joint?32:MAX_CANDIDATES};
      const changes=steady?steadyCandidates(seed,{hasEarly,round,limit:round===2?12:isSmall?18:24})
        :current?candidates({[name]:current},options):[];
      const list=[];
      for(const change of changes){
        const cfg=mergeConfig(seed,change,[name]);
        if(!steady&&weightDistance({[name]:cfg.scores[name]},{[name]:original})===0){
          delete cfg.scores[name];
          if(!Object.keys(cfg.scores).length)delete cfg.scores;
        }
        const signature=JSON.stringify(cfg);
        if(!seen.has(signature)){seen.add(signature);list.push(cfg)}
      }
      return list;
    };
    let trace=null;
    if(fixed){
      const output=await replay(trainRows,fixed);
      if(!output)return {...result,reason:'合并方案在训练集未完整出数'};
      best={config:fixed,...output};
    }else{
      let remaining=tasks;
      if(inferReferences&&Object.keys(scores||{}).length){
        // Preserve the objective's per-activity weight across joint days.
        const fit=[...trainUnits,...helpers],scale=weightsFor(fit);
        const samples=fit.flatMap((u,i)=>{
          const helper=i>=trainUnits.length;
          const multiplier=!helper&&(helpers.length||unitMatchesBrand(u,focusBrand))?focusWeight:1;
          const importance=multiplier*(objective==='equal'?scale[i]:1)/u.rows.length;
          return u.rows.map(row=>({row,baseline:base(row),importance,helper}));
        });
        const inferred=await inferReferences({samples,scores,small:isSmall,progress,check});
        check();
        result.reference=inferred.report;
        trace=inferred.trace;
        result.rounds=1;
        for(const cfg of inferred.choices)seen.add(JSON.stringify(cfg));
        total+=inferred.choices.length;
        await tryBatch(inferred.choices);
        if(Array.isArray(inferred.paths)&&inferred.paths.length>1){
          for(const {group:name,candidates:list} of inferred.paths){
            task=name;
            const seed=best?.config||{};
            const batch=[];
            for(const change of [{},...list.map(w=>({scores:{[name]:w}}))]){
              const cfg=mergeConfig(seed,change,[name]);
              if(cfg.scores?.[name]&&weightDistance({[name]:cfg.scores[name]},{[name]:scores?.[name]})===0){
                delete cfg.scores[name];
                if(!Object.keys(cfg.scores).length)delete cfg.scores;
              }
              const sig=JSON.stringify(cfg);
              if(!seen.has(sig)){seen.add(sig);batch.push(cfg)}
            }
            if(!batch.length)continue;
            total+=batch.length;
            progress({done:result.tried,total,task});
            await tryBatch(batch);
          }
          task=null;
        }
        remaining=tasks.filter(k=>k==='steady.params');
        if(!remaining.length&&!result.tried){
          const reason=!result.reference.cases.length&&!helpers.length?'当时可互换且能出数的参考车组合不足':
            !result.reference.improved&&!helpers.length?'训练集未找到比现行误差更小的参考车组合':
            !inferred.choices.length&&!(inferred.paths?.length)?'借用历史未找到比现行误差更小的参考车组合':
            '有效评分项不足，无法反推出不同权重';
          return {...result,reason};
        }
      }
      for(let round=1;remaining.length&&round<=(isSmall?1:Math.min(2,rounds));round++){
        if(round===2&&!best)break;
        for(const name of remaining){
          task=name;
          const batch=variants(name,best?.config||{},round);
          if(!batch.length)continue;
          result.rounds=round;
          total+=batch.length;
          progress({done:result.tried,total,task});
          await tryBatch(batch);
        }
      }
      if(!result.tried)return {...result,reason:isSteady?'没有可调整的平销参数候选':'当前评分组缺少可调整的正权重'};
    }
    if(!best){
      progress({done:total,total});
      return {...result,reason:result.complete?'训练集未找到误差更低的候选，未生成候选方案':'候选参数均未在训练集完整出数'};
    }
    if(trace){
      progress({tracing:true,done:result.tried,total});
      await trace(best.config,best.values);
      check();
    }
    if(!fittingOnly)evaluate(train,trainUnits,best.values,best.refs,objective);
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
    result.focus=summarizeFocus(trainUnits,best.values,valUnits,heldOut.values,focusBrand,multWeight);
    if(crossRows){
      const known=new Map(valRows.map((r,i)=>[r.id??r,heldOut.values[i]]));
      // For fleet-wide training the original holdout already contains every
      // comparable brand. Reuse it exactly, including grouped days/windows.
      const units=brand?partition(crossRows,{sampleOnly:true}).filter(u=>u.asOf>=validation.from):valUnits;
      progress({impact:true,done:total,total});
      result.impact=await brandImpact(units,brand,objective,known,async row=>{
        // A missing sibling replay must not discard the brand's completed validation.
        try{return (await replay([row],best.config))?.values[0]}
        catch(error){
          if(error.name==='AbortError')throw error;
          return null;
        }
      },crossRows.map(brandOf));
    }
    if(fixed)return {...result,merged:true,reason:'合并试算 · 已按合并后的参数复算，未经独立验证'};
    if(parts.customSamples){
      const reason=parts.timeOverlap
        ?'手动选样试算 · 存在训练结算晚于验证起报的时间重叠，仅供参考'
        :validation.scoreGain>EPS
          ?'手动选样试算（训练 '+train.count+' / 验证 '+validation.count+'），不作为自动留出独立验证'
          :'手动选样试算 · 所选验证样本未改善';
      return {...result,ok:false,config:null,reason};
    }
    if(isSmall){
      const reason=validation.scoreGain>EPS
        ?'小样本试算（训练 '+train.count+' / 验证 '+validation.count+'，未达正式 5+3 门槛），仅供方向参考'
        :'小样本试算 · 后续验证未改善，仅供方向参考';
      return {...result,ok:false,config:null,reason};
    }
    if(validation.scoreGain<=EPS)return {...result,reason:objective==='equal'?'后续验证集场均准确率未改善':'后续验证集加权准确率未改善'};
    if(!validation.stable)return {...result,reason:'验证改善依赖个别'+(isSteady?'窗口':'活动')+'，建议维持现行参数'};
    return {...result,ok:true,config:best.config};
  }
  function exclusionReason(actRows,isSteady){
    if(actRows.every(r=>r.source==='当日留档'))return '当日留档（非收盘回放）';
    if(actRows.some(r=>r.pending))return isSteady?'4 周窗口尚未结算':'活动尚未结算';
    if(actRows.some(r=>r.mismatch))return '方案 A 核对异常';
    const skipped=actRows.find(r=>r.skip);
    if(skipped)return String(skipped.skip||'跳过回放');
    if(actRows.some(r=>!quantity(r.actual)))return '缺少实绩';
    if(actRows.some(r=>!quantity(base(r))))return '方案 A 未出数';
    if(actRows.some(r=>!iso(r.asOf)||!iso(r.settled)||r.settled<r.asOf))return '起报或结算日期异常';
    return '不满足可比条件';
  }

  function diagnoseSamples(rows,splitResult,{mode='weights',joint=false,borrowRows=null,brand=''}={}){
    const isSteady=mode==='steady'||mode==='steadySuite';
    const partition=isSteady?splitSteadyWindows:joint?splitJoint:split;
    const valFrom=splitResult?.validation?.[0]?.asOf||null;
    const summarizeUnit=u=>({
      key:unitKey(u,isSteady),
      eligible:true,
      activity:u.activity,
      model:u.model||u.rows?.[0]?.model||u.activity,
      brand:brandOf(u.rows?.[0]||u),
      label:u.rows?.length>1?u.rows.length+' 个关键时点':(u.rows?.[0]?.label||''),
      asOf:u.asOf||'',
      settled:u.settled||'',
      checkpoints:u.rows?.length||1,
      overlap:Boolean(valFrom&&u.settled>=valFrom)
    });
    const train=(splitResult?.train||[]).map(summarizeUnit);
    const validation=(splitResult?.validation||[]).map(u=>({...summarizeUnit(u),overlap:false}));
    const helpers=(splitResult?.helpers||[]).map(summarizeUnit);
    const eligibleRaw=partition(rows||[],{sampleOnly:true});
    const eligibleList=Array.isArray(eligibleRaw)?eligibleRaw:[];
    const excluded=[];
    const isCustom=Boolean(splitResult?.customSamples);
    if(!isSteady){
      const included=new Set([...(splitResult?.train||[]),...(splitResult?.validation||[])].map(u=>u.activity));
      const eligibleByAct=new Map(eligibleList.map(u=>[u.activity,u]));
      const byAct=new Map();
      for(const r of rows||[]){
        const key=r.activity||r.model||String(r.id);
        if(!byAct.has(key))byAct.set(key,[]);
        byAct.get(key).push(r);
      }
      for(const [act,actRows] of byAct){
        if(included.has(act))continue;
        if(eligibleByAct.has(act)){
          const u=eligibleByAct.get(act);
          const reason=isCustom?'手动排除'
            :valFrom&&u.asOf<valFrom&&u.settled>=valFrom
              ?'验证起报前未结算（时间重叠）'
              :splitResult?.reason?'可比但样本或时间不足以切分':'未落入训练/验证切分';
          excluded.push({...summarizeUnit(u),overlap:false,reason});
        }else{
          const sorted=[...actRows].sort((a,b)=>(a.asOf||'').localeCompare(b.asOf||''));
          const first=sorted[0];
          excluded.push({
            key:act,
            eligible:false,
            activity:act,
            model:first.model||act,
            brand:brandOf(first),
            label:sorted.length>1?sorted.length+' 个时点':(first.label||''),
            asOf:first.asOf||'',
            settled:first.settled||'',
            checkpoints:sorted.length,
            overlap:false,
            reason:exclusionReason(sorted,false)
          });
        }
      }
    }else{
      const includedIds=new Set([...(splitResult?.train||[]),...(splitResult?.validation||[])].map(u=>u.id));
      const eligibleCars=new Set(eligibleList.map(u=>u.activity));
      for(const u of eligibleList){
        if(includedIds.has(u.id))continue;
        const reason=isCustom?'手动排除'
          :valFrom&&u.asOf<valFrom&&u.settled>=valFrom
            ?'验证起报前未结算（时间重叠）'
            :splitResult?.reason?'可比但窗口或时间不足以切分':'未落入训练/验证切分';
        excluded.push({...summarizeUnit(u),overlap:false,reason});
      }
      const byCar=new Map();
      for(const r of rows||[]){
        const key=r.activity||r.model||String(r.id);
        if(!byCar.has(key))byCar.set(key,[]);
        byCar.get(key).push(r);
      }
      for(const [car,carRows] of byCar){
        if(eligibleCars.has(car))continue;
        const first=carRows[0];
        excluded.push({
          key:car,
          eligible:false,
          activity:car,
          model:first.model||car,
          brand:brandOf(first),
          label:first.label||'',
          asOf:first.asOf||'',
          settled:first.settled||'',
          checkpoints:carRows.length,
          overlap:false,
          reason:exclusionReason(carRows,true)
        });
      }
    }
    const excludedHelpers=[];
    if(borrowRows){
      const target=brand?(rows||[]).filter(r=>brandOf(r)===brand):(rows||[]);
      const inScope=new Set(target.map(r=>r.activity));
      const usedKeys=new Set([...train,...validation,...helpers].map(u=>u.key));
      const otherRaw=partition(borrowRows.filter(r=>!inScope.has(r.activity)),{sampleOnly:true});
      const otherList=Array.isArray(otherRaw)?otherRaw:[];
      for(const u of otherList){
        const k=unitKey(u,isSteady);
        if(usedKeys.has(k))continue;
        const reason=isCustom?'手动排除（全系借力）':'验证起报前未结算（不可借力）';
        excludedHelpers.push({...summarizeUnit(u),overlap:false,reason});
      }
      excludedHelpers.sort((a,b)=>(a.asOf||'9999').localeCompare(b.asOf||'9999')||a.model.localeCompare(b.model,'zh-CN'));
    }
    excluded.sort((a,b)=>(a.asOf||'9999').localeCompare(b.asOf||'9999')||a.model.localeCompare(b.model,'zh-CN'));
    return {train,validation,helpers,excluded,excludedHelpers};
  }

  return {run,candidates,steadyCandidates,split,splitJoint,splitSteadyWindows,splitScope,mergeConfig,diagnoseSamples};
})();
if(typeof module!=='undefined'&&module.exports)module.exports=WeightSearch;
