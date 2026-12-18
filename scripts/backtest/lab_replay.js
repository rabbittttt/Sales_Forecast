// Each mount has a detached document and empty draft/price stores. Only inputs
// prepared at the exact cutoff enter the calculator. Truth stays in the view.
const ComparisonReplay=(()=>{
  'use strict';
  function mathFor(mix){
    const globalThis={};
    /* @math */
    return globalThis.ForecastMath;
  }
  /* @workspace */
  const iso=(date,i)=>new Date(Date.parse(date)+86400000*i).toISOString().slice(0,10);
  const dateKey=r=>r.cutoff+(Number.isInteger(r.hourEnd)?'@'+r.hourEnd:'');
  const pointKey=r=>JSON.stringify([r.stage,r.activity,r.asOf,dateKey(r)]);
  const metricKey=r=>r.method+'/'+r.metric;
  // Track the ordered main/auxiliary selections, not weights or chart overlays.
  // Only compare the reference tasks used by this method and target.
  function selectedReferences(root,point){
    const saved=new Map();
    function selected(task){
      if(!saved.has(task)){
        const selector=point.stage==='small'?'[data-small-ref]':'[data-forecast-ref="'+task+'"]';
        saved.set(task,[...root.querySelectorAll(selector)].map(s=>s.value).filter(Boolean));
      }
      return saved.get(task);
    }
    return (method,metric)=>{
      const tasks=[];
      if(point.stage==='small')tasks.push('progress');
      else if(point.stage==='launch'){
        if(method==='参数法'){
          if(point.hasSmall)tasks.push('conversion');
          if(metric!=='small_to_big')tasks.push('direct_share');
        }else{
          if(point.hasSmall&&metric!=='direct')tasks.push('small_progress');
          if(metric!=='small_to_big')tasks.push('direct_progress');
        }
        if(metric==='lock')tasks.push('lock');
      }
      const keys=tasks.map(selected);
      return keys.length&&keys.every(a=>a.length)?JSON.stringify(keys):null;
    };
  }
  function extract(root,point){
    const entries={};
    const references=selectedReferences(root,point);
    const set=(method,metric,amount,rows,field,reason)=>{
      const prediction=Number.isSafeInteger(amount)&&amount>=0?amount:null;
      const series=prediction===null?[]:(rows||[]).filter(row=>!row.actual&&row.date>=point.asOf)
        .map(row=>[row.date,Number.isFinite(row[field])?row[field]:null]);
      entries[method+'/'+metric]={prediction,series,referenceKey:prediction===null?null:references(method,metric),
        reason:prediction===null?(reason||'当前参数未出数'):''};
    };
    if(point.stage==='small'){
      const f=root._smallForecastResult;
      if(f?.name!==point.model||f.date!==point.asOf)throw Error('小订日期与回放不符');
      set('小订预测','small_orders',f.error||f.stage==='ended'?null:f.total,f.rows,'orders',f.error);
    }else if(point.stage==='launch'){
      if(root._forecastComparison?.name!==point.model)throw Error('首销回放对象不一致');
      for(const [id,method] of [['progress','进度法'],['parameter','参数法']]){
        const f=root._forecastComparison.scenarios[id];
        for(const [metric,key] of Object.entries({gross:'gross',small_to_big:'small',direct:'direct',lock:'lock'})){
          const missing=metric==='small_to_big'&&!point.hasSmall;
          const missingLock=metric==='lock'&&f.available&&!f.bridgeError&&!Number.isFinite(f.lock);
          set(method,metric,!missing&&f.available&&!f.bridgeError?f[key]:null,f.rows,metric,
            missing?'无小订阶段':missingLock?'大定到锁单率缺失或无效':
              f.bridgeError||root.querySelector('[data-forecast-method-status="'+id+'"]')?.textContent);
        }
      }
    }else{
      const ws=root.querySelector('[data-steady-workspace]');
      const byDate=new Map();
      for(const r of ws?._steadyDaily||[])byDate.set(r.date,byDate.has(r.date)?null:r.lock);
      const weeks=[];
      let start=point.asOf;
      for(let i=1;i<=4;i++){
        const end=iso(start,(7-new Date(start).getUTCDay())%7);
        let sum=0;
        for(let d=start;d<=end;d=iso(d,1)){
          const q=byDate.get(d);
          if(!Number.isSafeInteger(q)||q<0){sum=null;break}
          sum+=q;
        }
        weeks.push([start,sum]);
        start=iso(end,1);
      }
      const reason=ws?.querySelector('[data-steady-source]')?.textContent||'缺少可还原的周锁单';
      const total=weeks.every(([,v])=>v!==null)?weeks.reduce((s,[,v])=>s+v,0):null;
      for(const [i,metric] of ['W1','W2','W3','W4','4W'].entries()){
        const prediction=i<4?weeks[i][1]:total;
        entries['滚动平销/'+metric]={prediction,series:weeks,reason:prediction===null?reason:''};
      }
    }
    return entries;
  }
  // Keep the exact production calculation for A and for the preceding anchor.
  // With retention 50%, +20% becomes +20%, +10%, +5%, +2.5%.
  function trendShape(ratio,dailyRatio,days,retention=100){
    if(retention===100||days<0)return Math.pow(dailyRatio,days);
    if(retention===0)return 1;
    let value=1,change=ratio-1;
    for(let remaining=days;remaining>0;remaining-=7){
      value*=Math.pow(1+change,Math.min(7,remaining)/7);
      change*=retention/100;
    }
    return value;
  }

  // The production horizon for level and trend is still 14 days. Only the
  // mix uses all validated days (including a partial first week).
  function ownWeight(days, weeks, elapsed, blendWeeks=2){
    if(blendWeeks===2)return Math.min((days||weeks*7)/14,1);
    return Math.min((days?elapsed:weeks*7)/(7*blendWeeks),1);
  }

  function chunkReader(size,load){
    const chunks=new Map();
    return async(name,index)=>{
      const part=Math.floor(index/size),key=name+'-'+part;
      try{
        if(!chunks.has(key)){
          const task=load(name,part);
          chunks.set(key,task);
          task.catch(()=>chunks.delete(key));
          if(chunks.size>64)chunks.delete(chunks.keys().next().value);
        }
        const record=(await chunks.get(key))[index%size];
        if(record===undefined)throw Error('批次记录缺失');
        return record;
      }catch(cause){
        throw Object.assign(Error('回测输入分块读取失败 '+key+': '+cause.message),{inputChunk:true});
      }
    };
  }

  function create(bundle){
    const memory=new Map(),models=new Map(),schemas=new Map();
    const rankings=new Map();
    function memo(fn){
      const values=new Map();
      return (a,b)=>{
        const k=JSON.stringify([a,b]);
        if(!values.has(k))values.set(k,fn(a,b));
        return values.get(k);
      };
    }
    function ranker(point,config,includeSmall){
      const key=pointKey(point);
      const calendar=JSON.stringify(['workday','weekend','holiday'].map((k,i)=>config.calendar?.[k]??[1,1.15,1.3][i]));
      return (task,history,compute,target)=>{
        const group=task==='small.daily'&&config.scoring!=='previous'?task:
          task.startsWith('small.')&&task!=='small.hourly'?'small':task;
        const upstream=includeSmall&&task.startsWith('launch.')?
          [target?.small,target?.smallEstimated,config.cumulative,config.scores?.small,config.scores?.['small.daily'],config.scores?.['small.hourly']]:null;
        const k=JSON.stringify([key,task,config.scoring||'current',calendar,config.scores?.[group],upstream]);
        const prior=rankings.get(k);
        if(prior)return prior.map(([i,eligible,score])=>({item:history[i],eligible,score}));
        const ranked=compute();
        const indexes=ranked.map(row=>[history.indexOf(row.item),row.eligible,row.score]);
        if(indexes.every(([i])=>i>=0))rankings.set(k,indexes);
        if(rankings.size>18000)rankings.delete(rankings.keys().next().value);
        return ranked;
      };
    }
    async function load(id){
      if(!memory.has(id)){
        const decoded=(async()=>{
          const encoded=bundle.read?await bundle.read('pool',id):bundle.pool[id];
          const bytes=Uint8Array.from(atob(encoded),c=>c.charCodeAt(0));
          const stream=new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
          return new Response(stream).json();
        })();
        memory.set(id,decoded);
        decoded.catch(()=>memory.delete(id));
        if(memory.size>1400)memory.delete(memory.keys().next().value);
      }
      return memory.get(id);
    }
    async function calculate(row,config){
      const index=bundle?.points[dateKey(row)];
      const snapshot=Number.isInteger(index)?await bundle.read('points',index):index;
      if(!snapshot||row.skip)throw Error(row.skip||'缺少该截点的回放输入');
      const {stage,model,asOf,cutoff,hourEnd}=row;
      const input={target:{}};
      await Promise.all(Object.entries(snapshot).map(async ([key,index])=>{
        input[key]=Array.isArray(index)?await Promise.all(index.map(load)):await load(index);
      }));
      const target=(stage==='steady'?input.steady_targets:[])?.find(t=>t.name===model)||input.targets?.find(t=>t.name===model);
      if(!target)throw Error('截点无可用预测对象');
      input.small_order_history=(input.small_order_history||[]).filter(item=>
        item.model===model||item.generation===model||(item.small_end_date&&item.small_end_date<asOf&&item.total_complete));
      const owner={id:'replay',name:target.primary_generation||target.name,type:'generation',modules:['sales_forecast']};
      const stamp=asOf+'T'+(Number.isInteger(hourEnd)?String(hourEnd).padStart(2,'0')+':59:59':'00:00:00');
      const data={app_mode:'forecast',subjects:[owner],meta:{generated_at:stamp},
        config:{score_weights:input.score_weights,forecast_as_of_date:asOf,module_labels:{sales_forecast:'销量预测'}}};
      const mix=(config.cumulative??50)/100;
      if(!models.has(mix))models.set(mix,mathFor(mix));
      // Some launch campaigns overlap reservations. The launch parameter
      // method must then consume the reservation forecast visible at that cutoff.
      const includeSmall=stage==='small'||(stage==='launch'&&target.has_small!==false&&target.small_end_date>=asOf);
      const isolated={ForecastMath:models.get(mix),memo,ranks:ranker(row,config,includeSmall),
        addEventListener(){},removeEventListener(){}};
      if(row.preOpen){
        const field=stage==='small'?'smallStage':'launchStage';
        const original=isolated.ForecastMath[field];
        isolated.ForecastMath={...isolated.ForecastMath,[field]:target=>original(target,cutoff)};
      }
      const point={stage,model,asOf,cutoff,hourEnd,includeSmall,hasSmall:target.has_small!==false};
      const doc=document.implementation.createHTMLDocument();
      const workspace=structuredClone(input);
      if(stage==='small')workspace.tasks=[];
      const root=evaluateWorkspace(doc,data,workspace,point,config,schemas,isolated);
      return extract(root,point);
    }
    return {calculate,schemas};
  }
  return {create,chunkReader,trendShape,dateKey,metricKey,pointKey,ownWeight};
})();
