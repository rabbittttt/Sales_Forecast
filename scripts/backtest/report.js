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
  data.detail=data.rows.concat(data.archived||[]);
  const rows=data.rows;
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
    if(change==='stage')choices(metric,byStage().map(r=>r.metric),null,data.metrics,businessLabel[stage.value]);
    const list=byMetric();
    choices(point,unique(list.map(r=>r.label)).sort(orderLabels),'全部时点');
    const methods=panel==='tuning'?(data.tuning?.summary||[]).filter(r=>r.stage===stage.value&&r.metric===metric.value):list;
    choices(method,methods.map(r=>r.method),'全部方法');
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
    send('forecast:filters',{...values,panel,page:String(pageIndex),scroll:String(window.scrollY)});
  }
  function reviewButton(r,text='复盘'){
    return live?'<button data-review="'+escape(r.id)+'">'+escape(text)+'</button>':'';
  }
  function review(r){
    if(!r)return;
    saveFilters();
    send('forecast:review',{entry:r.id,model:r.model,stage:r.stage,metric:r.metric,day:r.cutoff,
      activity:r.activity,label:r.label,method:r.selected||r.method,batch:r.source==='当日留档'?'':r.batch});
  }
  function methods(){
    const all=data.summary.filter(r=>r.stage===stage.value&&r.metric===metric.value&&atPoint(r)).sort((a,b)=>orderLabels(a.label,b.label));
    const group=all.filter(withMethod);
    const rule=all.filter(r=>r.method==='择优规则');
    const improved=rule.filter(r=>r.switches&&r.decision==='择优后改善');
    const held=rule.filter(r=>r.switches&&r.decision!=='择优后改善');
    const summary=items=>items.length?items.map(r=>escape(r.label)+'（'+delta(r.pairedDelta,' 个百分点')+'，n='+r.pairedN+'）').join('、'):'无';
    const tested=rule.filter(r=>r.switches).length;
    const note=!rule.some(r=>r.pairedN)?'<p><b>现行基准无可比样本</b>　暂不判断是否切换。</p>':tested?'<p><b>择优后 WAPE 下降</b>　'+summary(improved)+'</p><p><b>未稳定改善或样本不足</b>　'+summary(held)+'</p>':
      '<p><b>沿用基准</b>　当前时点未达到历史留出切换条件。</p>';
    const detail=byMetric().filter(r=>r.method==='择优规则'&&atPoint(r)&&byModel(r)).sort((a,b)=>b.cutoff.localeCompare(a.cutoff));
    return note+'<h2>方法对比 · 同批活动</h2>'+
      table(['时点','方法','出数覆盖','共同样本','活动数','MAE（台）','WAPE','净偏差（台）','缺实绩','待结算','实绩零','未出数','最大偏差案例','偏差（台）'],
        group.map(r=>[escape(r.label),escape(r.method),pct(r.coverage),r.n,r.activities,num(r.mae),pct(r.wape),signed(r.bias),r.missing,r.pending,r.zero,r.noForecast,escape(r.worst),signed(r.worstError)]))+
      (stage.value!=='steady'?'':'<h2>平销两种历史基准 · 同一验真周</h2>'+
        table(['时点','方法','共同起报数','活动数','MAE（台）','WAPE','净偏差（台）','最大偏差案例','偏差（台）'],
          data.steadyPairs.filter(r=>r.metric===metric.value&&withMethod(r)&&atPoint(r)&&r.n)
            .map(r=>[escape(r.label),escape(r.method),r.n,r.activities,num(r.mae),pct(r.wape),signed(r.bias),escape(r.worst),signed(r.worstError)])))+
      '<h2>与基准逐一配对</h2>'+
      table(['时点','方法','基准','配对数','方法 WAPE','基准 WAPE','变化（百分点）','可比切换次数','结论'],
        group.filter(r=>r.method!==r.baseline).map(r=>[escape(r.label),escape(r.method),escape(r.baseline),r.pairedN,pct(r.pairedWape),pct(r.pairedBaseWape),signed(r.pairedDelta),r.switches,escape(r.decision)]))+
      '<h2>当时建议 · 逐次向前验证</h2>'+
      table(['截止日','车型或活动','时点','采用方法','训练活动','预测（台）','较基准（台）','实绩（台）','误差（台）','选择依据'],
        detail.map(r=>[r.cutoff,reviewButton(r,r.model)||escape(r.model),escape(r.label),escape(r.prediction==null?'暂无推荐':r.selected),r.support,num(r.prediction),signed(diff(r.prediction,r.basePrediction)),num(r.actual),signed(r.error),escape(r.decision)]));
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
    const same=r=>r.stage===stage.value&&withMethod(r)&&(r.metric===metric.value||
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
  function baselineDiff(r){
    return Number.isFinite(r.error)&&Number.isFinite(r.basePrediction)?Math.abs(r.error)-Math.abs(r.basePrediction-r.actual):null;
  }
  function rankStatus(r){
    if(r.actual==null)return '待结算';
    return r.error==null?'未出数':r.error>0?'高估':r.error<0?'低估':'准确';
  }
  function detailButton(r){
    return '<button data-entry="'+escape(r.id)+'">'+escape(r.model)+'</button>';
  }
  function cases(){
    const direction=el('direction').value,relative=el('relative').value,min=el('minimum').valueAsNumber||0,src=el('source').value;
    const list=data.detail.filter(r=>r.stage===stage.value&&r.metric===metric.value&&byModel(r)&&withMethod(r)&&atPoint(r))
      .filter(r=>!src||src===r.source)
      .filter(r=>!min||(r.error!=null&&Math.abs(r.error)>=min))
      .filter(r=>!direction||rankStatus(r)===direction||direction==='正常'&&r.error!=null&&Math.abs(r.error)<=r.actual*.1)
      .filter(r=>!relative||baselineDiff(r)!=null&&String(Math.sign(baselineDiff(r)))===relative)
      .sort((a,b)=>(Math.abs(b.error??0)||0)-(Math.abs(a.error??0)||0)||b.cutoff.localeCompare(a.cutoff));
    const pageSize=100;
    const start=Math.min(pageIndex*pageSize,Math.max(0,list.length-1));
    return '<h2>逐活动明细 · '+list.length+' 条</h2>'+
      (list.length<=pageSize?'':'<p class="pagination"><button data-move="-1" '+(start?'':'disabled')+'>上一页</button>　'+(start+1)+'–'+Math.min(start+pageSize,list.length)+'　<button data-move="1" '+(start+pageSize>=list.length?'disabled':'')+'>下一页</button></p>')+
      table(['车型或活动','来源','截止日','时点','方法','预测','实绩','净偏差','较基准多错','方向','未解释','原因'],
        list.slice(start,start+pageSize).map(r=>[detailButton(r)+reviewButton(r),escape(r.source),r.cutoff,escape(r.label),escape(r.method),
          num(r.prediction),num(r.actual),signed(r.error),signed(baselineDiff(r)),rankStatus(r),signed(r.unexplained),escape(r.reason||'')]));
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
      '<p>预测 '+num(r.prediction)+'　实绩 '+num(r.actual)+'　净偏差 '+signed(r.error)+' 台</p>'+
      '<p class="muted">'+escape(r.reason||'')+'</p><h3>当时可见</h3><p>'+escape(r.signals.join('　·　')||'没有可还原的输入')+'</p>'+
      (note?'<h3>逐项替换 · 台</h3><p>'+note+'。后一步包含交互影响，替换次序会影响分摊。</p>':'')+
      (r.steps.length?table(['替换项','替换前','替换后','偏差贡献'],r.steps.map(s=>[escape(s.name),num(s.before),num(s.after),signed(s.contribution)])):'')+
      (r.error==null?'':'<p>已解释 '+signed(total)+'　未解释 '+signed(r.unexplained)+'　合计 '+signed(total+r.unexplained)+' 台</p>')+
      '<h3>同截点对照</h3>'+comparison(peers)+'<h3>更早已结算的相似案例</h3>'+comparison(similar)+
      '<details><summary>原始回放记录 · '+escape(r.id)+'</summary><pre>'+escape(JSON.stringify(raw,null,2))+'</pre></details>';
    if(!dialog.open)dialog.showModal();dialog.scrollTop=0;
  }
  document.addEventListener('click',event=>{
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