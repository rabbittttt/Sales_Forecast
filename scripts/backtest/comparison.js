// The report owns all trial values. The original rows always remain read-only.
const ComparisonLab=(()=>{
  'use strict';
  const codes=['A','B','C'],names=['现行','试算','试算'],inks=['#667894','#2859f5','#c17714'];
  const number=Number.isFinite;
  const quickDays=[1,3,7,14,21,28];
  const isQuick=r=>r.stage==='steady'?r.week<=4:r.hourEnd==null&&!r.hours&&quickDays.includes(r.day);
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
      checks.push({win,tie,loss,recent:accuracy(recentError,lastTotal),
        stable:!supported?null:benefit<=0?'未改善':gains.every(g=>benefit>g)?'均有改善':'依赖个别活动'});
    }
    return {count:sample.length,values,checks,recentN:recent.length};
  }
  function create({data,rows,el,escape,num,pct,delta,accuracy,render,partial}){
    const {pointKey,metricKey,dateKey}=ComparisonReplay;
    const replay=ComparisonReplay.create(data.inputs);
    const states={},jobs=new Map(),cache=new Map(),pending=new Map();
    const label=stage=>data.stages[stage];
    const storageKey='forecast-lab-v2/'+data.inputs?.key+'/'+rows[0]?.params;
    const saved=()=>{
      try{return JSON.parse(sessionStorage.getItem(storageKey))||{}}catch{return {}}
    };
    const initial=saved();
    function state(stage){
      if(!states[stage]){
        const stored=initial[stage];
        states[stage]={configs:[{},stored?.[1]||null,stored?.[2]||null],active:0,selected:null};
      }
      return states[stage];
    }
    const store=()=>{
      try{sessionStorage.setItem(storageKey,JSON.stringify({...initial,...Object.fromEntries(
        Object.entries(states).map(([k,v])=>[k,v.configs]))}))}catch{}
    };
    const current=()=>state(el('stage').value);
    // Persist point estimates only. Recreate curves on demand after a reload.
    function saveTotals(stage,i){
      const config=state(stage).configs[i];
      if(!config||!data.inputs)return;
      const totals=[];
      for(const r of rows){
        if(r.stage!==stage||r.skip)continue;
        const item=cache.get(address(r,config))?.[metricKey(r)];
        if(item)totals.push([r.id,item.prediction]);
      }
      try{sessionStorage.setItem(storageKey+'/'+stage+i,JSON.stringify([config,totals]))}catch{}
    }
    const enabled=s=>codes.map((_,i)=>i).filter(i=>s.configs[i]);
    const version=(stage,config)=>JSON.stringify([stage,config]);
    const address=(r,c)=>version(r.stage,c)+'/'+pointKey(r);
    const get=(r,i)=>cache.get(address(r,state(r.stage).configs[i]));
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
    const byPoint=new Map();
    for(const row of rows){
      const k=pointKey(row);
      if(!byPoint.has(k))byPoint.set(k,[]);
      byPoint.get(k).push(row);
    }
    function restoreTotals(){
      if(!data.inputs)return;
      const index=new Map(rows.map(r=>[r.id,r]));
      for(const stage of Object.keys(data.stages))for(const i of [1,2]){
        const config=state(stage).configs[i];
        if(!config)continue;
        try{
          const [saved,results]=JSON.parse(sessionStorage.getItem(storageKey+'/'+stage+i)||'[]');
          if(JSON.stringify(config)!==JSON.stringify(saved))continue;
          for(const [id,q] of results){
            const row=index.get(id);
            if(row?.stage!==stage||!(q===null||Number.isSafeInteger(q)&&q>=0))continue;
            const key=address(row,config);
            if(!cache.has(key))cache.set(key,{restored:true});
            cache.get(key)[metricKey(row)]={prediction:q};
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
      if(cache.has(key)&&(!curve||!cache.get(key).restored))return Promise.resolve(cache.get(key));
      if(pending.has(key))return pending.get(key);
      if(!curve&&!Object.keys(config).length&&!r.skip&&Object.hasOwn(r,'baseline')){
        const entries={restored:true};
        for(const t of byPoint.get(pointKey(r)))if(!t.skip)entries[metricKey(t)]={prediction:baseline(t),reason:t.reason};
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
      const matrix=columns.map(c=>groups.flatMap(g=>methods.map(m=>lookup(g,c,m).row).filter(Boolean)));
      let col=matrix.findIndex((group,j)=>columns[j].label===s.column&&group.some(r=>r.id===s.selected));
      if(col<0)col=matrix.findIndex(group=>group.some(r=>r.id===s.selected));
      if(col<0)col=matrix.findIndex((group,j)=>['D3 收盘','W1'].includes(columns[j].label)&&group.some(r=>number(r.prediction)));
      if(col<0)col=matrix.findIndex(group=>group.some(r=>number(r.prediction)));
      if(col<0)col=matrix.findIndex(group=>group.length);
      cohort=matrix[col]||[];
      focusRow=cohort.find(r=>r.id===s.selected)||cohort.find(r=>!r.pending&&number(r.prediction)&&number(r.actual))
        ||cohort.find(r=>number(r.prediction))||cohort.find(r=>!r.skip)||cohort[0]||list[0];
      s.selected=focusRow?.id;
      if(focusRow)cohort=cohort.filter(r=>r.method===focusRow.method);
      s.column=columns[col]?.label||'';
    }
    function toolbar(){
      const s=current(),ids=enabled(s);
      const stats=paired(cohort,ids,amount);
      const complete=ids.every(i=>!i||cohort.every(r=>r.skip||get(r,i)));
      const count=stats.count+' / '+cohort.length;
      const mismatch=rows.filter(r=>r.stage===visible()&&r.mismatch).length;
      const stability=ids.slice(1).map((i,n)=>'方案 '+codes[i]+'　'+
        (!complete?'试算未完成':stats.checks[n+1].stable||'样本不足')).join('　 · 　');
      const summary=codes.map((code,i)=>{
        const v=stats.values[ids.indexOf(i)];
        if(!v)return '<button data-config="'+i+'" class="add-plan">＋ 添加方案 '+code+'</button>';
        const check=stats.checks[ids.indexOf(i)];
        const change=i&&number(v.accuracy)&&number(stats.values[0].accuracy)?
          Math.round((v.accuracy-stats.values[0].accuracy)*10)/10:null;
        const recent=stats.recentN?'最近 '+stats.recentN+' 个活动 <span>'+pct(check.recent)+'</span>':'';
        const outcomes=i?'<span>改善 '+check.win+'</span><span>持平 '+check.tie+'</span><span>恶化 '+check.loss+'</span>':'基准 · '+stats.count+' 个活动';
        const done=i?cohort.filter(r=>r.skip||get(r,i)).length:cohort.length;
        return '<button data-plan="'+i+'" aria-pressed="'+(s.active===i)+'"><span>'+dot(i)+' '+names[i]+'</span>'+
          '<b>'+pct(v.accuracy)+'</b>'+(change===null?'':'<span class="plan-delta">'+(change>0?'+':'')+change+' 个百分点</span>')+
          '<small>净偏差 '+delta(v.bias)+' 台'+(done<cohort.length?' <span>已算 '+done+'/'+cohort.length+'</span>':'')+'</small>'+
          (ids.length>1&&stats.count?'<small class="plan-counts">'+outcomes+
            '</small><small>'+recent+'</small>':'')+'</button>';
      }).join('');
      return '<div class="comparison-tools"><div><strong>'+(complete?'整体准确率':'已试算样本准确率')+'</strong>　<span class="muted">'+escape(s.column)+' · '+
        escape(focusRow?.method)+' · 同批可比 '+count+' · 按实绩加权</span></div><div class="run-controls">'+
        '<button data-config="'+(s.active||1)+'">调整参数</button>'+
        (ids.length>1?'<button data-run="quick">快速试算</button><button data-run="full" class="main">完整回测</button>':'')+
        '</div></div><div class="plan-row">'+summary+'</div>'+
        (mismatch?'<p class="high">本阶段方案 A 核对异常，已从对比中排除 '+mismatch+' 条</p>':'')+
        (stability?'<details class="stability"><summary>改善稳定性</summary><p>逐个剔除活动后与 A 比较 WAPE　<span>'+stability+'</span></p></details>':'')+
        '<div id="job-status" role="status"></div>';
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
    }
    function redraw(){
      if(!el('results').querySelector('.comparison-tools'))return;
      const grid=el('results').querySelector('.heat-wrap');
      const offset=[grid?.scrollLeft||0,grid?.scrollTop||0];
      render();
      el('results').querySelector('.heat-wrap')?.scrollTo(...offset);
    }
    function run(i,scope){
      const selected=focusRow;
      if(!selected)return;
      const {stage}=selected,s=state(stage),id=stage+i,config=s.configs[i];
      if(!config||i===0)return;
      const previous=jobs.get(id);
      if(previous)previous.cancelled=true;
      s.active=i;
      const list=scope==='single'?[selected]:rows.filter(r=>r.stage===stage&&(scope==='full'||isQuick(r)));
      const unique=new Map(list.filter(r=>!r.skip).map(r=>[pointKey(r),r]));
      const priority=r=>r.label===selected.label?0:r.model===selected.model?1:2;
      const items=[...unique.values()].sort((a,b)=>priority(a)-priority(b));
      const job={i,stage,name:{single:'单车试算',quick:'关键时点',full:'完整回测'}[scope],total:items.length,done:0,missing:0};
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
    function chart(r,ids,lines){
      const steady=r.stage==='steady';
      let labels=[],actual=[];
      if(steady){
        const siblings=byPoint.get(pointKey(r));
        for(let n=0;n<4;n++){
          const truth=siblings.find(v=>v.metric==='W'+(1+n));
          labels.push('W'+(r.week+n));
          actual.push(truth&&!truth.pending?truth.actual:null);
        }
      }else{
        const all=data.curves?.[r.activity]?.[r.metric]||[];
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
      const host=el('plan-curve');
      if(!labels.length||!allValues.length){
        host.innerHTML='<p class="muted">暂无可比的'+(steady?'周锁单':'日订单')+'数据</p>';return;
      }
      host.innerHTML='<div class="curve-head"><strong>'+(steady?'每周锁单':r.stage==='small'?'每日小订':'每日'+escape(data.metrics[r.metric].replace('总','')))+'（台）</strong>'+
        '<div>'+titles.map((t,i)=>'<span><i style="--ink-plan:'+palette[i]+'"></i>'+t+'</span>').join('')+
        '</div></div><div class="plot"></div><div class="readout" aria-live="polite"></div>';
      const plot=host.querySelector('.plot'),readout=host.querySelector('.readout');
      let pos=0;
      function draw(){
        const w=plot.clientWidth,h=202,end=w-22,bottom=173;
        if(w<=0)return;
        const span=Math.max(1,Math.max(...allValues)-Math.min(...allValues));
        const scale=10**Math.floor(Math.log10(span/4));
        const step=Math.max(1,[1,2,2.5,5,10].find(n=>n*scale>=span/4)*scale);
        const low=Math.max(0,Math.floor(Math.min(...allValues)/step)*step);
        const top=Math.max(low+step,Math.ceil(Math.max(...allValues)/step)*step);
        const left=Math.max(39,num(top).length*7+11);
        const x=n=>labels.length===1?(end+left)/2:left+n*(end-left)/(labels.length-1);
        const y=n=>bottom-(n-low)*(bottom-12)/(top-low);
        const count=Math.max(2,Math.floor((end-left)/48));
        let svg='';
        for(let q=low;q<=top;q+=step){
          svg+='<path d="M'+left+' '+y(q)+'H'+end+'" stroke="var(--line)" stroke-dasharray="3 3"/><text x="'+(left-7)+'" y="'+(y(q)+4)+'" text-anchor="end">'+num(q)+'</text>';
        }
        for(const n of new Set(Array.from({length:count},(_,i)=>Math.round(i*(labels.length-1)/(count-1))))){
          svg+='<text x="'+x(n)+'" y="194" text-anchor="middle">'+labels[n]+'</text>';
        }
        values.forEach((a,i)=>{
          const d=a.map((v,n)=>number(v)?((number(a[n-1])?'L':'M')+x(n)+' '+y(v)):'').join('');
          svg+='<path d="'+d+'" stroke="'+palette[i]+'" fill="none" stroke-width="'+(i?2:2.7)+'" '+(i===1?'stroke-dasharray="5 3"':'')+'/>';
          a.forEach((v,n)=>{if(number(v)&&(labels.length<=20||!number(a[n-1])||!number(a[n+1])))svg+='<circle cx="'+x(n)+'" cy="'+y(v)+'" r="2.8" fill="'+palette[i]+'"/>'});
        });
        plot.innerHTML='<svg tabindex="0" role="img" aria-label="实绩与方案预测量，'+labels[0]+' 至 '+labels.at(-1)+'" width="100%" height="'+h+'" fill="var(--muted)" font-size="11">'+svg+'<path class="cursor" stroke="var(--muted)" opacity=".6"/></svg>';
        function show(n){
          pos=Math.max(0,Math.min(n,labels.length-1));
          plot.querySelector('.cursor').setAttribute('d','M'+x(pos)+' 8V'+bottom);
          readout.textContent=labels[pos]+'　'+titles.map((t,i)=>t+' '+num(values[i][pos])).join('　');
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
    async function detail(){
      const token=++chartToken,r=focusRow,host=el('single');
      observer?.disconnect();
      if(!r||!host)return;
      const s=state(r.stage),ids=enabled(s);
      const settled=!r.pending&&number(r.actual);
      const ts=r.stage==='steady'?r.label+' 起报 · '+r.asOf:r.label+' · '+r.cutoff;
      host.innerHTML='<h2 class="heat-title">单车方案对比<small>'+escape(r.model)+'　'+escape(ts)+'　'+escape(r.method)+'</small>'+
        '<button data-entry="'+escape(r.id)+'">原始回放</button></h2><div class="single-grid">'+
        '<div><div class="actual-total">'+escape(data.metrics[r.metric])+' · 实绩　<b>'+(!settled?(r.pending?'待结算':'缺实绩'):num(r.actual)+' 台')+
        '</b></div><div id="plan-table"></div><p id="plan-note" class="muted"></p></div>'+
        '<div id="plan-curve"><p class="muted">正在读取同一截点的预测曲线…</p></div></div>';
      const table=()=>{
        el('plan-table').innerHTML='<div class="scroll"><table><thead><tr><th>方案</th><th>预测量</th><th>偏差（台）</th><th>准确率</th></tr></thead><tbody>'+
          ids.map(i=>{
            const q=amount(r,i);
            return '<tr class="'+(i===s.active?'current':'')+'"><td>'+dot(i)+' '+names[i]+'</td><td>'+
              (!i||r.skip||get(r,i)?num(q):'试算中')+'</td><td>'+delta(settled&&number(q)?q-r.actual:null)+'</td><td>'+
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
      const results=await Promise.all(ids.map(i=>calculate(r,s.configs[i],true)));
      if(token!==chartToken||!host.isConnected)return;
      table();
      const list=ids.map(i=>r.skip?null:item(r,i));
      const problems=ids.map((i,n)=>{
        const value=results[n];
        if(r.skip)return r.skip;
        if(!i&&!number(r.prediction))return r.reason||list[n]?.reason;
        if(value.failure)return value.failure;
        if(i===0&&list[n]?.prediction!==r.prediction)return 'A 与原回放不一致，已隐藏 A 曲线';
        if(!number(list[n]?.prediction))return codes[i]+' '+list[n]?.reason;
      }).filter(Boolean);
      if(r.actual===0)problems.push('实绩为零，仅计算台数偏差');
      el('plan-note').textContent=[...new Set(problems)].join(' · ');
      chart(r,ids,list);
      updateSummary();
      partial();
    }
    const groupLabels={
      small:'小订参考车','small.hourly':'D1 分时参考车',steady:'平销参考车',
      'launch.hourly':'D1 分时参考车','launch.small_progress':'小转大进度','launch.direct_progress':'直接大定进度',
      'launch.conversion':'小订转化率','launch.direct_share':'直接大定占比',
      'launch.daily':'到天分配','launch.daily_slope':'到天斜率'
    };
    const editor=el('parameters');
    let tab=1,drafts;
    const fields=(config,stage)=>{
      const input=(name,title,v,min,max,step=1)=>'<label>'+escape(title)+'<input name="'+escape(name)+'" type="number" min="'+min+'" max="'+max+'" step="'+step+'" required value="'+escape(v)+'"></label>';
      const scores=[...replay.schemas].filter(([k])=>k.split('.')[0]===stage&&groupLabels[k]);
      return '<label class="mode">参考车配比<select name="auto"><option value="auto">现行自动（70/30 或 80/20）</option><option value="fixed" '+(number(config.main)?'selected':'')+'>固定主辅权重</option></select></label>'+
        '<div class="field-pair" id="pair">'+input('main','主参考（%）',config.main??70,0,100)+'<label>辅助参考（%）<output></output></label></div>'+
        (stage==='small'?input('cumulative','D1 分时累计权重（%），其余取近 3 小时',config.cumulative??50,0,100):'')+
        (stage==='steady'?input('blendWeeks','本车实绩权重升至 100% 的周数',config.blendWeeks??2,1,13):'')+
        '<h3>日历系数</h3><div class="calendar">'+[['workday','工作日',1],['weekend','周末',1.15],['holiday','节假日',1.3]].map(
          ([k,t,v])=>input(k,t,config.calendar?.[k]??v,.01,5,.01)).join('')+'</div>'+
        '<h3>评分权重（按比例归一）</h3>'+scores.map(([k,{defaults,labels}])=>
          '<details data-group="'+escape(k)+'"><summary>'+escape(groupLabels[k])+'</summary><div class="field-pair">'+
          Object.keys(defaults).map(key=>input(k+'/'+key,labels[key]||key,config.scores?.[k]?.[key]??Math.round(defaults[key]*100000)/1000,0,1000,'any')).join('')+
          '</div></details>').join('');
    };
    function readDraft(){
      const form=editor.querySelector('form'),values=new FormData(form);
      if(!form.reportValidity())return false;
      const config={calendar:{},scores:{}};
      if(values.get('auto')==='fixed')config.main=Number(values.get('main'));
      for(const k of ['blendWeeks','cumulative'])if(values.has(k))config[k]=Number(values.get(k));
      for(const k of ['workday','weekend','holiday'])config.calendar[k]=Number(values.get(k));
      for(const group of form.querySelectorAll('[data-group]')){
        const k=group.dataset.group,{defaults}=replay.schemas.get(k);
        const weights=Object.fromEntries(Object.keys(defaults).map(key=>[key,Number(values.get(k+'/'+key))]));
        if(!Object.values(weights).some(n=>n>0)){
          group.open=true;editor.querySelector('[role=alert]').textContent=groupLabels[k]+'至少保留一项正权重';return false;
        }
        if(Object.keys(defaults).some(key=>weights[key]!==Math.round(defaults[key]*100000)/1000))config.scores[k]=weights;
      }
      if(config.blendWeeks===2)delete config.blendWeeks;
      if(config.cumulative===50)delete config.cumulative;
      if(!Object.keys(config.scores).length)delete config.scores;
      if(config.calendar.workday===1&&config.calendar.weekend===1.15&&config.calendar.holiday===1.3)delete config.calendar;
      drafts[tab]=config;
      return true;
    }
    function drawEditor(){
      const stage=visible();
      editor.innerHTML='<form><div class="drawer-title"><h2 id="editTitle">'+label(stage)+' · 调整参数</h2><button type="button" data-dismiss>关闭</button></div>'+
        '<div class="measure"><button type="button" data-trial="1" aria-pressed="'+(tab===1)+'">方案 B</button>'+
        '<button type="button" data-trial="2" aria-pressed="'+(tab===2)+'">方案 C</button></div>'+
        '<div class="drawer-content">'+fields(drafts[tab],stage)+'</div>'+
        '<div class="drawer-end"><p role="alert" class="high"></p><div class="comparison-tools"><button type="button" data-default>恢复现行参数</button>'+
        (current().configs[tab]?'<button type="button" data-drop>移除方案 '+codes[tab]+'</button>':'')+'</div>'+
        '<p class="muted">'+escape(focusRow.model)+' · '+escape(focusRow.label)+'　|　快速试算 '+(stage==='steady'?'W1–W4':'D1、3、7、14、21、28')+'</p>'+
        '<div class="run-controls"><button type="submit" value="single">仅此单车</button><button type="submit" value="quick" class="main">快速试算</button>'+
        '<button type="submit" value="full">完整回测</button></div></div></form>';
      const form=editor.querySelector('form');
      const ratio=()=>{
        const auto=form.elements.auto.value==='auto';
        el('pair').hidden=auto;form.elements.main.disabled=auto;
        el('pair').querySelector('output').value=100-Number(form.elements.main.value);
      };
      form.oninput=ratio;ratio();
      form.onsubmit=e=>{
        e.preventDefault();
        if(!readDraft())return;
        current().configs[tab]=drafts[tab];
        editor.close();store();run(tab,e.submitter?.value||'single');
      };
    }
    editor.onclick=e=>{
      const d=e.target.dataset;
      if('dismiss' in d)editor.close();
      if('trial' in d&&readDraft()){tab=+d.trial;drawEditor()}
      if('default' in d){drafts[tab]={};drawEditor()}
      if('drop' in d){
        const s=current(),j=jobs.get(visible()+tab);
        if(j)j.cancelled=true;
        jobs.delete(visible()+tab);
        s.configs[tab]=null;if(tab===s.active)s.active=0;store();editor.close();redraw();
      }
    };
    async function edit(i){
      tab=i;
      drafts=current().configs.map(c=>structuredClone(c||{}));
      editor.innerHTML='<p>正在加载本阶段参数…</p>';
      editor.showModal();
      const stage=visible(),sample=rows.find(r=>r.stage===stage&&!r.skip&&data.inputs?.points[dateKey(r)]?.targets);
      if(sample)await calculate(sample,{});
      if(!editor.open)return;
      if(!sample||![...replay.schemas.keys()].some(g=>g.split('.')[0]===stage)){
        editor.innerHTML='<button data-dismiss>关闭</button><p>本批次缺少可还原的方案输入，请更新报告。</p>';return;
      }
      drawEditor();
    }
    el('results').addEventListener('click',e=>{
      const btn=e.target.closest('button');
      if(!btn)return;
      const d=btn.dataset,s=current();
      if('config' in d)edit(+d.config);
      if('plan' in d){s.active=+d.plan;redraw()}
      if('run' in d){
        for(const i of (s.active?[s.active]:enabled(s).slice(1)))run(i,d.run);
      }
      if('cancel' in d){const j=jobs.get(visible()+d.cancel);if(j)j.cancelled=true}
      if(btn.classList.contains('heat')){
        s.selected=d.entry;s.column=d.column;
        redraw();
        el('single')?.scrollIntoView({block:'nearest'});
      }
    });
    return {project,choose,toolbar,selected:(r,column)=>current().selected===r.id&&current().column===column,
      after(){notify();detail()}};
  }
  return {create,relativeWeek,isQuick,paired};
})();
if(typeof module==='object')module.exports=ComparisonLab;
