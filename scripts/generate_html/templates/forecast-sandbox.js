  const sandboxQuery = new URLSearchParams(location.search);
  const sandboxMode = FORECAST_APP && sandboxQuery.get('sandbox') === '1';
  const archivedDay = document.querySelector('meta[name="forecast-slice-date"]')?.content;
  const sandboxSlice = archivedDay || (sandboxQuery.has('replay') && document.querySelector('meta[name="forecast-slices"]') ? DATA.config.forecast_as_of_date : '') || '';
  const sandboxGroups = new Map();
  const sandboxWeightKey = () => 'forecast-sandbox-weights:' + forecastStoragePath + ':' + JSON.stringify([state.subject,state.forecastCampaign]);
  let sandboxOwner, sandboxOverrides;
  if (sandboxMode && archivedDay) DATA.config.forecast_as_of_date = archivedDay;

  const weightMeta = document.querySelector('meta[name="forecast-weights"]');
  const publishedWeights = weightMeta ? JSON.parse(weightMeta.content) : {groups:DATA.config.score_weights||{}};
  const weightAdmin = !sandboxMode && weightMeta?.dataset.admin==='1';
  const officialTasks = new Map();
  function weightButton(group) {
    return weightAdmin && officialTasks.has(group)
      ? '<button type="button" class="forecast-edit-weight" data-edit-weight="'+esc(group)+'">修改权重</button>' : '';
  }
  if(weightAdmin) document.addEventListener('click',event=>{
    const button=event.target.closest('[data-edit-weight]');
    if(button && officialTasks.has(button.dataset.editWeight))openForecastSandbox(button.dataset.editWeight);
  });

  // Project a saved task onto the new fields without altering the stored revision.
  // Split in hundredths of a percent so odd legacy weights still total 100.00%.
  function compatibleScoreWeights(group, values) {
    if(!values||typeof values!=='object')return values;
    const result={...values};
    const split=(key,to)=>{
      const part=Math.round(result[key]*5000)/10000;
      result[key]-=part;
      result[to]=(result[to]||0)+part;
    };
    const move=(key,to)=>{
      if(!Number.isFinite(result[key])||!Number.isFinite(result[to]))return;
      result[to]+=result[key];
      delete result[key];
    };
    if(group==='launch.conversion'||group==='launch.direct_share'){
      const conversion=group==='launch.conversion';
      const level=conversion?'cumulativeConversion':'cumulativeDirectShare';
      const shape=conversion?'dnSmallShape':'dnDirectShape';
      if(!(level in result)&&Number.isFinite(result[shape])&&Number.isFinite(result.recentDailySlope)){
        split(shape,level);
        split('recentDailySlope',level);
      }
      if(conversion)move('final','earlyCancel');
    }
    if(group==='launch.lock'&&Number.isFinite(result.lock)&&Number.isFinite(result.recentDailySlope)
      &&!('cumulativeLock' in result)&&!('cumulativeRetention' in result)){
      // Keep the combined budget. A disabled trend stays disabled. Round only
      // the transferred points so publication still sums to exactly 10,000 bp.
      const trend=Math.round(result.recentDailySlope*10000*15/43.5)/10000;
      const outcomes=result.lock+result.recentDailySlope-trend;
      result.cumulativeLock=Math.round(outcomes*10000*25/40.5)/10000;
      result.cumulativeRetention=Math.max(0,outcomes-result.cumulativeLock);
      result.recentDailySlope=trend;
      delete result.lock;
    }
    if(group==='launch.small_progress')move('curve','dnSmallShape');
    if(group==='launch.direct_progress')move('curve','dnDirectShape');
    if(group==='launch.daily'&&Number.isFinite(result.curve)){
      split('curve','days');
      move('curve','holiday');
    }
    return result;
  }

  function sandboxWeights(group, defaults, labels={}) {
    const base = defaults, saved = compatibleScoreWeights(group,publishedWeights.groups[group]);
    if(saved && Object.keys(base).every(k=>Number.isFinite(saved[k]))){
      defaults=Object.fromEntries(Object.keys(base).map(key=>[key,saved[key]]));
    }
    if(!sandboxMode){
      if(weightAdmin)officialTasks.set(group,{base,defaults,labels});
      return defaults;
    }
    const owner = sandboxWeightKey();
    if (owner !== sandboxOwner) {
      sandboxOwner = owner;
      sandboxGroups.clear();
      try { sandboxOverrides = forecastStoragePath && JSON.parse(localStorage.getItem(owner)) || {}; }
      catch { sandboxOverrides = {}; }
    }
    sandboxGroups.set(group,{defaults,labels});
    let weights = compatibleScoreWeights(group,sandboxOverrides[group]);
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
      url.searchParams.delete('workspace');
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
    const inMainNav=mountResearchNav(link);
    host.replaceChildren(...(inMainNav?[]:[link]));
    host.hidden=inMainNav&&!sandboxMode;
    document.body.classList.toggle('forecast-sandbox-active',sandboxMode);
    if(sandboxMode){
      document.querySelector('.brand strong').textContent='测试沙盒'+(sandboxSlice?' · '+sandboxSlice:'');
      const button=document.createElement('button');
      button.type='button';button.textContent='沙盒设置';button.setAttribute('aria-haspopup','dialog');
      button.onclick=()=>openForecastSandbox();
      host.prepend(button);
      const scrollBody=document.querySelector('.forecast-scroll-body');
      if(scrollBody&&!scrollBody.querySelector('.forecast-sandbox-banner')){
        const banner=document.createElement('div');
        banner.className='forecast-sandbox-banner';
        banner.setAttribute('role','note');
        const noteText=(sandboxSlice?sandboxSlice+' · '+(sandboxQuery.has('slice')?'当日留档':'现有汇总回算'):'当前数据')+' · 仅本机生效';
        const span=document.createElement('span'),badge=document.createElement('b');
        badge.textContent='参数调试';
        span.append(badge,document.createTextNode(noteText));
        banner.append(span);
        scrollBody.prepend(banner);
      }
    }
  }

  function openForecastSandbox(task) {
    const official=weightAdmin && officialTasks.has(task);
    const tasks=official ? officialTasks : sandboxGroups;
    const dlg=document.createElement('dialog');dlg.className='forecast-sandbox-dialog';dlg.setAttribute('aria-label','沙盒设置');
    dlg.innerHTML='<form method="dialog"><header><strong>测试沙盒设置</strong><button class="forecast-sandbox-close">关闭</button></header></form><section data-dates></section><label class="forecast-sandbox-task-row"><span>评分任务</span><select></select></label><fieldset><legend>评分权重（%）</legend><div class="forecast-sandbox-total" data-weight-total aria-live="polite"></div></fieldset><footer><button type="button" class="forecast-sandbox-secondary" data-default>恢复默认权重</button><button type="button" class="forecast-sandbox-primary" data-save>应用权重</button></footer>';
    document.body.append(dlg);
    dlg.onclose=()=>dlg.remove();
    const groups=dlg.querySelector('select'),fields=dlg.querySelector('fieldset'),legend=fields.querySelector('legend'),totalEl=fields.querySelector('[data-weight-total]');
    const labels={small:'小订累计完成度','small.daily':'小订到天基础曲线',steady:'平销参考','small.hourly':'小订 D1 分时'};
    const launchNames={hourly:'D1 分时',small_progress:'小转大累计进度',direct_progress:'直接大定累计进度',conversion:'小订转化率',direct_share:'直接大定占比',lock:'大定到锁单率',daily:'到天基础曲线',daily_slope:'每日斜率',scale:'总量校验'};
    const save=dlg.querySelector('[data-save]'),restore=dlg.querySelector('[data-default]');
    for(const key of tasks.keys())groups.add(new Option(labels[key]||'首销 · '+(launchNames[key.split('.')[1]]||key),key));
    const preferred=official?task:state.forecastStage==='launch'?'launch.hourly':state.forecastStage;
    if(tasks.has(preferred))groups.value=preferred;
    if(official){
      groups.disabled=true;
      dlg.dataset.officialWeights=task;
      dlg.setAttribute('aria-label','正式评分权重');
      dlg.querySelector('strong').textContent='正式评分权重 · 全部车型';
      save.textContent='保存正式权重';
    }
    function updateWeightTotal() {
      const entries=[...fields.querySelectorAll('input')];
      if(official){
        const total=entries.reduce((sum,el)=>sum+Math.round(el.valueAsNumber*100),0);
        const invalid=entries.some(el=>!el.validity.valid);
        save.disabled=invalid || total!==10000;
        totalEl.classList.toggle('warn',save.disabled);
        totalEl.textContent=invalid?'请输入 0 至 100 的百分数，最多两位小数':('合计 '+total/100+'%'+(total===10000?'':' · 需为 100%'));
        return;
      }
      const vals=entries.map(el=>Math.max(Number(el.value)||0,0));
      const sum=vals.reduce((a,b)=>a+b,0);
      totalEl.classList.toggle('warn',sum<=0);
      if(sum<=0)totalEl.textContent='当前合计 0%（至少一项权重须大于 0%）';
      else if(Math.abs(sum-100)<0.05)totalEl.textContent='当前合计 100%';
      else totalEl.textContent=`当前合计 ${Math.round(sum*10)/10}%（应用时按比例自动归一）`;
    }
    function fill(reset=false) {
      fields.replaceChildren(legend);
      const record=tasks.get(groups.value);if(!record){fields.append(totalEl);return;}
      const active=official?(reset?record.base:record.defaults):sandboxWeights(groups.value,record.defaults,record.labels);
      for(const [key,weight] of Object.entries(active)){
        const label=document.createElement('label'),input=document.createElement('input');
        label.textContent=record.labels[key]||key;input.type='number';input.min='0';input.max='100';input.step=official?'0.01':'any';input.required=true;
        input.dataset.metric=key;input.value=String(Math.round(weight*10000)/100);
        input.addEventListener('input',updateWeightTotal);
        label.append(input);fields.append(label);
      }
      fields.append(totalEl);
      updateWeightTotal();
    }
    groups.onchange=()=>fill();fill();
    if(official){
      restore.onclick=()=>fill(true);
      save.onclick=async()=>{
        updateWeightTotal();
        if(save.disabled)return;
        const inputs=[...fields.querySelectorAll('input')];
        const points=Object.fromEntries(inputs.map(el=>[el.dataset.metric,Math.round(el.valueAsNumber*100)]));
        const base=tasks.get(task).base;
        const reset=Object.keys(base).every(key=>points[key]===Math.round(base[key]*10000));
        save.disabled=restore.disabled=fields.disabled=true;
        totalEl.textContent='正在保存…';
        try{
          const response=await fetch('api/score-weights',{method:'POST',cache:'no-store',
            headers:{'Content-Type':'application/json','X-Forecast-Weights':'1'},
            body:JSON.stringify({group:task,revision:publishedWeights.revision,basisPoints:reset?null:points})});
          const result=await response.json();
          if(!response.ok || !Number.isInteger(result.revision))throw Error(result.error||'未能保存评分权重');
          captureForecastDraft();dlg.close();location.reload();
        }catch(error){
          save.disabled=restore.disabled=fields.disabled=false;
          totalEl.classList.add('warn');
          totalEl.textContent=error.message?.startsWith('权重')||error.message?.startsWith('仅工作台')?error.message:'保存失败，请刷新后重试';
        }
      };
      dlg.showModal();
      return;
    }
    async function apply(reset){
      const inputs=[...fields.querySelectorAll('input')];if(!inputs.length)return;
      if(reset)delete sandboxOverrides[groups.value];
      else{
        for(const el of inputs){el.setCustomValidity('');if(!el.reportValidity())return;}
        const weights=Object.fromEntries(inputs.map(el=>[el.dataset.metric,el.valueAsNumber]));
        if(!Object.values(weights).some(n=>n>0)){inputs[0].setCustomValidity('至少一项权重须大于零');inputs[0].reportValidity();return;}
        sandboxOverrides[groups.value]=weights;
      }
      try { if (forecastStoragePath) localStorage.setItem(sandboxOwner,JSON.stringify(sandboxOverrides)); } catch { showToast('权重仅在本页生效'); }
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
