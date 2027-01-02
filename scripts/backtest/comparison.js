// The report owns all trial values. The original rows always remain read-only.
const ComparisonLab=(()=>{
  'use strict';
  const codes=['A','B','C'],inks=['#667894','#2859f5','#c17714'];
  const rules={
    launch:{current:'现行评分',previousLaunch:'上版首销评分',fixedEarly:'固定 D1/D2 权重',
      levels:'上版 · 累计比例＋近期环比',adaptive:'上版 · 累计比例渐入'},
    small:{current:'现行评分',previous:'原小订评分'}
  };
  const trialLabel=(stage,cfg)=>rules[stage]?.[cfg?.scoring]||'试算';
  const number=Number.isFinite;
  // Object order can differ after merging or loading a draft. Values, nested
  // fields and the order of array elements must still match exactly.
  function sameConfig(a,b){
    if(a===b)return true;
    if(!a||!b||typeof a!=='object'||typeof b!=='object'||Array.isArray(a)!==Array.isArray(b))return false;
    const keys=Object.keys(a);
    return keys.length===Object.keys(b).length&&keys.every(k=>Object.hasOwn(b,k)&&sameConfig(a[k],b[k]));
  }
  function mergeTarget(state,i){
    return [state.drafts[i],state.configs[i]].find(cfg=>cfg&&Object.keys(cfg).length);
  }
  const quickDays=[1,3,7,14,21,28];
  const isQuick=r=>r.stage==='steady'?r.week<=4:r.hourEnd==null&&!r.hours&&quickDays.includes(r.day);
  const isScoringPoint=r=>isQuick(r)||r.preOpen||(!r.hours&&r.hourEnd==null&&[2,4,6,13,20,27].includes(r.day));
  const isClose=r=>r.stage!=='steady'&&r.day>0&&r.hourEnd==null&&!r.hours&&!r.preOpen;
  const closeKey=(r,day)=>JSON.stringify([r.stage,r.activity,r.method,r.metric,day]);
  function diagnostics(records,plans,lookup,previous,refs){
    const valid=new Map();
    for(const r of records){
      if(!r.pending&&!r.mismatch&&number(r.actual))valid.set(r.activity||r,r);
    }
    const sample=[...valid.values()];
    const transitions=[];
    for(const r of sample){
      if(!isClose(r)||r.day<2||r.skip)continue;
      const before=previous(r);
      if(!before||before.skip||before.mismatch||before.pending||!number(before.actual))continue;
      if(plans.every(i=>[before,r].every(t=>number(lookup(t,i))&&refs(t,i))))transitions.push([before,r]);
    }
    return plans.map(i=>{
      const produced=sample.filter(r=>!r.skip&&number(lookup(r,i))).length;
      const changed=transitions.filter(([a,b])=>refs(a,i)!==refs(b,i)).length;
      return {produced,total:sample.length,changed,comparable:transitions.length};
    });
  }
  function relativeWeek(start,date){
    const day=new Date(start).getUTCDay();
    return 1+Math.floor(((Date.parse(date)-Date.parse(start))/86400000+(day+6)%7)/7);
  }
  function paired(records,plans,lookup){
    // A column represents a single time, target and method. Count each
    // activity once even if it is also displayed as a closing milestone.
    const unique=new Map();
    for(const r of records){
      if(r.pending||r.skip||r.mismatch||!number(r.actual)||!plans.every(i=>number(lookup(r,i))))continue;
      unique.set(r.activity||r,r);
    }
    const sample=[...unique.values()].sort((a,b)=>
      (b.settled||'').localeCompare(a.settled||'')||(a.activity||'').localeCompare(b.activity||''));
    const total=sample.reduce((v,r)=>v+r.actual,0);
    const recent=sample.slice(0,5);
    const lastTotal=recent.reduce((v,r)=>v+r.actual,0);
    const accuracy=(error,denominator)=>denominator?Math.max(0,100*(1-error/denominator)):null;
    const values=[],checks=[];
    for(const i of plans){
      let error=0,bias=0,win=0,tie=0,loss=0,recentError=0,benefit=0;
      const gains=[];
      sample.forEach((r,n)=>{
        const d=lookup(r,i)-r.actual;
        const diff=Math.abs(lookup(r,0)-r.actual)-Math.abs(d);
        benefit+=diff;
        gains.push(diff);
        if(diff>0)win++;else if(diff<0)loss++;else tie++;
        error+=Math.abs(d);bias+=d;
        if(n<recent.length)recentError+=Math.abs(d);
      });
      values.push({accuracy:accuracy(error,total),bias:sample.length?bias:null});
      // Compare unrounded WAPE. Dropping a row leaves the same denominator
      // on both sides, so one linear pass suffices.
      const supported=sample.length>=3&&sample.every(r=>total>r.actual);
      checks.push({win,tie,loss,totalAccuracy:accuracy(Math.abs(bias),total),wape:total?100*error/total:null,recent:accuracy(recentError,lastTotal),
        stable:!supported?null:benefit<=0?'未改善':gains.every(g=>benefit>g)?'均有改善':'依赖个别活动'});
    }
    return {count:sample.length,total,values,checks,recentN:recent.length};
  }
  function create({data,rows,el,escape,num,pct,delta,accuracy,render,partial,openSection,integrated,fleet,setTarget,focusModel='',fullRow=r=>r,section=()=>'',orderLabels=(a,b)=>a.localeCompare(b,'zh-CN',{numeric:true})}){
    const {pointKey,metricKey,dateKey}=ComparisonReplay;
    const replay=ComparisonReplay.create(data.inputs);
    const states={},jobs=new Map(),singleJobs=new Map(),cache=new Map(),pending=new Map();
    const normModel=s=>String(s||'').toLowerCase().replace(/[\s款]+/g,'');
    const modelLookup=new Map();
    for(const row of rows){
      if(!row.model)continue;
      const key=normModel(row.model);
      if(row.start)modelLookup.set(key+'|'+row.start,row.model);
      if(!modelLookup.has(key))modelLookup.set(key,row.model);
    }
    function prettyRef(token){
      if(typeof token==='string'&&/^(?:small|launch|steady)\|/.test(token)){
        const [,name,alt,start]=token.split('|');
        return modelLookup.get(normModel(name)+'|'+(start||''))||modelLookup.get(normModel(name))||modelLookup.get(normModel(alt))||name;
      }
      return String(token??'').trim();
    }
    const isSingle=()=>section()==='single'||document.body.classList.contains('section-single');
    const label=stage=>data.stages[stage];
    const partition=typeof PlanStorage==='undefined'?'':PlanStorage.session;
    const storageKey='forecast-lab-v3/'+partition+'/'+data.inputs?.key+'/'+rows[0]?.params;
    const saved=()=>{
      try{return JSON.parse(sessionStorage.getItem(storageKey))||{}}catch{return {}}
    };
    const initial=saved();
    function state(stage){
      if(!states[stage]){
        const stored=initial[stage];
        // Older sessions kept only the last preview per slot.
        const singles=stored?.singles||[];
        for(const [i,trial] of singles.entries())if(trial?.point)singles[i]={[trial.point]:trial.config};
        states[stage]={configs:stored?.configs||[{},null,null],drafts:stored?.drafts||[],
          singles,unverified:stored?.unverified||[],names:stored?.names||[],searches:stored?.searches||[],validation:stored?.validation||false,singleActive:null,scored:[null,new Set(),new Set()],active:stored?.configs?.[stored.active]?stored.active:0,selected:null,common:stored?.common??true};
      }
      return states[stage];
    }
    const store=()=>{
      try{sessionStorage.setItem(storageKey,JSON.stringify({...initial,...Object.fromEntries(
        Object.entries(states).map(([k,{configs,drafts,singles,common,searches,validation,active,names,unverified}])=>[k,{configs,drafts,singles,common,searches,validation,active,names,unverified}]))}))}catch{}
    };
    const current=()=>state(el('stage').value);
    // Persist point estimates only. Recreate curves on demand after a reload.
    function saveTotals(stage,i){
      const config=state(stage).configs[i];
      if(!config||!data.inputs)return;
      // Many rows share the same pair. Keep references once per plan in
      // sessionStorage so daily lock and volume targets can reuse the pair.
      const totals=[],keys=new Map();
      for(const r of rows){
        if(r.stage!==stage||r.skip||!state(stage).scored[i].has(pointKey(r)))continue;
        const item=cache.get(address(r,config))?.[metricKey(r)];
        if(!item)continue;
        const ref=item.referenceKey;
        if(ref&&!keys.has(ref))keys.set(ref,keys.size);
        totals.push([r.id,item.prediction,keys.get(ref)]);
      }
      try{sessionStorage.setItem(storageKey+'/'+stage+i,JSON.stringify([config,totals,[...keys.keys()]]))}catch{}
    }
    const preview=(s,i,r)=>s.singles[i]?.[pointKey(r)];
    function removePreview(s,i,r){
      if(!preview(s,i,r))return;
      delete s.singles[i][pointKey(r)];
      if(!Object.keys(s.singles[i]).length)s.singles[i]=null;
    }
    function removeCarPreview(s,i,r){
      const id=r.stage+i,job=singleJobs.get(id);
      if(job&&job.activity===(r.activity||r.model)){
        job.cancelled=true;
        singleJobs.delete(id);
      }
      if(!s.singles[i])return;
      const carKey=r.activity||r.model;
      for(const v of rows){
        if(v.stage===r.stage&&(v.activity||v.model)===carKey)delete s.singles[i][pointKey(v)];
      }
      if(!Object.keys(s.singles[i]).length)s.singles[i]=null;
    }
    const enabled=s=>codes.map((_,i)=>i).filter(i=>s.configs[i]);
    const version=(stage,config)=>JSON.stringify([stage,config]);
    const address=(r,c)=>version(r.stage,c)+'/'+pointKey(r);
    // Loading a curve or previewing one activity never enrolls it in a cohort.
    const get=(r,i)=>state(r.stage).scored[i]?.has(pointKey(r))?cache.get(address(r,state(r.stage).configs[i])):null;
    const item=(r,i)=>get(r,i)?.[metricKey(r)];
    const baseline=r=>Object.hasOwn(r,'baseline')?r.baseline:r.prediction;
    const amount=(r,i)=>r.skip?null:i===0?baseline(r):item(r,i)?.prediction;
    function project(r){
      const i=state(r.stage).active;
      if(r.mismatch)return {...r,prediction:null,error:null,ref:'',reason:r.check};
      if(!i||r.skip)return {...r,ref:formatRefKey(r.referenceKey)};
      const entry=item(r,i),q=entry?.prediction??null;
      return {...r,prediction:q,error:number(q)&&number(r.actual)?q-r.actual:null,
        ref:formatRefKey(entry?.referenceKey),
        waiting:!get(r,i),reason:r.skip||get(r,i)?.failure||entry?.reason||(!entry?'待试算':'')};
    }
    const byId=new Map(),byPoint=new Map(),closes=new Map();
    const references=(r,i)=>i?item(r,i)?.referenceKey:r.referenceKey;
    const previous=r=>closes.get(closeKey(r,r.day-1));
    for(const row of rows){
      byId.set(row.id,row);
      if(isClose(row))closes.set(closeKey(row,row.day),row);
      const k=pointKey(row);
      if(!byPoint.has(k))byPoint.set(k,[]);
      byPoint.get(k).push(row);
    }
    function restoreTotals(){
      if(!data.inputs)return;
      for(const stage of Object.keys(data.stages))for(const i of [1,2]){
        const config=state(stage).configs[i];
        if(!config)continue;
        try{
          const [saved,results,keys=[]]=JSON.parse(sessionStorage.getItem(storageKey+'/'+stage+i)||'[]');
          if(!sameConfig(config,saved))continue;
          for(const [id,q,indexKey] of results){
            const row=byId.get(id);
            if(row?.stage!==stage||!(q===null||Number.isSafeInteger(q)&&q>=0))continue;
            state(stage).scored[i].add(pointKey(row));
            const key=address(row,config);
            if(!cache.has(key))cache.set(key,{restored:true});
            cache.get(key)[metricKey(row)]={prediction:q,referenceKey:keys[indexKey]};
          }
        }catch{}
      }
    }
    restoreTotals();
    window.addEventListener('pagehide',()=>{
      for(const job of jobs.values())if(!job.finished)saveTotals(job.stage,job.i);
    });
    function calculate(r,config,curve=false){
      if(r.skip)return Promise.resolve({failure:r.skip});
      const key=address(r,config);
      if(cache.has(key)&&!cache.get(key).failure&&(!curve||!cache.get(key).restored))return Promise.resolve(cache.get(key));
      if(pending.has(key))return pending.get(key);
      if(!curve&&!Object.keys(config).length&&!r.skip&&Object.hasOwn(r,'baseline')){
        const entries={restored:true};
        for(const t of byPoint.get(pointKey(r)))if(!t.skip)entries[metricKey(t)]={prediction:baseline(t),reason:t.reason,referenceKey:t.referenceKey};
        cache.set(key,entries);
        return Promise.resolve(entries);
      }
      const task=(async()=>{
        let entries;
        try{
          entries=await replay.calculate(r,config);
        }catch(error){entries={failure:error.message||'输入不完整'}}
        cache.set(key,entries);
        return entries;
      })().finally(()=>pending.delete(key));
      pending.set(key,task);
      return task;
    }
    const visible=()=>el('stage').value;
    function inValidation(r){
      const s=current();
      return !s.validation||s.searches.every(test=>!test||
        ((!test.year||Portfolio.year(r)===test.year)&&(!test.model||r.model===test.model)&&
         (!test.brand||Portfolio.brand(r)===test.brand)&&
         (test.customSamples||r.asOf>=test.validation.from)&&
         test.validation.activityKeys.includes(r.activity)));
    }
    const dot=i=>'<i class="plan-dot" style="--ink-plan:'+inks[i]+'"></i>'+codes[i];
    let focusRow=null,cohort=[],chartToken=0;
    function choose(list,columns,lookup,groups,methods){
      const s=current();
      const all=columns.map(c=>groups.flatMap(g=>methods.map(m=>lookup(g,c,m).row).filter(Boolean)));
      // Keep an explicit year/brand filter even when this window has no matches.
      const matrix=all.map(group=>group.filter(r=>!fleet||fleet.visible(r)));
      if(!matrix.some(group=>group.length)){
        cohort=[];focusRow=null;s.selected=null;
        fleet?.select([],[],null,'');return;
      }
      let col=matrix.findIndex((group,j)=>columns[j].label===s.column&&group.some(r=>r.id===s.selected));
      if(col<0)col=matrix.findIndex(group=>group.some(r=>r.id===s.selected));
      if(col<0&&s.column)col=matrix.findIndex((g,j)=>columns[j].label===s.column&&g.length);
      if(col<0 && !s.selected && focusModel){
        col=matrix.findIndex((group,j)=>['D3 收盘','W1'].includes(columns[j].label)&&group.some(r=>r.model===focusModel&&number(r.prediction)));
        if(col<0)col=matrix.findIndex(group=>group.some(r=>r.model===focusModel&&number(r.prediction)));
        if(col<0)col=matrix.findIndex(group=>group.some(r=>r.model===focusModel));
      }
      if(col<0)col=matrix.findIndex((group,j)=>['D3 收盘','W1'].includes(columns[j].label)&&group.some(r=>number(r.prediction)));
      if(col<0)col=matrix.findIndex(group=>group.some(r=>number(r.prediction)));
      if(col<0)col=matrix.findIndex(group=>group.length);
      cohort=matrix[col]||[];
      const preferredFocus=!s.selected && focusModel ? cohort.find(r=>r.model===focusModel&&!r.pending&&number(r.prediction)&&number(r.actual))||cohort.find(r=>r.model===focusModel) : null;
      focusRow=cohort.find(r=>r.id===s.selected)||preferredFocus||cohort.find(r=>!r.pending&&number(r.prediction)&&number(r.actual))
        ||cohort.find(r=>number(r.prediction))||cohort.find(r=>!r.skip)||cohort[0];
      s.selected=focusRow?.id;
      if(focusRow)cohort=cohort.filter(r=>r.method===focusRow.method);
      s.column=columns[col]?.label||'';
      fleet?.select(columns,all,focusRow?.method,s.column);
    }
    let annual='',impactFilter='all';
    function comparisonRows(){
      const s=current(),ids=enabled(s);
      return s.common?ids:s.active?[0,s.active]:[0];
    }
    // Persist every current group, including unchanged weights. Replaying a saved
    // plan must not silently copy subsequent administrator edits from A.
    function currentScope(){
      const [brand,year]=fleet?.scope()||['',''];
      return {brand,year,model:el('model')?.value||''};
    }
    const searchName=t=>{
      if(t.merged)return (t.model||t.brand||'全系')+' · 合并试算 · 未独立验证';
      const tags=[t.year,t.group==='suite'?'整套':'',t.group==='steady.params'?'平销参数':'',t.scopeMode==='boost'?'全系借力':'',t.objective==='equal'?'平权':'',t.horizon==='key'?'关键时点':'',t.customSamples?'手动选样':''].filter(Boolean).join('·');
      const suffix=t.ok?' 寻优':t.customSamples?' 手动选样试算':t.smallSample?' 小样本试算':' 试算 · 验证未通过';
      return (t.model||t.brand||'全系')+(t.horizon==='key'||t.mode?.startsWith('steady')?'':' · '+t.label)+(tags?' · '+tags:'')+suffix;
    };
    function planContext(){
      const s=current(),i=s.active,r=focusRow;
      if(!r||!i||!s.configs[i]||!data.inputs)return {};
      return {stage:r.stage,metric:r.metric,method:r.method,label:s.column,slot:codes[i],scope:currentScope(),unverified:!!s.unverified[i],
        target:[label(r.stage),data.metrics[r.metric],r.method,s.column].join(' · '),config:s.configs[i]};
    }
    async function freezePlan(c){
      if(c.label!==focusRow?.label)throw Error('请选定具体分时、收盘日或平销起报周后再保存');
      if(c.metric==='lock'&&['previousLaunch','levels','adaptive'].includes(c.config.scoring))
        throw Error('旧版锁单评分依赖随批次变化的配比，暂不能固定保存');
      const config=structuredClone(c.config);
      config.scores??={};
      const stages=c.stage==='launch'?['small','launch']:[c.stage];
      for(const stage of stages){
        const candidates=rows.filter(r=>r.stage===stage&&!r.skip&&!r.mismatch&&data.inputs.points[dateKey(r)]!=null);
        const sample=candidates.find(r=>Number.isInteger(r.hourEnd))||candidates[0];
        if(sample){
          const result=await calculate(sample,{},true);
          if(result.failure)throw Error('无法固化评分参数，'+result.failure);
        }
        for(const [group,{defaults}] of replay.schemas){
          if(group.split('.')[0]!==stage)continue;
          config.scores[group]??=Object.fromEntries(Object.entries(defaults).map(([k,v])=>[k,Math.round(v*1e9)/1e7]));
        }
      }
      if(!Object.keys(config.scores).some(g=>g.split('.')[0]===c.stage))throw Error('当前报告缺少评分配置');
      return config;
    }
    function loadPlan(plan,slot){
      const i=codes.indexOf(slot),s=state(plan.stage);
      const {brand,year,model}=plan.scope||{};
      const r=rows.find(r=>r.stage===plan.stage&&r.metric===plan.metric&&r.method===plan.method&&r.label===plan.label&&
        Portfolio.matches(r,brand,year)&&(!model||r.model===model));
      if(!r||!data.inputs)throw Error('本批报告缺少该方案所选范围的记录或试算输入');
      if((s.configs[i]||s.drafts[i])&&!confirm('替换当前'+label(plan.stage)+'方案 '+slot+' 及其参数草稿？'))return false;
      s.selected=null;s.column=plan.label;s.validation=false;s.common=true;impactFilter='all';
      setTarget(plan,r);
      commit(i,structuredClone(plan.config),null,'quick',plan.name,!!plan.unverified);
      return true;
    }
    const savedPlans=typeof SavedPlans!=='undefined'&&setTarget?SavedPlans.create({
      context:planContext,load:loadPlan,escape,num,pct,delta,
      request:PlanStorage.client({data,rows,context:planContext,freeze:freezePlan,paired,
        predict:async(r,cfg)=>{
          const result=await calculate(r,cfg);
          if(result.failure)throw Error(result.failure);
          return result[metricKey(r)]?.prediction;
        }})
    }):null;
    savedPlans?.mount();

    function launchMethods(){
      if(focusRow?.stage!=='launch'||isSingle()||!fleet||el('method')?.options.length<2)return '';
      const names=['进度法','参数法'],pairs=[];
      for(const r of cohort){
        const same=byPoint.get(pointKey(r))||[];
        const [left,right]=names.map(method=>same.find(x=>x.metric===r.metric&&x.method===method&&x.label===r.label));
        if(!left||!right||right.skip||right.mismatch||right.pending||left.actual!==right.actual)continue;
        pairs.push({...left,other:right});
      }
      const stat=paired(pairs,[0,1],(r,i)=>amount(i?r.other:r,0));
      if(!stat.count)return '';
      const volume=fleet.mode()==='volume';
      return '<div class="launch-pair"><span>同批 '+stat.count+' 场</span>'+names.map((m,i)=>
        '<button type="button" data-compare-method="'+m+'" aria-pressed="'+(m===focusRow.method)+'">'+m+
        ' <b>'+pct(volume?stat.checks[i].totalAccuracy:stat.values[i].accuracy)+'</b><small>净偏差 '+delta(stat.values[i].bias)+' 台</small></button>').join('')+'</div>';
    }
    let timeControls='',savedStrip='';
    function toolbar(timing=timeControls,strip=savedStrip){
      timeControls=timing;
      savedStrip=strip;
      const s=current(),ids=enabled(s),plans=comparisonRows();
      const waiting=(r,i)=>i&&!r.skip&&!r.mismatch&&!get(r,i);
      const complete=i=>!cohort.some(r=>waiting(r,i));
      const shared=s.common?paired(cohort,ids,amount):null;
      const baseOnly=shared&&!shared.count&&ids.some(i=>!complete(i));
      const status=diagnostics(cohort,ids,amount,previous,references);
      const model=el('model')?.value||'';
      const overview=fleet?.html({plans,active:s.active,amount,model,codes,inks,waiting,focus:isSingle()?focusRow:null});
      annual=overview?.annual||'';
      const mismatch=cohort.filter(r=>r.mismatch).length;
      const singleModel=Boolean(model&&focusRow);
      const extra=[];
      const summary=ids.map((i,n)=>{
        const standalone=!i&&baseOnly;
        const stat=standalone?paired(cohort,[0],amount):shared||paired(cohort,i?[0,i]:[0],amount);
        const k=shared?n:i?1:0,v=stat.values[k],check=stat.checks[k];
        const {produced,total,changed,comparable}=status[n];
        const volume=fleet?.mode()==='volume';
        const rate=j=>volume?stat.checks[j].totalAccuracy:stat.values[j].accuracy;
        const change=i&&number(rate(k))&&number(rate(0))?Math.round((rate(k)-rate(0))*10)/10:null;
        const name=s.names[i]?s.names[i]+(s.unverified[i]?' · 验证未通过':''):(s.searches[i]?searchName(s.searches[i]):i?(s.configs[i].scoring?trialLabel(visible(),s.configs[i]):'手动调整'):'现行方案');
        const done=standalone||(shared?ids.every(complete):complete(i));
        const coverage=complete(i)&&total?pct(produced*100/total):'—';
        extra.push('<div><b>'+dot(i)+'</b>　预测 '+num(stat.count?stat.total+v.bias:null)+' 台　实绩 '+num(stat.count?stat.total:null)+
          ' 台　总量准确率 '+pct(check.totalAccuracy)+'　WAPE '+pct(check.wape)+'　出数率 '+coverage+' ('+produced+'/'+total+')'+
          (comparable?'　较前日换车 '+pct(changed*100/comparable)+' ('+changed+'/'+comparable+')':'')+
          (i&&stat.count?'　最近 '+stat.recentN+' 场 '+pct(check.recent)+'　逐场剔除后 '+(!done?'试算未完成':check.stable||'样本不足'):'')+'</div>');
        let refStatLine='',displayCount=stat.count,displayPred=stat.count?stat.total+v.bias:null,displayActual=stat.count?stat.total:null,displayBias=v.bias,displayRate=rate(k),displayChange=change;
        if(singleModel){
          const effCfg=i?(preview(s,i,focusRow)||s.configs[i]):null;
          const cached=effCfg?cache.get(address(focusRow,effCfg)):null;
          const sEntry=i?(cached?.[metricKey(focusRow)]||item(focusRow,i)):null;
          const rawRef=i?(sEntry?.referenceKey??null):(focusRow.referenceKey??null);
          const baseRef=focusRow.referenceKey??null;
          if(i&&!displayCount&&sEntry&&number(sEntry.prediction)&&!focusRow.pending&&number(focusRow.actual)){
            displayCount=1;displayPred=sEntry.prediction;displayActual=focusRow.actual;displayBias=displayPred-displayActual;
            displayRate=accuracy({...focusRow,prediction:displayPred});
            const baseAcc=accuracy({...focusRow,prediction:baseline(focusRow)});
            displayChange=number(displayRate)&&number(baseAcc)?Math.round((displayRate-baseAcc)*10)/10:null;
          }
          const rendered=renderPlanRefLines(focusRow,rawRef,baseRef,Boolean(i));
          if(rendered.html){
            refStatLine=rendered.html;
          }else if(focusRow.stage==='steady'){
            const steadyMsg=Number.isFinite(focusRow.week)&&focusRow.week>2?'平销满 14 天由本车实绩主导，不使用参考车':'平销初期参考车见「原始回放」';
            refStatLine='<small class="plan-ref-stat">'+steadyMsg+'</small>';
          }else if(i&&!focusRow.skip&&!focusRow.mismatch&&(!cached||(cached.restored&&!sEntry?.referenceKey))){
            refStatLine='<small class="plan-ref-stat">参考车：读取中…</small>';
          }
        }else if(i){
          let refTotal=0,refSwapped=0;
          const swappedModels=[];
          for(const r of cohort){
            const oldRef=r.referenceKey,newRef=references(r,i);
            if(oldRef&&newRef){
              refTotal++;
              if(newRef!==oldRef){
                refSwapped++;
                if(r.model&&!swappedModels.includes(r.model))swappedModels.push(r.model);
              }
            }
          }
          if(refTotal){
            const suffix=swappedModels.length
              ?'：'+swappedModels.slice(0,2).join('、')+(swappedModels.length>2?' 等 '+swappedModels.length+' 款':'')
              :'';
            const titleAttr=swappedModels.length?' title="'+escape('已换参考车：'+swappedModels.join('、'))+'"':'';
            refStatLine='<small class="plan-ref-stat'+(refSwapped?' swapped':'')+'"'+titleAttr+'>'+(refSwapped?'较 A 换参考车 '+refSwapped+'/'+refTotal+' 场'+escape(suffix):'参考车同 A（'+refTotal+' 场）')+'</small>';
          }
        }
        return '<button data-plan="'+i+'" style="--plan:'+inks[i]+'" aria-pressed="'+(s.active===i)+'">'+
          '<span class="plan-code">'+codes[i]+'</span><span class="plan-id">'+escape(name)+
          (displayCount?'<small>预测 '+num(displayPred)+' · 实绩 '+num(displayActual)+' · 净偏差 '+delta(displayBias)+' 台</small>':
            '<small>'+(!done?'当前时点待试算':'暂无可比活动')+'</small>')+refStatLine+'</span>'+
          '<span class="plan-score"><b>'+pct(displayRate)+'</b><small class="'+(displayChange>0?'improved':displayChange<0?'worse':'')+'">'+
          (i?(displayChange===null?'暂无可比结果':delta(displayChange)+' pp'):(standalone?'A 单独 · ':'')+'可比 '+stat.count+'/'+cohort.length)+
          (i?' · 可比 '+stat.count+'/'+cohort.length:'')+(i&&!shared?' · 同批 A '+pct(rate(0)):'')+(!done?' · 未算完':'')+'</small></span></button>';
      }).join('');
      const add=[1,2].find(i=>!s.configs[i]);
      const primary=s.active||ids[1]||1;
      const suiteSlot=configuredSlot(primary);
      const savedBtn=savedPlans?'<button type="button" data-saved-open class="btn-subtle">我的方案</button>':'';
      const shortcut=savedPlans&&data.inputs
        ?'<button type="button" data-compare class="btn-subtle">对比方案</button>':'';
      const leftTools=savedBtn+shortcut;
      const mainAction=ids.length>1
        ?'<button type="button" data-config="'+primary+'" class="main">'+(s.searches[primary]?'寻优详情 '+codes[primary]:'调整方案 '+codes[primary])+'</button>'
        :(add?'<button type="button" data-config="'+add+'" class="main add-plan">＋ 手动调参</button>':'');
      const rightTools=(data.inputs&&focusRow?'<button type="button" data-optimize="'+(add||primary)+'" class="btn-accent">历史寻优</button>':'')+mainAction;
      const scopePill=s.searches.some(Boolean)
        ?'<button type="button" class="scope-pill'+(s.validation?' active':'')+'" data-validation aria-pressed="'+s.validation+'" title="'+(s.validation?'点击查看全部历史活动':'点击切回仅留出验证活动')+'">'+
          (s.validation?'仅留出验证 ⇄':'全部历史（含训练）⇄')+'</button>':'';
      const clearModelPill=singleModel
        ?'<button type="button" class="scope-pill" data-clear-model title="返回查看全部车型">× 全部活动</button>':'';
      const tools='<div class="comparison-tools"><span class="scope-label">'+escape(fleet?.caption(model)||'全部')+' · '+escape(focusRow?.method)+' · '+escape(s.column)+clearModelPill+scopePill+'</span>'+
        '<div class="run-controls">'+leftTools+(leftTools&&rightTools?'<span class="tool-sep" aria-hidden="true"></span>':'')+rightTools+'</div></div>';
      const addSlot=(ids.length>1&&add)
        ?'<button type="button" class="plan-add-slot add-plan" data-config="'+add+'">＋ 添加方案 '+codes[add]+' 对比</button>':'';
      const planActionBar=ids.length>1?'<div class="plan-action-bar">'+
        (s.active>0&&savedPlans&&data.inputs?'<button type="button" data-saved-save class="btn-save-plan">保存 '+codes[s.active]+'</button>':'')+
        (data.inputs&&suiteSlot?'<button type="button" data-export-suite="'+suiteSlot+'" class="btn-subtle">导出 '+codes[suiteSlot]+' 全阶段权重</button>':'')+
        '<button type="button" data-run="quick" class="btn-subtle">快速试算</button>'+
        '<button type="button" data-run="full" class="btn-subtle">完整回测</button>'+
        '<button type="button" data-common aria-pressed="'+s.common+'" class="btn-subtle">'+(ids.length===3?'三':'两')+'方案同样本</button>'+
        '<button type="button" data-clear-plan="'+primary+'" class="btn-subtle danger-btn">移除 '+codes[primary]+'</button>'+
        '</div>':'';
      const sameTrials=ids.length===3&&sameConfig(s.configs[1],s.configs[2]);
      const notes=[sameTrials?'B、C 试算参数相同':''].filter(Boolean);
      const footerItems=[
        '<details class="stability"><summary>样本与诊断</summary>'+extra.join('')+'</details>',
        notes.length?'<span class="sample-status">'+notes.join(' · ')+'</span>':'',
        timing,
        mismatch?'<span class="high">A 核对异常，排除 '+mismatch+' 条</span>':'',
        strip?'<div class="timeline-bridge">'+strip+'</div>':''
      ].filter(Boolean).join('');
      return '<section class="summary-panel">'+tools+'<div class="overview-grid"><div class="plan-list">'+
        '<div class="fleet fleet-head">'+(overview?.switcher||'')+'<strong>'+escape(s.column)+'</strong></div>'+
        '<div class="plan-row">'+summary+addSlot+'</div>'+(ids.length===1?launchMethods():'')+'</div>'+(overview?.chart||'')+'</div>'+
        impactLine(s.searches[s.active],s.active)+
        planActionBar+
        '<div class="summary-footer">'+footerItems+'</div>'+
        '<div id="job-status" role="status"></div></section>';
    }
    function impact(){
      const s=current(),ids=enabled(s),plans=comparisonRows(),a=s.active;
      const entries=cohort.map(r=>{
        const y=r.pending?null:r.actual;
        const errors=ids.map(i=>number(amount(r,i))&&number(y)&&!r.mismatch?amount(r,i)-y:null);
        const d=errors[ids.indexOf(a)],ok=number(y)&&!r.mismatch&&plans.every(i=>number(amount(r,i)));
        const gain=ok?Math.abs(errors[0])-Math.abs(d):null;
        return {r,y,d,ok,value:ok?(a?gain:d):null};
      });
      const comparable=entries.filter(v=>number(v.value)),counts=[comparable.filter(v=>v.value>0).length,comparable.filter(v=>v.value<0).length];
      const max=Math.max(1,...comparable.map(v=>Math.abs(v.value)));
      const total=comparable.reduce((sum,v)=>sum+v.value,0);
      const labels=a?['改善','恶化']:['高估','低估'];
      const title=!comparable.length?'暂无可比记录':a?codes[a]+' 较 A 绝对偏差'+(total>=0?'减少':'增加')+' '+num(Math.abs(total))+' 台':'现行方案净偏差 '+delta(total)+' 台';
      const totals=labels.map((_,index)=>comparable.reduce((sum,{value})=>sum+Math.max(0,index?-value:value),0));
      const buttons=['全部',...labels,'不可比'].map((name,i)=>'<button data-impact="'+i+'" aria-pressed="'+(+impactFilter===i)+'">'+name+'</button>').join('');
      const shown=entries.filter(({value})=>!+impactFilter||(+impactFilter===1?value>0:+impactFilter===2?value<0:value===null))
        .sort((a,b)=>(Math.abs(b.value??0)-Math.abs(a.value??0))||(b.ok-a.ok));
      const tone=positive=>a?(positive?'improved':'worse'):(positive?'overage':'shortfall');
      const subtotals=labels.map((name,i)=>'<span class="'+tone(!i)+'">'+name+' '+counts[i]+' 场 · '+num(totals[i])+' 台</span>').join('');
      const chartLabel=a?'较 A 绝对误差变化':'净偏差';
      const showRefCol=cohort.some(r=>r.referenceKey||(a&&references(r,a)));
      const barHeading='<div class="bar-axis"><span>'+labels[1]+'</span><span>0</span><span>'+labels[0]+'</span></div>';
      return '<div class="impact-context"><strong>统计时点　'+escape(s.column)+'</strong><span>'+
        escape([label(visible()),data.metrics[focusRow?.metric],focusRow?.method].filter(Boolean).join(' · '))+'</span></div>'+
        '<div class="impact-tools"><strong>'+title+'</strong>'+(comparable.length?subtotals:'')+
        '<div class="measure">'+buttons+'</div></div><div class="scroll impacts"><table><thead><tr><th>车型 / 活动</th>'+
        '<th class="impact-bar-col" aria-label="'+chartLabel+'">'+barHeading+'</th><th>'+(a?'误差减少':'净偏差')+' · 台</th>'+
        '<th>实绩 · 台</th>'+ids.map(i=>'<th>'+codes[i]+' 预测</th>').join('')+(a?'<th>'+codes[a]+' 净偏差</th>':'')+
        '<th>'+codes[a]+' 准确率</th>'+(showRefCol?'<th class="impact-ref-col">参考车型</th>':'')+'<th></th></tr></thead><tbody>'+
        shown.map(({r,y,d,value})=>{
          const p=project(r);
          const issue=r.mismatch?'核对异常':r.pending?'待结算':!number(y)?'缺实绩':p.waiting?'待试算':!number(p.prediction)?'未出数':y===0?'实绩为零':null;
          const color=value?tone(value>0):'';
          const width=50*Math.abs(value||0)/max;
          const bar=value?'<i style="'+(value>0?'left':'right')+':50%;width:'+width+'%"></i>':'';
          const link=' data-impact-car="'+escape(r.id)+'"';
          let refCell='';
          if(showRefCol){
            const oldRef=r.referenceKey||null,newRef=a?references(r,a):oldRef;
            if(!a)refCell='<td class="impact-ref-col">'+(oldRef?escape(formatRefKey(oldRef)):'—')+'</td>';
            else if(p.waiting)refCell='<td class="impact-ref-col"><span class="muted">待试算</span>'+(oldRef?'<small>原 A：'+escape(formatRefKey(oldRef))+'</small>':'')+'</td>';
            else if(oldRef&&newRef&&oldRef!==newRef)refCell='<td class="impact-ref-col"><b>'+escape(formatRefKey(newRef))+'</b> <em class="ref-badge swapped">已换车</em><small>原 A：'+escape(formatRefKey(oldRef))+'</small></td>';
            else if(newRef||oldRef)refCell='<td class="impact-ref-col">'+escape(formatRefKey(newRef||oldRef))+' <em class="ref-badge same">同 A</em></td>';
            else refCell='<td class="impact-ref-col">—</td>';
          }
          return '<tr><td><button'+link+'>'+escape(r.model)+'</button></td>'+
            '<td class="impact-bar-col"><div class="impact-bar '+color+'">'+bar+'</div></td>'+
            '<td class="impact-value '+color+'">'+(value==null?issue||'不可比':delta(value))+'</td><td>'+num(y)+'</td>'+
            ids.map(i=>'<td class="'+(i===a?'chosen':'')+'">'+(r.mismatch?'—':i&&!r.skip&&!get(r,i)?'待试算':num(amount(r,i)))+'</td>').join('')+
            (a?'<td>'+delta(d)+'</td>':'')+'<td title="'+escape(p.reason||p.check||'')+'">'+(issue||pct(accuracy(p)))+
            '</td>'+refCell+'<td><button'+link+'>分析 ›</button></td></tr>';
        }).join('')+'</tbody></table>'+(!shown.length?'<p class="muted empty-impact">当前范围无匹配记录</p>':'')+'</div>';
    }

    function notify(){
      const node=el('job-status');
      if(!node)return;
      for(const j of jobs.values()){
        if(j.stage!==visible())continue;
        let line=node.querySelector('[data-job="'+j.i+'"]');
        if(!line){
          line=document.createElement('div');
          line.dataset.job=j.i;
          line.className='job';
          line.innerHTML='<span></span><progress></progress><button data-cancel="'+j.i+'">停止</button>';
          node.append(line);
        }
        const here=cohort.filter(r=>!r.skip);
        const count=here.filter(r=>get(r,j.i)).length;
        line.firstChild.textContent='方案 '+codes[j.i]+(here.length?' · 当前列已算 '+count+'/'+here.length:'')+' · 全系'+j.name+'　'+j.done+' / '+j.total+' 个时点'+
          (j.finished?' · '+(j.cancelled?'已停止':'完成')+' · '+num(j.seconds)+' 秒':'')+
          (j.missing?' · '+j.missing+' 个时点未出数':'');
        const progress=line.querySelector('progress');
        progress.max=Math.max(1,j.total);progress.value=j.done;
        progress.hidden=line.lastChild.hidden=j.finished===true;
      }
    }
    function updateSummary(){
      const block=el('results').querySelector('.comparison-tools');
      if(!block)return;
      const fresh=document.createElement('div');
      fresh.innerHTML=toolbar();
      const panel=block.closest('.summary-panel');
      if(!panel)return;
      const expanded=panel.querySelector('details')?.open;
      preserveScroll(()=>panel.replaceWith(fresh.firstElementChild));
      if(expanded)el('results').querySelector('.stability').open=true;
      notify();
      if(el('impact'))el('impact').innerHTML=impact();
      if(el('annual'))el('annual').innerHTML=annual;
    }
    function redraw(record){
      if(el('results'))preserveScroll(()=>render(record));
    }
    function selectRecord(r){
      if(!r||r.stage!==visible())return;
      const s=current();
      s.selected=r.id;s.column=r.label;
      redraw(r);
    }
    function preserveScroll(update){
      // A previously empty trend acquires its own scroll container on the first result.
      const scrolls=['.heat-wrap','.fleet-table','.fleet-strip'].map(selector=>{
        const node=el('results').querySelector(selector);
        return [selector,node?.scrollLeft||0,node?.scrollTop||0];
      });
      update();
      for(const [selector,x,y] of scrolls)el('results').querySelector(selector)?.scrollTo(x,y);
    }
    function run(i,scope){
      const selected=focusRow;
      if(!selected)return;
      const {stage}=selected,s=state(stage),id=stage+i,config=s.configs[i];
      if(scope==='single'){
        const prevJob=singleJobs.get(id);
        if(prevJob&&prevJob.activity===(selected.activity||selected.model)){
          prevJob.cancelled=true;singleJobs.delete(id);
        }
        (s.singles[i]??={})[pointKey(selected)]=structuredClone(drafts[i]);
        if(integrated)s.singleActive=i;
        store();detail();
        if(integrated)openSection?.('single');
        else el('single')?.scrollIntoView({block:'nearest'});
        return;
      }
      if(scope==='single-quick'||scope==='single-all'){
        const carKey=selected.activity||selected.model;
        const selectedKey=pointKey(selected);
        const rawList=rows.filter(v=>v.stage===stage&&(v.activity||v.model)===carKey&&!v.skip);
        const filtered=scope==='single-quick'?rawList.filter(v=>pointKey(v)===selectedKey||isQuick(v)):rawList;
        const unique=new Map();
        for(const v of filtered){
          const pk=pointKey(v);
          if(!unique.has(pk))unique.set(pk,v);
        }
        const items=[...unique.values()].sort((a,b)=>{
          const af=pointKey(a)===selectedKey?0:1,bf=pointKey(b)===selectedKey?0:1;
          return af-bf||orderLabels(a.label,b.label);
        });
        if(!items.length)return;
        const prevJob=singleJobs.get(id);
        if(prevJob){prevJob.cancelled=true;singleJobs.delete(id);}
        const cfg=structuredClone(drafts[i]);
        s.singles[i]??={};
        for(const v of items)s.singles[i][pointKey(v)]=cfg;
        if(integrated)s.singleActive=i;
        store();
        const job={i,stage,activity:carKey,total:items.length,done:0,cancelled:false,finished:false};
        singleJobs.set(id,job);
        detail();
        if(integrated)openSection?.('single');
        (async()=>{
          let lastDraw=performance.now();
          for(let idx=0;idx<items.length;idx++){
            const v=items[idx];
            if(job.cancelled)break;
            const isCur=pointKey(v)===selectedKey;
            const cached=cache.has(address(v,cfg));
            await calculate(v,cfg,isCur);
            if(job.cancelled)break;
            job.done++;
            const badge=el('single-job-status');
            if(badge?.firstChild)badge.firstChild.textContent='本车试算 '+codes[i]+' '+job.done+'/'+job.total+' ';
            const sameView=visible()===stage&&focusRow&&(focusRow.activity||focusRow.model)===carKey;
            if(sameView&&(idx===0||performance.now()-lastDraw>1200)){
              lastDraw=performance.now();
              detail();
            }
            if(!cached)await new Promise(resolve=>setTimeout(resolve,0));
          }
          job.finished=true;
          if(singleJobs.get(id)===job){
            singleJobs.delete(id);
            if(visible()===stage&&focusRow&&(focusRow.activity||focusRow.model)===carKey)detail();
          }
        })();
        return;
      }
      if(!config||i===0)return;
      const previous=jobs.get(id);
      if(previous)previous.cancelled=true;
      s.active=i;s.singleActive=null;store();
      const extra=new Set();
      for(const r of cohort){
        extra.add(r.label);
        if(isClose(r)&&r.day>1)extra.add('D'+(r.day-1)+' 收盘');
      }
      const list=rows.filter(r=>r.stage===stage&&(scope==='full'||
        (extra.has(r.label)||(scope==='rules'?isScoringPoint(r):isQuick(r)))));
      const unique=new Map(list.filter(r=>!r.skip).map(r=>[pointKey(r),r]));
      // Finish the visible column first, including each actual date behind a relative milestone.
      const first=new Set(cohort.map(pointKey));
      const {model}=currentScope();
      const inScope=new Set(list.filter(r=>r.metric===selected.metric&&(!model||r.model===model)
        &&(!fleet||fleet.visible(r))&&inValidation(r)).map(pointKey));
      const priority=r=>first.has(pointKey(r))?0:inScope.has(pointKey(r))?1:r.label===selected.label?2:3;
      const items=[...unique.values()].map(r=>({r,order:priority(r)})).sort((a,b)=>a.order-b.order);
      const front=items.filter(v=>v.order===0).length;
      const job={i,stage,name:{rules:'评分对比 · 关键时点',quick:'关键时点',full:'完整回测'}[scope],total:items.length,done:0,missing:0};
      jobs.set(id,job);
      const start=performance.now();
      redraw();
      (async()=>{
        let last=start,lastDraw=start;
        for(const {r} of items){
          if(job.cancelled)break;
          const cached=cache.has(address(r,config));
          const entry=await calculate(r,config);
          if(job.cancelled)break;
          s.scored[i].add(pointKey(r));
          job.done++;
          if(entry.failure||!Object.values(entry).some(v=>number(v.prediction)))job.missing++;
          if(performance.now()-last>600){
            notify();
            last=performance.now();
          }
          if(visible()===stage&&(job.done===front||performance.now()-lastDraw>2400)){
            lastDraw=performance.now();partial();updateSummary();
          }
          if((!r.skip&&!cached)||job.done%60===0)await new Promise(resolve=>setTimeout(resolve,0));
        }
        job.seconds=(performance.now()-start)/1000;
        job.finished=true;
        if(jobs.get(id)===job){
          saveTotals(stage,i);
          if(visible()===stage)redraw();
        }
      })();
    }

    // Daily lines use a single fixed disclosure date. Weekly lines use one issue
    // and its four forward windows. No row may borrow a later point forecast.
    function chart(r,ids,lines,curve){
      const steady=r.stage==='steady';
      const host=el('plan-curve');
      if(r.stage==='launch'&&r.metric==='lock'){
        // The launch calculator supplies a terminal lock count only.
        const values=[r.pending?null:r.actual,...lines.map((line,j)=>
          ids[j]===0&&line?.prediction!==baseline(r)?null:line?.prediction)];
        const maximum=Math.max(1,...values.filter(number));
        host.innerHTML='<div class="curve-head"><strong>首销锁单总量（台）</strong></div>'+
          values.map((v,j)=>'<div class="terminal-lock"><span>'+(j?'方案 '+codes[ids[j-1]]:'实绩')+
            '</span><div><i style="width:'+(number(v)?100*v/maximum:0)+'%;background:'+
            (j?inks[ids[j-1]]:'#16233d')+'"></i></div><b>'+num(v)+'</b></div>').join('');
        return;
      }
      let labels=[],actual=[];
      if(steady){
        const siblings=byPoint.get(pointKey(r));
        for(let n=0;n<4;n++){
          const truth=siblings.find(v=>v.metric==='W'+(1+n));
          labels.push('W'+(r.week+n));
          actual.push(truth&&!truth.pending?truth.actual:null);
        }
      }else{
        const all=curve?.[r.metric]||[];
        const end=Math.floor((Date.parse(r.end)-Date.parse(r.start))/86400000)+1;
        const begin=Number.isInteger(r.hourEnd)?0:r.day;
        for(let n=begin;n<end;n++){
          labels.push('D'+(n+1));
          actual.push(all[n]??null);
        }
      }
      const series=ids.map((i,j)=>{
        const result=lines[j];
        if(!result?.series||r.mismatch||(i===0&&result.prediction!==baseline(r)))return [];
        if(steady)return result.series.map(pair=>pair[1]);
        const byDate=new Map(result.series);
        return labels.map((_,n)=>byDate.get(new Date(Date.parse(r.asOf)+n*86400000).toISOString().slice(0,10))??null);
      });
      const palette=['#16233d',...ids.map(i=>inks[i])];
      const titles=['实绩',...ids.map(i=>'方案 '+codes[i])];
      const values=[actual,...series],allValues=values.flat().filter(number);
      if(!labels.length||!allValues.length){
        host.innerHTML='<p class="muted">暂无可比的'+(steady?'周锁单':'日订单')+'数据</p>';return;
      }
      host.innerHTML='<div class="curve-head"><strong>'+(steady?'每周锁单':r.stage==='small'?'每日小订':'每日'+escape(data.metrics[r.metric].replace('总','')))+'（台）</strong>'+
        '<div>'+titles.map((t,i)=>'<span><i style="--ink-plan:'+palette[i]+'"></i>'+t+'</span>').join('')+
        '</div></div><div class="plot"></div><div class="readout" aria-live="polite"></div>';
      observer=CarInsights.plot({host,labels,values,titles,palette,escape,num,delta});
    }
    let observer=null;
    function revealCutoff(){
      const pill=el('single')?.querySelector('.cutoff-pill[aria-pressed=true]');
      if(!pill||!pill.offsetWidth)return;
      const strip=pill.parentElement;
      const offset=pill.getBoundingClientRect().left-strip.getBoundingClientRect().left;
      if(offset<0||offset+pill.offsetWidth>strip.clientWidth)
        strip.scrollLeft+=offset-(strip.clientWidth-pill.offsetWidth)/2;
    }
    function carRows(r){
      return rows.filter(v=>v.stage===r.stage&&v.metric===r.metric&&v.method===r.method&&inValidation(v)&&(!fleet||fleet.visible(v)));
    }
    function carOverallHtml(cutoffsList,planIds,s){
      const predFor=(c,i)=>{
        if(!i)return amount(c,0);
        const trial=preview(s,i,c);
        return trial?cache.get(address(c,trial))?.[metricKey(c)]?.prediction:amount(c,i);
      };
      const agg=(list,i)=>{
        let n=0,total=0,absErr=0,bias=0;
        for(const c of list){
          if(c.pending||c.skip||c.mismatch||!number(c.actual))continue;
          const p=predFor(c,i);
          if(!number(p))continue;
          n++;total+=c.actual;absErr+=Math.abs(p-c.actual);bias+=p-c.actual;
        }
        const acc=total?Math.max(0,Math.round(1000-1000*absErr/total)/10):null;
        return {n,total,acc,avgBias:n?Math.round(bias/n):null};
      };
      const allA=agg(cutoffsList,0);
      const keyA=agg(cutoffsList.filter(isQuick),0);
      if(!allA.n)return '<div id="car-overall" class="car-overall-bar"><strong>本车全时点整体</strong><span class="muted">暂无可比已结算时点</span></div>';
      const parts=['<span class="overall-plan">'+dot(0)+' <b>'+pct(allA.acc)+'</b><small>全 '+allA.n+' 时点 · 均偏 '+delta(allA.avgBias)+' 台</small></span>'];
      if(keyA.n&&keyA.n!==allA.n){
        parts.push('<span class="overall-sep">关键 '+keyA.n+' 时点 <b>'+pct(keyA.acc)+'</b></span>');
      }
      for(const i of planIds){
        if(!i)continue;
        const pairedList=cutoffsList.filter(c=>!c.pending&&!c.skip&&!c.mismatch&&number(c.actual)&&number(predFor(c,0))&&number(predFor(c,i)));
        if(!pairedList.length)continue;
        const pi=agg(pairedList,i),pa=agg(pairedList,0);
        const gain=number(pi.acc)&&number(pa.acc)?Math.round((pi.acc-pa.acc)*10)/10:null;
        parts.push('<span class="overall-plan">'+dot(i)+' <b>'+pct(pi.acc)+'</b>'+
          (gain===null?'':' <small class="'+(gain>0?'improved':gain<0?'worse':'')+'">'+delta(gain,'pp')+'</small>')+
          '<small>已算 '+pi.n+'/'+allA.n+'（同批 A '+pct(pa.acc)+'）</small></span>');
      }
      return '<div id="car-overall" class="car-overall-bar"><strong>本车全时点整体</strong><div class="overall-items">'+parts.join('')+'</div></div>';
    }
    async function detail(){
      const token=++chartToken,r=focusRow,host=el('single');
      observer?.disconnect();
      if(!r||!host)return;
      const s=state(r.stage),isTrial=i=>!!preview(s,i,r);
      const configs=s.configs.map((cfg,i)=>preview(s,i,r)||cfg);
      const active=configs[s.singleActive]?s.singleActive:s.active;
      const ids=[0,1,2].filter(i=>configs[i]);
      const local=i=>cache.get(address(r,configs[i]));
      const settled=!r.pending&&number(r.actual);
      const ts=r.stage==='steady'?r.label+' 起报 · '+r.asOf:r.label+' · '+r.cutoff;
      const metricRows=carRows(r);
      const carList=[];
      const seenCars=new Set();
      for(const v of metricRows){
        const key=v.activity||v.model;
        if(seenCars.has(key))continue;
        seenCars.add(key);
        carList.push({key,model:v.model,start:v.start||''});
      }
      carList.sort((a,b)=>b.start.localeCompare(a.start)||a.model.localeCompare(b.model,'zh-CN',{numeric:true}));
      const activeCarKey=r.activity||r.model;
      const cutoffs=metricRows.filter(v=>(v.activity||v.model)===activeCarKey&&v.method===r.method)
        .sort((a,b)=>orderLabels(a.label,b.label));
      const cutoffAccuracy=c=>{
        const trial=preview(s,active,c);
        const prediction=trial?cache.get(address(c,trial))?.[metricKey(c)]?.prediction:amount(c,active);
        return pct(accuracy({...c,prediction}));
      };
      const activeJob=[...singleJobs.values()].find(j=>j.stage===r.stage&&j.activity===activeCarKey&&!j.finished);
      const jobBadge=activeJob
        ?'<span id="single-job-status" class="single-job">本车试算 '+codes[activeJob.i]+' '+activeJob.done+'/'+activeJob.total+' <button type="button" data-cancel-single="'+activeJob.i+'">停止</button></span>'
        :'';
      const accTone=score=>score==null?'missing':score>=95?'best':score>=85?'good':score>=70?'fair':score>=50?'poor':'crit';
      const hasCutoffFilter=cutoffs.length>10&&cutoffs.some(isQuick);
      const visibleCutoffs=(hasCutoffFilter&&!showAllCutoffs)?cutoffs.filter(c=>isQuick(c)||c.id===r.id):cutoffs;
      const cutoffFilterBtn=hasCutoffFilter
        ?'<button type="button" class="btn-subtle cutoff-filter-btn" data-cutoff-mode>'+(showAllCutoffs?'仅看关键截点':'全部 '+cutoffs.length+' 个')+'</button>':'';
      const inlineCar=section()==='car';
      const workbenchControls=integrated?(inlineCar?
        '<div class="single-inline-head">'+carOverallHtml(cutoffs,ids,s)+
          '<div class="single-actions">'+
            '<button type="button" data-config="'+(active||1)+'" data-config-scope="single" class="main">本车试算</button>'+
            (isTrial(active)?'<button data-discard="'+active+'" class="btn-subtle">撤销本车试算</button><button data-promote="'+active+'">'+
              (s.configs[active]?'替换 '+codes[active]+' 并':'')+'验证全系</button>':'')+
            '<button type="button" data-entry="'+escape(r.id)+'" class="btn-subtle">原始回放</button>'+
          '</div></div>':
        '<div class="single-workbench-bar">'+
          '<div class="single-nav-controls"><button data-view="back" class="btn-subtle">← 返回</button>'+
            '<button type="button" data-car-step="-1" class="btn-subtle" title="上一款">‹ 上一款</button>'+
            '<select data-single-car aria-label="切换车型">'+carList.map(c=>'<option value="'+escape(c.key)+'"'+(c.key===activeCarKey?' selected':'')+'>'+escape(c.model)+'</option>').join('')+'</select>'+
            '<button type="button" data-car-step="1" class="btn-subtle" title="下一款">下一款 ›</button>'+
            jobBadge+
          '</div>'+
          '<div class="single-actions">'+
            (data.inputs?'<button type="button" data-optimize="'+(active||1)+'" class="btn-accent">历史寻优</button>':'')+
            '<button type="button" data-config="'+(active||1)+'" data-config-scope="single" class="main">本车试算</button>'+
            (isTrial(active)?'<button data-discard="'+active+'" class="btn-subtle">撤销本车试算</button><button data-promote="'+active+'">'+
              (s.configs[active]?'替换 '+codes[active]+' 并':'')+'验证全系</button>':'')+
            '<button type="button" data-entry="'+escape(r.id)+'" class="btn-subtle">原始回放</button>'+
          '</div>'+
        '</div>'+
        carOverallHtml(cutoffs,ids,s)+
        (cutoffs.length>1?'<div class="cutoff-row"><span class="cutoff-label">切换截点</span>'+cutoffFilterBtn+'<div class="cutoff-strip">'+
          visibleCutoffs.map(c=>{
            return '<button type="button" class="cutoff-pill'+(isQuick(c)?' key-point':'')+'" data-single-entry="'+escape(c.id)+'" aria-pressed="'+(c.id===r.id)+'">'+
              '<strong>'+escape(c.label)+'</strong><span>'+cutoffAccuracy(c)+'</span></button>';
          }).join('')+'</div></div>':'')):'';
      host.innerHTML=(inlineCar?'':'<h2 class="heat-title">单车方案对比<small>'+escape(r.model)+'　'+escape(ts)+'　'+escape(r.method)+'</small>'+
        (integrated?'':'<div class="single-actions"><button data-entry="'+escape(r.id)+'">原始回放</button></div>')+'</h2>')+
        workbenchControls+
        '<div class="single-grid">'+
        '<div>'+(inlineCar?'':'<div class="actual-total">'+escape(data.metrics[r.metric])+' · 实绩　<b>'+(!settled?(r.pending?'待结算':'缺实绩'):num(r.actual)+' 台')+
        '</b></div><div id="plan-table"></div>')+'<div id="plan-refs"></div><p id="plan-note" class="muted"></p></div>'+
        '<div id="plan-curve"><p class="muted">正在读取同一截点的预测曲线…</p></div></div>';
      if(!inlineCar)revealCutoff();
      const table=()=>{
        if(inlineCar)return;
        // The same iframe can switch from the overview without re-rendering this panel.
        if(integrated){
          const baseScore=accuracy({...r,prediction:amount(r,0)});
          const cards='<div class="single-kpi-card actual"><span>'+escape(data.metrics[r.metric])+' · 实绩总量</span><strong>'+(!settled?(r.pending?'待结算':'缺实绩'):num(r.actual)+' <small>台</small>')+'</strong><em>'+escape(ts)+' · '+escape(r.method)+'</em></div>'+
            codes.map((code,i)=>{
              if(!configs[i])return '<button type="button" class="single-kpi-card add" data-config="'+i+
                '" data-config-scope="single">＋ 添加方案 '+code+'</button>';
              const entry=!i?null:local(i)?.[metricKey(r)];
              const q=!i?amount(r,0):entry?.prediction;
              const score=accuracy({...r,prediction:q});
              const biasVal=settled&&number(q)?q-r.actual:null;
              const pp=i&&number(score)&&number(baseScore)?Math.round((score-baseScore)*10)/10:null;
              const renderedRef=renderPlanRefLines(r,!i?r.referenceKey:entry?.referenceKey,r.referenceKey,Boolean(i),{swapLabel:'已换参考车'});
              let refLine=renderedRef.html;
              if(i&&local(i)){
                const sameTotal=number(q)&&number(amount(r,0))&&q===amount(r,0);
                if(refLine&&!renderedRef.anySwapped&&sameTotal){
                  refLine+='<span class="kpi-refs"><span class="kpi-ref-badge same">同 A · 未换车</span></span>';
                }else if(!refLine&&sameTotal){
                  refLine='<span class="kpi-refs"><span class="kpi-ref-badge same">总量同 A</span></span>';
                }
              }
              return '<button type="button" class="single-kpi-card plan'+(i===active?' current':'')+'" aria-pressed="'+(i===active)+'" data-plan="'+i+'">'+
                '<div class="kpi-top"><span>'+dot(i)+(isTrial(i)?' · 单车':' · '+(i?trialLabel(r.stage,configs[i]):'现行'))+'</span>'+
                '<em class="acc-pill '+accTone(score)+'">'+(!i||r.skip||local(i)?pct(score):'试算中')+'</em></div>'+
                '<strong>'+(!i||r.skip||local(i)?num(q):'试算中')+' <small>台</small></strong>'+
                '<em class="kpi-bias">偏差 '+delta(biasVal)+' 台'+(pp===null?'':' · '+(pp>=0?'+':'')+pp+'pp')+'</em>'+refLine+'</button>';
            }).join('');
          el('plan-table').innerHTML='<div class="single-kpi-grid">'+cards+'</div>';
          return;
        }
        el('plan-table').innerHTML='<div class="scroll"><table><thead><tr><th>方案</th><th>预测量</th><th>偏差（台）</th><th>准确率</th></tr></thead><tbody>'+
          ids.map(i=>{
            const q=!i?amount(r,0):local(i)?.[metricKey(r)]?.prediction;
            return '<tr class="'+(i===s.active?'current':'')+'"><td>'+dot(i)+(isTrial(i)?' · 单车':'')+'</td><td>'+
              (!i||r.skip||local(i)?num(q):'试算中')+'</td><td>'+delta(settled&&number(q)?q-r.actual:null)+'</td><td>'+
              pct(accuracy({...r,prediction:q}))+'</td></tr>';
          }).join('')+'</tbody></table></div>';
      };
      if(r.mismatch){
        const pt=el('plan-table');
        if(pt)pt.textContent='原回放 '+num(r.prediction)+' 台 · A 复算 '+num(r.baseline)+' 台';
        el('plan-note').textContent=r.check+'，已排除该记录';
        el('plan-curve').replaceChildren();
        return;
      }
      table();
      const hadAllCached=ids.every(i=>!i||cache.has(address(r,configs[i])));
      const index=data.curves?.[r.activity];
      const curveTask=data.read&&Number.isInteger(index)?data.read('curves',index).catch(()=>null):index;
      const results=await Promise.all(ids.map(i=>calculate(r,configs[i],true)));
      const curve=await curveTask;
      if(token!==chartToken||!host.isConnected)return;
      table();
      if(inlineCar&&!hadAllCached&&Boolean(el('model')?.value))updateSummary();
      const overallEl=el('car-overall');
      if(overallEl)overallEl.outerHTML=carOverallHtml(cutoffs,ids,s);
      const selectedScore=host.querySelector('.cutoff-pill[aria-pressed=true] span');
      if(selectedScore)selectedScore.textContent=cutoffAccuracy(r);
      const list=ids.map((i,n)=>r.skip?null:results[n][metricKey(r)]);
      const problems=ids.map((i,n)=>{
        const value=results[n];
        if(r.skip)return r.skip;
        if(!i&&!number(r.prediction))return r.reason||list[n]?.reason;
        if(value.failure)return value.failure;
        if(i===0&&list[n]?.prediction!==r.prediction)return 'A 与原回放不一致，已隐藏 A 曲线';
        if(!number(list[n]?.prediction))return codes[i]+' '+list[n]?.reason;
      }).filter(Boolean);
      if(curve===null&&r.metric!=='lock')problems.push('本批次实绩曲线读取失败');
      if(r.actual===0)problems.push('实绩为零，仅计算台数偏差');
      el('plan-note').textContent=[...new Set(problems)].join(' · ');
      chart(r,ids,list,curve);
      let raw=null;
      try{raw=await fullRow(r)}catch{/* An unavailable detail chunk must not hide the curves. */}
      if(token!==chartToken||!host.isConnected)return;
      CarInsights.mount({host,record:r,cutoffs,ids,active,codes,inks,raw,entries:list,results,
        siblings:byPoint.get(pointKey(r))||[],escape,num,pct,delta,onSelect:selectRecord,
        resolveName:prettyRef,
        trial:(row,i)=>!!preview(s,i,row),
        trialGroup:(row,i)=>{const p=preview(s,i,row);return p?version(row.stage,p):'';},
        amount:(row,i)=>{
          if(!i)return amount(row,0);
          const trial=preview(s,i,row);
          return trial?cache.get(address(row,trial))?.[metricKey(row)]?.prediction:amount(row,i);
        }});
    }
    const groupLabels={
      small:'小订累计完成度','small.daily':'小订到天基础曲线','small.hourly':'D1 分时参考车',steady:'平销参考车','steady.params':'平销滚动参数',
      'launch.hourly':'D1 分时参考车','launch.small_progress':'小转大进度','launch.direct_progress':'直接大定进度',
      'launch.conversion':'小订转化率','launch.direct_share':'直接大定占比','launch.lock':'大定到锁单率',
      'launch.daily':'到天分配','launch.daily_slope':'到天斜率'
    };
    const editor=el('parameters');
    let tab=1,drafts,blocked='',editorScope='global',showAllCutoffs=false;
    const groupRelevance=(k,r)=>{
      if(!r)return {relevant:true,tag:'',tip:''};
      const intraday=Number.isInteger(r.hourEnd)||!!r.hours;
      if(r.stage==='small'){
        if(k==='small')return {relevant:true,tag:'',tip:(r.day===1&&!intraday)?'D1 收盘仅按已发生项计分（同期累计、日环比在 D2 起生效）；需触发换参考车或调整主辅配比才会改变总量。':''};
        if(k==='small.hourly')return intraday?{relevant:true,tag:'',tip:''}:{relevant:false,tag:'仅 D1 盘中分时生效',tip:''};
        if(k==='small.daily')return {relevant:false,tag:'仅影响每日曲线',tip:''};
      }else if(r.stage==='launch'){
        if(relevantGroups(r).includes(k))return {relevant:true,tag:'',tip:''};
        if(k==='launch.daily'||k==='launch.daily_slope')return {relevant:false,tag:'仅影响每日曲线',tip:''};
        return {relevant:false,tag:'当前目标/方法不生效',tip:''};
      }else if(r.stage==='steady'){
        if(k==='steady'&&Number.isFinite(r.week)&&r.week>2)return {relevant:false,tag:'仅前两周生效',tip:''};
      }
      return {relevant:true,tag:'',tip:''};
    };
    const fields=(config,stage,singleMode=false)=>{
      const input=(name,title,v,min,max,step=1)=>'<label>'+escape(title)+'<input name="'+escape(name)+'" type="number" min="'+min+'" max="'+max+'" step="'+step+'" required value="'+escape(v)+'"></label>';
      const weightRow=(name,title,v)=>{
        const numVal=number(v)?v:0;
        const sliderVal=Math.min(100,Math.max(0,numVal));
        return '<div class="weight-row"><div class="weight-row-head"><span>'+escape(title)+'</span><span class="weight-share">—</span></div>'+
          '<div class="weight-row-ctrl"><input type="range" class="weight-slider" min="0" max="100" step="0.5" value="'+escape(sliderVal)+'" aria-label="'+escape(title)+' 权重滑块">'+
          '<input name="'+escape(name)+'" type="number" min="0" max="1000" step="any" required value="'+escape(numVal)+'"></div></div>';
      };
      const intraday=focusRow&&(Number.isInteger(focusRow.hourEnd)||!!focusRow.hours);
      const ranked=[...replay.schemas].filter(([k])=>k.split('.')[0]===stage&&groupLabels[k])
        .map((entry,idx)=>({entry,idx,meta:groupRelevance(entry[0],focusRow)}));
      const activeScores=ranked.filter(item=>item.meta.relevant);
      const otherScores=ranked.filter(item=>!item.meta.relevant);
      const legacy=rules[stage]?.[config.scoring];
      const options=legacy&&config.scoring!=='current'?{current:rules[stage].current,[config.scoring]:legacy}:null;
      const scoring=options?'<label>参考车评分规则<select name="scoring">'+Object.entries(options).map(([key,title])=>
        '<option value="'+key+'" '+(config.scoring===key?'selected':'')+'>'+title+'</option>').join('')+'</select></label>':'';
      const cumField=stage==='small'?input('cumulative','D1 分时累计权重（%），其余取近 3 小时',config.cumulative??50,0,100):'';
      const ratioFields='<label class="mode">参考车配比<select name="auto"><option value="auto">现行自动（70/30 或 80/20）</option><option value="fixed" '+(number(config.main)?'selected':'')+'>固定主辅权重</option></select></label>'+
        '<div class="field-pair" id="pair">'+input('main','主参考（%）',config.main??70,0,100)+'<label>辅助参考（%）<output></output></label></div>';
      const calFields='<h4 class="drawer-subhead">日历系数</h4><div class="calendar">'+[['workday','工作日',1],['weekend','周末',1.15],['holiday','节假日',1.3]].map(
        ([k,t,v])=>input(k,t,config.calendar?.[k]??v,.01,5,.01)).join('')+'</div>';
      const renderScoreGroup=({entry:[k,{defaults,labels}],meta},isOpen)=>
        '<details'+(isOpen?' open':'')+' data-group="'+escape(k)+'"><summary>'+escape(groupLabels[k])+
        (meta.tag?'<span class="drawer-group-tag">'+escape(meta.tag)+'</span>':'')+'</summary>'+
        (meta.tip?'<p class="drawer-tip">'+escape(meta.tip)+'</p>':'')+
        '<div class="weight-list">'+
        Object.keys(defaults).map(key=>weightRow(k+'/'+key,labels[key]||key,config.scores?.[k]?.[key]??Math.round(defaults[key]*100000)/1000)).join('')+
        '</div></details>';
      const steadyCore=stage==='steady'
        ?input('blendWeeks','本车实绩权重升至 100% 的周数',config.blendWeeks??2,1,13)+input('trend','趋势延续系数（%）',config.trend??100,0,100):'';
      const activeCum=(stage==='small'&&intraday)?cumField:'';
      const otherCum=(stage==='small'&&!intraday)?cumField:'';
      const otherSummary='更多参数（配比、日历'+(otherScores.length?'及其他评分组':'')+'）';
      const otherBlock='<details class="drawer-other-params" data-other-params><summary>'+otherSummary+'</summary>'+
        ratioFields+otherCum+calFields+
        otherScores.map(item=>renderScoreGroup(item,false)).join('')+
        '</details>';
      return scoring+steadyCore+activeCum+
        (activeScores.length?'<h3>当前生效评分权重（拖动实时预览参考车）</h3>':'')+
        activeScores.map(item=>renderScoreGroup(item,true)).join('')+
        otherBlock;
    };
    function readDraft(){
      const form=editor.querySelector('form'),values=new FormData(form);
      if(!form.reportValidity())return false;
      const config={calendar:{},scores:{}};
      const scoring=values.get('scoring');
      if(scoring&&scoring!=='current'&&rules[visible()]?.[scoring])config.scoring=scoring;
      if(values.get('auto')==='fixed')config.main=Number(values.get('main'));
      for(const k of ['trend','blendWeeks','cumulative'])if(values.has(k))config[k]=Number(values.get(k));
      for(const k of ['workday','weekend','holiday'])config.calendar[k]=Number(values.get(k));
      for(const group of form.querySelectorAll('[data-group]')){
        const k=group.dataset.group,{defaults}=replay.schemas.get(k);
        if(group.hidden)continue;
        const weights=Object.fromEntries(Object.keys(defaults).map(key=>[key,Number(values.get(k+'/'+key))]));
        if(!Object.values(weights).some(n=>n>0)){
          group.open=true;editor.querySelector('[role=alert]').textContent=groupLabels[k]+'至少保留一项正权重';return false;
        }
        if(Object.keys(defaults).some(key=>weights[key]!==Math.round(defaults[key]*100000)/1000))config.scores[k]=weights;
      }
      if(config.blendWeeks===2)delete config.blendWeeks;
      if(config.trend===100)delete config.trend;
      if(config.cumulative===50)delete config.cumulative;
      if(!Object.keys(config.scores).length)delete config.scores;
      if(config.calendar.workday===1&&config.calendar.weekend===1.15&&config.calendar.holiday===1.3)delete config.calendar;
      drafts[tab]=config;
      if(editorScope!=='single')current().drafts[tab]=Object.keys(config).length||current().configs[tab]?config:null;
      return true;
    }
    // Save weights and their independent check separately. Only the weights
    // enter a replay cache key. A manual edit drops the validation claim.
    function commit(i,config,test,scope,name='',unverified=false){
      const s=current();
      if(version(visible(),s.configs[i])!==version(visible(),config))s.scored[i].clear();
      s.configs[i]=s.drafts[i]=config;
      s.searches[i]=test;s.names[i]=name;s.unverified[i]=test?!test.ok:unverified;
      if(test){
        s.validation=!test.merged&&!test.customSamples;s.common=true;s.selected=null;s.column=test.label;
        impactFilter='all';
      }else if(!s.searches.some(Boolean))s.validation=false;
      store();run(i,scope);
    }
    let searchJob=null,previewToken=0,previewTimer=null;
    const stopPreview=()=>{previewToken++;if(previewTimer){clearTimeout(previewTimer);previewTimer=null}};
    const stopSearch=()=>{stopPreview();if(searchJob)searchJob.cancelled=true;searchJob=null};
    editor.addEventListener('close',stopSearch);
    function peekDraft(form){
      if(!form)return null;
      const values=new FormData(form),config={calendar:{},scores:{}};
      const scoring=values.get('scoring');
      if(scoring&&scoring!=='current'&&rules[visible()]?.[scoring])config.scoring=scoring;
      if(values.get('auto')==='fixed'){
        const m=Number(values.get('main'));
        if(!number(m)||m<0||m>100)return null;
        config.main=m;
      }
      for(const k of ['trend','blendWeeks','cumulative']){
        if(!values.has(k))continue;
        const v=Number(values.get(k));
        if(!number(v))return null;
        config[k]=v;
      }
      for(const k of ['workday','weekend','holiday']){
        const v=Number(values.get(k));
        if(!number(v)||v<=0)return null;
        config.calendar[k]=v;
      }
      for(const group of form.querySelectorAll('[data-group]')){
        const k=group.dataset.group,schema=replay.schemas.get(k);
        if(!schema||group.hidden)continue;
        const {defaults}=schema;
        const weights=Object.fromEntries(Object.keys(defaults).map(key=>[key,Number(values.get(k+'/'+key))]));
        if(Object.values(weights).some(n=>!number(n)||n<0)||!Object.values(weights).some(n=>n>0))return null;
        if(Object.keys(defaults).some(key=>weights[key]!==Math.round(defaults[key]*100000)/1000))config.scores[k]=weights;
      }
      if(config.blendWeeks===2)delete config.blendWeeks;
      if(config.trend===100)delete config.trend;
      if(config.cumulative===50)delete config.cumulative;
      if(!Object.keys(config.scores).length)delete config.scores;
      if(config.calendar.workday===1&&config.calendar.weekend===1.15&&config.calendar.holiday===1.3)delete config.calendar;
      return config;
    }
    function relevantGroups(r){
      const hourly=Number.isInteger(r.hourEnd)||r.hours;
      if(r.stage==='steady')return ['steady'];
      if(r.stage==='small')return hourly?['small.hourly','small']:['small'];
      const groups=[];
      if(r.method==='参数法'){
        groups.push('launch.conversion');
        if(r.metric!=='small_to_big')groups.push('launch.direct_share');
      }else{
        if(r.metric!=='direct')groups.push('launch.small_progress');
        if(r.metric!=='small_to_big')groups.push('launch.direct_progress');
        if(hourly)groups.push('launch.hourly');
      }
      if(r.metric==='lock')groups.push('launch.lock');
      return groups;
    }
    function formatRefKey(raw){
      if(!raw)return '';
      try{
        const groups=JSON.parse(raw);
        if(!Array.isArray(groups))return prettyRef(raw);
        return groups.map(list=>Array.isArray(list)?[...new Set(list.filter(Boolean).map(prettyRef))].join('、'):prettyRef(list)).filter(Boolean).join(' / ');
      }catch{return prettyRef(raw)}
    }
    const shortTaskLabels={'小转大进度':'小转大','直接大定进度':'直接大定','小订转化率':'转化率','直接大定占比':'直定占比','小订进度':'小订进度','锁单率':'锁单率','平销参考':'平销参考'};
    function renderPlanRefLines(record,rawRef,baseRef,isAlt,opts={}){
      if(!rawRef)return {html:'',anySwapped:false};
      const swapLabel=opts.swapLabel||'已换车';
      const tasks=typeof CarInsights!=='undefined'&&CarInsights.referenceTasks
        ?CarInsights.referenceTasks(record,rawRef,prettyRef):[];
      if(tasks.length){
        const baseTasks=isAlt&&baseRef&&typeof CarInsights!=='undefined'&&CarInsights.referenceTasks
          ?CarInsights.referenceTasks(record,baseRef,prettyRef):[];
        let anySwapped=false;
        const lines=tasks.map(t=>{
          const baseTask=isAlt?baseTasks.find(b=>b.task===t.task):null;
          const taskSwapped=Boolean(baseTask&&JSON.stringify(baseTask.raw)!==JSON.stringify(t.raw));
          if(taskSwapped)anySwapped=true;
          const cars=t.models.map((name,mi)=>{
            const role=t.models.length>1?(mi===0?'主':'辅'):'';
            const changed=Boolean(taskSwapped&&baseTask&&(baseTask.raw[mi]!==t.raw[mi]||baseTask.models[mi]!==name));
            return '<span class="plan-ref-car'+(changed?' changed':'')+'">'+(role?'<b>'+role+'</b>':'')+escape(name)+'</span>';
          }).join('');
          const badge=isAlt&&baseTask
            ?(taskSwapped?'<em class="ref-badge swapped">'+escape(swapLabel)+'</em>':'<em class="ref-badge same">同 A</em>'):'';
          return '<span class="plan-ref-line"><em class="plan-ref-task">'+escape(shortTaskLabels[t.task]||t.task)+'</em>'+cars+badge+'</span>';
        }).join('');
        return {html:'<span class="plan-ref-lines">'+lines+'</span>',anySwapped};
      }
      const fallback=formatRefKey(rawRef);
      if(!fallback)return {html:'',anySwapped:false};
      const swapped=Boolean(isAlt&&baseRef&&rawRef&&rawRef!==baseRef);
      const badge=isAlt?(swapped?' <em class="ref-badge swapped">'+escape(swapLabel)+'</em>':' <em class="ref-badge same">同 A</em>'):'';
      return {html:'<small class="plan-ref-stat'+(swapped?' swapped':'')+'">参考车：'+escape(fallback)+badge+'</small>',anySwapped:swapped};
    }
    function impactLine(test,i){
      if(!test?.impact||test.model||!focusRow||test.metric!==focusRow.metric||test.method!==focusRow.method)return '';
      const scope=currentScope();
      if((test.year||'')!==scope.year||(test.model||'')!==scope.model||(test.brand||'')!==scope.brand)return '';
      const {focus,others,all,byBrand}=test.impact;
      const rolling=test.mode==='steady'||test.mode==='steadySuite';
      if(test.horizon!=='key'&&!rolling&&test.label!==focusRow.label)return '';
      const cell=(name,value)=>'<span>'+escape(name)+' <b class="'+(value>0?'improved':value<0?'worse':'')+'">'+
        (number(value)?delta(value,' pp'):'—')+'</b></span>';
      return '<div class="brand-line"><span>'+codes[i]+' · '+(test.merged?'合并试算':'留出对比')+' · '+
        (test.horizon==='key'?'关键时点':test.mode?.startsWith('steady')?'平销窗口':escape(test.label))+
        ' · '+(test.objective==='equal'?'场均':'加权')+'准确率较 A</span>'+
        (test.brand?cell(test.brand,focus.gain)+cell('其余品牌',others.gain):'')+cell('鸿蒙智行',all.gain)+
        (test.brand?'':byBrand.filter(b=>b.count).map(b=>cell(b.name,b.gain)).join(''))+'</div>';
    }
    function impactTable(test){
      const impact=test.impact;
      if(!impact)return '';
      const row=(title,v)=>{
        const cls=v.gain>0?'improved':v.gain<0?'worse':'';
        const gain=number(v.gain)?delta(v.gain,' pp'):'—';
        return '<tr><td>'+escape(title)+'</td><td>'+v.count+'/'+v.eligible+'</td><td>'+pct(v.base)+'</td><td>'+
          pct(v.accuracy)+'</td><td class="'+cls+'">'+gain+'</td></tr>';
      };
      const header='<thead><tr><th>范围</th><th>可比</th><th>现行</th><th>候选</th><th>变化</th></tr></thead>';
      const table=body=>'<div class="scroll"><table>'+header+'<tbody>'+body+'</tbody></table></div>';
      const full=!test.brand;
      const heading=full?'鸿蒙智行全系 · 分品牌影响':'本品牌专项 · '+escape(test.brand);
      const breakdown=impact.byBrand.map(b=>row(b.name,b)).join('');
      return '<div class="brand-impact"><strong>'+heading+'</strong><small>自 '+escape(test.validation.from)+
        ' 起报 · '+(test.objective==='equal'?'场均':'加权')+'准确率</small>'+
        (full?table(row('鸿蒙智行',impact.all)+breakdown):
          table(row(test.brand,impact.focus)+row('其余品牌',impact.others)+row('鸿蒙智行',impact.all))+
          (breakdown?'<details><summary>其余品牌明细</summary>'+table(breakdown)+'</details>':''))+
        (impact.all.count<impact.all.eligible?'<small>未完整出数 '+(impact.all.eligible-impact.all.count)+'，已从双方剔除</small>':'')+
        (!full&&(!impact.focus.count||!impact.others.count)?'<small>'+(!impact.focus.count?'本品牌':'其他品牌')+'无同期可比样本</small>':'')+'</div>';
    }

    // Manual exports show the full setup. Candidate exports add only retained
    // adjustments, so a pure weight search stays scoped to its scoring tasks.
    function extraFields(config,manual=false,stage=visible()){
      const extra=[];
      if(manual||config.scoring){
        const options=rules[stage];
        if(options)extra.push(['scoring','参考车评分规则',options.current,options[config.scoring]||options.current,'']);
      }
      if(manual||number(config.main)){
        const fixed=number(config.main);
        extra.push(['mode','参考车配比','现行自动',fixed?'固定配比':'现行自动','']);
        if(fixed)extra.push(['main','主参考','自动',config.main,'%'],['auxiliary','辅助参考','自动',100-config.main,'%']);
      }
      if(stage==='small'&&(manual||number(config.cumulative))){
        extra.push(['cumulative','D1 分时累计权重',50,config.cumulative??50,'%'],
          ['recent','D1 近 3 小时权重',50,100-(config.cumulative??50),'%']);
      }
      if(stage!=='steady'&&(manual||config.calendar))extra.push(...calendarFields(config));
      return extra;
    }
    function configuredSlot(preferred=1){
      const stages=['small','launch','steady'].filter(st=>data.stages[st]);
      if(preferred&&stages.some(st=>state(st).configs[preferred]))return preferred;
      return [1,2].find(i=>stages.some(st=>state(st).configs[i]))||0;
    }
    async function ensureStageSchema(stage){
      if([...replay.schemas.keys()].some(k=>k.split('.')[0]===stage))return;
      const candidates=rows.filter(r=>r.stage===stage&&!r.skip&&data.inputs?.points[dateKey(r)]!=null);
      const sample=candidates.find(r=>!r.mismatch&&Number.isInteger(r.hourEnd))||candidates.find(r=>!r.mismatch)||candidates[0];
      if(sample)await calculate(sample,{},true);
    }
    function describeConfigKeys(cfg,stage){
      const names=[];
      if(!cfg)return names;
      if(stage==='steady'&&['trend','blendWeeks','calendar'].some(k=>Object.hasOwn(cfg,k)))names.push('平销滚动参数');
      for(const k of Object.keys(cfg.scores||{}))names.push(groupLabels[k]||k);
      if(number(cfg.main))names.push('参考车配比');
      if(stage==='small'&&number(cfg.cumulative))names.push('D1 分时累计权重');
      if(stage!=='steady'&&cfg.calendar)names.push('日历系数');
      if(cfg.scoring)names.push('评分规则');
      return names;
    }
    async function exportBrandBundle(slot){
      const brandName=currentScope().brand||'鸿蒙智行全系';
      const stageOrder=['small','launch','steady'].filter(st=>data.stages[st]);
      for(const st of stageOrder){
        try{await ensureStageSchema(st)}catch{}
      }
      const isDiff=(a,b)=>number(a)&&number(b)?Math.abs(a-b)>1e-9:String(a)!==String(b);
      const lines=[['阶段','范围','方案槽位','方案状态','评分组','指标','现行值','方案值','是否改动','单位','评分组标识','指标标识']];
      for(const st of stageOrder){
        const s=state(st);
        const fromManual=st===visible()&&editor.open&&!editor.classList.contains('seeking')&&drafts?.[slot];
        const cfg=fromManual?drafts[slot]:(s.configs[slot]||s.drafts[slot]||{});
        const hasAny=Object.keys(cfg).length>0;
        const search=s.searches[slot];
        const stStatus=!hasAny?'沿用现行':fromManual?'方案草稿':search?.ok?'通过留出验证':search?.merged?'合并试算':search?'仅供试算':'手动调整';
        const stageLabel=label(st);
        for(const [key,field,baseVal,val,unit] of extraFields(cfg,true,st)){
          lines.push([stageLabel,brandName,'方案 '+codes[slot],stStatus,'试算参数',field,baseVal,val,isDiff(baseVal,val)?'是':'否',unit,st+'.params',key]);
        }
        if(st==='steady'){
          for(const [key,title,baseVal,val,unit] of rollingFields(cfg)){
            lines.push([stageLabel,brandName,'方案 '+codes[slot],stStatus,groupLabels['steady.params'],title,baseVal,val,isDiff(baseVal,val)?'是':'否',unit,'steady.params',key]);
          }
        }
        for(const [k,schema] of replay.schemas){
          if(k.split('.')[0]!==st||!groupLabels[k])continue;
          for(const [field,w] of Object.entries(schema.defaults)){
            const baseVal=Math.round(w*1e9)/1e7;
            const val=cfg.scores?.[k]?.[field]??baseVal;
            lines.push([stageLabel,brandName,'方案 '+codes[slot],stStatus,groupLabels[k],schema.labels?.[field]||field,baseVal,val,isDiff(baseVal,val)?'是':'否','权重值',k,field]);
          }
        }
      }
      const quote=v=>'"'+String(v).replace(/^([\s]*[=+@-])/,"'$1").replaceAll('"','""')+'"';
      const csv=lines.map(line=>line.map(quote).join(',')).join('\r\n');
      const a=document.createElement('a');
      a.href=URL.createObjectURL(new Blob(['\ufeff',csv],{type:'text/csv;charset=utf-8'}));
      a.download=[brandName,'方案'+codes[slot],'全阶段参数清单'].join('_').replace(/[\\/:*?"<>|]/g,'-')+'.csv';
      a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1000);
    }
    function exportWeights(config,groups,title,brand,status,manual=false){
      const lines=[['范围','预测目标与方法','方案状态','评分组','指标','现行值','方案值','单位','评分组标识','指标标识']];
      for(const [key,field,base,value,unit] of extraFields(config,manual,visible())){
        lines.push([brand,title,status,'试算参数',field,base,value,unit,visible()+'.params',key]);
      }
      for(const name of new Set(groups)){
        if(name==='steady.params'){
          for(const [key,label,base,value,unit] of rollingFields(config)){
            lines.push([brand,title,status,groupLabels[name],label,base,value,unit,name,key]);
          }
          continue;
        }
        const schema=replay.schemas.get(name);
        if(!schema)continue;
        for(const [k,w] of Object.entries(schema.defaults)){
          const base=Math.round(w*1e9)/1e7;
          lines.push([brand,title,status,groupLabels[name]||name,schema.labels?.[k]||k,base,config.scores?.[name]?.[k]??base,'权重值',name,k]);
        }
      }
      const quote=v=>'"'+String(v).replace(/^([\s]*[=+@-])/,"'$1").replaceAll('"','""')+'"';
      const csv=lines.map(line=>line.map(quote).join(',')).join('\r\n');
      const a=document.createElement('a');
      a.href=URL.createObjectURL(new Blob(['\ufeff',csv],{type:'text/csv;charset=utf-8'}));
      a.download=[brand,title,'权重清单'].join('_').replace(/[\\/:*?"<>|]/g,'-')+'.csv';
      a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1000);
    }
    function rollingFields(cfg){
      return [['trend','趋势延续系数',100,cfg?.trend??100,'%'],['blendWeeks','实绩融合周数',2,cfg?.blendWeeks??2,'周'],
        ...calendarFields(cfg)];
    }
    function calendarFields(cfg){
      return [['workday','工作日系数',1,cfg?.calendar?.workday??1,''],['weekend','周末系数',1.15,cfg?.calendar?.weekend??1.15,''],
        ['holiday','节假日系数',1.3,cfg?.calendar?.holiday??1.3,'']];
    }
    function searchEvidence(test){
      const isSteadyParams=test.groups?.includes('steady.params')||test.group==='steady.params';
      const isJoint=test.horizon==='key';
      const showRef=test.group!=='steady.params'&&['train','validation'].some(k=>
        (test[k]?.ids||[]).some((id,idx)=>test[k].references?.[idx]!=null||byId.get(id)?.referenceKey!=null));
      const details=[];
      for(const [title,sample] of [['训练',test.train],['验证',test.validation]]){
        for(const [index,id] of sample.ids.entries()){
          const r=byId.get(id);
          if(!r)continue;
          const q=sample.predictions?.[index],a=baseline(r);
          const gain=number(q)?Math.abs(a-r.actual)-Math.abs(q-r.actual):null;
          const sub=[r.asOf,(isSteadyParams||isJoint)?r.label:''].filter(Boolean).join(' · ');
          let refCell='';
          if(showRef){
            const oldRef=r.referenceKey||null,newRef=sample.references?.[index]||null;
            if(oldRef&&newRef&&oldRef!==newRef){
              refCell='<td class="search-ref-diff swapped">'+escape(formatRefKey(oldRef))+' → '+escape(formatRefKey(newRef))+'</td>';
            }else if(oldRef||newRef){
              refCell='<td class="search-ref-diff">未换车 · '+escape(formatRefKey(newRef||oldRef))+'</td>';
            }else{
              refCell='<td class="search-ref-diff">—</td>';
            }
          }
          const isFocus=test.focusBrand&&Portfolio.brand(r)===test.focusBrand;
          details.push('<tr><td>'+title+'</td><td>'+escape(r.model)+(isFocus?' <em class="focus-tag">本品牌</em>':'')+'<small>'+escape(sub)+'</small></td><td>'+num(r.actual)+
            '</td><td>'+num(a)+'</td><td>'+num(q)+'</td><td class="'+(gain>0?'improved':gain<0?'worse':'')+'">'+delta(gain)+'</td>'+refCell+'</tr>');
        }
      }
      if(!details.length)return '';
      return '<details class="search-evidence"><summary>逐'+(isSteadyParams?'窗口':'场')+'结果 · '+details.length+(isSteadyParams?' 个窗口':isJoint?' 个时点':' 场')+'</summary><div class="scroll"><table><thead><tr>'+
        '<th>分组</th><th>车型 / 起报日</th><th>实绩</th><th>A 预测</th><th>候选</th><th>误差减少（台）</th>'+(showRef?'<th>参考车变化</th>':'')+'</tr></thead><tbody>'+
        details.join('')+'</tbody></table></div></details>';
    }
    function referenceEvidence(test){
      const info=test.reference;
      if(!info||!test.train.count)return '';
      const samples=info.cases.length;
      const notice=(info.compared?' · 主辅车与优选一致 '+info.matches+' / '+info.compared+' 组':'')+
        (info.skipped?' · '+info.skipped+' 个时点无可比组合':'')+
        (info.bounded?' · '+info.bounded+' 次分步搜索':'');
      if(!samples)return '<p>训练集'+notice+'</p>';
      const rows=info.cases.map(({index,groups,q})=>{
        const row=byId.get(test.train.ids[index]);
        if(!row)return '';
        const line=(label,field,value)=>'<tr><td>'+label+'</td><td><b>'+num(value)+'</b></td><td>'+
          (number(value)?groups.map(v=>'<small>'+escape(groupLabels[v.g]||v.g)+' · '+escape(v[field]?.join(' / ')||'—')+
            (field==='target'?'（'+v.count+' 组'+(v.bounded?'，分步':'')+'）':'')+'</small>').join(''):'—')+'</td></tr>';
        return '<tbody><tr class="ref-case"><td colspan="3">'+escape(row.model)+' · '+escape(row.label)+
          ' · 实绩 '+num(row.actual)+' 台</td></tr>'+line('现行 A','before',baseline(row))+
          line('事后优选','target',q)+line('权重反推','chosen',test.train.predictions?.[index])+'</tbody>';
      });
      return '<details class="search-evidence" data-reference-review><summary>训练集参考车 · 已试 '+info.tried+
        ' 组 · '+info.improved+' / '+samples+' 个时点事后误差降低'+notice+'</summary>'+
        '<div class="scroll"><table><thead><tr><th>训练对照</th><th>预测（台）</th><th>主参考 / 辅助参考</th></tr></thead>'+
        rows.join('')+'</table></div></details>';
    }
    function extractRefNames(raw){
      if(!raw)return [];
      try{
        const parsed=JSON.parse(raw);
        if(!Array.isArray(parsed))return [prettyRef(raw)].filter(Boolean);
        const flat=[];
        for(const item of parsed){
          if(Array.isArray(item))for(const x of item)flat.push(prettyRef(x));
          else flat.push(prettyRef(item));
        }
        return [...new Set(flat.filter(Boolean))];
      }catch{return [prettyRef(raw)].filter(Boolean)}
    }
    function renderTopRefChips(counts,heading){
      if(!counts.size)return '';
      const sorted=[...counts.entries()].sort((a,b)=>b[1]-a[1]||a[0].localeCompare(b[0],'zh-CN')).slice(0,6);
      return '<div class="ref-top-chips"><span>'+escape(heading)+'</span>'+
        sorted.map(([name,n])=>'<em>'+escape(name)+'<b>×'+n+'</b></em>').join('')+'</div>';
    }
    function refSpotlightHtml(test){
      if(!test||test.group==='steady.params')return '';
      const counts=new Map();
      const bump=name=>{if(name)counts.set(name,(counts.get(name)||0)+1)};
      const renderRefCell=(cleanTarget,cleanBefore,cleanChosen)=>{
        const targetText=cleanTarget.join(' / ')||'—';
        if(!cleanChosen.length)return '<div><small>优选：</small><b>'+escape(targetText)+'</b></div><div class="muted">选中：沿用现行 A</div>';
        const chosenText=cleanChosen.join(' / ');
        const matched=chosenText===targetText;
        const swapped=chosenText!==cleanBefore.join(' / ');
        const badge=matched?'<em class="ref-badge match">命中优选</em>':swapped?'<em class="ref-badge swapped">已换车</em>':'<em class="ref-badge same">同 A</em>';
        if(matched)return '<div><b>'+escape(chosenText)+'</b>'+badge+'</div>';
        return '<div><small>优选：</small><b>'+escape(targetText)+'</b></div><div><small>选中：</small><b>'+escape(chosenText)+'</b>'+badge+'</div>';
      };
      if(test.reference){
        const info=test.reference;
        const cases=info.cases?.length
          ?info.cases.map(c=>({...c,isHelper:false,row:byId.get(test.train.ids[c.index])})).filter(c=>c.row)
          :(info.helperCases||[]).map(c=>({...c,isHelper:true,row:{model:c.model,label:c.label,actual:c.actual}}));
        const bodyRows=[];
        for(const c of cases){
          const compareParts=[],beforeParts=[];
          for(const v of c.groups){
            const prefix=c.groups.length>1?'<i>'+escape(groupLabels[v.g]||v.g)+'</i> ':'';
            const cleanTarget=(v.target||[]).map(prettyRef);
            const cleanBefore=(v.before||[]).map(prettyRef);
            const cleanChosen=(v.chosen||[]).map(prettyRef);
            for(const name of new Set(cleanTarget))bump(name);
            compareParts.push('<div class="ref-pair-block">'+prefix+renderRefCell(cleanTarget,cleanBefore,cleanChosen)+'</div>');
            beforeParts.push('<div class="ref-pair-block">'+prefix+escape(cleanBefore.join(' / ')||'—')+'</div>');
          }
          bodyRows.push('<tr><td>'+escape(c.row.model)+' <span class="sample-tag '+(c.isHelper?'helper':'train')+'">'+(c.isHelper?'借力':'训练')+'</span>'+
            '<small>'+escape(c.row.label||'')+'</small></td><td>'+compareParts.join('')+'</td><td class="ref-col-base">'+beforeParts.join('')+'</td></tr>');
        }
        const valRows=[];
        for(const [index,id] of (test.validation?.ids||[]).entries()){
          const r=byId.get(id);
          if(!r)continue;
          const oldRef=r.referenceKey||null,newRef=test.validation.references?.[index]||null;
          if(!oldRef&&!newRef)continue;
          if(!cases.length)for(const name of extractRefNames(newRef||oldRef))bump(name);
          const swapped=Boolean(oldRef&&newRef&&oldRef!==newRef);
          const badge=swapped?'<em class="ref-badge swapped">已换车</em>':'<em class="ref-badge same">同 A</em>';
          valRows.push('<tr><td>'+escape(r.model)+' <span class="sample-tag val">独立验证</span><small>'+escape(r.label||'')+'</small></td>'+
            '<td>'+(newRef?'<b>'+escape(formatRefKey(newRef))+'</b>'+badge:'—')+'</td>'+
            '<td class="ref-col-base">'+(oldRef?escape(formatRefKey(oldRef)):'—')+'</td></tr>');
        }
        if(!bodyRows.length&&!valRows.length)return '';
        const pill=info.compared
          ?'<span class="ref-match-pill">主辅命中 '+info.matches+' / '+info.compared+' 组</span>'
          :info.improved?'<span class="ref-match-pill">发现 '+info.improved+' 组更优参考</span>':'';
        const chips=renderTopRefChips(counts,cases.length?'高频最优参考':'高频选中参考');
        return '<section class="search-ref-spotlight" data-ref-spotlight>'+
          '<div class="ref-spotlight-head"><strong>最优参考车型</strong>'+pill+'</div>'+chips+
          '<div class="scroll"><table class="ref-spotlight-table"><colgroup><col style="width:24%"><col style="width:46%"><col style="width:30%"></colgroup>'+
          '<thead><tr><th>车型</th><th>最优参考 → 权重选中</th><th>现行 A 参考</th></tr></thead>'+
          '<tbody>'+bodyRows.join('')+valRows.join('')+'</tbody></table></div></section>';
      }
      const directRows=[];
      for(const [tag,cls,sample] of [['训练','train',test.train],['独立验证','val',test.validation]]){
        for(const [index,id] of (sample?.ids||[]).entries()){
          const r=byId.get(id);
          if(!r)continue;
          const oldRef=r.referenceKey||null,newRef=sample.references?.[index]||null;
          if(!oldRef&&!newRef)continue;
          for(const name of extractRefNames(newRef||oldRef))bump(name);
          const swapped=Boolean(oldRef&&newRef&&oldRef!==newRef);
          const badge=swapped?'<em class="ref-badge swapped">已换车</em>':'<em class="ref-badge same">同 A</em>';
          directRows.push('<tr><td>'+escape(r.model)+' <span class="sample-tag '+cls+'">'+tag+'</span><small>'+escape(r.label||'')+'</small></td>'+
            '<td><b>'+escape(formatRefKey(newRef||oldRef))+'</b>'+badge+'</td>'+
            '<td class="ref-col-base">'+(oldRef?escape(formatRefKey(oldRef)):'—')+'</td></tr>');
        }
      }
      if(!directRows.length)return '';
      return '<section class="search-ref-spotlight" data-ref-spotlight>'+
        '<div class="ref-spotlight-head"><strong>最优参考车型</strong><span class="ref-match-pill">直接调权结果</span></div>'+
        renderTopRefChips(counts,'高频选中参考')+
        '<div class="scroll"><table class="ref-spotlight-table"><colgroup><col style="width:24%"><col style="width:46%"><col style="width:30%"></colgroup>'+
        '<thead><tr><th>车型</th><th>寻优后选中</th><th>现行 A 参考</th></tr></thead>'+
        '<tbody>'+directRows.join('')+'</tbody></table></div></section>';
    }
    function searchPanel(saved){
      const r=focusRow;
      const isSteadyStage=r.stage==='steady';
      const rawGroups=relevantGroups(r).filter(g=>replay.schemas.has(g));
      const tasks=isSteadyStage?['steady.params',...rawGroups]:rawGroups;
      const groups=tasks.length>1?['suite',...tasks]:tasks;
      const selectedTasks=g=>g==='suite'?tasks:[g];
      const title=()=>[data.metrics[r.metric],r.method,isSteadyParams?'平销窗口':isJoint?'关键时点联合':r.label].join(' · ');
      const groupName=g=>g==='suite'?(isSteadyStage?'整套 · 参数与参考车':'整套权重 · '+tasks.length+' 组'):g==='steady.params'?'平销滚动参数（趋势 / 融合 / 日历）':g==='steady'?'平销参考车权重（仅前两周生效）':groupLabels[g];
      const {brand,year,model}=currentScope();
      const historyRows=rows.filter(v=>v.stage===r.stage&&v.metric===r.metric&&v.method===r.method);
      const targetRows=historyRows.filter(v=>(!year||Portfolio.year(v)===year)&&(!model||v.model===model));
      const all=targetRows.filter(v=>v.label===r.label);
      const label=[data.metrics[r.metric],r.method,r.label].join(' · ');
      const canJoint=!isSteadyStage&&historyRows.some(isQuick);
      const brands=[...new Set(targetRows.filter(v=>isSteadyStage||v.label===r.label||(canJoint&&isQuick(v))).map(Portfolio.brand))]
        .sort((a,b)=>a.localeCompare(b,'zh-CN'));
      const inspecting=Boolean(saved);
      const results=new Map();
      const sampleSigOf=cs=>cs?JSON.stringify([cs.train||[],cs.validation||[],cs.helpers||[]]):'';
      const key=(g,b,obj='volume',h='single',sm='only',strategy='direct',cs='')=>JSON.stringify([g,b,obj,h,sm,strategy,cs]);
      const matches=t=>{
        if(!t||!groups.includes(t.group)||(t.year||'')!==year||(t.model||'')!==model)return false;
        if(t.target===label)return true;
        if(t.metric!==r.metric||t.method!==r.method)return false;
        return (canJoint&&t.horizon==='key')||(isSteadyStage&&['steady','steadySuite'].includes(t.mode));
      };
      const compatible=inspecting&&matches(saved);
      if(inspecting){
        for(const t of current().searches){
          if(matches(t))results.set(key(t.group,t.brand||'',t.objective||'volume',t.horizon||'single',t.scopeMode||'only',t.strategy,sampleSigOf(t.customSamples)),t);
        }
        if(compatible)results.set(key(saved.group,saved.brand||'',saved.objective||'volume',saved.horizon||'single',saved.scopeMode||'only',saved.strategy,sampleSigOf(saved.customSamples)),saved);
      }
      const stageList=['small','launch','steady'].filter(st=>data.stages[st]);
      const stageSlot=configuredSlot(tab)||tab||1;
      const stagePackHtml='<div class="search-stage-pack" aria-label="方案 '+codes[stageSlot]+' 全阶段配置进度">'+
        '<span class="stage-pack-title">方案 '+codes[stageSlot]+' 进度</span>'+
        stageList.map(st=>{
          const cur=st===r.stage,done=Boolean(state(st).configs[stageSlot]);
          return '<button type="button" class="stage-pill'+(cur?' current':'')+(done?' configured':'')+'" data-jump-stage="'+st+'"'+(cur?' disabled aria-current="true"':' title="切换到'+escape(data.stages[st])+'继续寻优"')+'>'+
            escape(data.stages[st])+' '+(done?'✓已配':cur?'当前·未配':'未配')+'</button>';
        }).join('')+'</div>';
      const drawerTitle=inspecting?'方案 '+codes[tab]+' 寻优详情':(current().configs[1]||current().configs[2]?'新建历史寻优':'历史寻优');
      const manualLabel=inspecting?'手动微调方案 '+codes[tab]:'手动调参';
      editor.classList.add('seeking');
      editor.innerHTML='<div class="search-panel"><div class="drawer-title"><h2 id="editTitle">'+escape(drawerTitle)+'</h2>'+
        '<div class="comparison-tools">'+(inspecting?'<button data-manual>'+escape(manualLabel)+'</button>':'')+
        '<button data-dismiss>关闭</button></div></div><div class="drawer-content">'+
        '<div class="search-scope"><strong>'+escape(label)+'</strong><span>'+escape([year||'全部年度',model].filter(Boolean).join(' · '))+'</span></div>'+
        stagePackHtml+
        '<div class="search-top-row"><label class="search-brand-field">预测范围<select id="search-brand">'+
          (model?'<option value="'+escape(compatible?saved.brand||'':brand)+'">'+escape(model)+'</option>':
            '<option value="">鸿蒙智行全系</option>'+brands.map(b=>'<option value="'+escape(b)+'">'+escape(b)+'</option>').join(''))+
          '</select></label>'+
        '<div class="search-adv-meta"><span id="search-adv-summary" class="search-adv-summary"></span></div></div>'+
        '<details class="search-advanced" data-search-advanced><summary>高级设置</summary>'+
        '<div class="search-selectors">'+
        '<label>评分任务<select id="search-group">'+groups.map(g=>'<option value="'+g+'">'+escape(groupName(g))+'</option>').join('')+'</select></label>'+
        '<label id="search-scope-mode-wrap" hidden>样本来源<select id="search-scope-mode"><option value="only">仅范围内样本</option><option value="boost">全系借力</option></select></label>'+
        '</div>'+
        '<div class="search-selectors search-opts-compact">'+
        '<label id="search-strategy-field">寻优方式<select id="search-strategy"><option value="reference">参考车反推</option>'+
          '<option value="direct">直接调权</option></select></label>'+
        '<label>优化目标<select id="search-objective"><option value="volume">销量加权</option><option value="equal">各场平权</option></select></label>'+
        (isSteadyStage?'':'<label>时点口径<select id="search-horizon"><option value="single">当前时点（'+escape(r.label)+'）</option><option value="key">关键时点联合（D1/3/7/14/21/28）</option></select></label>')+
        '</div></details>'+
        '<div id="search-summary"></div><div id="search-weights"></div></div>'+
        '<div class="drawer-end"><div class="search-status-row"><progress id="search-bar" hidden></progress><div id="search-progress" role="status"></div></div><div class="run-controls">'+
        '<button id="search-run" class="main">开始寻优</button>'+
        '<button id="search-use" disabled>存为方案 B</button><button id="search-use-c" disabled>存为方案 C</button></div></div></div>';
      const group=el('search-group'),runBtn=el('search-run'),status=el('search-progress'),progressBar=el('search-bar');
      const note=el('search-summary'),population=el('search-brand');
      const scopeMode=el('search-scope-mode'),scopeModeWrap=el('search-scope-mode-wrap');
      const objective=el('search-objective'),horizon=el('search-horizon');
      const strategy=el('search-strategy');
      const advSummary=el('search-adv-summary');
      const useReverse=()=>group.value!=='steady.params'&&strategy.value==='reference';
      const technique=()=>useReverse()?'reference':'direct';
      const canInspect=typeof replay.inspect==='function';
      strategy.value=canInspect&&(!compatible||saved.strategy==='reference')?'reference':'direct';
      const apply=[el('search-use'),el('search-use-c')];
      if(compatible)group.value=saved.group;
      else if(isSteadyStage&&(!brand||!groups.includes('suite')))group.value='steady.params';
      population.value=compatible?saved.brand||'':brand;
      population.disabled=!!model;
      scopeMode.value=compatible&&saved.scopeMode==='boost'?'boost':'only';
      objective.value=compatible&&saved.objective==='equal'?'equal':'volume';
      const initHourly=selectedTasks(group.value).some(k=>k.endsWith('.hourly'));
      if(horizon)horizon.value=canJoint&&!initHourly&&(compatible?saved.horizon==='key':true)?'key':'single';
      let manualScopeMode=!!(compatible&&saved.scopeMode);
      let customRoles=compatible&&saved.customSamples?structuredClone(saved.customSamples):null;
      let manifestOpen=true;
      let activeSearchTab='';
      let lastResultKey='';
      let lastIsSteadyParams=selectedTasks(group.value).includes('steady.params');
      const weights=g=>Object.fromEntries(Object.entries(replay.schemas.get(g)?.defaults||{}).map(([k,w])=>[k,Math.round(w*100000)/1000]));
      let fullPool,trainingPool,source,split,reason,isSteadyParams,isJoint,obj,hKey,runScopeMode='only',isBoost=false,autoBoosted=false;
      const searchMode=()=>isSteadyParams?(group.value==='suite'?'steadySuite':'steady'):'weights';
      const splitFor=(borrow,custom=customRoles)=>WeightSearch.splitScope(source,{mode:searchMode(),joint:isJoint,allowSmallSample:true,
        brand:population.value,borrowRows:borrow?trainingPool:null,customSamples:custom});
      function currentRoleMap(){
        const idOf=u=>isSteadyParams?String(u.id):u.activity;
        return {
          train:new Set((split?.train||[]).map(idOf)),
          validation:new Set((split?.validation||[]).map(idOf)),
          helpers:new Set((split?.helpers||[]).map(idOf))
        };
      }
      function updateSampleRole(sampleKey,role){
        const map=currentRoleMap();
        map.train.delete(sampleKey);map.validation.delete(sampleKey);map.helpers.delete(sampleKey);
        if(role==='train')map.train.add(sampleKey);
        else if(role==='validation')map.validation.add(sampleKey);
        else if(role==='helper')map.helpers.add(sampleKey);
        customRoles={train:[...map.train],validation:[...map.validation],helpers:[...map.helpers]};
        manifestOpen=true;
        selectPopulation();
      }
      function selectPopulation(){
        const g=group.value;
        el('search-strategy-field').hidden=g==='steady.params'||!canInspect;
        isSteadyParams=selectedTasks(g).includes('steady.params');
        if(isSteadyParams!==lastIsSteadyParams){
          customRoles=null;
          lastIsSteadyParams=isSteadyParams;
        }
        const hourlyGroup=selectedTasks(g).some(k=>k.endsWith('.hourly'));
        if(horizon){
          const allowJoint=canJoint&&!hourlyGroup;
          horizon.disabled=!allowJoint;
          if(!allowJoint)horizon.value='single';
        }
        isJoint=!isSteadyParams&&horizon?.value==='key';
        editor.querySelector('.search-scope strong').textContent=title();
        obj=objective.value==='equal'?'equal':'volume';
        hKey=isJoint?'key':'single';
        fullPool=isSteadyParams?targetRows:isJoint?targetRows.filter(isQuick):all;
        trainingPool=isSteadyParams?historyRows:historyRows.filter(v=>isJoint?isQuick(v):v.label===r.label);
        const limited=!!(population.value||year||model);
        scopeModeWrap.hidden=!limited;
        source=population.value?fullPool.filter(v=>Portfolio.brand(v)===population.value):fullPool;
        const scoped=splitFor(false,null);
        autoBoosted=limited&&!manualScopeMode&&!!scoped.reason&&!splitFor(true,null).reason;
        if(!limited||!manualScopeMode)scopeMode.value=autoBoosted?'boost':'only';
        runScopeMode=limited?scopeMode.value:'only';
        isBoost=runScopeMode==='boost';
        split=isBoost?splitFor(true,customRoles):splitFor(false,customRoles);
        reason=blocked||(!isSteadyParams&&!isJoint&&current().column!==r.label?'请选择具体分时、收盘日或平销起报周':null)||
          (!groups.length?'没有可还原的评分项':split.reason);
        display(results.get(key(g,population.value,obj,hKey,runScopeMode,technique(),sampleSigOf(customRoles))));
      }
      function comparison(test,after){
        if(!after)return '';
        const pool=[...current().searches.filter(Boolean),...results.values()].reverse();
        const other=pool.find(t=>
          t.group===test.group&&(t.strategy||'direct')===(test.strategy||'direct')&&(t.objective||'volume')===(test.objective||'volume')&&
          (t.horizon||'single')===(test.horizon||'single')&&
          (t.brand!==test.brand||(t.scopeMode||'only')!==(test.scopeMode||'only'))&&t.candidate);
        if(!other)return '';
        const isSteady=test.mode==='steady'||test.mode==='steadySuite';
        const otherTarget=isSteady||test.group==='suite'?other.candidate:other.candidate.scores?.[test.group];
        const same=sameConfig(after,otherTarget);
        const prior=new Set(other.validation.activityKeys);
        const overlap=test.validation.activityKeys.filter(a=>prior.has(a)).length;
        const otherLabel=(other.brand||'鸿蒙智行全系')+(other.scopeMode==='boost'?'（全系借力）':'');
        return '<p class="search-cross">与'+escape(otherLabel)+'的'+(isSteady?'候选参数':'候选权重')+(same?'相同':'不同')+
          ' · 验证'+(isSteady?'窗口':'活动')+'重合 '+overlap+(isSteady?' 个':' 场')+'</p>';
      }
      function sampleManifestHtml(omitted=0){
        const diag=WeightSearch.diagnoseSamples(source,split,{mode:searchMode(),joint:isJoint,borrowRows:isBoost?trainingPool:null,brand:population.value});
        const showBrand=!population.value||isBoost;
        const helperList=isBoost?diag.helpers:[];
        const excludedHelperList=isBoost?diag.excludedHelpers:[];
        const roleSelect=(item,currentRole,scopeKind,cls)=>{
          const options=scopeKind==='helper'
            ?[['helper','全系借力'],['exclude','不参与']]
            :[['train','训练'],['validation','独立验证'],['exclude','不参与']];
          return '<select class="sample-role role-'+cls+'" data-sample-role="'+escape(item.key)+'" data-sample-scope="'+scopeKind+'" aria-label="设置 '+escape(item.model)+' 分组">'+
            options.map(([v,t])=>'<option value="'+v+'"'+(v===currentRole?' selected':'')+'>'+t+'</option>').join('')+'</select>';
        };
        const entries=[
          ...diag.train.map(item=>[item,'train','in','train',item.overlap?'时间重叠（手动纳入）':(isJoint?item.label:'已纳入')]),
          ...diag.validation.map(item=>[item,'validation','in','val',isJoint?item.label:'留出验证']),
          ...helperList.map(item=>[item,'helper','helper','helper',item.overlap?'时间重叠 · 仅拟合':'全系借力 · 仅用于拟合']),
          ...diag.excluded.map(item=>[item,'exclude','in','excluded',item.reason]),
          ...excludedHelperList.map(item=>[item,'exclude','helper','excluded',item.reason])
        ];
        const rowsHtml=entries.map(([item,role,scopeKind,cls,detail])=>'<tr><td>'+
          (item.eligible?roleSelect(item,role,scopeKind,cls):'<span class="sample-tag excluded">未纳入</span>')+'</td>'+
          '<td>'+escape(item.model)+(showBrand&&item.brand?'<small>'+escape(item.brand)+'</small>':'')+'</td>'+
          '<td>'+escape(item.asOf||'—')+'<small>结算 '+escape(item.settled||'—')+'</small></td>'+
          '<td class="sample-reason">'+escape(detail)+'</td></tr>').join('');
        const labelParts=['训练 '+diag.train.length,'验证 '+diag.validation.length];
        if(helperList.length)labelParts.push('借力 '+helperList.length);
        if(diag.excluded.length)labelParts.push('未纳入 '+diag.excluded.length+(omitted>0?'（含 '+omitted+' 未结算）':''));
        const bar='<div class="sample-manifest-bar"><span>可切换可比样本的训练 / 验证 / 不参与状态（不可比记录不可纳入）</span>'+
          (customRoles?'<button type="button" data-sample-reset>恢复自动分组</button>':'')+'</div>';
        return '<details class="search-samples" data-sample-manifest'+(reason||manifestOpen?' open':'')+'>'+
          '<summary>样本构成'+(customRoles?'（手动选样）':'')+' · '+labelParts.join(' · ')+'</summary>'+
          bar+
          (rowsHtml?'<div class="scroll"><table><thead><tr><th>分组</th><th>车型</th><th>起报 / 结算</th><th>说明 / 排除原因</th></tr></thead><tbody>'+rowsHtml+'</tbody></table></div>':
            '<p class="muted">当前范围无可用记录</p>')+
          '</details>';
      }
      function display(test){
        const g=group.value;
        const unit=isSteadyParams?'个窗口':'场';
        const metricLabel=obj==='equal'?'场均准确率':'加权准确率';
        const selected=selectedTasks(g);
        const rawCandidate=test?.config||test?.candidate;
        const after=isSteadyParams||g==='suite'?rawCandidate:rawCandidate?.scores?.[g];
        const omitted=split.eligible-split.train.length-split.validation.length;
        const sizes='训练 '+split.train.length+' '+unit+' · 独立验证 '+split.validation.length+' '+unit;
        const block=(title,b,wlHtml='')=>{
          if(!b.count)return '<div><strong>'+title+' · 范围内 0 '+unit+'</strong><small>仅借用已结算历史拟合</small></div>';
          const baseScore=obj==='equal'?(b.scoreBase??b.equalBase??b.base):b.base;
          const candScore=obj==='equal'?(b.scoreAccuracy??b.equalAccuracy??b.accuracy):b.accuracy;
          const secondary=obj==='equal'?'<small>加权准确率 '+pct(b.base)+' → '+pct(b.accuracy)+'</small>':'';
          const changeMeta=[
            number(b.changed)?'预测量变化 '+b.changed+' 个时点':'',
            number(b.swapped)&&b.swapped>0?'换参考车 '+b.swapped+' 个时点':'',
          ].filter(Boolean).join(' · ');
          return '<div><strong>'+title+' · '+b.count+' '+unit+'</strong><small>'+escape(b.from||'—')+' 至 '+escape(b.to||'—')+
            '</small><b>'+pct(baseScore)+' → '+pct(candScore)+'</b>'+secondary+
            (changeMeta?'<small>'+changeMeta+'</small>':'')+wlHtml+'</div>';
        };
        const scopeName=[model||population.value||'鸿蒙智行全系',year].filter(Boolean).join(' · ');
        const scope=escape(scopeName);
        const check=test?.validation;
        const hasEarly=isSteadyParams&&source.some(v=>(Number.isFinite(v.week)&&v.week<=8)||(Number.isFinite(v.day)&&v.day<=56));
        const countCandidates=k=>k==='steady.params'
          ?WeightSearch.steadyCandidates({},{hasEarly,round:1,limit:split.smallSample?18:24}).length
          :split.smallSample
            ?WeightSearch.candidates({[k]:weights(k)},{limit:24,ratios:[[0.1,0.5]],pairwise:false}).length
            :WeightSearch.candidates({[k]:weights(k)},{limit:isJoint?32:48}).length;
        const candidateCount=useReverse()?0:selected.reduce((n,k)=>n+countCandidates(k),0);
        const methodText=test?.merged?'合并方案复算':useReverse()?'<b>逐场优选主辅车 → 反推评分权重</b> · '+
          (isSteadyParams?'滚动参数独立调优 · ':'')+'按时间留出验证':g==='suite'?'<b>逐组寻优</b>　'+selected.map(k=>escape(groupLabels[k])).join(' → '):isSteadyParams
          ?'平销参数'+(split.smallSample?'单轮':'两轮')+'寻优（趋势 / 融合 / 日历）· 不重叠 4 周窗口按时间留出验证'
          :(split.smallSample?'小样本保守单轮调权':'多步长＋成对调权（最多两轮）')+' · '+(obj==='equal'?'各场平权误差率最小':'总台数绝对误差最小')+' · '+(isJoint?'关键时点联合 · ':'')+'按时间留出验证';
        const steadyWarn=g==='steady'&&Number.isFinite(r.week)&&r.week>2
          ?'<p class="search-notice">当前起报周（W'+r.week+'）已满 14 天，平销实绩权重为 100%，参考车评分权重不生效；建议切换「平销滚动参数」。</p>':'';
        const boostNotice=isBoost?'<p class="search-notice info">'+(autoBoosted?'已自动切换 · ':'')+
          '全系借力 · 已结算历史 '+split.helpers.length+' '+unit+
          (split.train.length&&useReverse()?' · 范围内拟合权重 ×3':'')+' · 仅验证预测范围内车型</p>':'';
        const customNotice=split.customSamples
          ?'<p class="search-notice">'+(split.timeOverlap
            ?'当前为手动选样 · 存在训练结算晚于验证起报的时间重叠，结果仅作试算参考'
            :'当前为手动选样（训练 '+split.train.length+' / 验证 '+split.validation.length+' '+unit+'），结果标为试算')+'</p>':'';
        const smallNotice=!split.customSamples&&split.smallSample&&!reason
          ?'<p class="search-notice">范围内训练 '+split.train.length+' / 验证 '+split.validation.length+' '+unit+' · 未达正式 5+3 门槛，仅作小样本试算</p>':'';
        const focusCard=model?'':test?.impact?'<div class="search-focus">'+impactTable(test)+'</div>':test?.focus?(test.focus.count>0
          ?'<div class="search-focus"><strong>本品牌专项 · '+escape(test.focus.brand)+'（训练 '+test.focus.trainCount+' / 验证 '+test.focus.valCount+' '+unit+'）</strong>'+
            '<span>'+metricLabel+' '+pct(obj==='equal'?test.focus.equalBase:test.focus.base)+' → '+pct(obj==='equal'?test.focus.equalAccuracy:test.focus.accuracy)+
            ' · 改善 '+test.focus.win+' · 持平 '+test.focus.tie+' · 恶化 '+test.focus.loss+'</span></div>'
          :'<div class="search-focus"><strong>本品牌专项 · '+escape(test.focus.brand)+'</strong><span>当前切分范围内暂未落入已结算的本品牌样本</span></div>'):'';
        const checkAcc=check?(obj==='equal'?(check.scoreAccuracy??check.equalAccuracy??check.accuracy):check.accuracy):null;
        const checkGain=check?(obj==='equal'?(check.scoreGain??check.equalGain??check.gain):check.gain):null;
        const resultKey=test?key(test.group,test.brand||'',test.objective||'volume',test.horizon||'single',test.scopeMode||'only',test.strategy||'direct',sampleSigOf(test.customSamples)):'';
        if(resultKey!==lastResultKey){
          activeSearchTab='';
          lastResultKey=resultKey;
        }
        if(advSummary){
          const advParts=[
            group.value==='steady.params'?'滚动参数寻优':(useReverse()?'参考车反推':'直接调权'),
            group.value==='suite'?(isSteadyStage?'整套（参数+参考车）':'整套权重'):(groupLabels[group.value]||''),
            isSteadyStage?'':(isJoint?'关键时点联合':'当前时点 '+r.label),
            obj==='equal'?'各场平权':'销量加权',
            isBoost?'全系借力':''
          ].filter(Boolean);
          advSummary.textContent=advParts.join(' · ');
        }
        const wlHtml=number(checkAcc)?'<small class="check-wl"><span class="improved">改善 '+check.win+'</span> · 持平 '+check.tie+' · <span class="worse">恶化 '+check.loss+' '+unit+'</span></small>':'';
        const weightsEl=el('search-weights');
        if(test){
          const refsHtml=refSpotlightHtml(test);
          const hasRefs=Boolean(refsHtml);
          const hasImpact=Boolean(focusCard);
          const tabDefs=[
            hasRefs?['refs','最优参考车']:null,
            ['weights','权重变化'],
            hasImpact?['impact','品牌影响']:null,
            ['details','样本与明细']
          ].filter(Boolean);
          if(!tabDefs.some(([id])=>id===activeSearchTab))activeSearchTab=tabDefs[0][0];
          const tabsHtml='<nav class="search-result-tabs" role="tablist" aria-label="寻优结果维度">'+
            tabDefs.map(([id,name])=>'<button type="button" role="tab" data-search-tab="'+id+'" aria-selected="'+(id===activeSearchTab)+'" aria-pressed="'+(id===activeSearchTab)+'">'+name+'</button>').join('')+'</nav>';
          const detailsPane='<div data-search-pane="details"'+(activeSearchTab==='details'?'':' hidden')+'>'+
            sampleManifestHtml(omitted)+referenceEvidence(test)+comparison(test,after)+searchEvidence(test)+'</div>';
          note.innerHTML='<div class="search-method">'+methodText+'</div>'+steadyWarn+boostNotice+customNotice+smallNotice+
            '<p>'+scope+(test.merged?' · 合并复算':' · 已试 '+test.tried+' 组')+(test.rounds>1?'（'+test.rounds+' 轮）':'')+(test.tied>1?' · 训练最优并列 '+test.tied+' 组':'')+
            ' · '+metricLabel+'（现行 → 候选）</p>'+
            '<div class="search-check">'+block('训练',test.train)+block('独立验证',check,wlHtml)+'</div>'+
            tabsHtml+
            (hasRefs?'<div data-search-pane="refs"'+(activeSearchTab==='refs'?'':' hidden')+'>'+refsHtml+'</div>':'')+
            (hasImpact?'<div data-search-pane="impact"'+(activeSearchTab==='impact'?'':' hidden')+'>'+focusCard+'</div>':'')+
            detailsPane;
          weightsEl.hidden=activeSearchTab!=='weights';
        }else{
          note.innerHTML='<div class="search-method">'+methodText+'</div>'+steadyWarn+boostNotice+customNotice+smallNotice+
            '<p>'+scope+' · '+sizes+(useReverse()?'':' · 首轮候选 '+candidateCount+' 组')+'</p>'+sampleManifestHtml(omitted);
          weightsEl.hidden=false;
        }
        const detailsEl=note.querySelector('[data-sample-manifest]');
        if(detailsEl)detailsEl.ontoggle=()=>{manifestOpen=detailsEl.open};
        const slotStatusLines=[];
        for(const i of [1,2]){
          const target=mergeTarget(current(),i);
          if(!target)continue;
          const existingKeys=describeConfigKeys(target,r.stage);
          const hasGroup=k=>k==='steady.params'?['trend','blendWeeks','calendar'].some(p=>Object.hasOwn(target,p)):Boolean(target.scores?.[k]);
          const overlap=selected.filter(hasGroup).map(k=>groupLabels[k]||k);
          const added=selected.filter(k=>!hasGroup(k)).map(k=>groupLabels[k]||k);
          slotStatusLines.push('<div><b>方案 '+codes[i]+' 已有：</b>'+escape(existingKeys.join('、')||'默认参数')+
            (overlap.length?' · <span class="slot-overwrite">将覆盖：'+escape(overlap.join('、'))+'</span>':'')+
            (added.length?' · <span class="slot-add">将新增：'+escape(added.join('、'))+'</span>':'')+'</div>');
        }
        const slotStatusHtml=slotStatusLines.length?'<div class="search-slot-status">'+slotStatusLines.join('')+'</div>':'';
        const shown=new Set(selected);
        for(const k of Object.keys(rawCandidate?.scores||{})){
          if(replay.schemas.has(k))shown.add(k);
        }
        const hasRolling=isSteadyStage&&['trend','blendWeeks','calendar'].some(k=>Object.hasOwn(rawCandidate||{},k));
        if(hasRolling)shown.add('steady.params');
        const parameterTable=(title,values)=>'<table class="search-params"><thead><tr><th>'+title+'</th><th>现行</th><th>候选</th></tr></thead><tbody>'+
          values.map(([,name,cur,nxt,unit])=>{
            const format=v=>number(v)?num(v,3)+unit:escape(v);
            return '<tr'+(after&&cur!==nxt?' class="search-param-changed"':'')+'><td>'+escape(name)+'</td><td>'+format(cur)+'</td><td>'+(after?format(nxt):'—')+'</td></tr>';
          }).join('')+'</tbody></table>';
        const sections=test?[...shown].map(k=>{
          let table;
          if(k==='steady.params'){
            table=parameterTable('平销参数',rollingFields(rawCandidate));
          }else{
            const before=weights(k),values=rawCandidate?.scores?.[k]||before;
            const labels=replay.schemas.get(k)?.labels||{};
            const max=Math.max(1,...Object.values(before),...Object.values(values));
            table='<table><thead><tr><th>'+escape(groupLabels[k]||'指标')+'</th><th>现行</th><th>权重对比</th><th>候选</th></tr></thead><tbody>'+
              Object.keys(before).map(field=>'<tr><td>'+escape(labels[field]||field)+'</td><td>'+num(before[field],3)+'%</td><td><i style="width:'+100*before[field]/max+'%"></i>'+
                (after?'<i class="candidate" style="width:'+100*values[field]/max+'%"></i>':'')+'</td><td>'+(after?num(values[field],3)+'%':'—')+'</td></tr>').join('')+'</tbody></table>';
          }
          if(shown.size===1)return table;
          const changed=k==='steady.params'?hasRolling:rawCandidate?.scores?.[k];
          const tag=!selected.includes(k)?'合并保留':changed?'已调整':'沿用现行';
          return '<details class="search-task" open><summary>'+escape(groupLabels[k]||k)+'<small>'+(after?tag:'')+'</small></summary>'+table+'</details>';
        }):[];
        const retained=rawCandidate?extraFields(rawCandidate):[];
        if(retained.length)sections.push(parameterTable('保留参数',retained));
        const suiteSlot=configuredSlot(tab);
        const exportBar=(after||suiteSlot)?'<div class="search-export-bar">'+
          (after?'<button type="button" data-export-candidate class="btn-subtle">导出候选清单</button>':'')+
          (suiteSlot?'<button type="button" data-export-suite="'+suiteSlot+'" class="btn-subtle">导出方案 '+codes[suiteSlot]+' 全阶段</button>':'')+
          '</div>':'';
        weightsEl.innerHTML=exportBar+slotStatusHtml+sections.join('');
        if(after)weightsEl.querySelector('[data-export-candidate]').onclick=()=>exportWeights(rawCandidate,
          shown,title(),scopeName,
          test.ok?'通过留出验证':test.merged?'合并试算':'仅供试算');
        const savable=!!after&&number(checkAcc)&&!reason;
        status.classList.toggle('ok',!!test&&test.ok);
        status.classList.toggle('caution',!!test&&!test.ok);
        status.classList.toggle('error',!test&&!!reason);
        if(progressBar)progressBar.hidden=true;
        status.textContent=test?(test.merged?test.reason:test.ok?'通过独立验证 · 逐'+(isSteadyParams?'窗口':'场')+'剔除后仍有改善':test.customSamples?test.reason:test.smallSample?test.reason:(savable?'仅供试算 · 验证未通过。':'')+test.reason):reason||'';
        if(!test?.merged&&!test?.customSamples&&!test?.smallSample&&checkGain>0&&!check.stable&&check.largest)status.textContent+='。改善贡献最大的是'+check.largest;
        runBtn.disabled=!!reason;
        runBtn.textContent=test?'重新寻优':(split.customSamples?'按所选样本试算':split.smallSample?'开始小样本试算':'开始寻优');
        runBtn.classList.toggle('main',!savable);
        apply[0].classList.toggle('main',savable);
        apply.forEach((button,index)=>{
          const i=index+1,existing=current().searches[i]===test&&!!test;
          button.disabled=!savable||existing;
          const target=mergeTarget(current(),i);
          button.textContent=(existing?'已存为方案 ':target?'合入方案 ':'存为方案 ')+codes[i];
          button.onclick=async()=>{
            if(!savable||searchJob||existing)return;
            const candidate=test.config||test.candidate;
            const config=target?WeightSearch.mergeConfig(target,candidate,selected):candidate;
            const combined=!sameConfig(config,candidate);
            if(target){
              const hasGroup=k=>k==='steady.params'?['trend','blendWeeks','calendar'].some(p=>Object.hasOwn(target,p)):Boolean(target.scores?.[k]);
              const overlap=selected.filter(hasGroup).map(k=>groupLabels[k]||k);
              const added=selected.filter(k=>!hasGroup(k)).map(k=>groupLabels[k]||k);
              const kept=describeConfigKeys(target,r.stage).filter(name=>!selected.map(k=>groupLabels[k]||k).includes(name));
              const detailParts=[];
              if(overlap.length)detailParts.push('覆盖：'+overlap.join('、'));
              if(added.length)detailParts.push('新增：'+added.join('、'));
              if(kept.length)detailParts.push('保留：'+kept.join('、'));
              if(!confirm('合入方案 '+codes[i]+'（'+detailParts.join('；')+'）。'+(combined?'合并结果将复算并标为未独立验证。':'')))return;
            }
            let record=test;
            if(combined){
              const out=await execute(config);
              if(!out)return;
              if(!out.merged){status.textContent=out.reason||'合并未完成，原方案已保留';return}
              record=out;
            }
            editor.close();
            commit(i,combined?config:structuredClone(candidate),record,'quick');
          };
        });
      }
      note.addEventListener('change',e=>{
        const sel=e.target.closest('[data-sample-role]');
        if(!sel||searchJob)return;
        updateSampleRole(sel.dataset.sampleRole,sel.value);
      });
      note.addEventListener('click',e=>{
        const tabBtn=e.target.closest('[data-search-tab]');
        if(tabBtn){
          activeSearchTab=tabBtn.dataset.searchTab;
          for(const b of note.querySelectorAll('[data-search-tab]')){
            const sel=b.dataset.searchTab===activeSearchTab;
            b.setAttribute('aria-selected',String(sel));
            b.setAttribute('aria-pressed',String(sel));
          }
          for(const pane of note.querySelectorAll('[data-search-pane]')){
            pane.hidden=pane.dataset.searchPane!==activeSearchTab;
          }
          el('search-weights').hidden=activeSearchTab!=='weights';
          return;
        }
        const btn=e.target.closest('[data-sample-reset]');
        if(!btn||searchJob)return;
        customRoles=null;
        manifestOpen=true;
        selectPopulation();
      });
      population.onchange=()=>{manualScopeMode=false;customRoles=null;selectPopulation()};
      group.onchange=()=>{manualScopeMode=false;selectPopulation()};
      scopeMode.onchange=()=>{manualScopeMode=true;customRoles=null;selectPopulation()};
      strategy.onchange=objective.onchange=selectPopulation;
      if(horizon)horizon.onchange=()=>{customRoles=null;selectPopulation()};
      selectPopulation();
      const setLocked=locked=>{
        population.disabled=locked||!!model;
        group.disabled=scopeMode.disabled=strategy.disabled=objective.disabled=locked;
        if(horizon)horizon.disabled=locked||!canJoint||selectedTasks(group.value).some(k=>k.endsWith('.hourly'));
        for(const ctrl of note.querySelectorAll('[data-sample-role],[data-sample-reset]'))ctrl.disabled=locked;
      };
      runBtn.onclick=async()=>{
        if(searchJob){stopSearch();setLocked(false);display(null);status.classList.remove('ok','caution');status.classList.add('error');if(progressBar)progressBar.hidden=true;status.textContent='已停止';return}
        const test=await execute(null);
        if(test){
          results.set(key(test.group,test.brand,test.objective,test.horizon,test.scopeMode,test.strategy,sampleSigOf(test.customSamples)),test);
          display(test);
        }
      };
      async function execute(fixed){
        const g=group.value,selected=selectedTasks(g);
        const job={cancelled:false};
        searchJob=job;setLocked(true);
        apply.forEach(button=>button.disabled=true);
        runBtn.textContent='停止';status.classList.remove('ok','caution','error');
        if(progressBar){progressBar.hidden=false;progressBar.removeAttribute('value');}
        status.textContent=fixed?'正在复算合并方案…':'正在训练…';
        try{
          const outcome=await WeightSearch.run({
            rows:source,fixed,crossRows:model?null:fullPool,brand:population.value,borrowRows:isBoost?trainingPool:null,
            customSamples:customRoles,
            inferReferences:useReverse()?args=>ReferenceSearch.infer({...args,inspect:replay.inspect}):null,
            mode:searchMode(),
            objective:obj,joint:isJoint,allowSmallSample:true,
            focusBrand:isBoost?population.value:'',focusWeight:3,
            scores:Object.fromEntries(selected.filter(k=>k!=='steady.params').map(k=>[k,weights(k)])),
            predict:async(row,cfg)=>{
              const entries=await calculate(row,cfg);
              if(entries.failure)throw Error(entries.failure);
              const entry=entries[metricKey(row)];
              return entry?{prediction:entry.prediction,referenceKey:entry.referenceKey??null}:null;
            },
            progress:({done,total,task,impact,probing,tracing})=>{
              if(job.cancelled)return;
              if(progressBar){
                if(total>0){progressBar.max=total;progressBar.value=Math.min(total,probing?done+1:done);}
                else progressBar.removeAttribute('value');
              }
              status.textContent=probing?'试选参考车 · '+(done+1)+' / '+total+' 个训练时点':tracing?'核对自动选车…':
                impact?'正在汇总品牌影响…':(task?groupLabels[task]+' · ':'')+'已完成 '+done+' / '+total+' 组';
            },
            cancelled:()=>job.cancelled});
          if(!job.cancelled){
            const commitLabel=isJoint&&r.preOpen?(fullPool.find(v=>v.label==='D3 收盘')?.label||fullPool[0]?.label||r.label):r.label;
            return {...outcome,year,model,strategy:technique(),group:g,groups:selected,brand:population.value,objective:obj,
              horizon:hKey,scopeMode:runScopeMode,label:commitLabel,target:label,method:r.method,metric:r.metric,
              customSamples:customRoles?structuredClone(customRoles):null};
          }
        }catch(err){
          if(!job.cancelled){
            display(fixed?results.get(key(g,population.value,obj,hKey,runScopeMode,technique(),sampleSigOf(customRoles))):null);
            status.classList.remove('ok','caution');status.classList.add('error');
            if(progressBar)progressBar.hidden=true;
            status.textContent='寻优中止 · '+err.message;
          }
        }finally{
          if(job===searchJob){
            searchJob=null;setLocked(false);
            if(progressBar)progressBar.hidden=true;
            if(fixed&&runBtn.textContent==='停止')display(results.get(key(g,population.value,obj,hKey,runScopeMode,technique(),sampleSigOf(customRoles))));
          }
        }
      }
    }

    function drawEditor(){
      stopSearch();editor.classList.remove('seeking');
      const stage=visible();
      const singleMode=integrated && editorScope==='single';
      const removable=singleMode?preview(current(),tab,focusRow):current().configs[tab]||current().drafts[tab];
      const heading=integrated ? (singleMode ? '单车调参 · '+focusRow.model : label(stage)+' · 调整全局方案参数') : label(stage)+' · 调整参数';
      const banner=singleMode?'<div class="drawer-scope-banner single">仅本车 · '+escape(focusRow.label)+' · '+escape(focusRow.method)+'</div>':'';
      const actions=integrated ? (singleMode
        ? '<button type="submit" value="single">仅当前截点</button><button type="submit" value="single-quick" class="main">本车关键截点</button><button type="submit" value="single-all">本车全部截点</button>'
        : '<button type="submit" value="full">完整回测（全时点）</button><button type="submit" value="quick" class="main">快速试算（关键时点）</button>')
        : '<button type="submit" value="single">仅此单车</button><button type="submit" value="quick" class="main">快速试算</button><button type="submit" value="full">完整回测</button>';
      editor.innerHTML='<form><div class="drawer-title"><h2 id="editTitle">'+escape(heading)+'</h2><button type="button" data-dismiss>关闭</button></div>'+
        '<div class="measure"><button type="button" data-trial="1" aria-pressed="'+(tab===1)+'">方案 B</button>'+
        '<button type="button" data-trial="2" aria-pressed="'+(tab===2)+'">方案 C</button></div>'+
        '<section class="drawer-ref-live drawer-ref-sticky" data-drawer-refs hidden></section>'+
        '<div class="drawer-content">'+banner+fields(drafts[tab],stage,singleMode)+'</div>'+
        '<div class="drawer-end"><p role="alert" class="high"></p><div class="comparison-tools drawer-links"><button type="button" data-default>恢复现行参数</button>'+
        (!singleMode?'<button type="button" data-export-plan>导出权重清单</button><button type="button" data-export-suite="'+tab+'">导出全阶段参数包</button>':'')+
        (removable?'<button type="button" data-drop class="danger-link">移除方案 '+codes[tab]+'</button>':'')+'</div>'+
        (singleMode
          ?'<p class="muted drawer-hint">仅试算本车 · 关键截点含当前及 '+(stage==='steady'?'W1–W4':'D1/3/7/14/21/28')+'</p>'
          :'<p class="muted drawer-hint">全系 · 快速试算含当前及 '+(stage==='steady'?'W1–W4':'D1/3/7/14/21/28')+'</p>')+
        '<div class="run-controls">'+actions+'</div></div></form>';
      const form=editor.querySelector('form');
      const updateGroupBadges=()=>{
        for(const group of form.querySelectorAll('details[data-group]')){
          const k=group.dataset.group,schema=replay.schemas.get(k);
          if(!schema)continue;
          const {defaults}=schema;
          let changed=0,total=0;
          const items=[];
          for(const key of Object.keys(defaults)){
            const input=form.elements[k+'/'+key];
            if(!input)continue;
            const numVal=Math.max(0,Number(input.value)||0);
            total+=numVal;
            items.push({input,numVal});
            const baselineVal=Math.round(defaults[key]*100000)/1000;
            if(Number(input.value)!==baselineVal)changed++;
          }
          for(const {input,numVal} of items){
            const shareEl=input.closest('.weight-row')?.querySelector('.weight-share');
            if(shareEl)shareEl.textContent=total>0?(Math.round(numVal*1000/total)/10)+'%':'0%';
          }
          const summary=group.querySelector('summary');
          let badge=summary?.querySelector('.drawer-changed-badge');
          let resetBtn=summary?.querySelector('[data-reset-group]');
          if(changed>0){
            group.dataset.modified='true';
            if(!badge&&summary){
              badge=document.createElement('span');
              badge.className='drawer-changed-badge';
              summary.append(badge);
            }
            if(badge)badge.textContent='已改 '+changed+' 项';
            if(!resetBtn&&summary){
              resetBtn=document.createElement('button');
              resetBtn.type='button';
              resetBtn.className='group-reset-btn';
              resetBtn.dataset.resetGroup=k;
              resetBtn.textContent='重置';
              summary.append(resetBtn);
            }
          }else{
            delete group.dataset.modified;
            badge?.remove();
            resetBtn?.remove();
          }
        }
        const otherDetails=form.querySelector('[data-other-params]');
        if(otherDetails){
          let otherChanged=0;
          if(form.elements.auto?.value==='fixed')otherChanged++;
          const calDefaults={workday:1,weekend:1.15,holiday:1.3};
          for(const [ck,cv] of Object.entries(calDefaults)){
            const inp=form.elements[ck];
            if(inp&&otherDetails.contains(inp)&&Number(inp.value)!==cv)otherChanged++;
          }
          if(form.elements.cumulative&&otherDetails.contains(form.elements.cumulative)&&Number(form.elements.cumulative.value)!==50)otherChanged++;
          for(const g of otherDetails.querySelectorAll('details[data-group]')){
            const k=g.dataset.group,schema=replay.schemas.get(k);
            if(!schema)continue;
            for(const key of Object.keys(schema.defaults)){
              const inp=form.elements[k+'/'+key];
              if(inp&&Number(inp.value)!==Math.round(schema.defaults[key]*100000)/1000)otherChanged++;
            }
          }
          const otherSummary=otherDetails.querySelector(':scope > summary');
          let badge=otherSummary?.querySelector('.drawer-changed-badge');
          if(otherChanged>0){
            otherDetails.dataset.modified='true';
            if(!badge&&otherSummary){
              badge=document.createElement('span');
              badge.className='drawer-changed-badge';
              otherSummary.append(badge);
            }
            if(badge)badge.textContent='已改 '+otherChanged+' 项';
          }else{
            delete otherDetails.dataset.modified;
            badge?.remove();
          }
        }
      };
      const drawerRefsEl=form.querySelector('[data-drawer-refs]');
      let previewRow=focusRow;
      const previewChoices=!singleMode?cohort.filter(r=>!r.skip&&!r.mismatch&&r.stage!=='steady'):[];
      const cohortRefHtml=()=>{
        if(singleMode)return '';
        const list=cohort.filter(r=>r.referenceKey||references(r,tab));
        if(!list.length)return '';
        const rowsHtml=list.map(r=>{
          const oldRef=r.referenceKey||null,newRef=references(r,tab);
          const swapped=Boolean(oldRef&&newRef&&oldRef!==newRef);
          const statusCell=!get(r,tab)?'<span class="muted">待试算</span>':
            newRef?'<b>'+escape(formatRefKey(newRef))+'</b> '+(swapped?'<em class="ref-badge swapped">已换车</em>':'<em class="ref-badge same">同 A</em>'):'—';
          return '<tr><td>'+escape(r.model)+'</td><td>'+(oldRef?escape(formatRefKey(oldRef)):'—')+'</td><td>'+statusCell+'</td></tr>';
        }).join('');
        return '<details class="drawer-cohort-refs"><summary>当前列参考车对照（'+escape(current().column)+' · '+list.length+' 场）</summary>'+
          '<div class="scroll"><table><thead><tr><th>车型</th><th>现行 A 参考</th><th>方案 '+codes[tab]+' 已算参考</th></tr></thead><tbody>'+rowsHtml+'</tbody></table></div></details>';
      };
      const renderDrawerRefs=live=>{
        if(!drawerRefsEl)return;
        const targetRow=previewRow||focusRow;
        if(!targetRow||targetRow.skip||targetRow.mismatch||targetRow.stage==='steady'){
          drawerRefsEl.hidden=true;
          return;
        }
        const baseRef=formatRefKey(targetRow.referenceKey),basePred=baseline(targetRow);
        const settled=!targetRow.pending&&number(targetRow.actual)&&targetRow.actual>0;
        const baseAcc=settled?accuracy({...targetRow,prediction:basePred}):null;
        let candHtml='<span class="muted">计算中…</span>';
        if(live?.invalid)candHtml='<span class="muted">请先补全有效参数</span>';
        else if(live?.error)candHtml='<span class="muted">'+escape(live.error)+'</span>';
        else if(live?.entry){
          const candRef=formatRefKey(live.entry.referenceKey);
          const candPred=live.entry.prediction;
          const diffPred=number(candPred)&&number(basePred)?candPred-basePred:null;
          const candAcc=settled?accuracy({...targetRow,prediction:candPred}):null;
          const accDiff=number(baseAcc)&&number(candAcc)?Math.round((candAcc-baseAcc)*10)/10:null;
          const swapped=Boolean(targetRow.referenceKey&&live.entry.referenceKey&&live.entry.referenceKey!==targetRow.referenceKey);
          const badge=swapped?'<em class="ref-badge swapped">已换车</em>':(candRef||baseRef)?'<em class="ref-badge same">同 A</em>':'';
          const accLine=number(candAcc)
            ?' · 准确率 '+pct(candAcc)+(accDiff===null?'':' <b class="'+(accDiff>0?'improved':accDiff<0?'worse':'')+'">('+(accDiff>0?'+':'')+accDiff+' pp)</b>'):'';
          candHtml='<b>'+escape(candRef||baseRef||'—')+'</b>'+badge+
            '<small>预测 '+num(candPred)+' 台'+(diffPred===null?'':'（较 A '+delta(diffPred)+' 台）')+accLine+'</small>';
        }
        const pickerHtml=previewChoices.length>1
          ?'<select class="drawer-preview-select" data-preview-car aria-label="切换预览车型">'+
            previewChoices.map(c=>'<option value="'+escape(c.id)+'"'+(c.id===targetRow.id?' selected':'')+'>'+escape(c.model)+'</option>').join('')+'</select>'
          :'<small>'+escape(targetRow.label)+' · '+escape(targetRow.method)+'</small>';
        const baseMeta='预测 '+num(basePred)+' 台'+(settled?' · 实绩 '+num(targetRow.actual)+' 台 · 准确率 '+pct(baseAcc):'');
        drawerRefsEl.hidden=false;
        drawerRefsEl.innerHTML='<div class="drawer-ref-head"><strong>参考车型实时预览'+(previewChoices.length>1?'':' · '+escape(targetRow.model))+'</strong>'+
          pickerHtml+'</div>'+
          '<div class="drawer-ref-rows">'+
            '<div><span>现行 A</span><div>'+escape(baseRef||'—')+'<small>'+baseMeta+'</small></div></div>'+
            '<div><span>方案 '+codes[tab]+' 草稿</span><div>'+candHtml+'</div></div>'+
          '</div>'+cohortRefHtml();
        const picker=drawerRefsEl.querySelector('[data-preview-car]');
        if(picker)picker.onchange=()=>{
          previewRow=byId.get(picker.value)||focusRow;
          refreshDrawerRefs(true);
        };
      };
      const refreshDrawerRefs=(immediate=false)=>{
        const targetRow=previewRow||focusRow;
        if(!drawerRefsEl||blocked||!targetRow||targetRow.skip||targetRow.mismatch||targetRow.stage==='steady'){
          if(drawerRefsEl)drawerRefsEl.hidden=true;
          return;
        }
        stopPreview();
        const cfg=peekDraft(form);
        if(!cfg){renderDrawerRefs({invalid:true});return}
        const token=previewToken;
        renderDrawerRefs({loading:true});
        const runPreview=async()=>{
          previewTimer=null;
          try{
            const res=await calculate(targetRow,cfg);
            if(token!==previewToken||!editor.open||!form.isConnected)return;
            if(res.failure)renderDrawerRefs({error:res.failure});
            else renderDrawerRefs({entry:res[metricKey(targetRow)]||null});
          }catch(err){
            if(token!==previewToken||!editor.open||!form.isConnected)return;
            renderDrawerRefs({error:err.message||'试算失败'});
          }
        };
        if(immediate)runPreview();
        else previewTimer=setTimeout(runPreview,180);
      };
      const ratio=()=>{
        const legacy=['previousLaunch','levels','adaptive'].includes(form.elements.scoring?.value);
        const lock=form.querySelector('[data-group="launch.lock"]');
        if(lock){
          lock.hidden=legacy;
          for(const input of lock.querySelectorAll('input'))input.disabled=legacy;
        }
        const auto=form.elements.auto.value==='auto';
        el('pair').hidden=auto;form.elements.main.disabled=auto;
        el('pair').querySelector('output').value=100-Number(form.elements.main.value);
        updateGroupBadges();
        refreshDrawerRefs(false);
      };
      form.oninput=e=>{
        const t=e?.target;
        if(t?.classList?.contains('weight-slider')){
          const numInput=t.closest('.weight-row')?.querySelector('input[type="number"]');
          if(numInput)numInput.value=t.value;
        }else if(t?.type==='number'){
          const slider=t.closest('.weight-row')?.querySelector('.weight-slider');
          if(slider)slider.value=String(Math.min(100,Math.max(0,Number(t.value)||0)));
        }
        ratio();
      };
      ratio();
      refreshDrawerRefs(true);
      if(blocked){
        form.querySelector('[role=alert]').textContent=blocked;
        form.querySelector('[data-default]').hidden=true;
        for(const node of form.querySelectorAll('input,select,button:not([data-dismiss])'))node.disabled=true;
        form.onsubmit=e=>e.preventDefault();
        return;
      }
      if(focusRow.skip||focusRow.mismatch){
        const singleBtn=form.querySelector('[value=single]');
        if(singleBtn)singleBtn.disabled=true;
        form.querySelector('[role=alert]').textContent=focusRow.skip||'当前截点方案 A 核对异常';
      }
      form.onsubmit=e=>{
        e.preventDefault();
        if(!readDraft())return;
        const scope=e.submitter?.value||'single';
        editor.close();
        if(['single','single-quick','single-all'].includes(scope))run(tab,scope);
        else commit(tab,drafts[tab],null,scope);
      };
    }
    editor.onclick=e=>{
      const jumpStageBtn=e.target.closest('[data-jump-stage]');
      if(jumpStageBtn&&!searchJob){
        const targetStage=jumpStageBtn.dataset.jumpStage;
        const slotToOpen=configuredSlot(tab)||tab||1;
        stopSearch();editor.close();
        const stageSelect=el('stage');
        if(stageSelect&&stageSelect.value!==targetStage){
          stageSelect.value=targetStage;
          stageSelect.dispatchEvent(new Event('change'));
          requestAnimationFrame(()=>{if(focusRow)edit(slotToOpen,'global',true)});
        }
        return;
      }
      const resetGroupBtn=e.target.closest('[data-reset-group]');
      if(resetGroupBtn){
        e.preventDefault();e.stopPropagation();
        const k=resetGroupBtn.dataset.resetGroup,schema=replay.schemas.get(k),form=editor.querySelector('form');
        if(schema&&form){
          for(const [key,val] of Object.entries(schema.defaults)){
            const numInput=form.elements[k+'/'+key];
            if(!numInput)continue;
            const defVal=Math.round(val*100000)/1000;
            numInput.value=String(defVal);
            const slider=numInput.closest('.weight-row')?.querySelector('.weight-slider');
            if(slider)slider.value=String(Math.min(100,Math.max(0,defVal)));
          }
          form.dispatchEvent(new Event('input',{bubbles:true}));
        }
        return;
      }
      const d=e.target.dataset;
      if('dismiss' in d){stopSearch();editor.close()}
      if('exportPlan' in d&&readDraft()){
        const keys=[...replay.schemas.keys()].filter(k=>k.split('.')[0]===visible()&&groupLabels[k]);
        if(visible()==='steady')keys.push('steady.params');
        exportWeights(drafts[tab],keys,label(visible())+' · 方案 '+codes[tab],currentScope().brand||'鸿蒙智行全系','方案草稿',true);
      }
      if('exportSuite' in d){
        if(!editor.classList.contains('seeking')&&!readDraft())return;
        exportBrandBundle(+d.exportSuite);
        return;
      }
      if('manual' in d)drawEditor();
      if('trial' in d&&readDraft()){store();tab=+d.trial;drawEditor()}
      if('default' in d){drafts[tab]={};drawEditor()}
      if('drop' in d){
        const s=current();
        if(editorScope==='single'){
          removeCarPreview(s,tab,focusRow);
          if(tab===s.singleActive)s.singleActive=null;
          store();editor.close();detail();return;
        }
        clearSlot(s,tab);
        store();editor.close();redraw();
      }
    };
    function clearSlot(s,i){
      const key=visible()+i,job=jobs.get(key);
      if(job)job.cancelled=true;
      jobs.delete(key);
      s.drafts[i]=null;s.scored[i].clear();s.searches[i]=null;
      if(!s.searches.some(Boolean))s.validation=false;
      if(!integrated)s.singles[i]=null;
      s.configs[i]=null;s.names[i]='';s.unverified[i]=false;
      if(i===s.active)s.active=0;
    }
    async function compareRules(){
      const stage=visible(),s=current(),row=focusRow,column=s.column;
      if(!row||!savedPlans||!data.inputs)return;
      editor.classList.remove('seeking');
      editor.innerHTML='<form class="rule-picker"><div class="drawer-title"><h2 id="editTitle">对比评分规则</h2>'+
        '<button type="button" data-dismiss>关闭</button></div><div class="drawer-content">'+
        '<p class="muted">'+escape([label(stage),data.metrics[row.metric],row.method,column,fleet?.caption(el('model')?.value||'')].filter(Boolean).join(' · '))+'</p>'+
        '<p class="rule-base">A　现行正式方案</p>'+[1,2].map(i=>
          '<label>'+codes[i]+'<select disabled name="plan'+codes[i]+'"><option>读取中…</option></select></label>').join('')+
        '<p role="status"></p></div><div class="drawer-end"><div class="run-controls">'+
        '<button type="button" data-dismiss>取消</button><button class="main" type="submit" data-start-rules disabled>开始对比</button></div></div></form>';
      const form=editor.querySelector('form'),status=form.querySelector('[role=status]');
      const start=form.querySelector('[data-start-rules]'),slots=[form.elements.planB,form.elements.planC];
      editor.showModal();
      let plans;
      try{
        const all=await savedPlans.list();
        if(!editor.open||!form.isConnected)return;
        plans=all.filter(p=>p.stage===stage&&p.metric===row.metric&&p.method===row.method&&p.label===column&&p.config);
        if(!plans.length)status.textContent=all.length?'我的方案中暂无匹配当前目标、方法和时点的方案':'我的方案中暂无已保存方案';
      }catch(error){
        status.textContent=error.message||'读取我的方案失败';
        plans=[];
      }
      for(const slot of slots){
        slot.replaceChildren(new Option('从我的方案选择',''));
        for(const p of plans)slot.add(new Option(p.name+(p.unverified?' · 验证未通过':''),p.id));
        slot.disabled=!plans.length;
      }
      const selected=()=>slots.map(slot=>plans.find(p=>String(p.id)===slot.value));
      form.onchange=()=>{
        slots.forEach((slot,i)=>{
          for(const opt of slot.options)opt.disabled=!!opt.value&&opt.value===slots[1-i].value;
        });
        start.disabled=!selected().some(Boolean);
      };
      form.onsubmit=event=>{
        event.preventDefault();
        const trials=selected();
        if(!trials.some(Boolean)||trials[0]===trials[1]||visible()!==stage||s.column!==column||
           focusRow?.metric!==row.metric||focusRow?.method!==row.method)return;
        if([1,2].some(i=>s.configs[i]||s.drafts[i])&&!confirm('替换当前 B、C 试算及参数草稿？已保存的方案将保留。'))return;
        editor.close();
        for(const i of [1,2])clearSlot(s,i);
        s.validation=false;s.common=true;impactFilter='all';
        trials.forEach((p,index)=>{
          if(p)commit(index+1,structuredClone(p.config),null,'rules',p.name,!!p.unverified);
        });
      };
    }

    async function edit(i,scope='global',seek=false){
      tab=i;
      editorScope=scope==='single'?'single':'global';
      const s=current();
      drafts=s.configs.map((c,i)=>{
        const draft=editorScope==='single'?preview(s,i,focusRow):s.drafts[i];
        return structuredClone(draft||c||{});
      });
      editor.innerHTML='<p>正在加载本阶段参数…</p>';
      editor.showModal();
      const stage=visible(),hasSchema=()=>[...replay.schemas.keys()].some(k=>k.split('.')[0]===stage);
      const candidates=rows.filter(r=>r.stage===stage&&!r.skip&&data.inputs?.points[dateKey(r)]!=null);
      const sample=candidates.find(r=>!r.mismatch)||candidates[0];
      blocked='';
      if(sample&&!hasSchema()){
        const result=await calculate(sample,{},true);
        if(!hasSchema())blocked=result.failure||'当前阶段评分参数不可还原';
      }
      if(!editor.open)return;
      if(!sample){
        const skipped=rows.filter(r=>r.stage===stage).every(r=>r.skip);
        blocked=skipped?(focusRow.skip||'本阶段暂无可回放截点'):data.inputIssue||'本批次缺少可还原的方案输入，请更新报告。';
      }
      if(editorScope==='global'&&!blocked&&(seek||s.searches[i]))searchPanel(seek?null:s.searches[i]);else drawEditor();
    }
    el('results').addEventListener('change',e=>{
      if(e.target.matches('[data-single-car]')){
        const key=e.target.value;
        const metricRows=carRows(focusRow).filter(v=>(v.activity||v.model)===key);
        const pick=metricRows.find(v=>v.method===focusRow?.method&&v.label===focusRow?.label)
          ||metricRows.find(v=>v.method===focusRow?.method&&['D3 收盘','W1'].includes(v.label))
          ||metricRows.find(v=>v.method===focusRow?.method)
          ||metricRows[0];
        selectRecord(pick);
      }
    });
    el('results').addEventListener('click',e=>{
      const btn=e.target.closest('button');
      if(!btn)return;
      const d=btn.dataset,s=current();
      if('clearPlan' in d){
        const i=+d.clearPlan;
        if(s.configs[i]&&confirm('移除方案 '+codes[i]+' 及其试算结果？')){clearSlot(s,i);store();redraw()}
        return;
      }
      if('cutoffMode' in d){showAllCutoffs=!showAllCutoffs;detail();return}
      if(fleet&&btn.closest('.fleet')){
        const pick=fleet.handle(btn);
        if(pick){s.selected=pick.id;s.column=pick.column}
        if(pick?.scope&&openSection)openSection('overview');
        else redraw();
        return;
      }
      if('impact' in d){impactFilter=d.impact;el('impact').innerHTML=impact();return}
      if('validation' in d){s.validation=!s.validation;s.selected=null;store();redraw();return}
      if('impactCar' in d){s.selected=d.impactCar;openSection('single');return}
      if('discard' in d){removeCarPreview(s,+d.discard,focusRow);s.singleActive=null;store();detail();return}
      if('promote' in d){
        const i=+d.promote,cfg=preview(s,i,focusRow);
        if(!cfg)return;
        removeCarPreview(s,i,focusRow);commit(i,cfg,null,'quick');return;
      }
      if('cancelSingle' in d){
        const id=visible()+d.cancelSingle,j=singleJobs.get(id);
        if(j){j.cancelled=true;singleJobs.delete(id);detail()}
        return;
      }
      if('exportSuite' in d){exportBrandBundle(+d.exportSuite);return}
      if('optimize' in d)edit(+d.optimize,'global',true);
      if('config' in d)edit(+d.config,d.configScope||'global');
      if('carStep' in d&&focusRow){
        const metricRows=carRows(focusRow);
        const list=[];const seen=new Set();
        for(const v of metricRows){const k=v.activity||v.model;if(!seen.has(k)){seen.add(k);list.push({k,start:v.start||'',model:v.model});}}
        list.sort((a,b)=>b.start.localeCompare(a.start)||a.model.localeCompare(b.model,'zh-CN',{numeric:true}));
        const curIdx=list.findIndex(item=>item.k===(focusRow.activity||focusRow.model));
        if(curIdx>=0&&list.length>1){
          const next=list[(curIdx+Number(d.carStep)+list.length)%list.length];
          const group=metricRows.filter(v=>(v.activity||v.model)===next.k);
          const pick=group.find(v=>v.method===focusRow.method&&v.label===focusRow.label)
            ||group.find(v=>v.method===focusRow.method&&['D3 收盘','W1'].includes(v.label))
            ||group.find(v=>v.method===focusRow.method)||group[0];
          selectRecord(pick);
        }
        return;
      }
      if('singleEntry' in d){
        selectRecord(byId.get(d.singleEntry));return;
      }
      if('compare' in d){compareRules();return}
      if('common' in d){s.common=!s.common;store();redraw()}
      if('plan' in d){
        const i=+d.plan;
        if(btn.closest('.single-kpi-grid')){
          s.singleActive=i;
          detail();
        }else if(s.configs[i]){
          s.active=i;s.singleActive=null;impactFilter='all';store();redraw();
        }
      }
      if('run' in d){
        for(const i of (s.active&&!s.common?[s.active]:enabled(s).slice(1)))run(i,d.run);
      }
      if('cancel' in d){const j=jobs.get(visible()+d.cancel);if(j)j.cancelled=true}
      if(btn.classList.contains('heat')){
        s.selected=d.entry;s.column=d.column;
        const syncCol=btn.classList.contains('overall')?undefined:d.column;
        if(openSection)openSection('single',{syncColumn:syncCol});else redraw();
      }
    });
    function ensureSingleModelCards(){
      const model=el('model')?.value||'';
      const s=current(),r=focusRow;
      if(!model||!r||r.skip||r.mismatch)return;
      const missing=[];
      for(const i of enabled(s)){
        if(!i)continue;
        const effCfg=preview(s,i,r)||s.configs[i];
        const addr=address(r,effCfg);
        const entry=cache.get(addr);
        const needsRefresh=entry?.restored&&!entry?.[metricKey(r)]?.referenceKey&&r.stage!=='steady';
        if(!entry||needsRefresh)missing.push({i,effCfg,refresh:Boolean(needsRefresh)});
      }
      if(!missing.length)return;
      const targetId=r.id;
      Promise.all(missing.map(m=>calculate(r,m.effCfg,m.refresh))).then(()=>{
        if(focusRow?.id===targetId&&el('model')?.value===model)updateSummary();
      }).catch(()=>{});
    }
    return {savedButton:()=>savedPlans?.button()||'',hasValidation:()=>current().validation,
      records:()=>cohort,restoreLocation(column){current().selected=null;current().column=column},
      resetFocus(){cohort=[];focusRow=null;current().selected=null},
      project,choose,toolbar,revealCutoff,inValidation,impact,annual:()=>annual,
      focus:()=>focusRow,column:()=>current().column,activeCode:()=>codes[current().active],
      activeInk:()=>inks[current().active],
      activeModeLabel:()=>({weighted:'加权准确率',volume:'总量准确率',gain:'较 A 提升'})[fleet?.mode()]||'加权准确率',
      selectColumn(col){const s=current();if(!col||s.column===col)return;s.column=col;s.selected=null;redraw()},
      openCar(id,col){const s=current();s.selected=id;if(col)s.column=col;if(openSection)openSection('single',{syncColumn:col});else redraw()},
      clearValidation(){current().validation=false;store()},restoreIssue(label){current().column=label},
      clearSelection(keepColumn=false){current().selected=null;if(!keepColumn)current().column='';impactFilter='all'},
      hasRecord:id=>byId.has(id),selectRecord:id=>selectRecord(byId.get(id)),
      selected:(r,column)=>current().selected===r.id&&current().column===column,
      after(){notify();ensureSingleModelCards();if(isSingle()||section()==='car'||!section())detail()}};
  }
  return {create,sameConfig,mergeTarget,relativeWeek,isQuick,isScoringPoint,paired,diagnostics};
})();
if(typeof module==='object')module.exports=ComparisonLab;
