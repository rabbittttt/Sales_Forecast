  const sandboxQuery = new URLSearchParams(location.search);
  const sandboxMode = FORECAST_APP && sandboxQuery.get('sandbox') === '1';
  const archivedDay = document.querySelector('meta[name="forecast-slice-date"]')?.content;
  const sandboxSlice = archivedDay || (sandboxQuery.has('replay') && document.querySelector('meta[name="forecast-slices"]') ? DATA.config.forecast_as_of_date : '') || '';
  const sandboxGroups = new Map();
  const sandboxWeightKey = () => 'forecast-sandbox-weights:' + location.pathname + ':' + JSON.stringify([state.subject,state.forecastCampaign]);
  let sandboxOwner, sandboxOverrides;
  if (sandboxMode && archivedDay) DATA.config.forecast_as_of_date = archivedDay;

  function sandboxWeights(group, defaults, labels={}) {
    if (!sandboxMode) return defaults;
    const owner = sandboxWeightKey();
    if (owner !== sandboxOwner) {
      sandboxOwner = owner;
      sandboxGroups.clear();
      try { sandboxOverrides = JSON.parse(localStorage.getItem(owner)) || {}; }
      catch { sandboxOverrides = {}; }
    }
    sandboxGroups.set(group,{defaults,labels});
    let weights = sandboxOverrides[group];
    if (weights && typeof weights==='object') {
      // Older drafts predate one or more metrics. Preserve their relative mix.
      const keys=Object.keys(defaults);
      const added=keys.filter(key=>!(key in weights));
      const prior=keys.filter(key=>key in weights);
      const total=prior.reduce((sum,key)=>sum+weights[key],0);
      if (added.length && total>0 && added.every(key=>['recentDailySlope','series','price'].includes(key))) {
        const remaining=1-added.reduce((sum,key)=>sum+defaults[key],0);
        weights=Object.fromEntries(keys.map(key=>[key,key in weights ? remaining*weights[key]/total : defaults[key]]));
      }
    }
    if (!weights || !Object.keys(defaults).every(k=>Number.isFinite(weights[k]) && weights[k]>=0)) return defaults;
    const total = Object.keys(defaults).reduce((s,k)=>s+weights[k],0);
    return total>0 ? Object.fromEntries(Object.keys(defaults).map(k=>[k,weights[k]/total])) : defaults;
  }

  function bindSandboxControls(host) {
    const link=document.createElement('a');
    function updateLink(){
      const url=new URL(location.href);
      for (const [key,value] of Object.entries({subject:state.subject,forecastStage:state.forecastStage,
          forecastView:state.forecastView,forecastCampaign:state.forecastCampaign})) {
        if(value)url.searchParams.set(key,value);
        else url.searchParams.delete(key);
      }
      if(sandboxMode){
        for(const key of ['sandbox','slice','replay'])url.searchParams.delete(key);
      }else url.searchParams.set('sandbox','1');
      link.href=url.href;
    }
    updateLink();
    for(const event of ['focus','pointerdown','click','contextmenu'])link.addEventListener(event,updateLink);
    link.textContent=sandboxMode?'退出沙盒':'测试沙盒';
    host.replaceChildren(link);
    host.hidden=false;
    document.body.classList.toggle('forecast-sandbox-active',sandboxMode);
    if(sandboxMode){
      document.querySelector('.brand strong').textContent='测试沙盒'+(sandboxSlice?' · '+sandboxSlice:'');
      const button=document.createElement('button');
      button.type='button';button.textContent='沙盒设置';button.setAttribute('aria-haspopup','dialog');
      button.onclick=openForecastSandbox;
      host.prepend(button);
      if(document.querySelector('meta[name="forecast-slices"]')){
        const study=document.createElement('button');
        study.type='button';study.textContent='方法试算';
        study.onclick=()=>openResearch(false);
        host.prepend(study);
      }
      const scrollBody=document.querySelector('.forecast-scroll-body');
      if(scrollBody&&!scrollBody.querySelector('.forecast-sandbox-banner')){
        const banner=document.createElement('div');
        banner.className='forecast-sandbox-banner';
        banner.setAttribute('role','note');
        const noteText=sandboxSlice
          ? `当前为测试沙盒模式（历史日期 ${sandboxSlice}）· 权重与参数调整仅本机试算，不影响正式口径`
          : '当前为测试沙盒模式 · 评分权重与参数调整仅本机试算，不影响正式页面口径';
        const span=document.createElement('span'),badge=document.createElement('b');
        badge.textContent='沙盒试算';
        span.append(badge,document.createTextNode(noteText));
        banner.append(span);
        scrollBody.prepend(banner);
      }
    }
  }

  function openResearch(blind){
    const url=new URL(location.href);
    url.searchParams.set('study',blind?'blind':'trial');
    const current=document.querySelector('.forecast-workspace')?._forecastComparison?.name;
    url.searchParams.set('model',current||state.forecastCampaign||subject()?.name||'');
    url.searchParams.set('stage',state.forecastStage||'launch');
    url.searchParams.set('owner',sandboxWeightKey());
    if(sandboxSlice)url.searchParams.set('day',sandboxSlice);
    url.searchParams.delete('slice');url.searchParams.delete('replay');
    location.assign(url.href);
  }

  function openForecastSandbox() {
    const dlg=document.createElement('dialog');dlg.className='forecast-sandbox-dialog';dlg.setAttribute('aria-label','沙盒设置');
    dlg.innerHTML='<form method="dialog"><header><strong>测试沙盒设置</strong><button class="forecast-sandbox-close">关闭</button></header></form><section data-dates></section><label class="forecast-sandbox-task-row"><span>评分任务</span><select></select></label><fieldset><legend>评分权重（%）</legend><div class="forecast-sandbox-total" data-weight-total aria-live="polite"></div></fieldset><footer><button type="button" class="forecast-sandbox-secondary" data-default>恢复默认权重</button><button type="button" class="forecast-sandbox-primary" data-save>应用权重</button></footer>';
    document.body.append(dlg);
    dlg.onclose=()=>dlg.remove();
    const groups=dlg.querySelector('select'),fields=dlg.querySelector('fieldset'),legend=fields.querySelector('legend'),totalEl=fields.querySelector('[data-weight-total]');
    const labels={small:'小订累计完成度',steady:'平销参考','small.hourly':'小订 D1 分时'};
    const launchNames={hourly:'D1 分时',small_progress:'小转大累计进度',direct_progress:'直接大定累计进度',conversion:'小订转化率',direct_share:'直接大定占比',lock:'大定到锁单率',daily:'到天基础曲线',daily_slope:'每日斜率',scale:'总量校验'};
    for(const key of sandboxGroups.keys())groups.add(new Option(labels[key]||'首销 · '+(launchNames[key.split('.')[1]]||key),key));
    const preferred=state.forecastStage==='launch'?'launch.hourly':state.forecastStage;
    if(sandboxGroups.has(preferred))groups.value=preferred;
    function updateWeightTotal() {
      const vals=[...fields.querySelectorAll('input')].map(el=>Math.max(Number(el.value)||0,0));
      const sum=vals.reduce((a,b)=>a+b,0);
      totalEl.classList.toggle('warn',sum<=0);
      if(sum<=0)totalEl.textContent='当前合计 0%（至少一项权重须大于 0%）';
      else if(Math.abs(sum-100)<0.05)totalEl.textContent='当前合计 100%';
      else totalEl.textContent=`当前合计 ${Math.round(sum*10)/10}%（应用时按比例自动归一）`;
    }
    function fill() {
      fields.replaceChildren(legend);
      const record=sandboxGroups.get(groups.value);if(!record){fields.append(totalEl);return;}
      const active=sandboxWeights(groups.value,record.defaults,record.labels);
      for(const [key,weight] of Object.entries(active)){
        const label=document.createElement('label'),input=document.createElement('input');
        label.textContent=record.labels[key]||key;input.type='number';input.min='0';input.max='100';input.step='any';input.required=true;
        input.dataset.metric=key;input.value=String(Math.round(weight*10000)/100);
        input.addEventListener('input',updateWeightTotal);
        label.append(input);fields.append(label);
      }
      fields.append(totalEl);
      updateWeightTotal();
    }
    groups.onchange=fill;fill();
    async function apply(reset){
      const inputs=[...fields.querySelectorAll('input')];if(!inputs.length)return;
      if(reset)delete sandboxOverrides[groups.value];
      else{
        for(const el of inputs){el.setCustomValidity('');if(!el.reportValidity())return;}
        const weights=Object.fromEntries(inputs.map(el=>[el.dataset.metric,el.valueAsNumber]));
        if(!Object.values(weights).some(n=>n>0)){inputs[0].setCustomValidity('至少一项权重须大于零');inputs[0].reportValidity();return;}
        sandboxOverrides[groups.value]=weights;
      }
      try { localStorage.setItem(sandboxOwner,JSON.stringify(sandboxOverrides)); } catch { showToast('权重仅在本页生效'); }
      captureForecastDraft();dlg.close();await renderAll();
    }
    dlg.querySelector('[data-save]').onclick=()=>apply(false);
    dlg.querySelector('[data-default]').onclick=()=>apply(true);
    const endpoint=document.querySelector('meta[name="forecast-slices"]');
    const dates=dlg.querySelector('[data-dates]');
    if(endpoint){
      const label=document.createElement('label'),picker=document.createElement('input'),go=document.createElement('button'),status=document.createElement('span');
      label.textContent='历史日期';picker.type='date';picker.max=new Date().toLocaleDateString('sv-SE');picker.value=sandboxSlice;label.append(picker);dates.append(label,go,status);
      function updateDateAction(){
        go.textContent=sandboxSlice&&!picker.value?'返回当前数据':'查看历史预测';
        go.disabled=!picker.validity.valid || picker.value===sandboxSlice;
      }
      picker.addEventListener('input',updateDateAction);
      updateDateAction();
      status.textContent=sandboxSlice?(sandboxQuery.has('slice')?'当日留档':'按现有资料回算'):'当前数据';
      go.onclick=async()=>{
        if(!picker.reportValidity())return;
        const url=new URL(location.href);url.searchParams.delete('slice');url.searchParams.delete('replay');
        if(picker.value){
          go.disabled=true;status.textContent='正在载入历史预测…';
          try{const r=await fetch(endpoint.content,{cache:'no-store'});if(!r.ok)throw Error();const days=await r.json();
            url.searchParams.set(days.includes(picker.value)?'slice':'replay',picker.value);
          }catch{updateDateAction();status.textContent='读取切片日期失败';return;}
        }
        location.assign(url.href);
      };
    }
    dlg.showModal();
  }
