(() => {
  'use strict';
  document.body.classList.toggle('embedded',window.self!==window.top);
  const query=new URLSearchParams(location.search);
  const section=window.self!==window.top?query.get('section'):null;
  const integrated=['overview','review','tuning'].includes(section);
  const live=integrated && location.protocol!=='file:';
  function send(type,values){
    if(integrated)parent.postMessage({type,values},location.protocol==='file:'?'*':location.origin);
  }
  const data=JSON.parse(document.querySelector('#study-data').textContent);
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
  data.detail=rows.concat((data.archived||[]).filter(current));
  let measure=query.get('measure')==='error'?'error':'accuracy';
  let windowStart=query.get('windowStart')||'';
  let timeline=['progress','daily'].includes(query.get('timeline'))?query.get('timeline'):'key';
  const byStage=()=>rows.filter(r=>r.stage===stage.value);
  const byMetric=()=>byStage().filter(r=>r.metric===metric.value);
  const atPoint=r=>!point.value||point.value===r.label;
  const withMethod=r=>!method.value||r.method===method.value;
  const byModel=r=>!model.value||model.value===r.model;
  const businessLabel={small:'small_orders',launch:'gross',steady:'W1'};
  const order=s=>s.includes('收盘')?1000+parseInt(s.slice(1)):s.includes('+')?parseInt(s.slice(4)):s.includes(':')?50+parseInt(s.slice(3)):s==='起始日'?0:1;
  const orderLabels=(a,b)=>order(a)-order(b);
  choices(stage,['small','launch','steady'].filter(k=>rows.some(r=>r.stage===k)),null,data.stages,query.get('stage')||'launch');
  function sync(change){
    pageIndex=0;
    if(change==='stage'){
      choices(metric,byStage().map(r=>r.metric),null,data.metrics,businessLabel[stage.value]);
      point.value=method.value=model.value='';
    }
    const list=byMetric();
    choices(point,unique(list.map(r=>r.label)).sort(orderLabels),'全部时点');
    if(panel==='methods'&&stage.value!=='steady'&&point.value)timeline='daily';
    const methods=panel==='tuning'?(data.tuning?.summary||[]).filter(r=>r.stage===stage.value&&r.metric===metric.value):list;
    const names=(production[stage.value]||[]).filter(m=>methods.some(r=>r.method===m));
    choices(method,names,'全部方法');
    method.closest('label').hidden=names.length<2;
    if(change!=='restore'&&change!=='panel')windowStart='';
    if(panel==='tuning'){
      const segments=parameterRows().map(r=>r.segment);
      choices(el('segment'),['全部活动',...segments],null);
    }
    choices(model,list.map(r=>r.model),'全部活动');
    if(!restoring)render();
  }
  let panel=section==='tuning'?'tuning':section==='review'?'cases':
    ['methods','timing','cases'].includes(query.get('panel'))?query.get('panel'):'methods';
  let pageIndex=0;
  if(integrated){
    for(const button of document.querySelectorAll('[data-panel]')){
      button.hidden=section!=='overview'||button.dataset.panel==='tuning'||(!live&&button.dataset.panel==='cases');
    }
    document.body.classList.add('integrated',section);
  }
  function saveFilters(){
    const values=Object.fromEntries([...document.querySelectorAll('#filters select,#filters input')].map(c=>[c.id,c.value]));
    send('forecast:filters',{...values,panel,measure,timeline,windowStart,page:String(pageIndex),scroll:String(window.scrollY)});
  }
  function reviewButton(r,text='复盘'){
    return live?'<button data-review="'+escape(r.id)+'">'+escape(text)+'</button>':'';
  }
  function review(r){
    if(!r)return;
    saveFilters();
    send('forecast:review',{entry:r.id,model:r.model,stage:r.stage,metric:r.metric,day:r.cutoff,
      activity:r.activity,label:r.label,method:r.method,batch:r.source==='当日留档'?'':r.batch});
  }
  function rankStatus(r){
    if(r.pending)return '待结算';
    if(!Number.isFinite(r.actual))return '缺实绩';
    if(!Number.isFinite(r.prediction))return '未出数';
    return r.prediction>r.actual?'高估':r.prediction<r.actual?'低估':'准确';
  }
  function accuracy(r){
    if(r.pending||!(r.actual>0)||!Number.isFinite(r.prediction))return null;
    // Round once so the displayed value and colour agree at each threshold.
    return Math.max(0,Math.round(1000-1000*Math.abs(r.prediction-r.actual)/r.actual)/10);
  }
  const bands=[
    ['poor','<70%'],['fair','70–84.9%'],['good','85–94.9%'],['best','≥95%']
  ];
  const milestones=[10,25,50,75,90];
  const finalDays=[7,3,1];

  function cycleDays(row){
    // Calendar length belongs to the configured activity, not the last replay in this file.
    const days=(Date.parse(row.end)-Date.parse(row.start))/86400000+1;
    return Number.isInteger(days)&&days>0?days:null;
  }
  function timeColumns(list,steady){
    const absolute=unique(list.map(r=>steady?r.asOf:r.label))
      .sort(steady?(a,b)=>b.localeCompare(a):orderLabels);
    const progress=!steady&&!point.value&&timeline==='progress';
    const key=!steady&&!point.value&&timeline==='key';
    if(progress){
      windowStart='';
      return {columns:milestones.map(percent=>({label:percent+'%',percent})),range:'',progress};
    }
    // Slices limit visible columns only. The original day selector still covers every replay.
    const elapsed=[],regular=[];
    for(const label of absolute){
      if(!key)regular.push(label);
      else if(label.includes('+'))elapsed.push(label);
      else if(label.endsWith('收盘')){
        const day=parseInt(label.slice(1),10);
        if(day<=3||day%7===0)regular.push(label);
      }
    }
    const size=steady?8:key?9:12;
    const windows=[];
    for(let i=0;i<regular.length;i+=size)windows.push(regular.slice(i,i+size));
    const selected=windows.find(w=>w[0]===windowStart)||windows[0]||[];
    windowStart=windows.length>1?selected[0]:'';
    const caption=w=>steady?w.at(-1)+' 至 '+w[0]:
      (w.length===1?w[0]:w[0]+' – '+w.at(-1)).replaceAll(' 收盘','');
    const range=!windowStart?'':'<label class="range">'+(steady?'起报日':'时段')+'<select id="windowStart">'+
      windows.map(w=>'<option value="'+escape(w[0])+'" '+(w===selected?'selected':'')+'>'+escape(caption(w))+'</option>').join('')+'</select></label>';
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
    return {row:group.cells.get(label+'|'+method),reason:label+' 未回放'};
  }
  function timelineButtons(){
    const views=[['key','关键时点'],['progress','周期进度'],['daily',stage.value==='small'?'分时与逐日':'逐日收盘']];
    return '<div class="measure timeline" role="group" aria-label="时点口径">'+views.map(([id,label])=>
      '<button data-timeline="'+id+'" aria-pressed="'+(timeline===id)+'">'+label+'</button>').join('')+'</div>';
  }
  function heatCell(r,reason,progress){
    if(!r)return '<td class="gap" title="'+escape(reason)+'">—</td>';
    const score=accuracy(r);
    const error=r.pending?null:diff(r.prediction,r.actual);
    const status=rankStatus(r);
    let tone='missing',value=status;
    if(error!=null){
      if(measure==='error'){
        tone=error>0?'over':error<0?'under':'exact';
        value=delta(error);
      }else if(score!=null){
        tone=bands[score>=95?3:score>=85?2:score>=70?1:0][0];
        value=pct(score);
      }else value='实绩为零';
    }
    const point=r.stage==='steady'?r.asOf+' 起报 · '+r.periodStart+' 至 '+r.periodEnd:r.cutoff+' · '+r.label;
    const hint=[r.model,point,r.method+' · '+data.metrics[r.metric],
      '预测 '+num(r.prediction)+' 台　实绩 '+num(r.pending?null:r.actual)+' 台',
      error==null?status:'偏差 '+delta(error)+' 台'+(score==null?'':'　准确率 '+pct(score)),
      !r.pending&&r.reason].filter(Boolean).join('\n');
    const day=progress?' data-day="D'+escape(r.day)+'"':'';
    return '<td><button class="heat '+tone+'"'+day+' data-entry="'+escape(r.id)+'" title="'+escape(hint)+
      '" aria-label="'+escape(hint)+'">'+value+'</button></td>';
  }
  function methods(){
    const list=byMetric().filter(r=>atPoint(r)&&byModel(r)&&withMethod(r));
    const steady=stage.value==='steady';
    if(!list.length)return '<h2>车型预测表现</h2>'+(steady?'':timelineButtons())+'<p class="muted">当前筛选无回测记录</p>';
    const methods=production[stage.value].filter(m=>list.some(r=>r.method===m));
    const {columns,range,progress}=timeColumns(list,steady);
    const activities=new Map();
    for(const r of list){
      const key=r.activity||r.model;
      if(!activities.has(key))activities.set(key,{model:r.model,start:r.start||'',days:cycleDays(r),cells:new Map()});
      const label=steady?r.asOf:r.label;
      activities.get(key).cells.set(label+'|'+r.method,r);
    }
    const groups=[...activities.values()].sort((a,b)=>
      b.start.localeCompare(a.start)||a.model.localeCompare(b.model,'zh-CN',{numeric:true}));
    // Keep the launch method rows in the same order across all date windows.
    const stacked=methods.length===2&&!progress&&!point.value;
    const span=stacked?1:methods.length;
    const seen=new Set();
    let scored=0,displayed=0;
    function cell(g,c,m){
      const {row,reason}=lookup(g,c,m);
      if(row&&!seen.has(row)){
        // A weekly close can also be a closing milestone. Never count that forecast twice.
        seen.add(row);
        if(measure==='error'?!row.pending&&diff(row.prediction,row.actual)!=null:accuracy(row)!=null)scored++;
      }
      return heatCell(row,reason,progress);
    }
    const body=groups.map(g=>{
      if(windowStart&&!columns.some(c=>!c.before&&methods.some(m=>lookup(g,c,m).row)))return '';
      displayed++;
      const axis='<th scope="'+(stacked?'rowgroup':'row')+'" class="axis" rowspan="'+(stacked?2:1)+'">'+escape(g.model)+
        (!steady&&g.days?'<small>'+g.days+' 天</small>':'')+'</th>';
      if(stacked)return '<tbody>'+methods.map((m,i)=>'<tr>'+(i?'':axis)+'<th class="method-axis" scope="row">'+escape(m)+'</th>'+
        columns.map(c=>cell(g,c,m)).join('')+'</tr>').join('')+'</tbody>';
      return '<tbody><tr>'+axis+columns.map(c=>methods.map(m=>cell(g,c,m)).join('')).join('')+'</tr></tbody>';
    }).join('');
    const legend=measure==='error'?[['under','低估'],['exact','准确'],['over','高估']]:bands;
    const tools='<div class="heat-tools">'+(steady?'':timelineButtons())+range+'<div class="legend">'+legend.map(([tone,label])=>
      '<span><i class="'+tone+'"></i>'+escape(label)+'</span>').join('')+'</div>'+
      '<div class="measure">'+[['accuracy','准确率'],['error','偏差（台）']].map(([id,label])=>
        '<button data-measure="'+id+'" aria-pressed="'+(measure===id)+'">'+label+'</button>').join('')+'</div></div>';
    const head='<thead><tr><th class="axis" rowspan="'+span+'">车型 / 活动</th>'+(stacked?'<th class="method-axis">方法</th>':'')+
      columns.map(c=>'<th colspan="'+span+'" scope="colgroup"'+(c.before?' class="closing"':'')+'>'+escape(c.label)+'</th>').join('')+'</tr>'+
      (span===1?'':'<tr>'+columns.map(()=>methods.map(m=>'<th scope="col">'+escape(m)+'</th>').join('')).join('')+'</tr>')+'</thead>';
    const title=stage.value==='small'?'小订预测':escape(data.stages[stage.value]+' · '+data.metrics[metric.value])+
      (stage.value==='launch'&&methods.length===1?' · '+escape(methods[0]):'');
    const info=displayed+' 个活动　'+columns.length+' 个'+(steady?'起报日':'时点')+'　有效记录 '+scored+' / '+seen.size;
    const foot=measure==='error'?'偏差 = 预测量 − 实绩量':'准确率 = 1 − 绝对偏差 ÷ 实绩，最低 0%';
    const basis=progress?'周期按自然日计算，取首次达到对应比例的收盘日　·　':
      columns.some(c=>c.before)?'同一收盘日的重复记录只计一次　·　':'';
    const style=stacked?'stacked':span===2?'paired':'';
    return '<h2 class="heat-title">'+title+'<small>'+info+'</small></h2>'+tools+
      '<div class="scroll heat-wrap"><table class="matrix '+style+(columns.length>10?' compact':'')+'" aria-label="'+title+' · '+(measure==='error'?'偏差台数':'预测准确率')+'">'+
      head+body+'</table></div><p class="muted heat-foot">'+basis+foot+'　·　— 无记录</p>'+
      (progress?'':pointSummary(columns));
  }
  function pointSummary(columns){
    // Summary rows are grouped by actual issue label, never by a relative milestone.
    const steady=stage.value==='steady';
    if(model.value||data.steadyPairs||(steady&&windowStart))return '';
    const labels=new Set(columns.filter(c=>!c.before).map(c=>c.label));
    const group=data.summary.filter(r=>r.stage===stage.value&&r.metric===metric.value&&withMethod(r)&&
      (steady?atPoint(r):labels.has(r.label)))
      .sort((a,b)=>orderLabels(a.label,b.label)||production[a.stage].indexOf(a.method)-production[b.stage].indexOf(b.method));
    if(!group.length)return '';
    return '<details><summary>分时点偏差汇总'+(stage.value==='launch'?' · 两法共同样本':'')+'</summary>'+
      table(['时点','方法','样本数','出数覆盖','平均绝对偏差（台）','WAPE','净偏差（台）','缺实绩','待结算','实绩零','未出数','最大偏差案例','偏差（台）'],
        group.map(r=>[escape(r.label),escape(r.method),r.n,pct(r.coverage),num(r.mae),pct(r.wape),signed(r.bias),
          r.missing,r.pending,r.zero,r.noForecast,escape(r.worst),signed(r.worstError)]))+'</details>';
  }
  function parameterRows() {
    return (data.tuning?.summary||[]).filter(r=>r.stage===stage.value&&r.metric===metric.value&&atPoint(r)&&withMethod(r));
  }
  function tuning() {
    if(!data.tuning)return '<p class="muted">该报告未包含参数回放。</p>';
    const entries=parameterRows().filter(r=>r.segment===el('segment').value).sort((a,b)=>orderLabels(a.label,b.label));
    const info=data.tuning.support[stage.value];
    const test=data.tuning.testBatch?'<b>仅验证流程</b>　':'';
    const gaps=[];
    if(!info?.prices)gaps.push('无可还原价格');
    if(stage.value!=='steady'&&!info?.blind)gaps.push('缺盲订标识');
    const basis=test+'按现有配置回算'+(gaps.length?'　·　'+gaps.join('　·　'):'');
    const rows=entries.map(r=>{
      const supported=r.comparisons.some(c=>c.paired>0);
      const verdict=r.recommended?'<b class="adjust">'+escape(r.recommended)+'</b>':supported?'沿用原参数':'无法判断';
      const reason=r.n&&!supported?'无可还原的候选参数':r.reason;
      return [escape(r.label),escape(r.method),verdict,escape(reason),r.n,r.trainN,r.holdoutN,
        escape(r.candidate||'—'),pct(r.baseWape),pct(r.wape),signed(r.delta),
        r.holdoutPaired?r.wins+' / '+r.holdoutPaired:'—'];
    });
    const comparisons=entries.flatMap(r=>(r.comparisons||[]).map(c=>[escape(r.label),escape(r.method),escape(c.candidate),
      c.paired+' / '+c.n,c.changedN,pct(c.trainBaseWape),pct(c.trainWape),c.holdoutPaired+' / '+c.holdoutN,
      pct(c.holdoutBaseWape),pct(c.holdoutWape),signed(c.holdoutDelta),c.holdoutWins,c.holdoutLosses]));
    const evaluation=entries.map(r=>[escape(r.label),escape(r.method),r.forwardN,r.forwardSwitches,
      pct(r.forwardBaseWape),pct(r.forwardWape),signed(r.forwardDelta),signed(r.forwardBaseBias),signed(r.forwardBias),
      r.forwardWins,r.forwardLosses,r.missing,r.noForecast,r.zero]);
    return '<p>'+basis+'</p><h2>参数建议 · '+escape(el('segment').value)+'</h2>'+
      table(['时点','预测方法','建议','判定依据','可比活动','训练','留出','训练首选','留出原 WAPE','留出候选 WAPE','变化（百分点）','改善 / 配对'],rows,'该时点没有已结算的可比活动')+
      '<details><summary>判定口径</summary><p>训练和留出各至少 3 个独立活动。只按训练误差选定一个方案，两个阶段的 WAPE 均须下降至少 2 个百分点、改善活动过半且不损失出数覆盖。样本不足时保留原参数。评分倍数仅作用于已有证据，随后重新归一。</p>'+
      '<p>分场景独立评估，发布类型按当前配置回算。有盲订仅代表活动标识，不能确认逐单转化。每个时点单独比较，不跨时点累计样本。</p></details>'+
      '<h2>逐次向前验证 · 当时可选的参数</h2>'+
      table(['时点','预测方法','可比活动','调整次数','原 WAPE','调整后 WAPE','变化（百分点）','原偏差（台）','调整后偏差（台）','改善','恶化','缺实绩','未出数','零实绩'],evaluation)+
      '<details><summary>场景与时间</summary><p>每次仅使用该时点前已结算的其他活动，按盲订标识、发布类型、改款或换代、全部活动的顺序查找可用样本。平销只计同一活动最近的可比周，按锁单验证。</p></details>'+
      '<h2>候选参数对比 · 同批配对</h2>'+
      table(['时点','预测方法','参数方案','配对 / 可比','预测有变化','训练原 WAPE','训练候选','留出配对 / 留出','留出原 WAPE','留出候选','变化（百分点）','改善','恶化'],comparisons,
        '可还原的参考车或分时数据不足');
  }
  function timing(){
    const stats=data.timing;
    const same=r=>current(r)&&r.stage===stage.value&&withMethod(r)&&(r.metric===metric.value||
        (r.metric==='W'&&stage.value==='steady'&&metric.value!=='4W'));
    const match=r=>!point.value||r.metric==='W'||atPoint(r)||r.nextLabel===point.value;
    const timingRows=stats.points.filter(r=>same(r)&&match(r)).sort((a,b)=>orderLabels(a.label,b.label));
    const pairs=stats.comparisons.filter(r=>same(r)&&match(r));
    const decisions=stats.decisions.filter(same);
    const all=stats.cases.filter(r=>same(r)&&match(r)&&byModel(r)).sort((a,b)=>b.improvement-a.improvement);
    const improvements=[...all.filter(r=>r.improvement>0),...all.filter(r=>r.improvement<0).reverse(),...all.filter(r=>r.improvement===0)];
    const detail=byMetric().filter(r=>atPoint(r)&&withMethod(r)&&byModel(r)).sort((a,b)=>b.cutoff.localeCompare(a.cutoff));
    const shift=stage.value==='steady'?'同一验真周 · 缩短提前期':'相邻可比时点';
    return '<h2>首次达标与最低误差 · 共同活动</h2>'+
      table(['序列','方法','共同活动','区间留出','首次可靠','达标时覆盖率','最低 WAPE 时点','最低 WAPE','判定依据'],
        decisions.map(r=>[escape(r.series),escape(r.method),r.n,r.intervalN,escape(r.first||'未达标'),pct(r.firstCoverage),escape(r.best||'无稳定结论'),pct(r.bestWAPE),escape(r.reason||'通过')]),'没有覆盖多个时点的可比活动')+
      '<details><summary>同批活动的误差与区间覆盖</summary>'+
        table(['序列','方法','时点','活动数','MAE（台）','WAPE','共同留出数','实测覆盖','宽度（台）'],
          decisions.flatMap(d=>d.cohort.map(r=>[escape(d.series),escape(d.method),escape(r.label),r.n,num(r.mae),pct(r.wape),r.intervalN,pct(r.coverage),num(r.width)])))+'</details>'+
      '<details><summary>区间与可靠性门槛</summary>'+stats.rules.map(s=>'<p>'+escape(s)+'</p>').join('')+'</details>'+
      '<h2>各时点表现 · 80% 目标区间</h2>'+
      table(['时点','方法','有效活动','MAE（台）','WAPE','区间留出数','实测覆盖率','平均宽度（台）'],
        timingRows.map(r=>[escape(r.label),escape(r.method),r.n,num(r.mae),pct(r.wape),r.intervalN,pct(r.coverage),num(r.width)]))+
      '<h2>'+shift+' · 等待收益</h2>'+
      table(['时点','方法','共同活动','当前 WAPE','下次 WAPE','当前 MAE','下次 MAE','少错（台）','修订（台）','当前宽度','下次宽度'],
        pairs.map(r=>[escape(r.label+' → '+r.nextLabel),escape(r.method),r.n,pct(r.wape),pct(r.nextWAPE),num(r.mae),num(r.nextMAE),signed(r.improvement),num(r.revision),num(r.width),num(r.nextWidth)]))+
      '<h2>改善与恶化 · 按活动</h2>'+
      table(['活动','截止日','方法','时点','本次预测','下次预测','实绩','少错（台）','修订（台）'],
        improvements.map(r=>[escape(r.model),r.cutoff,escape(r.method),escape(r.label+' → '+r.nextLabel),num(r.prediction),num(r.nextPrediction),num(r.actual),signed(r.improvement),num(r.revision)]))+
      '<h2>逐次预测与区间</h2>'+
      table(['活动','截止日','时点','方法','预测','下界','上界','宽度','实绩','命中','历史活动','历史 MAE','历史 WAPE','区间状态'],
        detail.map(r=>[reviewButton(r,r.model)||escape(r.model),r.cutoff,escape(r.label),escape(r.method),num(r.prediction),num(r.lower),num(r.upper),num(r.width),num(r.actual),r.hit==null?'—':r.hit?'是':'否',num(r.historyN),num(r.historyMAE),pct(r.historyWAPE),escape(r.intervalReason)]));
  }
  function detailButton(r){
    return '<button data-entry="'+escape(r.id)+'">'+escape(r.model)+'</button>';
  }
  function cases(){
    const direction=el('direction').value,min=el('minimum').valueAsNumber||0,src=el('source').value;
    const list=data.detail.filter(r=>r.stage===stage.value&&r.metric===metric.value&&byModel(r)&&withMethod(r)&&atPoint(r))
      .filter(r=>!src||src===r.source)
      .filter(r=>!min||(r.error!=null&&Math.abs(r.error)>=min))
      .filter(r=>!direction||rankStatus(r)===direction||direction==='正常'&&r.error!=null&&Math.abs(r.error)<=r.actual*.1)
      .sort((a,b)=>(Math.abs(b.error??0)||0)-(Math.abs(a.error??0)||0)||b.cutoff.localeCompare(a.cutoff));
    const pageSize=100;
    const start=Math.min(pageIndex*pageSize,Math.max(0,list.length-1));
    return '<h2>逐活动明细 · '+list.length+' 条</h2>'+
      (list.length<=pageSize?'':'<p class="pagination"><button data-move="-1" '+(start?'':'disabled')+'>上一页</button>　'+(start+1)+'–'+Math.min(start+pageSize,list.length)+'　<button data-move="1" '+(start+pageSize>=list.length?'disabled':'')+'>下一页</button></p>')+
      table(['车型或活动','来源','截止日','时点','方法','预测','实绩','净偏差','准确率','方向','未解释','原因'],
        list.slice(start,start+pageSize).map(r=>[detailButton(r)+reviewButton(r),escape(r.source),r.cutoff,escape(r.label),escape(r.method),
          num(r.prediction),num(r.actual),signed(r.error),pct(accuracy(r)),rankStatus(r),signed(r.unexplained),escape(r.reason||'')]));
  }
  const recordIndex=new Map(data.detail.map(r=>[r.id,r]));
  function drill(r){
    const dialog=el('detail');
    const similar=r.similar.map(id=>recordIndex.get(id)).filter(Boolean);
    const peers=data.detail.filter(v=>v.activity===r.activity&&v.label===r.label&&v.cutoff===r.cutoff&&v.metric===r.metric&&v.id!==r.id);
    const comparison=list=>table(['活动','来源','截止日','方法','当时信号','预测','实绩','偏差'],list.map(v=>[
      detailButton(v),escape(v.source),v.cutoff,escape(v.method),escape(v.signals.join(' · ')),num(v.prediction),num(v.actual),signed(v.error)]));
    const raw=Object.fromEntries(Object.entries(r).filter(([k])=>!['similar','steps','signals','unexplained'].includes(k)));
    const total=r.steps.reduce((sum,v)=>sum+v.contribution,0);
    const note=r.method==='参数法'?'小订转化率 → 直接大定占比':r.method==='进度法'?'小转大累计进度 → 直接大定累计进度':'';
    dialog.innerHTML='<button data-close>关闭</button>'+reviewButton(r,'进入单车复盘')+'<h2>'+escape(r.model)+' · '+escape(r.label)+' · '+escape(r.method)+'</h2>'+
      '<p>'+escape(r.source)+'　'+escape(r.stamp||r.cutoff)+'　'+escape(data.metrics[r.metric])+'　'+rankStatus(r)+'</p>'+
      '<p>预测 '+num(r.prediction)+'　实绩 '+num(r.actual)+'　净偏差 '+signed(r.error)+' 台　准确率 '+(r.actual===0?'实绩为零':pct(accuracy(r)))+'</p>'+
      '<p class="muted">'+escape(r.pending?'验真期未结束':r.reason||'')+'</p><h3>当时可见</h3><p>'+escape(r.signals.join('　·　')||'没有可还原的输入')+'</p>'+
      (note?'<h3>逐项替换 · 台</h3><p>'+note+'。后一步包含交互影响，替换次序会影响分摊。</p>':'')+
      (r.steps.length?table(['替换项','替换前','替换后','偏差贡献'],r.steps.map(s=>[escape(s.name),num(s.before),num(s.after),signed(s.contribution)])):'')+
      (r.error==null?'':'<p>已解释 '+signed(total)+'　未解释 '+signed(r.unexplained)+'　合计 '+signed(total+r.unexplained)+' 台</p>')+
      (peers.length?'<h3>同截点对照</h3>'+comparison(peers):'')+'<h3>更早已结算的相似案例</h3>'+comparison(similar)+
      '<details><summary>原始回放记录 · '+escape(r.id)+'</summary><pre>'+escape(JSON.stringify(raw,null,2))+'</pre></details>';
    if(!dialog.open)dialog.showModal();dialog.scrollTop=0;
  }
  document.addEventListener('click',event=>{
    if(event.target.dataset.timeline){
      timeline=event.target.dataset.timeline;
      windowStart=point.value='';
      render();
      result.querySelector('[data-timeline][aria-pressed=true]').focus({preventScroll:true});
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
    if(event.target.dataset.review){review(recordIndex.get(event.target.dataset.review));return}
    if(event.target.dataset.move){pageIndex+=Number(event.target.dataset.move);render();return}
    if(event.target.hasAttribute('data-close'))el('detail').close();
    if(event.target.dataset.entry)drill(recordIndex.get(event.target.dataset.entry));
  });
  function render(){
    for(const b of document.querySelectorAll('[data-panel]'))b.setAttribute('aria-pressed',String(b.dataset.panel===panel));
    el('case-filters').hidden=panel!=='cases';
    el('segmentFilter').hidden=panel!=='tuning';
    model.closest('label').hidden=panel==='tuning';
    if(point.options.length)point.options[0].text=panel==='methods'&&stage.value!=='steady'?'不限':'全部时点';
    const contents=document.createElement('template');
    contents.innerHTML=panel==='methods'?methods():panel==='tuning'?tuning():panel==='timing'?timing():cases();
    const sections=document.createDocumentFragment();
    let section;
    for (const item of Array.from(contents.content.children)) {
      if (!section || item.tagName==='H2') {
        section=document.createElement('section');
        section.className=item.tagName==='H2'?'panel':'report-note';
        sections.append(section);
      }
      section.append(item);
    }
    result.replaceChildren(sections);
    const range=el('windowStart');
    if(range)range.onchange=()=>{windowStart=range.value;render()};
    if(!restoring)saveFilters();
  }
  for(const b of document.querySelectorAll('[data-panel]'))b.onclick=()=>{panel=b.dataset.panel;sync('panel')};
  for(const filter of document.querySelectorAll('#filters select,#filters input'))filter.onchange=()=>sync(filter.id);
  let restoring=true;
  choices(metric,byStage().map(r=>r.metric),null,data.metrics,query.get('metric')||businessLabel[stage.value]);
  sync('restore');
  for(const control of document.querySelectorAll('#filters input,#filters select')){
    if(!query.has(control.id))continue;
    const value=query.get(control.id);
    if(!control.options||[...control.options].some(o=>o.value===value))control.value=value;
  }
  if(panel==='methods'&&stage.value!=='steady'&&point.value)timeline='daily';
  if(panel==='tuning')choices(el('segment'),['全部活动',...parameterRows().map(r=>r.segment)],null);
  pageIndex=Math.max(0,parseInt(query.get('page'),10)||0);
  render();
  const scroll=Number(query.get('scroll'));
  if(scroll>0)window.scrollTo(0,scroll);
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