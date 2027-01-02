(() => {
  'use strict';
  document.body.classList.toggle('embedded',window.self!==window.top);
  try {
    if (window.parent?.document?.documentElement.classList.contains('planhub-embedded')) {
      document.documentElement.classList.add('planhub-embedded');
    }
  } catch {}
  const query=new URLSearchParams(location.search);
  const section=window.self!==window.top?query.get('section'):null;
  const integrated=['single','overview','ledger','review','tuning'].includes(section);
  const live=integrated && location.protocol!=='file:';
  let activeSection=section==='single'?'single':section==='ledger'||query.get('panel')==='cases'?'ledger':['overview','matrix','annual'].includes(query.get('lens'))?query.get('lens'):'annual';
  let previousView='annual',returnTo=null,shownColumn='';
  let ledgerAll=activeSection==='ledger';
  function send(type,values){
    if(integrated)parent.postMessage({type,values},location.protocol==='file:'?'*':location.origin);
  }
  function applySection(next,opts={}){
    if(next==='back')next=previousView;
    if(next==='single'&&activeSection!=='single'){
      previousView=activeSection;
      returnTo={timeline,windowStart,column:opts?.syncColumn||shownColumn,point:point.value,method:method.value,model:model.value,
        page:pageIndex,y:window.scrollY,scrolls:['.fleet-strip','.heat-wrap','.impacts','#case-table .scroll'].map(selector=>{
          const node=document.querySelector(selector);
          return [selector,node?.scrollLeft||0,node?.scrollTop||0];
        })};
    }
    activeSection=['matrix','annual','ledger','single','car'].includes(next)?next:'overview';
    for(const k of ['overview','matrix','annual','single','ledger','car'])document.body.classList.toggle('section-'+k,k===activeSection);
    ledger.open=activeSection==='ledger';
  }
  function openSection(next,opts={}){
    const back=next==='back'&&returnTo;
    if(next==='ledger')ledgerAll=false;
    applySection(next,opts);
    if(back){
      timeline=back.timeline;windowStart=back.windowStart;point.value=back.point;
      method.value=back.method;model.value=back.model;pageIndex=back.page;
      lab.restoreLocation(back.column);
    }
    render();
    if(back){
      for(const [sel,x,y] of back.scrolls)document.querySelector(sel)?.scrollTo(x,y);
      window.scrollTo(0,back.y);
      returnTo=null;
    }else if(activeSection==='single')requestAnimationFrame(()=>{
      lab.revealCutoff();
      const panel=el('single');
      if(panel&&panel.getBoundingClientRect().top>innerHeight*.65)panel.scrollIntoView({block:'start'});
    });
  }
  const data=JSON.parse(document.querySelector('#study-data').textContent);
  // The offline HTML carries its own pool blocks. HTTP requests stay
  // pinned to the batch in the CSV links, including during an index refresh.
  if(data.chunkSize){
    const base=new URL('.',document.querySelector('a[href$="方法对比.csv"]').href);
    data.read=ComparisonReplay.chunkReader(data.chunkSize,async(name,part)=>{
      const res=await fetch(new URL(name+'-'+part+'.json',base));
      if(!res.ok)throw Error('批次文件读取失败');
      return res.json();
    });
    data.inputs.read=data.read;
  }else if(data.inputs?.poolChunkSize){
    data.inputs.read=ComparisonReplay.chunkReader(data.inputs.poolChunkSize,async(name,part)=>{
      if(name!=='pool')throw Error('回测输入索引无效');
      return JSON.parse(document.getElementById('pool-'+part).textContent);
    });
  }
  const el=id=>document.getElementById(id);
  const escape=value=>String(value??'—').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const num=(n,d=1)=>Number.isFinite(n)?n.toLocaleString('zh-CN',{maximumFractionDigits:d}):'—';
  const pct=n=>Number.isFinite(n)?num(n)+'%':'—';
  const delta=(n,unit='')=>Number.isFinite(n)?(n>0?'+':'')+num(n)+unit:'—';
  const diff=(a,b)=>[a,b].every(Number.isFinite)?a-b:null;
  const color=n=>n>0?'high':n<0?'low':'';
  const signed=(n,unit='')=>'<span class="'+color(n)+'">'+delta(n,unit)+'</span>';
  function table(headers,rows,empty='暂无可比样本'){
    if(!rows.length)return '<p class="muted">'+escape(empty)+'</p>';
    return '<div class="scroll"><table><thead><tr>'+headers.map(v=>'<th>'+escape(v)+'</th>').join('')+
      '</tr></thead><tbody>'+rows.map(row=>'<tr>'+row.map(cell=>'<td>'+cell+'</td>').join('')+'</tr>').join('')+'</tbody></table></div>';
  }
  const unique=a=>[...new Set(a.filter(Boolean))];
  function choices(node,values,all,labels={},preferred){
    const prior=preferred??node.value;
    node.replaceChildren();
    if(all)node.add(new Option(all,''));
    for(const v of unique(values))node.add(new Option(labels[v]||v,v));
    if([...node.options].some(v=>v.value===prior))node.value=prior;
  }
  const stage=el('stage'),metric=el('metric'),point=el('point'),method=el('method'),model=el('model'),result=el('results');
  // A view-only refresh can carry a frozen report from a previous version.
  const current=r=>production[r.stage]?.includes(r.method);
  const rows=data.rows.filter(current);
  if(rows.some(r=>r.params!==engineVersion)){
    data.inputs=null;
    data.inputIssue='回放与当前算法或权重版本不一致，请更新报告后再试算。';
  }
  for(const r of rows){
    if(!Object.hasOwn(r,'brand'))r.brand=Object.hasOwn(legacyBrands,r.model)?legacyBrands[r.model]:'';
    if(r.stage==='steady'&&r.start&&r.asOf){
      r.week=ComparisonLab.relativeWeek(r.start,r.asOf);
      r.label='W'+r.week;
    }
  }
  const fleet=Portfolio.create({escape,num,pct,delta,paired:ComparisonLab.paired});
  const lab=ComparisonLab.create({data,rows,el,fleet,escape,num,pct,delta,accuracy,render,partial,openSection,setTarget,integrated:true,section:()=>activeSection,fullRow:r=>fullRow(r),orderLabels:(a,b)=>orderLabels(a,b),focusModel:query.get('focusModel')||''});
  data.detail=rows.concat((data.archived||[]).filter(current));
  let measure=query.get('measure')==='error'?'error':'accuracy';
  let windowStart=query.get('windowStart')||'';
  let timeline=['progress','daily'].includes(query.get('timeline'))?query.get('timeline'):'key';
  const byStage=()=>rows.filter(r=>r.stage===stage.value);
  const byMetric=()=>byStage().filter(r=>r.metric===metric.value);
  const atPoint=r=>!point.value||point.value===r.label;
  const withMethod=r=>!method.value||r.method===method.value;
  const byModel=r=>!model.value||model.value===r.model;
  const businessLabel={small:'small_orders',launch:'gross',steady:'4W'};
  const order=s=>['开订前','首销前'].includes(s)?-1:/^W\d+$/.test(s)?Number(s.slice(1)):s.includes('收盘')?1000+parseInt(s.slice(1)):s.includes('+')?parseInt(s.slice(4)):s.includes(':')?50+parseInt(s.slice(3)):s==='起始日'?0:1;
  const orderLabels=(a,b)=>order(a)-order(b);
  choices(stage,['small','launch','steady'].filter(k=>rows.some(r=>r.stage===k)),null,data.stages,query.get('stage')||'launch');
  function sync(change){
    pageIndex=0;
    if(change!=='record'&&change!=='restore'){
      lab.clearSelection(!['stage','point'].includes(change));
      if(activeSection==='single')applySection('matrix');
    }
    // A representative's brand and year also apply to other lifecycle stages.
    if(['year','brand'].includes(change)){
      fleet.setScope(el('brand').value,el('year').value);
      model.value='';
    }
    if(change==='stage'){
      choices(metric,byStage().map(r=>r.metric),null,data.metrics,businessLabel[stage.value]);
      point.value=method.value=model.value='';
      if(activeSection==='car')applySection(el('brand').value?'overview':'annual');
    }
    const list=byMetric();
    choices(point,unique(list.map(r=>r.label)).sort(orderLabels),'全部时点');
    if(stage.value!=='steady'&&point.value)timeline='daily';
    const names=(production[stage.value]||[]).filter(m=>list.some(r=>r.method===m&&atPoint(r)));
    choices(method,names,null);
    method.closest('label').hidden=names.length<2;
    if(['stage','metric','point'].includes(change))windowStart='';
    choices(model,list.filter(fleet.visible).map(r=>r.model),'全部活动');
    if(!restoring){
      if(change==='brand'&&el('brand').value&&activeSection==='annual')applySection('overview');
      else if(change==='model'&&model.value&&['annual','overview'].includes(activeSection))applySection('car');
      else if(change==='model'&&!model.value&&activeSection==='car')applySection(el('brand').value?'overview':'annual');
    }
    el('stage-tabs').innerHTML=[...stage.options].map(o=>'<button data-stage="'+o.value+'" aria-pressed="'+o.selected+'">'+escape(o.textContent)+'</button>').join('');
    if(!restoring&&change!=='record')render();
  }
  function setTarget(plan,record){
    restoring=true;
    try{
      const {brand='',year='',model:car=''}=plan.scope||{};
      fleet.setScope(brand,year);
      stage.value=plan.stage;sync('stage');
      metric.value=plan.metric;sync('metric');
      timeline='key';
      method.value=plan.method;
      model.value=car;
      lab.restoreIssue(plan.label);
      applySection('overview');
    }finally{restoring=false}
    render(record);
  }
  const ledger=el('case-list');
  ledger.open=query.get('panel')==='cases';
  const controls='#filters select,#filters input,#case-filters select,#case-filters input';
  let pageIndex=0;
  {
    document.body.classList.add('integrated','overview');
    applySection(activeSection);
    window.addEventListener('message',event=>{
      if(event.source===window.parent && (location.protocol==='file:'||event.origin===location.origin) && event.data?.type==='forecast:section'){
        // An explicit deep link to the raw ledger covers its entire selected range.
        if(event.data.section==='ledger'){ledgerAll=true;applySection('ledger');render()}
        else openSection(event.data.section);
      }
    });
    const basisBtn=el('basisToggle'),basisDialog=el('basisDialog');
    const appendixDetails=[...document.querySelectorAll('body > details')].find(d=>d.id!=='case-list');
    if(basisBtn && basisDialog && appendixDetails){
      basisBtn.hidden=false;
      basisBtn.onclick=()=>{
        basisDialog.innerHTML='<button type="button" data-close-basis>关闭</button><h2>口径与样本说明</h2>'+
          appendixDetails.innerHTML.replace(/^<summary>[^<]*<\/summary>/,'');
        basisDialog.showModal();
      };
      basisDialog.onclick=e=>{
        if(e.target===basisDialog||e.target.hasAttribute('data-close-basis'))basisDialog.close();
      };
    }
    const toolbar=document.createElement('div');
    toolbar.className='ledger-toolbar';
    const pills=document.createElement('div');
    pills.className='anomaly-pills';
    const anomItems=[['','全部'],['低准确','低准确 <50%'],['高估','高估'],['低估','低估'],['正常','±10% 内'],['核对异常','核对异常'],['未出数','未出数']];
    pills.innerHTML=anomItems.map(([val,txt])=>'<button type="button" class="anom-pill" data-anom-pill="'+escape(val)+'" aria-pressed="'+(val===(el('direction')?.value||''))+'">'+escape(txt)+'</button>').join('');
    const exports=document.createElement('div');
    exports.className='ledger-export-links';
    const csvLinks=[...document.querySelectorAll('body > p a[href$=".csv"]')];
    if(csvLinks.length){
      exports.innerHTML='<span>全批次 CSV</span>'+csvLinks.map(a=>'<a href="'+escape(a.getAttribute('href'))+'">'+escape(a.textContent)+'</a>').join('');
    }
    const periods=document.createElement('div');
    periods.className='measure ledger-interval';periods.id='ledger-interval';
    toolbar.append(periods,pills);
    if(csvLinks.length)toolbar.append(exports);
    el('case-filters')?.before(toolbar);
  }
  function saveFilters(){
    const values=Object.fromEntries([...document.querySelectorAll(controls)].map(c=>[c.id,c.value]));
    send('forecast:filters',{...values,lens:activeSection,issue:lab.column(),panel:ledger.open?'cases':'methods',measure,timeline,windowStart,page:String(pageIndex),scroll:String(window.scrollY)});
  }
  function rankStatus(r){
    if(r.mismatch)return '核对异常';
    if(r.pending)return '待结算';
    if(!Number.isFinite(r.actual))return '缺实绩';
    if(!Number.isFinite(r.prediction))return '未出数';
    return r.prediction>r.actual?'高估':r.prediction<r.actual?'低估':'准确';
  }
  function accuracy(r){
    if(r.mismatch||r.pending||!(r.actual>0)||!Number.isFinite(r.prediction))return null;
    // Round once so the displayed value and colour agree at each threshold.
    return Math.max(0,Math.round(1000-1000*Math.abs(r.prediction-r.actual)/r.actual)/10);
  }
  const bands=[
    ['crit','<50%'],['poor','50–69.9%'],['fair','70–84.9%'],['good','85–94.9%'],['best','≥95%']
  ];
  const milestones=[10,25,50,75,90];
  const finalDays=[7,3,1];

  function cycleDays(row){
    // Calendar length belongs to the configured activity, not the last replay in this file.
    const days=(Date.parse(row.end)-Date.parse(row.start))/86400000+1;
    return Number.isInteger(days)&&days>0?days:null;
  }
  const comparableA=r=>!r.skip&&!r.pending&&!r.mismatch&&Number.isFinite(r.prediction)&&Number.isFinite(r.actual);
  function timeColumns(list,steady,target){
    // A direct jump must put the requested row in the visible matrix before choose().
    const absolute=unique(list.map(r=>r.label)).sort(orderLabels);
    const progress=!steady&&!point.value&&timeline==='progress';
    const key=!steady&&!point.value&&timeline==='key';
    if(progress&&target){
      timeline='daily';
      return timeColumns(list,steady,target);
    }
    if(progress){
      windowStart='';
      return {columns:milestones.map(percent=>({label:percent+'%',percent})),range:'',progress};
    }
    // Slices limit visible columns only. The original day selector still covers every replay.
    const elapsed=[],regular=[];
    for(const label of absolute){
      if(!key)regular.push(label);
      else if(label.includes('+')||['开订前','首销前'].includes(label))elapsed.push(label);
      else if(label.endsWith('收盘')){
        const day=parseInt(label.slice(1),10);
        if(day<=4||day%7===0)regular.push(label);
      }
    }
    if(key&&target&&!elapsed.includes(target)&&!regular.includes(target)){
      timeline='daily';
      return timeColumns(list,steady,target);
    }
    const size=steady?8:key?9:12;
    const windows=[];
    for(let i=0;i<regular.length;i+=size)windows.push(regular.slice(i,i+size));
    // A narrower model range can move the same issue into a different window.
    const selected=windows.find(w=>target?w.includes(target):w[0]===windowStart)
      ||(windowStart&&windows.find(w=>w.includes(lab.column())))||windows[0]||[];
    windowStart=windows.length>1?selected[0]:'';
    const caption=w=>steady?w[0]+' 至 '+w.at(-1):
      (w.length===1?w[0]:w[0]+' – '+w.at(-1)).replaceAll(' 收盘','');
    const counts=new Map();
    if(steady)for(const r of list){
      if(!fleet.visible(r)||!comparableA(r))continue;
      if(!counts.has(r.label))counts.set(r.label,new Set());
      counts.get(r.label).add(r.activity||r.model);
    }
    const detail=w=>steady?' · A 可比 '+new Set(w.flatMap(k=>[...(counts.get(k)||[])])).size+' 场':'';
    const range=!windowStart?'':'<label class="range">'+(steady?'起报周':'时段')+'<select id="windowStart">'+
      windows.map(w=>'<option value="'+escape(w[0])+'" '+(w===selected?'selected':'')+'>'+escape(caption(w)+detail(w))+'</option>').join('')+'</select></label>';
    const labels=windowStart&&selected!==windows[0]?selected:[...elapsed,...selected];
    const columns=labels.map(label=>({label}));
    if(key&&list.some(r=>r.end&&r.start)){
      for(const before of finalDays)columns.push({before,label:'结束前'+before+'天'});
    }
    return {columns,range,progress};
  }
  function lookup(group,column,method){
    let label=column.label;
    if(column.percent||column.before){
      if(!group.days)return {reason:'缺活动起止日期'};
      const day=column.before?group.days-column.before:Math.ceil(group.days*column.percent/100);
      if(day<1)return {reason:'早于活动开始日'};
      if(day>=group.days)return {reason:'收官日不参与预测'};
      label='D'+day+' 收盘';
    }
    if(group.days&&label.endsWith('收盘')&&parseInt(label.slice(1),10)>=group.days){
      return {reason:'已到或超过活动结束日'};
    }
    return {row:group.cells.get(label+'|'+method),reason:label==='首销前'&&method==='进度法'?'首销前尚无大定进度':label+' 未回放'};
  }
  function timelineButtons(){
    const views=[['key','关键时点'],['progress','周期进度'],['daily','分时与逐日']];
    return '<div class="measure timeline" role="group" aria-label="时点口径">'+views.map(([id,label])=>
      '<button data-timeline="'+id+'" aria-pressed="'+(timeline===id)+'">'+label+'</button>').join('')+'</div>';
  }
  function heatCell(r,reason,progress,column){
    const colAttr=column?' data-col="'+escape(column)+'"':'';
    if(!r)return '<td class="gap"'+colAttr+' title="'+escape(reason)+'">—</td>';
    const selected=lab.selected(r,column);
    r=lab.project(r);
    const score=accuracy(r);
    const error=r.pending?null:diff(r.prediction,r.actual);
    const status=rankStatus(r);
    let tone='missing',value=status;
    if(r.mismatch)value='核对异常';else if(r.waiting){tone='waiting';value='待试算'}else if(error!=null){
      if(measure==='error'){
        tone=error>0?'over':error<0?'under':'exact';
        value=delta(error);
      }else if(score!=null){
        tone=bands[score>=95?4:score>=85?3:score>=70?2:score>=50?1:0][0];
        value=pct(score);
      }else value='实绩为零';
    }
    const point=r.stage==='steady'?r.label+' · '+r.asOf+' 起报 · '+r.periodStart+' 至 '+r.periodEnd:r.cutoff+' · '+r.label;
    const hint=[r.model,point,r.method+' · '+data.metrics[r.metric],
      r.ref&&('参考车 '+r.ref),
      '预测 '+num(r.prediction)+' 台　实绩 '+num(r.pending?null:r.actual)+' 台',
      error==null?status:'偏差 '+delta(error)+' 台'+(score==null?'':'　准确率 '+pct(score)),
      !r.pending&&r.reason].filter(Boolean).join('\n');
    const day=progress?' data-day="D'+escape(r.day)+'"':'';
    return '<td'+colAttr+'><button class="heat '+tone+'" aria-pressed="'+selected+'"'+day+' data-column="'+escape(column)+'" data-entry="'+escape(r.id)+'" title="'+escape(hint)+
      '" aria-label="'+escape(hint)+'">'+value+'</button></td>';
  }
  function partial(){
    // A progress tick must not detach a stop button, another control, or the chart.
    const cells=result.querySelectorAll('.matrix .heat.waiting');
    let changed=false;
    for(const cell of cells){
      const r=recordIndex.get(cell.dataset.entry);
      if(!r||lab.project(r).waiting)continue;
      cell.closest('td').outerHTML=heatCell(r,'',cell.dataset.day!=null,cell.dataset.column);
      changed=true;
    }
    if(changed&&result.querySelector('.views small')){
      const valid=new Set([...result.querySelectorAll('.heat:not(.waiting):not(.missing):not(.overall)')].map(c=>c.dataset.entry));
      const small=result.querySelector('.views small');
      small.textContent=small.textContent.replace(/有效 \d+\//,'有效 '+valid.size+'/');
    }
  }
  function methods(target){
    const list=byMetric().filter(r=>atPoint(r)&&byModel(r)&&withMethod(r)&&lab.inValidation(r));
    const steady=stage.value==='steady';
    if(!list.length)return unavailable('');
    const methods=production[stage.value].filter(m=>list.some(r=>r.method===m));
    const {columns,range,progress}=timeColumns(list,steady,target);
      const activities=new Map();
      for(const r of list){
        const key=r.activity||r.model;
        if(!activities.has(key))activities.set(key,{key,model:r.model,start:r.start||'',days:cycleDays(r),cells:new Map()});
        const label=r.label;
        activities.get(key).cells.set(label+'|'+r.method,r);
      }
    const groups=[...activities.values()].sort((a,b)=>
      b.start.localeCompare(a.start)||a.model.localeCompare(b.model,'zh-CN',{numeric:true}));
    // Keep the launch method rows in the same order across all date windows.
    lab.choose(list,columns,lookup,groups.filter(g=>!windowStart||columns.some(c=>!c.before&&methods.some(m=>lookup(g,c,m).row))),methods);
    const strip='<div class="time-tools">'+(steady?'':timelineButtons())+range+'</div>';
    const next=steady&&!lab.records().some(comparableA)?
      byMetric().filter(r=>byModel(r)&&withMethod(r)&&fleet.visible(r)&&lab.inValidation(r)&&comparableA(r))
        .sort((a,b)=>orderLabels(a.label,b.label))[0]:null;
    const jump=next?'<button class="jump-comparable" data-comparable="'+escape(next.id)+'">首个可比起报周 '+escape(next.label)+' ›</button>':'';
    if(!lab.focus())return unavailable(strip+jump);
    let matrix='',matrixMeta='';
    if(activeSection==='matrix'){
      const stacked=methods.length===2&&!progress&&!point.value;
      const span=stacked?1:methods.length;
      const seen=new Set();
      let scored=0,displayed=0;
      const allCarRows=new Map();
      for(const r of byMetric()){
        if(!byModel(r)||!withMethod(r)||!fleet.visible(r)||!lab.inValidation(r))continue;
        const k=(r.activity||r.model)+'|'+r.method;
        if(!allCarRows.has(k))allCarRows.set(k,[]);
        allCarRows.get(k).push(r);
      }
      function overallCell(g,m){
        const pool=allCarRows.get(g.key+'|'+m)||[];
        const activeCol=lab.column();
        let n=0,total=0,absErr=0,signedErr=0,jump=null;
        for(const rawRow of pool){
          if(rawRow.label===activeCol)jump=rawRow;
          else if(!jump||((jump.label!==activeCol)&&['D3 收盘','W1'].includes(rawRow.label)))jump=rawRow;
          const p=lab.project(rawRow);
          if(p.mismatch||p.pending||p.skip||!Number.isFinite(p.actual)||!Number.isFinite(p.prediction))continue;
          n++;total+=p.actual;absErr+=Math.abs(p.prediction-p.actual);signedErr+=p.prediction-p.actual;
        }
        if(!n||!jump)return '<td class="overall-col gap" title="全时点暂无可比记录">—</td>';
        const acc=total?Math.max(0,Math.round(1000-1000*absErr/total)/10):null;
        const avgBias=Math.round(signedErr/n);
        const value=measure==='error'?delta(avgBias):acc!=null?pct(acc):'实绩为零';
        const tone=measure==='error'?(avgBias>0?'over':avgBias<0?'under':'exact'):acc!=null?bands[acc>=95?4:acc>=85?3:acc>=70?2:acc>=50?1:0][0]:'missing';
        const hint=[g.model,m+' · 全时点整体（不区分时点）','可比时点 '+n+' / '+pool.length,
          '加权准确率 '+pct(acc),'平均偏差 '+delta(avgBias)+' 台','点击进入单车分析'].join('\n');
        return '<td class="overall-col"><button class="heat overall '+tone+'" data-entry="'+escape(jump.id)+
          '" data-column="'+escape(jump.label)+'" title="'+escape(hint)+'" aria-label="'+escape(hint)+'">'+value+
          '<small>'+n+'点</small></button></td>';
      }
      function cell(g,c,m){
        const {row,reason}=lookup(g,c,m);
        if(row&&!fleet.visible(row))return heatCell(null,'不在所选年度或品牌范围内',progress,c.label);
        if(row&&!seen.has(row)){
          // A weekly close can also be a closing milestone. Never count that forecast twice.
          seen.add(row);
          const shown=lab.project(row);
          if(measure==='error'?!shown.pending&&diff(shown.prediction,shown.actual)!=null:accuracy(shown)!=null)scored++;
        }
        return heatCell(row,reason,progress,c.label);
      }
      const body=groups.map(g=>{
        if(windowStart&&!columns.some(c=>!c.before&&methods.some(m=>lookup(g,c,m).row)))return '';
        if(fleet.filtered()&&!columns.some(c=>methods.some(m=>{const r=lookup(g,c,m).row;return r&&fleet.visible(r)})))return '';
        displayed++;
        const carPool=methods.flatMap(m=>allCarRows.get(g.key+'|'+m)||[]);
        const carTarget=carPool.find(r=>r.label===lab.column())||carPool.find(r=>['D3 收盘','W1'].includes(r.label))||carPool[0];
        const axisAttr=carTarget?' class="axis car-link" data-car-jump="'+escape(carTarget.id)+'" data-car-col="'+escape(carTarget.label)+'" role="button" tabindex="0" title="点击进入 '+escape(g.model)+' 单车分析"':' class="axis"';
        const axis='<th scope="'+(stacked?'rowgroup':'row')+'"'+axisAttr+' rowspan="'+(stacked?2:1)+'">'+escape(g.model)+
          (!steady&&g.days?'<small>'+g.days+' 天</small>':'')+'</th>';
        if(stacked)return '<tbody>'+methods.map((m,i)=>'<tr>'+(i?'':axis)+'<th class="method-axis" scope="row">'+escape(m)+'</th>'+
          overallCell(g,m)+columns.map(c=>cell(g,c,m)).join('')+'</tr>').join('')+'</tbody>';
        return '<tbody><tr>'+axis+methods.map(m=>overallCell(g,m)).join('')+columns.map(c=>methods.map(m=>cell(g,c,m)).join('')).join('')+'</tr></tbody>';
      }).join('');
      const legend=measure==='error'?[['under','低估'],['exact','准确'],['over','高估']]:[...bands,['missing','未出数']];
      const title=stage.value==='small'?'小订预测':escape(data.stages[stage.value]+' · '+data.metrics[metric.value])+
        (stage.value==='launch'&&methods.length===1?' · '+escape(methods[0]):'');
      const info=displayed+' 个活动 · '+columns.length+' 个'+(steady?'起报周':'时点')+' · 有效 '+scored+'/'+seen.size;
      matrixMeta=info;
      const tools='<div class="heat-tools"><span class="matrix-hint">点击列头可同步切换上方折线图与全局时点</span><div class="measure">'+[['accuracy','准确率'],['error','偏差（台）']].map(([id,label])=>
        '<button data-measure="'+id+'" aria-pressed="'+(measure===id)+'">'+label+'</button>').join('')+'</div>'+
        '<div class="legend">'+legend.map(([tone,label])=>'<span><i class="'+tone+'"></i>'+escape(label)+'</span>').join('')+'</div></div>';
      const head='<thead><tr><th class="axis" rowspan="'+span+'">车型 / 活动</th>'+(stacked?'<th class="method-axis">方法</th>':'')+
        '<th class="overall-col" colspan="'+span+'" scope="colgroup" rowspan="'+(span===1?1:1)+'">全时点整体</th>'+
        columns.map(c=>'<th colspan="'+span+'" scope="colgroup" data-col="'+escape(c.label)+'" role="button" tabindex="0" title="点击将上方概览与下方拆解切换至 '+escape(c.label)+'" class="col-switch'+(c.before?' closing':'')+'">'+escape(c.label)+'</th>').join('')+'</tr>'+
        (span===1?'':'<tr>'+methods.map(m=>'<th class="overall-col" scope="col">'+escape(m)+'</th>').join('')+
          columns.map(c=>methods.map(m=>'<th scope="col" data-col="'+escape(c.label)+'" class="col-switch" role="button" tabindex="0" title="点击切换至 '+escape(c.label)+'">'+escape(m)+'</th>').join('')).join('')+'</tr>')+'</thead>';
      const foot=measure==='error'?'偏差 = 预测量 − 实绩量':'准确率 = 1 − 绝对偏差 ÷ 实绩，最低 0%';
      const basis=progress?'周期按自然日计算，取首次达到对应比例的收盘日　·　':
        columns.some(c=>c.before)?'同一收盘日的重复记录只计一次　·　':'';
      const style=stacked?'stacked':span===2?'paired':'';
      matrix=tools+
        '<div class="scroll heat-wrap"><table class="matrix '+style+(columns.length>10?' compact':'')+'" aria-label="'+title+' · '+(measure==='error'?'偏差台数':'预测准确率')+'">'+
        head+body+'</table></div><p class="muted heat-foot">'+basis+foot+'　·　— 无记录</p>';
    }
    const summary=lab.toolbar(activeSection==='single'?'':jump,activeSection==='single'?'':strip);
    if(activeSection==='single')return summary+'<div class="panel"><div id="single" class="single"></div></div>';
    const content=activeSection==='matrix'?matrix:activeSection==='annual'?'<div id="annual">'+lab.annual()+'</div>':
      activeSection==='car'?'<div id="single" class="single single-inline"></div>':
      activeSection==='ledger'?'':'<div id="impact">'+lab.impact()+'</div>';
    return summary+'<section class="panel breakdown">'+viewTabs(matrixMeta)+content+'</section>';
  }
  function viewTabs(meta=''){
    const singleMode=Boolean(model.value);
    const items=singleMode
      ?[['car','本车详情'],['matrix','车型 × 时点'],['ledger','回放明细']]
      :[['annual','品牌 × 年度'],['overview','车型影响'],['matrix','车型 × 时点'],['ledger','回放明细']];
    const syncText=activeSection==='ledger'
      ?'A 原始回放与当日留档'
      :'<span class="sync-badge"><i class="plan-dot" style="--ink-plan:'+lab.activeInk()+'"></i><b>方案 '+lab.activeCode()+'</b> · <em>'+escape(lab.column())+'</em> · '+escape(lab.activeModeLabel())+(meta?' · '+escape(meta):'')+'</span>';
    return '<nav class="views" aria-label="分析维度">'+items.map(([id,label])=>
      '<button data-view="'+id+'" aria-pressed="'+(activeSection===id)+'">'+label+'</button>').join('')+
      '<small>'+syncText+'</small></nav>';
  }
  function unavailable(tools){
    lab.resetFocus();
    const anyHoldout=lab.hasValidation()&&byMetric().some(r=>withMethod(r)&&atPoint(r)&&lab.inValidation(r));
    const reason=lab.hasValidation()?'所选范围没有共同的留出验证活动':'所选范围没有对应的回测记录';
    return '<section class="panel">'+viewTabs()+'<p class="empty-impact">'+escape(fleet.caption(model.value))+' · '+reason+
      '</p><div class="run-controls">'+(lab.hasValidation()?'<button data-validation>查看当前范围全部历史</button>':'')+
      (anyHoldout&&(fleet.filtered()||model.value)?'<button data-holdout>查看全部留出活动</button>':'')+
      (el('year').value?'<button data-all-years>全部年度</button>':'')+
      '<button data-reset-range>查看全系全部活动</button>'+lab.savedButton()+tools+'</div><div id="job-status" role="status"></div></section>';
  }
  function detailButton(r){
    return '<button data-entry="'+escape(r.id)+'">'+escape(r.model)+'</button>';
  }
  function filteredCases(){
    const direction=el('direction').value,min=el('minimum').valueAsNumber||0,src=el('source').value;
    const selected=new Map(lab.records().map(r=>[r.activity||r.model,r.label]));
    return data.detail.filter(r=>r.stage===stage.value&&r.metric===metric.value&&byModel(r)&&withMethod(r)&&atPoint(r)&&fleet.visible(r)&&lab.inValidation(r))
      .filter(r=>ledgerAll||selected.get(r.activity||r.model)===r.label)
      .filter(r=>!src||src===r.source)
      .filter(r=>!min||(r.error!=null&&Math.abs(r.error)>=min))
      .filter(r=>{
        if(!direction)return true;
        if(direction==='低准确'){const s=accuracy(r);return s!=null&&s<50;}
        if(direction==='正常')return r.error!=null&&Math.abs(r.error)<=r.actual*.1;
        return rankStatus(r)===direction;
      })
      .sort((a,b)=>(Math.abs(b.error??0)||0)-(Math.abs(a.error??0)||0)||b.cutoff.localeCompare(a.cutoff));
  }
  function syncAnomPills(){
    const current=el('direction')?.value||'';
    for(const pill of document.querySelectorAll('[data-anom-pill]')){
      pill.setAttribute('aria-pressed',String(pill.dataset.anomPill===current));
    }
  }
  function accBadge(r){
    const score=accuracy(r);
    if(score==null)return '<span class="acc-pill missing">—</span>';
    const tone=bands[score>=95?4:score>=85?3:score>=70?2:score>=50?1:0][0];
    return '<span class="acc-pill '+tone+'">'+pct(score)+'</span>';
  }
  function cases(){
    const list=filteredCases();
    syncAnomPills();
    const label=lab.column();
    el('ledger-interval').innerHTML=point.value||!label?'':'<button data-period="selected" aria-pressed="'+!ledgerAll+'">当前列 · '+escape(label)+'</button>'+
      '<button data-period="all" aria-pressed="'+ledgerAll+'">全部时点</button>';
    send('forecast:ledger-count',{count:String(list.length)});
    const pageSize=100;
    pageIndex=Math.min(pageIndex,Math.max(0,Math.ceil(list.length/pageSize)-1));
    const start=pageIndex*pageSize;
    ledger.querySelector('summary').textContent='逐活动明细 · A 原始回放与留档 · '+list.length+' 条';
    return (list.length<=pageSize?'':'<p class="pagination"><button data-move="-1" '+(start?'':'disabled')+'>上一页</button>　'+(start+1)+'–'+Math.min(start+pageSize,list.length)+'　<button data-move="1" '+(start+pageSize>=list.length?'disabled':'')+'>下一页</button></p>')+
      table(['车型或活动','来源','截止日 / 留档时间','时点','方法','预测','实绩','净偏差','准确率','方向','未解释','原因'],
        list.slice(start,start+pageSize).map(r=>{
          const jump=lab.hasRecord(r.id)?' <button type="button" class="ledger-jump-btn" data-jump-single="'+escape(r.id)+'">单车</button>':'';
          return [detailButton(r)+jump,escape(r.source),escape(r.stamp?.replace('T',' ')||r.cutoff),escape(r.label),escape(r.method),
            num(r.prediction),num(r.actual),signed(r.error),accBadge(r),rankStatus(r),signed(r.unexplained),escape(r.mismatch?r.check:r.reason||'')];
        }));
  }
  const recordIndex=new Map(data.detail.map(r=>[r.id,r]));
  const fullRow=r=>data.read?data.read('details',r.chunkIndex):r;
  let detailVersion=0;
  async function drill(record){
    const dialog=el('detail'),version=++detailVersion;
    dialog.innerHTML='<button data-close>关闭</button><p>正在读取回放记录…</p>';
    if(!dialog.open)dialog.showModal();
    let r,similar,peers;
    try{
      r=await fullRow(record);
      const matches=data.detail.filter(v=>v.activity===r.activity&&v.label===r.label&&v.cutoff===r.cutoff&&
        v.metric===r.metric&&v.id!==r.id&&v.source===r.source&&v.stamp===r.stamp&&v.params===r.params&&
        !v.mismatch&&!r.mismatch);
      [similar,peers]=await Promise.all([r.similar.map(id=>recordIndex.get(id)).filter(Boolean),matches]
        .map(list=>Promise.all(list.map(fullRow))));
      peers=peers.filter(v=>v.batch===r.batch);
    }catch{
      if(version===detailVersion)dialog.innerHTML='<button data-close>关闭</button><p>本批次回放记录读取失败</p>';
      return;
    }
    if(version!==detailVersion||!dialog.open)return;
    const comparison=list=>table(['活动','来源','截止日','方法','当时信号','预测','实绩','偏差'],list.map(v=>[
      detailButton(v),escape(v.source),escape(v.stamp||v.cutoff),escape(v.method),escape(v.signals.join(' · ')),num(v.prediction),num(v.actual),signed(v.error)]));
    const raw=Object.fromEntries(Object.entries(r).filter(([k])=>!['similar','steps','signals','unexplained'].includes(k)));
    const total=r.steps.reduce((sum,v)=>sum+v.contribution,0);
    const note=r.steps.map(step=>escape(step.name)).join(' → ');
    dialog.innerHTML='<button data-close>关闭</button>'+'<h2>'+escape(r.model)+' · '+escape(r.label)+' · '+escape(r.method)+'</h2>'+
      '<p>'+escape(r.source)+'　'+escape(r.stamp||r.cutoff)+'　'+escape(data.metrics[r.metric])+'　'+rankStatus(r)+'</p>'+
      '<p>预测 '+num(r.prediction)+'　实绩 '+num(r.actual)+'　净偏差 '+signed(r.error)+' 台　准确率 '+(r.actual===0?'实绩为零':pct(accuracy(r)))+'</p>'+
      '<p class="muted">'+escape(r.mismatch?r.check:r.pending?'验真期未结束':r.reason||'')+'</p><h3>当时可见</h3><p>'+escape(r.signals.join('　·　')||'没有可还原的输入')+'</p>'+
      (note?'<h3>逐项替换 · 台</h3><p>'+note+'。后一步包含交互影响，替换次序会影响分摊。</p>':'')+
      (r.steps.length?table(['替换项','替换前','替换后','偏差贡献'],r.steps.map(s=>[escape(s.name),num(s.before),num(s.after),signed(s.contribution)])):'')+
      (r.error==null?'':'<p>已解释 '+signed(total)+'　未解释 '+signed(r.unexplained)+'　合计 '+signed(total+r.unexplained)+' 台</p>')+
      (peers.length?'<h3>同截点对照</h3>'+comparison(peers):'')+'<h3>更早已结算的相似案例</h3>'+comparison(similar)+
      '<details><summary>原始回放记录 · '+escape(r.id)+'</summary><pre>'+escape(JSON.stringify(raw,null,2))+'</pre></details>';
    if(!dialog.open)dialog.showModal();dialog.scrollTop=0;
  }
  document.addEventListener('click',event=>{
    const carJump=event.target.closest?.('th.car-link[data-car-jump]');
    if(carJump){lab.openCar(carJump.dataset.carJump,carJump.dataset.carCol);return}
    const colHead=event.target.closest?.('th.col-switch[data-col]');
    if(colHead){lab.selectColumn(colHead.dataset.col);return}
    const d=event.target.closest?.('button')?.dataset;
    if(d&&'clearModel' in d){model.value='';sync('model');return}
    if(d?.view){openSection(d.view);return}
    if(d?.period){ledgerAll=d.period==='all';pageIndex=0;renderCases();return}
    if(d?.comparable){
      const r=recordIndex.get(d.comparable);
      point.value='';windowStart='';lab.selectRecord(r.id);return;
    }
    if(d&&'allYears' in d){el('year').value='';sync('year');return}
    if(d?.compareMethod){method.value=d.compareMethod;sync('method');return}
    if(d?.stage){stage.value=d.stage;sync('stage');return}
    if(d&&'holdout' in d){
      fleet.clear();model.value='';windowStart='';sync('model');return;
    }
    if(d&&'resetRange' in d){
      fleet.clear();point.value=model.value='';windowStart='';timeline='key';lab.clearValidation();sync('model');return;
    }
    const sectionBtn=event.target.closest?.('[data-open-section]');
    if(sectionBtn){
      openSection(sectionBtn.dataset.openSection);
      return;
    }
    if(event.target.dataset.timeline){
      timeline=event.target.dataset.timeline;
      windowStart=point.value='';
      render();
      result.querySelector('[data-timeline][aria-pressed=true]')?.focus({preventScroll:true});
      return;
    }
    if(event.target.dataset.measure){
      const wrap=result.querySelector('.heat-wrap');
      const {scrollTop,scrollLeft}=wrap;
      measure=event.target.dataset.measure;
      render();
      result.querySelector('.heat-wrap').scrollTo(scrollLeft,scrollTop);
      result.querySelector('[data-measure][aria-pressed=true]').focus({preventScroll:true});
      return;
    }
    const anomPill=event.target.closest?.('[data-anom-pill]');
    if(anomPill){
      el('direction').value=anomPill.dataset.anomPill;
      pageIndex=0;
      renderCases();
      saveFilters();
      return;
    }
    const jumpSingle=event.target.closest?.('[data-jump-single]');
    if(jumpSingle){
      applySection('single');
      lab.selectRecord(jumpSingle.dataset.jumpSingle);
      return;
    }
    if(event.target.dataset.move){pageIndex+=Number(event.target.dataset.move);renderCases();saveFilters();return}
    if(event.target.hasAttribute('data-close'))el('detail').close();
    if(event.target.dataset.entry&&!event.target.classList.contains('heat'))drill(recordIndex.get(event.target.dataset.entry));
  });
  document.addEventListener('keydown',event=>{
    if(!['Enter',' '].includes(event.key))return;
    const carJump=event.target.closest?.('th.car-link[data-car-jump]');
    if(carJump){event.preventDefault();lab.openCar(carJump.dataset.carJump,carJump.dataset.carCol);return}
    const colHead=event.target.closest?.('th.col-switch[data-col]');
    if(colHead){event.preventDefault();lab.selectColumn(colHead.dataset.col)}
  });
  function renderCases(){
    if(ledger.open)el('case-table').innerHTML=cases();
    else{
      ledger.querySelector('summary').textContent='逐活动明细 · A 原始回放与留档';
    }
  }
  ledger.ontoggle=()=>{renderCases();saveFilters()};
  function syncSelectionHighlight(){
    const matrix=result.querySelector('.matrix');
    if(!matrix)return;
    const active=matrix.querySelector('button.heat[aria-pressed="true"]');
    if(!active)return;
    const row=active.closest('tr');
    if(row)row.classList.add('is-active-row');
    const axis=active.closest('tbody')?.querySelector('th.axis');
    if(axis)axis.classList.add('is-active-axis');
    const col=active.dataset.column;
    if(!col)return;
    for(const th of matrix.querySelectorAll('thead th[data-col]')){
      if(th.dataset.col===col)th.classList.add('is-active-col');
    }
    for(const td of matrix.querySelectorAll('tbody td[data-col]')){
      if(td.dataset.col===col)td.classList.add('is-active-col');
    }
    for(const btn of matrix.querySelectorAll('tbody button.heat[data-column]')){
      if(btn.dataset.column===col)btn.closest('td')?.classList.add('is-active-col');
    }
  }
  const filterToggle=el('filterToggle');
  function updateFilterSummary(){
    const summary=el('filterSummary');
    if(!summary)return;
    const textOf=node=>node?.selectedOptions?.[0]?.textContent?.trim()||'';
    const parts=[el('brand').value,el('year').value,textOf(stage),textOf(metric)];
    if(!method.closest('label')?.hidden&&method.value)parts.push(textOf(method));
    if(point.value)parts.push(textOf(point));
    if(model.value)parts.push(textOf(model));
    summary.textContent=parts.filter(Boolean).join(' · ');
  }
  if(filterToggle){
    filterToggle.onclick=()=>{
      const expanded=document.body.classList.toggle('filters-expanded');
      filterToggle.setAttribute('aria-expanded',String(expanded));
      const caret=filterToggle.querySelector('.filter-toggle-caret');
      if(caret)caret.textContent=expanded?'收起筛选':'展开筛选';
    };
  }
  function render(record){
    const [brand,year]=fleet.scope();
    const source=byMetric();
    choices(el('year'),unique([year,...source.map(Portfolio.year)]).sort().reverse(),'全部年度',{},year);
    choices(el('brand'),unique([brand,...source.map(Portfolio.brand)]).sort(),'鸿蒙智行全系',{},brand);
    fleet.setScope(el('brand').value,el('year').value);
    if(!record)choices(model,source.filter(fleet.visible).map(r=>r.model),'全部活动');
    if(record&&(!atPoint(record)||!byModel(record)||!withMethod(record))){
      if(!atPoint(record))point.value=record.label;
      if(!byModel(record))model.value=record.model;
      if(!withMethod(record))method.value=record.method;
      sync('record');
    }
    if(point.options.length)point.options[0].text='全部时点';
    updateFilterSummary();
    result.innerHTML=methods(record?.label);
    shownColumn=lab.column();
    renderCases();
    lab.after();
    syncSelectionHighlight();
    if(!restoring)saveFilters();
  }
  result.addEventListener('change',event=>{
    if(event.target.id==='windowStart'){windowStart=event.target.value;render()}
  });
  for(const filter of document.querySelectorAll(controls))filter.onchange=()=>{
    if(filter.closest('#case-filters')){pageIndex=0;renderCases();saveFilters()}
    else sync(filter.id);
  };
  let restoring=true;
  choices(metric,byStage().map(r=>r.metric),null,data.metrics,query.get('metric')||businessLabel[stage.value]);
  sync('restore');
  for(const control of document.querySelectorAll(controls)){
    if(!query.has(control.id))continue;
    const value=query.get(control.id);
    if(!control.options||[...control.options].some(o=>o.value===value))control.value=value;
  }
  if(stage.value!=='steady'&&point.value){timeline='daily';sync('restore')}
  fleet.setScope(query.get('brand')||'',query.get('year')||'');
  pageIndex=Math.max(0,parseInt(query.get('page'),10)||0);
  if(query.has('issue'))lab.restoreIssue(query.get('issue'));
  render();
  const scroll=Number(query.get('scroll'));
  if(scroll>0)window.scrollTo(0,scroll);
  else if(ledger.open)ledger.scrollIntoView();
  restoring=false;
  saveFilters();
  if(live&&query.has('entry')){
    const original=recordIndex.get(query.get('entry'));
    if(original)drill(original);
    else{
      const note=document.createElement('p');
      note.textContent='原回放记录已不在当前报告中';
      result.prepend(note);
    }
  }
  if(integrated){
    let handle;
    window.addEventListener('scroll',()=>{
      clearTimeout(handle);handle=setTimeout(saveFilters,120);
    },{passive:true});
  }
})();
