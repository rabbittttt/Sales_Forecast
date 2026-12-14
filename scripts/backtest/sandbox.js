'use strict';
(() => {
  const $=id=>document.getElementById(id);
  const query=new URL(location.href).searchParams;
  const name={small:'小订',launch:'首销',steady:'平销',small_orders:'总小订',gross:'总大定',small_to_big:'小转大',direct:'直接大定',W1:'第 1 周锁单',W2:'第 2 周锁单',W3:'第 3 周锁单',W4:'第 4 周锁单','4W':'四周锁单'};
  const num=n=>Number.isFinite(n)?n.toLocaleString('zh-CN',{maximumFractionDigits:1}):'—';
  const signed=n=>Number.isFinite(n)?(n>0?'+':'')+num(n):'—';
  const table=(headers,rows)=>{
    const scroll=document.createElement('div'),node=document.createElement('table');
    scroll.className='scroll';scroll.append(node);
    for(const [i,row] of [headers,...rows].entries()){
      const tr=node.insertRow();
      for(const x of row){const cell=document.createElement(i?'td':'th');cell.textContent=x??'—';tr.append(cell)}
    }
    return scroll;
  };
  const main=document.querySelector('main');
  const exit=new URL(location.href);
  for(const key of ['study','model','stage','day','owner','checkpoint','metric','activity','label','batch','method','entry','sandbox','workspace','slice','replay'])exit.searchParams.delete(key);
  $('exit').href=exit.href;
  let catalog,current,metric,trial,root,serial=0;
  function choices(id,values,value,formatter=v=>name[v]||v){
    const target=$(id);
    target.replaceChildren(...[...new Set(values)].map(v=>new Option(formatter(v),v)));
    if(values.includes(value))target.value=value;
    return target.value;
  }
  function endpoint(action,params={}){
    const url=new URL('api/research',location.href);
    url.search=new URLSearchParams({action,edition:catalog?.edition||'',key:current?.key||'',metric:metric||'',...params});
    return url.href;
  }
  async function get(action,params){
    const response=await fetch(endpoint(action,params),{cache:'no-store'});
    if(!response.ok)throw Error('批次或截点不可用，请刷新后重试');
    return response.json();
  }
  function fail(e){$('error').textContent=e.message||'当前截点不可用'}
  const reuse=document.createElement('button');
  reuse.textContent='沿用沙盒权重';
  $('calculate').after(reuse);
  function savedWeights(){
    const k=query.get('owner')||'';
    if(!k.startsWith('forecast-sandbox-weights:'+location.pathname+':')||current.model!==query.get('model'))return '';
    try{return localStorage.getItem(k)||''}catch{return ''}
  }
  reuse.onclick=async()=>{
    const token=serial;
    reuse.disabled=true;
    try{
      const frame=await mounts(endpoint('frame',{subject:'replay',forecastStage:current.stage,forecastCampaign:current.model,sandbox:1}),token,savedWeights());
      if(token!==serial||locked||!frame)return;
      root=frame;
      const values=read(root);
      const n=$('method').value==='参数法'?values.second:values.primary;
      tune();$('amount').value=Number.isFinite(n)?Math.round(n):'';
      refreshComparison?.();
      $('error').textContent=Number.isFinite(n)?'本次试算 · 沙盒权重':'沙盒权重下未出数';
    }catch(e){fail(e)}finally{if(token===serial&&!locked)reuse.disabled=false}
  };
  const switchMode=$('studySwitch');
  let blind=switchMode.checked=query.get('study')==='blind';
  const embedded=window.frameElement?.id==='forecastStudyFrame';
  document.body.classList.toggle('embedded',embedded);
  switchMode.onchange=()=>{
    blind=switchMode.checked;
    if(!embedded){
      const url=new URL(location.href);
      url.searchParams.set('study',blind?'blind':'trial');
      history.replaceState(history.state,'',url);
    }
    if(!trial||main.hidden)return;
    // A fresh mode uses the same cut-off, controls and uncommitted input.
    // Invalidate any outstanding reveal before clearing the previous result.
    const wasLocked=!!locked;
    ++serial;
    rounds=[];
    clearComparison();
    $('error').textContent='';
    resetRound();
    if(wasLocked)tune();
    else reuse.disabled=false;
  };
  const ledgerKey='forecast-blind-v1:'+location.pathname;
  let rounds=[],locked=null,done=false;
  function attemptKey(c){
    return ledgerKey+':'+JSON.stringify([catalog.source,c.activity,c.cutoff,c.label,metric]);
  }
  let refreshComparison;
  function originalId(){
    if(query.get('activity')===current.activity&&query.get('label')===current.label&&
       query.get('day')===current.cutoff&&query.get('metric')===metric)return query.get('entry')||'';
    return '';
  }
  function currentQuote(){
    return {key:current.key,source:'本次试算',activity:current.activity,model:current.model,
      stage:current.stage,metric,label:current.label,cutoff:current.cutoff,
      periodStart:current.periodStart,periodEnd:current.periodEnd,amount:$('amount').valueAsNumber,
      method:[$('method').value,$('parameterSelect').value].filter(Boolean).join(' · '),
      methods:trial.rows.map(r=>({method:r.method,prediction:r.prediction}))};
  }
  function clearComparison(){
    refreshComparison=null;
    $('outcome').replaceChildren();
    $('archiveFrame').removeAttribute('src');
  }
  $('amount').addEventListener('input',()=>refreshComparison?.());

  // Normal review and locked rounds share the same settlement and archive
  // checks. Only locked rounds are written to the blind attempt ledger.
  async function compare(records,token){
    const results=[];
    for(const r of records){
      const answer=await get('reveal',{key:r.key,metric:r.metric,locked:r.amount,breakdown:'1'});
      if(token!==serial)return;
      const archived=[];
      if(answer.hasArchive&&Number.isFinite(answer.actual)){
        try{
          const doc=await mounts(endpoint('archive',{key:r.key,metric:r.metric,locked:r.amount,
            subject:current.primary,forecastCampaign:r.model,forecastStage:r.stage,sandbox:'1'}),token,null,'archiveFrame');
          if(token!==serial)return;
          if(doc?._forecastComparison?.name!==r.model)throw Error();
          const values=read(doc,r);
          archived.push([r.methods[0].method,values.primary]);
          if(r.stage==='launch')archived.push(['参数法',values.second]);
        }catch{archived.push(['无可还原结果',null])}
      }
      results.push({r,answer,archived});
    }
    if(token!==serial)return;
    function draw(){
      const comparison=[],factors=[];
      for(const {r,answer,archived} of results){
        const actual=answer.actual;
        const entry=(source,m,n)=>{
          const error=Number.isFinite(n)&&Number.isFinite(actual)?n-actual:null;
          comparison.push([r.label,source,m,num(n),num(actual),error==null?answer.reason||'未出数':
            (error===0?'准确':(error>0?'高估 ':'低估 ')+num(Math.abs(error))),num(Math.abs(error??NaN))]);
        };
        const quote=blind?r:currentQuote();
        entry(quote.source,quote.method,quote.amount);
        for(const [method,value] of archived)entry('当日留档重放 · 发布时默认值',method,value);
        for(const m of r.methods)entry('现有汇总回算',m.method,m.prediction);
        for(const item of answer.breakdown||[]){
          if(!r.methods.some(m=>m.method===item.method&&m.prediction===item.prediction))continue;
          for(const step of item.steps){
            factors.push([r.label,item.method,step.name,num(step.before),num(step.after),signed(step.contribution)]);
          }
          factors.push([r.label,item.method,'未解释差额','—','—',signed(item.unexplained)]);
        }
      }
      const heading=document.createElement('h2');
      heading.textContent=blind?'盲测结果':'试算与实绩';
      $('outcome').replaceChildren(heading,table(['时点','来源','方法','报数（台）','实绩（台）','偏差方向','绝对误差（台）'],comparison));
      if(embedded&&!blind&&originalId()){
        const open=document.createElement('button');
        open.dataset.original='';
        open.textContent='原回测明细';
        open.onclick=()=>parent.postMessage({type:'forecast:original',values:{entry:originalId()}},location.origin);
        heading.prepend(open);
      }
      if(factors.length){
        const title=document.createElement('h3');
        title.textContent='原方法偏差拆解 · 按表中顺序逐项替换（台）';
        $('outcome').append(title,table(['时点','方法','替换项','替换前','替换后','偏差贡献'],factors));
      }
    }
    if(!blind)refreshComparison=draw;
    draw();
  }
  function resetRound(){
    locked=null;done=false;
    $('title').textContent=blind?'盲测报数':'本次试算';
    for(const el of document.querySelectorAll('#actions button'))el.remove();
    $('amount').disabled=$('method').disabled=false;
    const button=(text,id,run)=>{
      const b=document.createElement('button');
      b.id=id;b.textContent=text;b.onclick=()=>Promise.resolve().then(run).catch(fail);
      $('actions').append(b);return b;
    };
    if(!blind){
      const check=button('对比实绩','compare',async()=>{
        if(!$('amount').reportValidity())return;
        const token=serial;
        check.disabled=true;
        try{
          await compare([currentQuote()],token);
          if(token===serial)$('outcome').scrollIntoView({block:'nearest'});
        }finally{if(token===serial)check.disabled=false}
      });
      check.className='main';
      return;
    }
    const lock=button('锁定报数','lock',commit);
    lock.className='main';
    const next=button('下一时点','next',advance);
    const show=button('统一揭晓','reveal',reveal);
    const again=button('再次盲测','repeat',()=>{rounds=[];return start()});
    const past=button('已锁定记录','past',history);
    next.disabled=show.disabled=again.disabled=true;
    const key=attemptKey(current);
    function saved(){return JSON.parse(localStorage.getItem(key)||'[]')}
    function history(){
      const rows=saved();
      $('outcome').replaceChildren(table(['尝试','来源','截止日','试算方法','锁定（台）'],rows.map(r=>[r.when,r.source,r.cutoff,r.method,num(r.amount)])));
    }
    function commit(){
      if(locked||!$('amount').reportValidity())return;
      const record={...currentQuote(),source:'用户本次试算',edition:catalog.edition,when:new Date().toISOString(),
        params:$('parameterSelect').value?{scheme:$('parameterSelect').value}:Object.fromEntries([...$('tuning').querySelectorAll('input')].map(i=>[i.id,i.value])),
        observed:trial.observed};
      try{localStorage.setItem(key,JSON.stringify([...saved(),record]))}
      catch{$('error').textContent='浏览器存储不可用，本轮仅保存在本页'}
      locked=record;rounds.push(record);reuse.disabled=true;
      for(const el of document.querySelectorAll('#amount,#method,#calculate,#parameterSelect,#tuning input,#lock'))el.disabled=true;
      next.disabled=$('day').selectedIndex+1>=$('day').options.length;
      show.disabled=again.disabled=false;
      $('outcome').textContent=rounds.map(r=>r.label+'　'+num(r.amount)+' 台').join('　·　');
    }
    function advance(){
      if(!locked||done||next.disabled)return;
      $('day').selectedIndex++;select('day');
    }
    async function reveal(){
      if(!locked||done)return;
      const token=serial;
      show.disabled=next.disabled=true;
      try{
        await compare(rounds.slice(),token);
        if(token===serial)done=true;
      }catch(error){
        if(token===serial){show.disabled=false;throw error}
      }
    }
  }
  function select(changed){
    const initial=!changed;
    let rows=catalog.cases;
    const wanted=initial?query.get('model'):$('model').value;
    const group=choices('primary',rows.map(c=>c.primary),initial?rows.find(c=>c.model===wanted)?.primary:$('primary').value);
    rows=rows.filter(c=>c.primary===group);
    const stage=choices('stage',rows.map(c=>c.stage),initial?query.get('stage')||'launch':$('stage').value);
    rows=rows.filter(c=>c.stage===stage);
    const model=choices('model',rows.map(c=>c.model),wanted);
    rows=rows.filter(c=>c.model===model).sort((a,b)=>a.cutoff.localeCompare(b.cutoff)||(a.hourEnd??24)-(b.hourEnd??24));
    metric=choices('metric',catalog.targets[stage],initial?query.get('metric'):$('metric').value);
    const day=initial?query.get('day'):current?.cutoff;
    const exact=initial&&rows.find(c=>query.has('checkpoint')?c.key===query.get('checkpoint'):
      c.activity===query.get('activity')&&c.cutoff===day&&c.label===query.get('label'));
    const filtered=initial&&!query.has('activity')&&rows.find(c=>c.label===query.get('label'));
    const prefer=exact||filtered||rows.find(c=>c.cutoff===day&&c.hourEnd==null)||rows.find(c=>c.day===3&&c.hourEnd==null)||rows[0];
    const key=choices('day',rows.map(c=>c.key),['metric','day'].includes(changed)?$('day').value:prefer.key,
      k=>{const c=rows.find(v=>v.key===k);return c.cutoff+' · '+c.label});
    const previous=current;
    current=rows.find(c=>c.key===key);
    if(current.periods)[current.periodStart,current.periodEnd]=current.periods[metric];
    if(previous&&(previous.activity!==current.activity||changed==='metric'||done||
        (changed==='day'&&$('day').selectedIndex<=rows.indexOf(previous))))rounds=[];
    const only=$('model').selectedOptions[0];
    $('activityFilter').hidden=$('model').options.length===1&&only?.text===$('primary').selectedOptions[0]?.text;
    if(initial&&!exact&&(query.has('activity')||query.has('checkpoint'))){
      $('day').selectedIndex=-1;
      $('error').textContent='当前批次无对应活动或时点 · '+wanted+' '+(day||'')+' '+(query.get('label')||'');
      return;
    }
    start(initial?query.get('method'):'').catch(fail);
  }
  function mounts(url,token,customWeights,id='engine'){
    return new Promise((resolve,reject)=>{
      const iframe=document.createElement('iframe');
      iframe.id=id;iframe.hidden=true;iframe.title=$(id).title;
      $(id).replaceWith(iframe);
      const expires=Date.now()+30000;
      iframe.onload=()=>{
        const check=()=>{
          if(token!==serial)return resolve(null);
          const doc=iframe.contentDocument;
          const node=doc?.querySelector('.forecast-workspace');
          if(doc?.body.hasAttribute('data-empty')||node?._forecastComparison)return resolve(node);
          if(Date.now()>expires)return reject(Error('历史工作区未就绪'));
          setTimeout(check,60);
        };
        check();
      };
      if(customWeights)iframe.dataset.weights=customWeights;
      iframe.src=url;
    });
  }
  function read(node,checkpoint=current){
    if(!node)return {};
    if(current.stage==='small'){
      const v=node._smallForecastResult;
      return {primary:v&&!v.error&&v.stage!=='ended'?v.total:null};
    }
    if(current.stage==='launch'){
      const scenarios=node._forecastComparison.scenarios;
      const field=({small_to_big:'small',direct:'direct',gross:'gross'})[metric];
      const take=v=>v?.available&&!v.bridgeError&&Number.isFinite(v[field])?v[field]:null;
      return {primary:take(scenarios.progress),second:take(scenarios.parameter)};
    }
    const rows=node.querySelector('[data-steady-workspace]')?._steadyDaily||[];
    const map=new Map();
    for(const r of rows)map.set(r.date,map.has(r.date)?null:r.lock);
    let total=0;
    for(let t=Date.parse(checkpoint.periodStart);t<=Date.parse(checkpoint.periodEnd);t+=86400000){
      const n=map.get(new Date(t).toISOString().slice(0,10));
      if(!Number.isFinite(n)||n<0)return {};
      total+=n;
    }
    return {primary:checkpoint.periodStart?total:null};
  }
  function refs(node){
    if(!node)return [];
    const selector=current.stage==='launch'?'[data-forecast-task="small_progress"],[data-forecast-task="direct_progress"],[data-forecast-task="conversion"],[data-forecast-task="direct_share"]':
      current.stage==='small'?'[data-lifecycle-reference="small-progress"],[data-lifecycle-reference="small-hourly"]':'[data-lifecycle-reference="steady-weekly"]';
    const list=[];
    for(const card of node.querySelectorAll(selector)){
      const w=card.querySelectorAll('[data-forecast-ref-weight],[data-lifecycle-weight]');
      [...card.querySelectorAll('[data-forecast-ref],[data-lifecycle-ref]')].forEach((v,i)=>{
        const opt=v.selectedOptions[0];
        if(v.value&&opt&&!opt.disabled&&w[i]?.valueAsNumber>0)list.push((opt.dataset.model||opt.textContent)+' '+w[i].value+'%');
      });
    }
    return [...new Set(list)];
  }
  function rememberPoint(){
    if(!embedded||!current)return;
    const {model,primary,stage,activity,label,cutoff:day,key:checkpoint}=current;
    parent.postMessage({type:'forecast:point',values:{
      model,primary,stage,activity,label,day,checkpoint,metric,method:$('method').value,
      entry:originalId(),batch:query.get('batch')||''}},location.origin);
  }
  async function start(preferred){
    const token=++serial;
    $('error').textContent='正在计算…';main.hidden=true;
    $('amount').value='';clearComparison();
    const mounted=await mounts(endpoint('frame',{subject:'replay',forecastStage:current.stage,forecastCampaign:current.model}),token);
    if(token!==serial)return;
    root=mounted;
    if(root&&root._forecastComparison.name!==current.model)throw Error('活动与回放工作区不匹配');
    const estimates=read(root);
    const snapshot=await get('trial',{primary:estimates.primary??'',second:estimates.second??''});
    if(token!==serial)return;
    trial=snapshot;
    $('source').textContent=(trial.testBatch?'测试数据 · ':'')+(current.hasArchive?'当日有留档，发布时点可能早于收盘 · ':'当前截点无留档 · ')+'现有汇总按截止日重算 · 当时的配置版本、补录及历史手调值不可恢复';
    if(query.get('batch')&&query.get('batch')!==catalog.edition){
      $('source').prepend('与所选回测批次不同 · ');
    }
    const amount=document.createElement('b');amount.className='amount';amount.textContent=num(trial.observed)+' 台';
    $('observed').replaceChildren(current.stage==='steady'?'已知累计锁单':'已知累计',amount);
    const refsLabel=document.createElement('span');
    refsLabel.textContent='有效参考';
    $('refs').replaceChildren(refsLabel,refs(root).join('　')||'暂无有效参考');
    const a=trial.rows.find(r=>r.method===trial.baseline)?.prediction;
    const b=trial.rows.find(r=>r.method===trial.selected)?.prediction;
    const suggestion=document.createElement('p');
    suggestion.textContent='建议沿用 '+trial.selected+'　较基准 '+signed([a,b].every(Number.isFinite)?b-a:null)+' 台　·　历史样本 '+trial.support+'　·　'+trial.decision;
    if(trial.selected!==trial.baseline)suggestion.textContent=suggestion.textContent.replace('沿用','切换至');
    if(!Number.isFinite(b))suggestion.textContent='暂无推荐 · 基准未出数　'+trial.decision;
    $('alternatives').replaceChildren(table(['方法','预测（台）','较基准（台）','可见依据'],trial.rows.map(r=>[
      r.method,num(r.prediction),signed([a,r.prediction].every(Number.isFinite)?r.prediction-a:null),
      r.ratio!=null?'历史进度 '+num(r.ratio*100)+'% · '+r.ratioN+' 个活动':r.rate!=null?'日均 '+num(r.rate):r.prediction==null?'有效输入不足':'原方法'
    ])),suggestion);
    choices('method',trial.rows.map(r=>r.method),trial.rows.some(r=>r.method===preferred)?preferred:trial.selected);
    resetRound();tune();rememberPoint();
    $('error').textContent='';main.hidden=false;
  }
  function input(label,id,value,max){
    const wrap=document.createElement('label'),el=document.createElement('input');
    el.type='number';el.id=id;el.step='any';el.min='0';el.max=max;
    el.value=String(value);el.required=true;
    wrap.append(label,el);$('tuning').append(wrap);
  }
  const sourceControl=key=>root?.querySelector('[data-forecast-input="'+key+'"]');
  // A variant is an already replayed scenario, not a write to the editable
  // reference selectors. Changing any input returns to the manual trial.
  function showParameters(row){
    const panel=$('parameterStudy'),select=$('parameterSelect'),hint=$('parameterHint');
    const advice=row.tuning;
    panel.hidden=!advice;
    select.replaceChildren(new Option('原参数',''));
    $('parameterDelta').textContent='';
    if(!advice)return;
    const options=advice.options||{};
    for(const name of Object.keys(options)){
      select.add(new Option(name===advice.recommended?'建议 · '+name:name,name));
    }
    select.disabled=false;
    select.hidden=select.options.length===1;
    const label=document.createElement('b');
    label.textContent=advice.recommended?'建议 '+advice.recommended:select.hidden?'暂无参数建议':'沿用原参数';
    const counts=advice.segment?' · '+advice.segment+' · 训练 '+advice.trainN+' / 留出 '+advice.holdoutN:'';
    const delta=advice.recommended&&Number.isFinite(advice.delta)?' · 留出 WAPE 变化 '+signed(advice.delta)+' 个百分点':'';
    hint.replaceChildren(label,'　'+advice.reason+counts+delta);
    select.onchange=()=>{
      $('error').textContent='';
      if(!select.value){tune();return}
      const estimate=options[select.value];
      $('amount').value=Math.round(estimate);
      refreshComparison?.();
      $('parameterDelta').textContent='较原参数 '+signed(estimate-row.prediction)+' 台';
      $('tuning').hidden=true;
      $('calculate').parentElement.hidden=true;
    };
  }
  function tune(){
    const row=trial.rows.find(r=>r.method===$('method').value);
    $('tuning').hidden=false;
    $('calculate').parentElement.hidden=false;
    showParameters(row);
    $('tuning').replaceChildren();
    $('amount').value=row.prediction==null?'':Math.round(row.prediction);
    if(row.method==='参数法'&&row.prediction!=null&&sourceControl('conversion')){
      input('小订转化率（%）','conversion',sourceControl('conversion').value,100);
      input('直接大定占比（%）','direct',sourceControl('direct').value,99.99999);
    }else if(row.ratio>0)input('累计进度（%）','progress',row.ratio*100,100);
    else input('相对调整（%）','multiplier',100,1000);
    reuse.hidden=!savedWeights()||![trial.baseline,'参数法'].includes(row.method);
    reuse.disabled=false;
    $('calculate').disabled=row.prediction==null;
    refreshComparison?.();
  }
  $('method').onchange=()=>{tune();rememberPoint()};
  $('calculate').onclick=async()=>{
    for(const el of $('tuning').querySelectorAll('input'))if(!el.reportValidity())return;
    const token=serial,method=$('method').value;
    const row=trial.rows.find(r=>r.method===method);
    let n;
    if($('conversion')){
      const before=root._forecastComparison;
      for(const k of ['conversion','direct']){
        const item=sourceControl(k);
        item.value=$(k).value;item.dispatchEvent(new item.ownerDocument.defaultView.Event('input',{bubbles:true}));
      }
      for(let i=0;i<60&&root._forecastComparison===before;i++)await new Promise(resolve=>setTimeout(resolve,50));
      if(token!==serial||method!==$('method').value||locked||$('parameterSelect').value)return;
      n=root._forecastComparison!==before?read(root).second:null;
    }else if($('progress'))n=trial.observed*100/$('progress').valueAsNumber;
    else n=row.prediction*$('multiplier').valueAsNumber/100;
    $('amount').value=Number.isFinite(n)?Math.round(n):'';
    refreshComparison?.();
    $('error').textContent=Number.isFinite(n)?'':'当前参数无法出数';
  };
  for(const control of document.querySelectorAll('#filters select'))control.onchange=()=>select(control.id);
  get('catalog').then(value=>{catalog=value;if(!value.cases.length)throw Error('当前无可用历史截点');select()}).catch(fail);
})();
