// Per-activity views use only the selected replay and local trial outputs.
const CarInsights=(()=>{
  'use strict';
  const finite=Number.isFinite;
  const truth=r=>!r.pending&&finite(r.actual)?r.actual:null;

  // A local edit is a point estimate. Never connect its marker to adjacent
  // global predictions or to an edit saved independently at a different cutoff.
  function timeline({record,cutoffs,ids,amount,trial=()=>false,trialGroup=null,entries=[]}){
    const rows=cutoffs.filter(r=>r.stage===record.stage && r.method===record.method &&
      r.metric===record.metric && (r.activity||r.model)===(record.activity||record.model));
    const selected=rows.findIndex(r=>r.id===record.id);
    const values=[rows.map(truth)],isolated=[[]],groups=[[]];
    ids.forEach((id,k)=>{
      const local=rows.map(r=>!!trial(r,id));
      const grp=rows.map(r=>trialGroup?(trialGroup(r,id)||''):'');
      isolated.push(local);
      groups.push(grp);
      values.push(rows.map((r,j)=>{
        if(r.mismatch)return null;
        const point=j===selected&&id!==0&&entries[k]?entries[k].prediction:amount(r,id);
        return finite(point)?point:null;
      }));
    });
    return {rows,labels:rows.map(r=>r.label),values,isolated,groups,selected};
  }

  // Trial runs retain the component counts but not the production parameter
  // counterfactuals. Reconcile those counts only at a matching, complete issue.
  function breakdown({record:r,ids,active,entries=[],amount,raw,results=[],siblings=[]}){
    const k=ids.indexOf(active),entry=entries[k];
    const prediction=active&&entry?entry.prediction:amount(r,active);
    const actual=truth(r);
    const error=finite(prediction)&&finite(actual)&&!r.mismatch?prediction-actual:null;
    const base={prediction,actual,error,unexplained:error,steps:[],source:'点预测'};
    if(error===null)return base;
    if(active===0){
      if(raw?.id!==r.id||raw?.prediction!==prediction||raw?.actual!==actual||!raw.steps?.length)return base;
      const steps=raw.steps;
      const checked=steps.every((step,i)=>finite(step.after)&&step.before===(i?steps[i-1].after:prediction)
        &&step.contribution===step.before-step.after);
      if(!checked)return base;
      return {...base,steps,unexplained:steps.at(-1).after-actual,source:'逐项替换'};
    }
    if(r.stage!=='launch'||r.metric!=='gross')return base;
    const keys=['activity','model','stage','method','asOf','cutoff','hourEnd','source','batch','params'];
    const parts=['small_to_big','direct'].map((metric,j)=>{
      const row=siblings.find(t=>t.metric===metric&&keys.every(key=>t[key]===r[key]));
      const before=results[k]?.[r.method+'/'+metric]?.prediction;
      const after=row&&!row.mismatch?truth(row):null;
      return {name:['小转大','直接大定'][j],before,after,contribution:before-after};
    });
    if(!parts.every(p=>finite(p.before)&&finite(p.after))||
       parts[0].before+parts[1].before!==prediction||parts[0].after+parts[1].after!==actual)return base;
    return {...base,steps:parts,unexplained:0,source:'分项数量'};
  }

  function cleanRefName(token,resolveName){
    const resolved=resolveName?resolveName(token):token;
    const text=String(resolved??'').trim();
    const match=/^(?:small|launch|steady)\|([^|]+)/.exec(text);
    return match?match[1].trim():text;
  }

  function referenceTasks(record,key,resolveName){
    if(!key)return [];
    let groups;
    try{groups=JSON.parse(key)}catch{return []}
    if(!Array.isArray(groups)||!groups.length||!groups.every(items=>Array.isArray(items)&&
      items.length&&items.every(item=>typeof item==='string'&&item.trim())))return [];
    const labels=[];
    if(record.stage==='small')labels.push('小订进度');
    if(record.stage==='steady')labels.push('平销参考');
    if(record.stage==='launch'){
      const byRate=record.method==='参数法';
      if(record.metric==='small_to_big'||groups.length>(record.metric==='lock'?2:1))
        labels.push(byRate?'小订转化率':'小转大进度');
      if(record.metric!=='small_to_big')labels.push(byRate?'直接大定占比':'直接大定进度');
      if(record.metric==='lock')labels.push('锁单率');
    }
    return labels.length===groups.length?labels.map((task,j)=>({
      task,models:groups[j].map(token=>cleanRefName(token,resolveName)),raw:groups[j]
    })):[];
  }

  function references(record,key,resolveName){
    return referenceTasks(record,key,resolveName).map(item=>item.task+'　'+item.models.join(' / '));
  }

  function referenceCompare(options){
    const {record:r,ids=[],entries=[],codes=[],inks=[],resolveName,escape=String}=options;
    const byPlan=ids.map((id,idx)=>({
      id,key:id?entries[idx]?.referenceKey:r.referenceKey,
      tasks:referenceTasks(r,id?entries[idx]?.referenceKey:r.referenceKey,resolveName)
    }));
    const taskNames=[...new Set(byPlan.flatMap(p=>p.tasks.map(t=>t.task)))];
    if(!taskNames.length){
      if(r.stage==='steady'&&finite(r.week)&&r.week>2){
        return '<section class="car-refs-panel empty"><div class="car-refs-head"><strong>参考车型</strong>'+
          '<span class="ref-same-note">平销满 14 天后由本车近期实绩主导，不使用参考车型</span></div></section>';
      }
      return '';
    }
    const basePlan=byPlan.find(p=>p.id===0);
    let anySwap=false;
    const rowsHtml=taskNames.map(task=>{
      const baseTask=basePlan?.tasks.find(t=>t.task===task);
      const baseSig=baseTask?JSON.stringify(baseTask.raw):'';
      let taskSwapped=false;
      const planCells=byPlan.map(p=>{
        const cur=p.tasks.find(t=>t.task===task);
        const sig=cur?JSON.stringify(cur.raw):'';
        const swapped=p.id>0&&baseSig&&sig&&sig!==baseSig;
        if(swapped)taskSwapped=anySwap=true;
        const models=cur?.models?.length
          ?cur.models.map((name,mi)=>'<span class="ref-chip">'+(cur.models.length>1?'<b>'+(mi?'辅':'主')+'</b>':'')+escape(name)+'</span>').join('')
          :'<span class="muted">—</span>';
        return '<div class="ref-plan-cell'+(swapped?' swapped':'')+'">'+
          '<span class="ref-plan-tag"><i class="plan-dot" style="--ink-plan:'+inks[p.id]+'"></i>'+escape(codes[p.id])+'</span>'+
          '<div class="ref-chips">'+models+'</div>'+
          (swapped?'<em class="ref-swap-pill">已换车</em>':'')+'</div>';
      }).join('');
      return '<div class="ref-task-row'+(taskSwapped?' swapped':'')+'"><span class="ref-task-name">'+escape(task)+'</span>'+
        '<div class="ref-plan-list">'+planCells+'</div></div>';
    }).join('');
    const headNote=byPlan.length>1
      ?(anySwap?'<em class="ref-swap-pill">检测到换参考车</em>':'<span class="ref-same-note">各方案参考车型一致</span>')
      :'';
    return '<section class="car-refs-panel" aria-label="参考车型对比">'+
      '<div class="car-refs-head"><strong>参考车型</strong>'+headNote+'</div>'+
      '<div class="ref-task-list">'+rowsHtml+'</div></section>';
  }

  function diagnosis(options){
    const {record:r,ids,active,entries=[],escape,num,delta,codes,trial,resolveName,hideRefs=false}=options;
    const d=breakdown(options),entry=entries[ids.indexOf(active)];
    const referenceKey=active?entry?.referenceKey:r.referenceKey;
    const refs=hideRefs?[]:references(r,referenceKey,resolveName);
    const title='方案 '+codes[active]+(trial?.(r,active)?' · 单车试算':'')+' · 偏差拆解';
    const origin=active?'方案试算':r.source||'原始回放';
    const header='<div class="curve-head"><strong>'+escape(title)+'</strong><small>'+
      escape([origin,r.label,r.method].join(' · '))+'</small></div>';
    const missing=r.mismatch?r.check:r.pending?'待结算':d.actual===null?'缺实绩':
      (entry?.reason||r.skip||(!active&&r.reason)||'未出数');
    if(d.error===null)return header+'<p class="muted">'+escape(missing)+'</p>';
    const swap=d.source==='逐项替换';
    const table=d.steps.length?'<div class="scroll"><table><thead><tr>'+
      (swap?'<th>按顺序替换</th><th>替换前</th><th>替换后</th>':'<th>订单分项</th><th>预测量</th><th>实绩</th>')+
      '<th>偏差贡献（台）</th></tr></thead><tbody>'+d.steps.map(t=>'<tr><td>'+escape(t.name)+'</td><td>'+
      num(t.before)+'</td><td>'+num(t.after)+'</td><td>'+delta(t.contribution)+'</td></tr>').join('')+
      '</tbody></table></div>':'';
    const summary='<div class="car-reconcile"><span>预测 '+num(d.prediction)+' 台</span><span>实绩 '+num(d.actual)+
      ' 台</span><b>净偏差 '+delta(d.error)+' 台</b><span>未解释 '+delta(d.unexplained)+' 台</span></div>';
    const note=swap?'分摊随替换顺序变化':d.steps.length?'小转大与直接大定按数量拆分':
      r.stage==='launch'&&r.metric==='gross'?'缺少可核对的分项输入':'仅有本目标的总量偏差';
    return header+table+summary+'<small>'+note+'</small>'+
      (refs.length?'<div class="car-refs"><b>参考车型</b>'+refs.map(t=>'<span>'+escape(t)+'</span>').join('')+'</div>':'');
  }

  // This renderer also accepts the legacy daily/weekly series at one cutoff.
  function plot({host,labels,values,titles,palette,escape,num,delta,isolated=[],groups=[],selected=0,onSelect}){
    const graph=host.querySelector('.plot'),readout=host.querySelector('.readout');
    const all=values.flat().filter(finite);
    if(!labels.length||!all.length){readout.textContent='暂无可比数据';return null}
    let pos=Math.max(0,selected);
    const span=Math.max(1,Math.max(...all)-Math.min(...all));
    const scale=10**Math.floor(Math.log10(span/4));
    const step=Math.max(1,[1,2,2.5,5,10].find(n=>n*scale>=span/4)*scale);
    const low=Math.max(0,Math.floor(Math.min(...all)/step)*step);
    const top=Math.max(low+step,Math.ceil(Math.max(...all)/step)*step);
    function draw(){
      const w=graph.clientWidth;
      if(!w)return;
      const left=Math.max(38,num(top).length*7+10),end=Math.max(left+1,w-25),h=w<540?184:224,bottom=h-27;
      const x=i=>labels.length===1?(end+left)/2:left+i*(end-left)/(labels.length-1);
      const y=v=>bottom-(v-low)*(bottom-12)/(top-low);
      const count=Math.min(labels.length,Math.max(2,Math.floor((end-left)/52)+1));
      let svg='';
      for(let q=low;q<=top;q+=step){
        svg+='<path d="M'+left+' '+y(q)+'H'+end+'" stroke="var(--line)"/><text x="'+(left-7)+'" y="'+
          (y(q)+4)+'" text-anchor="end">'+num(q)+'</text>';
      }
      for(let i=0;i<count;i++){
        const n=Math.round(i*(labels.length-1)/Math.max(1,count-1));
        const tick=labels[n].replace(/ 收盘$/,'').replace(/^D1 [+]/,'+');
        svg+='<text x="'+x(n)+'" y="'+(h-7)+'" text-anchor="middle">'+escape(tick)+'</text>';
      }
      values.forEach((a,j)=>{
        const join=n=>finite(a[n])&&finite(a[n-1])&&((!isolated[j]?.[n]&&!isolated[j]?.[n-1])||(Boolean(groups[j]?.[n])&&groups[j][n]===groups[j][n-1]));
        const d=a.map((v,n)=>finite(v)?((join(n)?'L':'M')+x(n)+' '+y(v)):'').join('');
        if(d)svg+='<path d="'+d+'" stroke="'+palette[j]+'" fill="none" stroke-width="'+(j?2:2.4)+'" '+
          (j===1?'stroke-dasharray="5 3"':'')+'/>';
        a.forEach((v,n)=>{
          if(finite(v)&&(a.length<=20||!join(n)||!join(n+1)))
            svg+='<circle cx="'+x(n)+'" cy="'+y(v)+'" r="'+(isolated[j]?.[n]?4:2.7)+'" fill="'+palette[j]+'"/>';
        });
      });
      graph.innerHTML='<svg tabindex="0" role="img" aria-label="实绩与方案预测量，'+escape(labels[0])+' 至 '+
        escape(labels.at(-1))+'" width="100%" height="'+h+'" fill="var(--muted)" font-size="11">'+svg+
        '<path class="cursor" stroke="var(--primary)" stroke-width="1.4" stroke-dasharray="4 3" opacity=".7"/><g class="hover-dots"></g></svg>';
      function show(i){
        pos=Math.max(0,Math.min(i,labels.length-1));
        const cx=x(pos);
        graph.querySelector('.cursor').setAttribute('d','M'+cx+' 8V'+bottom);
        graph.querySelector('.hover-dots').innerHTML=values.map((a,j)=>finite(a[pos])?
          '<circle cx="'+cx+'" cy="'+y(a[pos])+'" r="4" fill="var(--card)" stroke="'+palette[j]+'" stroke-width="2"/>':'').join('');
        const actual=values[0][pos];
        const parts=titles.map((t,j)=>{
          const value=values[j][pos];
          const name=t+(isolated[j]?.[pos]?'（单车）':'');
          const gap=j&&finite(actual)&&finite(value)?'（偏差 '+delta(value-actual)+' 台）':'';
          return name+' '+num(value)+gap;
        });
        readout.textContent=labels[pos]+'　'+parts.join('　');
      }
      const point=e=>Math.round((e.clientX-graph.getBoundingClientRect().left-left)*(labels.length-1)/(end-left));
      graph.onpointermove=e=>show(point(e));
      graph.onclick=e=>{show(point(e));onSelect?.(pos)};
      graph.onkeydown=e=>{
        if(['ArrowLeft','ArrowRight'].includes(e.key)){e.preventDefault();show(pos+(e.key==='ArrowLeft'?-1:1))}
        if(e.key==='Enter'&&onSelect){e.preventDefault();onSelect(pos)}
      };
      if(onSelect)graph.onpointerleave=()=>show(selected);
      show(pos);
    }
    const observer=new ResizeObserver(draw);
    observer.observe(graph);draw();
    return observer;
  }

  let observer;
  const modes=new Map();
  function mount(options){
    const {host,record:r,ids,inks,codes,escape,onSelect}=options;
    const period=host.querySelector('#plan-curve');
    if(!period)return;
    observer?.disconnect();
    const {rows,values,isolated,groups,labels,selected}=timeline(options);
    const palette=['#16233d',...ids.map(i=>inks[i])],titles=['实绩',...ids.map(i=>'方案 '+codes[i])];
    const steady=r.stage==='steady';
    const toggle=[steady?'各起报周':'终局预测变化',steady?'每周锁单':
      r.stage==='launch'&&r.metric==='lock'?'锁单总量':'每日销量'];
    const wrap=document.createElement('div');
    wrap.className='car-chart';
    period.replaceWith(wrap);
    wrap.innerHTML='<div class="measure" role="group" aria-label="单车曲线">'+
      toggle.map((title,j)=>'<button type="button" data-curve-view="'+(j?'period':'terminal')+'">'+title+'</button>').join('')+
      '</div><div class="terminal-curve"><div class="curve-head"><strong>'+toggle[0]+'（台）</strong><div>'+
      titles.map((t,j)=>'<span><i style="--ink-plan:'+palette[j]+'"></i>'+escape(t)+'</span>').join('')+
      '</div></div><div class="plot"></div><div class="readout" aria-live="polite"></div></div>';
    wrap.append(period);
    const terminal=wrap.querySelector('.terminal-curve');
    const buttons=wrap.querySelectorAll('[data-curve-view]');
    const change=view=>{
      modes.set(r.stage,view);
      terminal.hidden=view!=='terminal';
      period.hidden=!terminal.hidden;
      for(const b of buttons)b.setAttribute('aria-pressed',String(view===b.dataset.curveView));
    };
    for(const b of buttons)b.onclick=()=>change(b.dataset.curveView);
    change(modes.get(r.stage)||'terminal');
    const select=n=>{
      const row=rows[n];
      if(!row||row.id===r.id)return;
      if(onSelect)onSelect(row);
      else Array.from(host.querySelectorAll('[data-single-entry]')).find(b=>b.dataset.singleEntry===row.id)?.click();
    };
    observer=plot({...options,host:terminal,labels,values,isolated,groups,selected,titles,palette,onSelect:select});
    const refSlot=host.querySelector('#plan-refs');
    if(refSlot)refSlot.innerHTML=referenceCompare(options);
    const detail=document.createElement('section');
    detail.className='car-diagnosis';
    detail.innerHTML=diagnosis({...options,hideRefs:!!refSlot});
    host.append(detail);
  }
  return {mount,plot,timeline,breakdown,references,referenceTasks,referenceCompare};
})();
if(typeof module==='object')module.exports=CarInsights;
