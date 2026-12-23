// The report owns all trial values. The original rows always remain read-only.
const ComparisonLab=(()=>{
  'use strict';
  const codes=['A','B','C'],inks=['#667894','#2859f5','#c17714'];
  const rules={
    launch:{current:'现行评分',previousLaunch:'上版首销评分',fixedEarly:'固定 D1/D2 权重',
      levels:'上版 · 累计比例＋近期环比',adaptive:'上版 · 累计比例渐入'},
    small:{current:'现行评分',previous:'原小订评分'}
  };
  function preset(stage,i){
    if(stage==='launch'&&i===1)return {scoring:'previousLaunch'};
    if(stage==='small'&&i===2)return {scoring:'previous'};
    return stage==='launch'&&i===2?{scoring:'fixedEarly'}:{};
  }
  const trialLabel=(stage,cfg)=>rules[stage]?.[cfg?.scoring]||'试算';
  const number=Number.isFinite;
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
  function create({data,rows,el,escape,num,pct,delta,accuracy,render,partial,openSection,integrated,fleet,focusModel=''}){
    const {pointKey,metricKey,dateKey}=ComparisonReplay;
    const replay=ComparisonReplay.create(data.inputs);
    const states={},jobs=new Map(),cache=new Map(),pending=new Map();
    const label=stage=>data.stages[stage];
    const storageKey='forecast-lab-v3/'+data.inputs?.key+'/'+rows[0]?.params;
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
          singles,singleActive:null,scored:[null,new Set(),new Set()],active:0,selected:null,common:stored?.common??true};
      }
      return states[stage];
    }
    const store=()=>{
      try{sessionStorage.setItem(storageKey,JSON.stringify({...initial,...Object.fromEntries(
        Object.entries(states).map(([k,{configs,drafts,singles,common}])=>[k,{configs,drafts,singles,common}]))}))}catch{}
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
      if(r.mismatch)return {...r,prediction:null,error:null,reason:r.check};
      if(!i||r.skip)return r;
      const entry=item(r,i),q=entry?.prediction??null;
      return {...r,prediction:q,error:number(q)&&number(r.actual)?q-r.actual:null,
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
          if(JSON.stringify(config)!==JSON.stringify(saved))continue;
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
    const dot=i=>'<i class="plan-dot" style="--ink-plan:'+inks[i]+'"></i>'+codes[i];
    let focusRow=null,cohort=[],chartToken=0;
    function choose(list,columns,lookup,groups,methods){
      const s=current();
      const all=columns.map(c=>groups.flatMap(g=>methods.map(m=>lookup(g,c,m).row).filter(Boolean)));
      // Single-car navigation can land outside the previous brand or year.
      if(fleet?.filtered()&&(!all.some(group=>group.some(fleet.visible))||
        all.some(group=>group.some(r=>r.id===s.selected&&!fleet.visible(r)))))fleet.clear();
      const matrix=fleet?.filtered()?all.map(group=>group.filter(fleet.visible)):all;
      let col=matrix.findIndex((group,j)=>columns[j].label===s.column&&group.some(r=>r.id===s.selected));
      if(col<0)col=matrix.findIndex(group=>group.some(r=>r.id===s.selected));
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
        ||cohort.find(r=>number(r.prediction))||cohort.find(r=>!r.skip)||cohort[0]||list[0];
      s.selected=focusRow?.id;
      if(focusRow)cohort=cohort.filter(r=>r.method===focusRow.method);
      s.column=columns[col]?.label||'';
      fleet?.select(columns,all,focusRow?.method,s.column);
    }
    function toolbar(){
      const s=current(),ids=enabled(s);
      const model=el('model')?.value||'';
      const waiting=(r,i)=>i&&!r.skip&&!r.mismatch&&!get(r,i);
      const complete=i=>!cohort.some(r=>waiting(r,i));
      const common=ids.length>=2&&s.common;
      const shared=common?paired(cohort,ids,amount):null;
      const stats=ids.map(i=>shared||paired(cohort,i?[0,i]:[0],amount));
      const plans=common?ids:s.active?[0,s.active]:[0];
      const overview=fleet?.html({plans,active:s.active,amount,model,codes,inks,waiting})||'';
      const status=diagnostics(cohort,ids,amount,previous,references);
      const mismatch=rows.filter(r=>r.stage===visible()&&r.mismatch).length;
      const stability=[];
      const summary=codes.map((code,i)=>{
        const stat=stats[ids.indexOf(i)];
        const name=trialLabel(visible(),s.configs[i]||s.drafts[i]||preset(visible(),i));
        if(!stat)return '<button data-config="'+i+'" data-config-scope="global" class="add-plan">＋ 添加方案 '+code+
          (s.drafts[i]?' · 草稿':name!=='试算'?' · '+name:'')+'</button>';
        const index=common?ids.indexOf(i):(i?1:0),v=stat.values[index],check=stat.checks[index];
        const {produced,total,changed,comparable}=status[ids.indexOf(i)];
        const base=stat.values[0].accuracy;
        const change=i&&number(v.accuracy)&&number(base)?Math.round((v.accuracy-base)*10)/10:null;
        if(i)stability.push('方案 '+code+'　'+((common?!ids.every(complete):!complete(i))?'试算未完成':check.stable||'样本不足'));
        const recent=stat.recentN?'最近 '+stat.recentN+' 个活动 <span>'+pct(check.recent)+'</span>':'';
        const outcomes='<span>改善 '+check.win+'</span><span>持平 '+check.tie+'</span><span>恶化 '+check.loss+'</span>';
        const scope=i&&!common?'<span class="same-base">同批 A '+pct(base)+'</span> ':'';
        const coverage=complete(i)&&total?pct(produced*100/total)+' ('+produced+'/'+total+')':'—';
        const switches=focusRow&&isClose(focusRow)&&focusRow.day>1?
          '<small>较前日换车 '+(comparable?pct(changed*100/comparable)+' ('+changed+'/'+comparable+')':'—')+'</small>':'';
        return '<button data-plan="'+i+'" aria-pressed="'+(s.active===i)+'"><span>'+dot(i)+' '+(i?name:'现行')+'</span>'+
          '<b>'+pct(v.accuracy)+'</b>'+(change===null?'':'<span class="plan-delta">'+(change>0?'+':'')+change+' 个百分点</span>')+
          '<small>'+scope+'<span>可比 '+stat.count+'/'+cohort.length+'</span>'+(!complete(i)?' · 未算完':'')+'</small>'+
          '<small class="plan-counts"><span>总量准确率 '+pct(check.totalAccuracy)+'</span><span>净偏差 '+delta(v.bias)+' 台</span></small>'+
          '<small class="plan-counts"><span>实绩 '+num(stat.count?stat.total:null)+' 台</span><span>预测 '+num(stat.count?stat.total+v.bias:null)+' 台</span><span>WAPE '+pct(check.wape)+'</span></small>'+
          '<small>出数率 '+coverage+'</small>'+switches+
          (i&&stat.count?'<small class="plan-counts">'+outcomes+'</small><small>'+recent+'</small>':'')+'</button>';
      }).join('');
      const switcher=ids.length>1?'<button data-common aria-pressed="'+common+'">'+(ids.length===3?'三':'两')+'方案同样本</button>':'';
      const shortcut=rules[visible()]&&data.inputs&&ids.length===1&&!s.drafts.some(Boolean)
        ?'<button class="main" data-compare>对比评分规则</button>':'';
      return '<div class="comparison-tools"><div><strong>'+escape(fleet?.caption(model)||'整体')+' · 销量加权准确率</strong>　<span class="muted">'+escape(s.column)+' · '+
        escape(focusRow?.method)+(common?(ids.length===3?' · 三方共同样本':' · 两方共同样本'):ids.length>1?' · 分别与 A 配对':'')+(ids.every(complete)?'':' · 仅已试算样本')+'</span></div><div class="run-controls">'+
        shortcut+switcher+'<button data-config="'+(s.active||1)+'" data-config-scope="global">调整方案参数</button>'+
        (ids.length>1?'<button data-run="quick">快速试算</button><button data-run="full" class="main">完整回测</button>':'')+
        '</div></div><div class="plan-row'+(ids.length===2?' two-plans':'')+'">'+summary+'</div>'+
        (mismatch?'<p class="high">本阶段方案 A 核对异常，已从对比中排除 '+mismatch+' 条</p>':'')+
        (stability.length?'<details class="stability"><summary>改善稳定性</summary><p>逐个剔除活动后与 A 比较 WAPE　<span>'+stability.join('　·　')+'</span></p></details>':'')+
        '<div id="job-status" role="status"></div>'+overview;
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
        line.firstChild.textContent='方案 '+codes[j.i]+' · '+j.name+'　'+j.done+' / '+j.total+' 个时点'+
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
      const stability=el('results').querySelector('.stability span');
      if(stability)stability.textContent=fresh.querySelector('.stability span').textContent;
      const existing=el('results').querySelector('.plan-row').children;
      Array.from(fresh.querySelector('.plan-row').children).forEach((button,i)=>{
        if(button.hasAttribute('data-plan'))existing[i].innerHTML=button.innerHTML;
      });
      block.firstElementChild.replaceWith(fresh.querySelector('.comparison-tools').firstElementChild);
      const panel=el('results').querySelector('.fleet'),replacement=fresh.querySelector('.fleet');
      if(panel&&replacement)preserveScroll(()=>panel.replaceWith(replacement));
    }
    function redraw(record){
      if(el('results').querySelector('.comparison-tools'))preserveScroll(()=>render(record));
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
        (s.singles[i]??={})[pointKey(selected)]=drafts[i];
        if(integrated)s.singleActive=i;
        store();detail();
        if(integrated)openSection?.('single');
        else el('single')?.scrollIntoView({block:'nearest'});
        return;
      }
      if(!config||i===0)return;
      const previous=jobs.get(id);
      if(previous)previous.cancelled=true;
      s.active=i;s.singleActive=null;
      const extra=new Set();
      if(scope==='rules')for(const r of cohort){
        extra.add(r.label);
        if(isClose(r)&&r.day>1)extra.add('D'+(r.day-1)+' 收盘');
      }
      const list=rows.filter(r=>r.stage===stage&&(scope==='full'||
        (scope==='rules'?isScoringPoint(r)||extra.has(r.label):isQuick(r))));
      const unique=new Map(list.filter(r=>!r.skip).map(r=>[pointKey(r),r]));
      const priority=r=>r.label===selected.label?0:r.model===selected.model?1:2;
      const items=[...unique.values()].sort((a,b)=>priority(a)-priority(b));
      const job={i,stage,name:{rules:'评分对比 · 关键时点',quick:'关键时点',full:'完整回测'}[scope],total:items.length,done:0,missing:0};
      jobs.set(id,job);
      const start=performance.now();
      redraw();
      (async()=>{
        let last=start,lastDraw=start;
        for(const r of items){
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
          if(visible()===stage&&s.active===i&&performance.now()-lastDraw>2900){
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
      const plot=host.querySelector('.plot'),readout=host.querySelector('.readout');
      let pos=0;
      function draw(){
        const singleView=document.body.classList.contains('section-single');
        const w=plot.clientWidth,h=singleView?310:202,end=w-22,bottom=h-29;
        if(w<=0)return;
        const span=Math.max(1,Math.max(...allValues)-Math.min(...allValues));
        const scale=10**Math.floor(Math.log10(span/4));
        const step=Math.max(1,[1,2,2.5,5,10].find(n=>n*scale>=span/4)*scale);
        const low=Math.max(0,Math.floor(Math.min(...allValues)/step)*step);
        const top=Math.max(low+step,Math.ceil(Math.max(...allValues)/step)*step);
        const left=Math.max(39,num(top).length*7+11);
        const x=n=>labels.length===1?(end+left)/2:left+n*(end-left)/(labels.length-1);
        const y=n=>bottom-(n-low)*(bottom-12)/(top-low);
        const count=Math.max(2,Math.min(labels.length,Math.floor((end-left)/56)));
        let svg='';
        for(let q=low;q<=top;q+=step){
          svg+='<path d="M'+left+' '+y(q)+'H'+end+'" stroke="var(--line)" stroke-dasharray="3 3"/><text x="'+(left-7)+'" y="'+(y(q)+4)+'" text-anchor="end">'+num(q)+'</text>';
        }
        for(const n of new Set(Array.from({length:count},(_,i)=>Math.round(i*(labels.length-1)/(count-1))))){
          svg+='<text x="'+x(n)+'" y="'+(h-8)+'" text-anchor="middle">'+labels[n]+'</text>';
        }
        values.forEach((a,i)=>{
          const d=a.map((v,n)=>number(v)?((number(a[n-1])?'L':'M')+x(n)+' '+y(v)):'').join('');
          svg+='<path d="'+d+'" stroke="'+palette[i]+'" fill="none" stroke-width="'+(i?2:2.7)+'" '+(i===1?'stroke-dasharray="5 3"':'')+'/>';
          a.forEach((v,n)=>{if(number(v)&&(labels.length<=20||!number(a[n-1])||!number(a[n+1])))svg+='<circle cx="'+x(n)+'" cy="'+y(v)+'" r="2.8" fill="'+palette[i]+'"/>'});
        });
        plot.innerHTML='<svg tabindex="0" role="img" aria-label="实绩与方案预测量，'+labels[0]+' 至 '+labels.at(-1)+'" width="100%" height="'+h+'" fill="var(--muted)" font-size="11">'+svg+'<path class="cursor" stroke="var(--primary)" stroke-width="1.5" stroke-dasharray="4 3" opacity=".8"/><g class="hover-dots"></g></svg>';
        function show(n){
          pos=Math.max(0,Math.min(n,labels.length-1));
          const cx=x(pos);
          plot.querySelector('.cursor').setAttribute('d','M'+cx+' 8V'+bottom);
          const dots=values.map((a,i)=>number(a[pos])?'<circle cx="'+cx+'" cy="'+y(a[pos])+'" r="4.5" fill="var(--card)" stroke="'+palette[i]+'" stroke-width="2.2"/>':'').join('');
          plot.querySelector('.hover-dots').innerHTML=dots;
          const actualVal=values[0][pos];
          const parts=titles.map((t,i)=>{
            const v=values[i][pos];
            if(i===0||!number(actualVal)||!number(v))return t+' '+num(v);
            return t+' '+num(v)+'（偏差 '+delta(v-actualVal)+' 台）';
          });
          readout.textContent=labels[pos]+'　'+parts.join('　');
        }
        plot.onpointermove=e=>show(Math.round((e.clientX-plot.getBoundingClientRect().left-left)*(labels.length-1)/Math.max(1,end-left)));
        plot.onkeydown=e=>{if(['ArrowLeft','ArrowRight'].includes(e.key)){e.preventDefault();show(pos+(e.key==='ArrowLeft'?-1:1))}};
        show(pos);
      }
      observer?.disconnect();
      observer=new ResizeObserver(draw);observer.observe(plot);
      draw();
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
      const bar=el('selected-car-bar');
      if(bar){
        const curAcc=accuracy({...r,prediction:amount(r,s.active)});
        const curBias=settled&&number(amount(r,s.active))?amount(r,s.active)-r.actual:null;
        bar.innerHTML='<span>当前选中：<strong>'+escape(r.model)+'</strong> · '+escape(ts)+' · '+escape(r.method)+
          (curAcc==null?'':' · 准确率 <strong>'+pct(curAcc)+'</strong>')+
          (curBias==null?'':' · 偏差 <strong>'+delta(curBias)+' 台</strong>')+'</span>'+
          '<button type="button" class="main" data-open-section="single">查看单车方案对比 →</button>';
      }
      const metricRows=rows.filter(v=>v.stage===r.stage&&v.metric===r.metric);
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
      const carMethods=(integrated?production[r.stage]||[]:[]).filter(m=>metricRows.some(v=>(v.activity||v.model)===activeCarKey&&v.method===m));
      const cutoffs=metricRows.filter(v=>(v.activity||v.model)===activeCarKey&&v.method===r.method)
        .sort((a,b)=>(a.cutoff||'').localeCompare(b.cutoff||'')||(a.day??0)-(b.day??0));
      const cutoffAccuracy=c=>{
        const trial=preview(s,active,c);
        const prediction=trial?cache.get(address(c,trial))?.[metricKey(c)]?.prediction:amount(c,active);
        return pct(accuracy({...c,prediction}));
      };
      const accTone=score=>score==null?'missing':score>=95?'best':score>=85?'good':score>=70?'fair':score>=50?'poor':'crit';
      const workbenchControls=integrated?
        '<div class="single-workbench-bar">'+
          '<div class="single-nav-controls">'+
            '<button type="button" data-car-step="-1" title="上一款">‹ 上一款</button>'+
            '<select data-single-car aria-label="切换车型">'+carList.map(c=>'<option value="'+escape(c.key)+'"'+(c.key===activeCarKey?' selected':'')+'>'+escape(c.model)+'</option>').join('')+'</select>'+
            '<button type="button" data-car-step="1" title="下一款">下一款 ›</button>'+
            (carMethods.length>1?'<div class="measure single-methods" role="group" aria-label="预测方法">'+carMethods.map(m=>'<button type="button" data-single-method="'+escape(m)+'" aria-pressed="'+(m===r.method)+'">'+escape(m)+'</button>').join('')+'</div>':'')+
          '</div>'+
          '<div class="single-actions">'+
            '<button type="button" data-config="'+(active||1)+'" data-config-scope="single">单车调参试算</button>'+
            '<button type="button" data-entry="'+escape(r.id)+'" class="main">原始回放</button>'+
          '</div>'+
        '</div>'+
        (cutoffs.length>1?'<div class="cutoff-row"><span class="cutoff-label">切换截点</span><div class="cutoff-strip">'+
          cutoffs.map(c=>{
            return '<button type="button" class="cutoff-pill" data-single-entry="'+escape(c.id)+'" aria-pressed="'+(c.id===r.id)+'">'+
              '<strong>'+escape(c.label)+'</strong><span>'+cutoffAccuracy(c)+'</span></button>';
          }).join('')+'</div></div>':''):'';
      host.innerHTML='<h2 class="heat-title">单车方案对比<small>'+escape(r.model)+'　'+escape(ts)+'　'+escape(r.method)+'</small>'+
        (integrated?'':'<div class="single-actions"><button data-entry="'+escape(r.id)+'">原始回放</button></div>')+'</h2>'+
        workbenchControls+
        '<div class="single-grid">'+
        '<div><div class="actual-total">'+escape(data.metrics[r.metric])+' · 实绩　<b>'+(!settled?(r.pending?'待结算':'缺实绩'):num(r.actual)+' 台')+
        '</b></div><div id="plan-table"></div><p id="plan-note" class="muted"></p></div>'+
        '<div id="plan-curve"><p class="muted">正在读取同一截点的预测曲线…</p></div></div>';
      revealCutoff();
      const table=()=>{
        // The same iframe can switch from the overview without re-rendering this panel.
        if(integrated){
          const baseScore=accuracy({...r,prediction:amount(r,0)});
          const cards='<div class="single-kpi-card actual"><span>'+escape(data.metrics[r.metric])+' · 实绩总量</span><strong>'+(!settled?(r.pending?'待结算':'缺实绩'):num(r.actual)+' <small>台</small>')+'</strong><em>'+escape(ts)+' · '+escape(r.method)+'</em></div>'+
            codes.map((code,i)=>{
              if(!configs[i])return '<button type="button" class="single-kpi-card add" data-config="'+i+
                '" data-config-scope="single">＋ 添加方案 '+code+'</button>';
              const q=!i?amount(r,0):local(i)?.[metricKey(r)]?.prediction;
              const score=accuracy({...r,prediction:q});
              const biasVal=settled&&number(q)?q-r.actual:null;
              const pp=i&&number(score)&&number(baseScore)?Math.round((score-baseScore)*10)/10:null;
              return '<button type="button" class="single-kpi-card plan'+(i===active?' current':'')+'" aria-pressed="'+(i===active)+'" data-plan="'+i+'">'+
                '<div class="kpi-top"><span>'+dot(i)+(isTrial(i)?' · 单车':' · '+(i?trialLabel(r.stage,configs[i]):'现行'))+'</span>'+
                '<em class="acc-pill '+accTone(score)+'">'+(!i||r.skip||local(i)?pct(score):'试算中')+'</em></div>'+
                '<strong>'+(!i||r.skip||local(i)?num(q):'试算中')+' <small>台</small></strong>'+
                '<em class="kpi-bias">偏差 '+delta(biasVal)+' 台'+(pp===null?'':' · '+(pp>=0?'+':'')+pp+'pp')+'</em></button>';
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
        el('plan-table').textContent='原回放 '+num(r.prediction)+' 台 · A 复算 '+num(r.baseline)+' 台';
        el('plan-note').textContent=r.check+'，已排除该记录';
        el('plan-curve').replaceChildren();
        return;
      }
      table();
      const index=data.curves?.[r.activity];
      const curveTask=data.read&&Number.isInteger(index)?data.read('curves',index).catch(()=>null):index;
      const results=await Promise.all(ids.map(i=>calculate(r,configs[i],true)));
      const curve=await curveTask;
      if(token!==chartToken||!host.isConnected)return;
      table();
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
    }
    const groupLabels={
      small:'小订累计完成度','small.daily':'小订到天基础曲线','small.hourly':'D1 分时参考车',steady:'平销参考车',
      'launch.hourly':'D1 分时参考车','launch.small_progress':'小转大进度','launch.direct_progress':'直接大定进度',
      'launch.conversion':'小订转化率','launch.direct_share':'直接大定占比','launch.lock':'大定到锁单率',
      'launch.daily':'到天分配','launch.daily_slope':'到天斜率'
    };
    const editor=el('parameters');
    let tab=1,drafts,blocked='',editorScope='global';
    const fields=(config,stage)=>{
      const input=(name,title,v,min,max,step=1)=>'<label>'+escape(title)+'<input name="'+escape(name)+'" type="number" min="'+min+'" max="'+max+'" step="'+step+'" required value="'+escape(v)+'"></label>';
      const scores=[...replay.schemas].filter(([k])=>k.split('.')[0]===stage&&groupLabels[k]);
      const options=rules[stage];
      const scoring=options?'<label>参考车评分规则<select name="scoring">'+Object.entries(options).map(([key,title])=>
        '<option value="'+key+'" '+(config.scoring===key?'selected':'')+'>'+title+'</option>').join('')+'</select></label>':'';
      return scoring+'<label class="mode">参考车配比<select name="auto"><option value="auto">现行自动（70/30 或 80/20）</option><option value="fixed" '+(number(config.main)?'selected':'')+'>固定主辅权重</option></select></label>'+
        '<div class="field-pair" id="pair">'+input('main','主参考（%）',config.main??70,0,100)+'<label>辅助参考（%）<output></output></label></div>'+
        (stage==='small'?input('cumulative','D1 分时累计权重（%），其余取近 3 小时',config.cumulative??50,0,100):'')+
        (stage==='steady'?input('blendWeeks','本车实绩权重升至 100% 的周数',config.blendWeeks??2,1,13):'')+
        (stage==='steady'?input('trend','趋势延续系数（%）',config.trend??100,0,100):'')+
        '<h3>日历系数</h3><div class="calendar">'+[['workday','工作日',1],['weekend','周末',1.15],['holiday','节假日',1.3]].map(
          ([k,t,v])=>input(k,t,config.calendar?.[k]??v,.01,5,.01)).join('')+'</div>'+
        (scores.length?'<h3>基础评分权重（按比例归一）</h3>':'')+scores.map(([k,{defaults,labels}])=>
          '<details data-group="'+escape(k)+'"><summary>'+escape(groupLabels[k])+'</summary><div class="field-pair">'+
          Object.keys(defaults).map(key=>input(k+'/'+key,labels[key]||key,config.scores?.[k]?.[key]??Math.round(defaults[key]*100000)/1000,0,1000,'any')).join('')+
          '</div></details>').join('');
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
      if(editorScope!=='single')current().drafts[tab]=config;
      return true;
    }
    function drawEditor(){
      const stage=visible();
      const singleMode=integrated && editorScope==='single';
      const removable=singleMode?preview(current(),tab,focusRow):current().configs[tab]||current().drafts[tab];
      const heading=integrated ? (singleMode ? '单车调参 · '+focusRow.model : label(stage)+' · 调整全局方案参数') : label(stage)+' · 调整参数';
      const banner=integrated ? (singleMode
        ? '<div class="drawer-scope-banner single">作用范围：仅当前截点（'+escape(focusRow.model)+' · '+escape(focusRow.label)+' · '+escape(focusRow.method)+'），秒级刷新本车曲线，不影响全局方案</div>'
        : '<div class="drawer-scope-banner global">作用范围：全部活动 · 试算结果将更新「整体回测」热力图与方案 A/B/C 总览</div>') : '';
      const actions=integrated ? (singleMode
        ? '<button type="submit" value="quick">推广至全车型试算</button><button type="submit" value="single" class="main">应用到此单车</button>'
        : '<button type="submit" value="full">完整回测（全时点）</button><button type="submit" value="quick" class="main">快速试算（关键时点）</button>')
        : '<button type="submit" value="single">仅此单车</button><button type="submit" value="quick" class="main">快速试算</button><button type="submit" value="full">完整回测</button>';
      editor.innerHTML='<form><div class="drawer-title"><h2 id="editTitle">'+escape(heading)+'</h2><button type="button" data-dismiss>关闭</button></div>'+
        '<div class="measure"><button type="button" data-trial="1" aria-pressed="'+(tab===1)+'">方案 B</button>'+
        '<button type="button" data-trial="2" aria-pressed="'+(tab===2)+'">方案 C</button></div>'+
        '<div class="drawer-content">'+banner+fields(drafts[tab],stage)+'</div>'+
        '<div class="drawer-end"><p role="alert" class="high"></p><div class="comparison-tools"><button type="button" data-default>恢复现行参数</button>'+
        (removable?'<button type="button" data-drop>移除方案 '+codes[tab]+'</button>':'')+'</div>'+
        '<p class="muted">'+escape(focusRow.model)+' · '+escape(focusRow.label)+'　|　快速试算 '+(stage==='steady'?'W1–W4':'D1、3、7、14、21、28')+'</p>'+
        '<div class="run-controls">'+actions+'</div></div></form>';
      const form=editor.querySelector('form');
      const updateGroupBadges=()=>{
        for(const group of form.querySelectorAll('details[data-group]')){
          const k=group.dataset.group,schema=replay.schemas.get(k);
          if(!schema)continue;
          const {defaults}=schema;
          let changed=0;
          for(const key of Object.keys(defaults)){
            const input=form.elements[k+'/'+key];
            if(!input)continue;
            const baselineVal=Math.round(defaults[key]*100000)/1000;
            if(Number(input.value)!==baselineVal)changed++;
          }
          const summary=group.querySelector('summary');
          let badge=summary?.querySelector('.drawer-changed-badge');
          if(changed>0){
            group.dataset.modified='true';
            if(!badge&&summary){
              badge=document.createElement('span');
              badge.className='drawer-changed-badge';
              summary.append(badge);
            }
            if(badge)badge.textContent='已改 '+changed+' 项';
          }else{
            delete group.dataset.modified;
            badge?.remove();
          }
        }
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
      };
      form.oninput=ratio;ratio();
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
        const s=current(),scope=e.submitter?.value||'single';
        if(scope!=='single'){
          if(version(visible(),s.configs[tab])!==version(visible(),drafts[tab]))s.scored[tab].clear();
          s.configs[tab]=s.drafts[tab]=drafts[tab];
          if(editorScope==='single'||!integrated)removePreview(s,tab,focusRow);
        }
        editor.close();store();run(tab,scope);
      };
    }
    editor.onclick=e=>{
      const d=e.target.dataset;
      if('dismiss' in d)editor.close();
      if('trial' in d&&readDraft()){store();tab=+d.trial;drawEditor()}
      if('default' in d){drafts[tab]={};drawEditor()}
      if('drop' in d){
        const s=current();
        if(editorScope==='single'){
          removePreview(s,tab,focusRow);
          if(tab===s.singleActive)s.singleActive=null;
          store();editor.close();detail();return;
        }
        const j=jobs.get(visible()+tab);
        if(j)j.cancelled=true;
        jobs.delete(visible()+tab);
        s.drafts[tab]=null;s.scored[tab].clear();
        if(!integrated)s.singles[tab]=null;
        s.configs[tab]=null;if(tab===s.active)s.active=0;store();editor.close();redraw();
      }
    };
    async function edit(i,scope='global'){
      tab=i;
      editorScope=scope==='single'?'single':'global';
      const s=current();
      drafts=s.configs.map((c,i)=>{
        const draft=editorScope==='single'?preview(s,i,focusRow):s.drafts[i];
        return structuredClone(draft||c||preset(visible(),i));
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
        blocked=skipped?(focusRow.skip||'本阶段暂无可回放截点'):'本批次缺少可还原的方案输入，请更新报告。';
      }
      drawEditor();
    }
    el('results').addEventListener('change',e=>{
      if(e.target.matches('[data-single-car]')){
        const key=e.target.value;
        const metricRows=rows.filter(v=>v.stage===visible()&&v.metric===el('metric').value&&(v.activity||v.model)===key);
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
      if(fleet&&btn.closest('.fleet')){
        const pick=fleet.handle(btn);
        if(pick){s.selected=pick.id;s.column=pick.column}
        redraw();
        return;
      }
      if('config' in d)edit(+d.config,d.configScope||'global');
      if('carStep' in d&&focusRow){
        const metricRows=rows.filter(v=>v.stage===visible()&&v.metric===el('metric').value);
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
      if('singleMethod' in d&&focusRow){
        const key=focusRow.activity||focusRow.model;
        const group=rows.filter(v=>v.stage===visible()&&v.metric===el('metric').value&&(v.activity||v.model)===key&&v.method===d.singleMethod);
        const pick=group.find(v=>v.label===focusRow.label)||group[0];
        selectRecord(pick);
        return;
      }
      if('singleEntry' in d){
        selectRecord(byId.get(d.singleEntry));return;
      }
      if('compare' in d){
        const stage=visible();
        if(!focusRow||!rules[stage]||!data.inputs||enabled(s).length>1||s.drafts.some(Boolean))return;
        const trials=stage==='launch'?[1,2]:[2];
        for(const i of trials)s.configs[i]=preset(stage,i);
        s.common=true;
        // Prefer the paired parameter forecast when both methods are visible.
        if(stage==='launch'&&!el('method')?.value){
          const peer=byPoint.get(pointKey(focusRow))?.find(r=>r.method==='参数法'&&r.metric===focusRow.metric&&r.label===focusRow.label);
          if(peer)s.selected=peer.id;
        }
        store();
        for(const i of trials)run(i,'rules');
      }
      if('common' in d){s.common=!s.common;store();redraw()}
      if('plan' in d){
        const i=+d.plan;
        if(btn.closest('.single-kpi-grid')){
          s.singleActive=i;
          detail();
        }else if(s.configs[i]){
          s.active=i;s.singleActive=null;redraw();
        }
      }
      if('run' in d){
        for(const i of (s.active&&!s.common?[s.active]:enabled(s).slice(1)))run(i,d.run);
      }
      if('cancel' in d){const j=jobs.get(visible()+d.cancel);if(j)j.cancelled=true}
      if(btn.classList.contains('heat')){
        s.selected=d.entry;s.column=d.column;
        redraw();
        if(!integrated||!document.body.classList.contains('section-overview')){
          el('single')?.scrollIntoView({block:'nearest'});
        }
      }
    });
    return {project,choose,toolbar,revealCutoff,
      hasRecord:id=>byId.has(id),selectRecord:id=>selectRecord(byId.get(id)),
      selected:(r,column)=>current().selected===r.id&&current().column===column,
      after(){notify();detail()}};
  }
  return {create,relativeWeek,isQuick,isScoringPoint,paired,preset,diagnostics};
})();
if(typeof module==='object')module.exports=ComparisonLab;
