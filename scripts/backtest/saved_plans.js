// Saved configurations and automatic replays live outside the temporary B/C slots.
const SavedPlans=(()=>{
  'use strict';
  const stages={small:'小订',launch:'首销',steady:'平销'};
  const statuses={waiting:'等待验证',running:'验证中',done:'已验证',error:'验证失败'};
  const pending=p=>p.status==='waiting'||p.status==='running';
  const savable=c=>c?.config!=null&&['B','C'].includes(c.slot);
  const stamp=value=>String(value||'').replace('T',' ').slice(0,16);
  function target(p){
    const stage=stages[p.stage]||'',label=p.target||[p.method,p.label].filter(Boolean).join(' · ');
    return stage&&!label.startsWith(stage)?stage+' · '+label:label;
  }
  function scopeLabels(p){
    const {brand,year,model}=p.scope||{};
    return {
      history:[brand&&model?.startsWith(brand)?'':brand||'全品牌',model,year||'全部年度'].filter(Boolean).join(' · '),
      future:(brand||'全品牌')+' · 不限年度和车型'
    };
  }
  function defaultName(c){
    const {brand,year,model}=c.scope||{};
    const suffix=' · '+c.slot+' · '+target(c);
    let key=[model||brand||'全品牌',year].filter(Boolean).join(' ');
    if(key.length+suffix.length>40)key=key.slice(0,Math.max(1,39-suffix.length))+'…';
    return (key+suffix).slice(0,40);
  }
  function renderSample(title,s,{num,pct,delta}){
    if(!s)return '';
    const count=Number.isFinite(s.count)?s.count:0;
    const gain=count&&Number.isFinite(s.base)&&Number.isFinite(s.accuracy)?
      Math.round((s.accuracy-s.base)*10)/10:null;
    const note=[];
    if(count){
      note.push('实绩 '+num(s.total)+' 台','A 偏差 '+delta(s.baseBias)+' 台',
        [s.wins,s.ties,s.losses].every(Number.isFinite)
          ?'改善 '+num(s.wins)+' / 持平 '+num(s.ties)+' / 恶化 '+num(s.losses)+' 场':'该批次未留存分场对比');
      if(s.total===0)note.push('实绩合计为零');
    }else if(!s.pending&&!s.missing)note.push('暂无可比活动');
    if(s.pending)note.push('待结算 '+num(s.pending)+' 场');
    if(s.missing)note.push('不可比 '+num(s.missing)+' 场');
    return '<div class="saved-sample"><strong>'+title+' <small>'+num(count)+' 场</small></strong>'+
      '<span data-caption="A 加权准确率">'+pct(count?s.base:null)+'</span>'+
      '<b data-caption="本方案">'+pct(count?s.accuracy:null)+'</b>'+
      '<span data-caption="较 A（百分点）" class="'+(gain>0?'improved':gain<0?'worse':'')+'">'+delta(gain)+'</span>'+
      '<span data-caption="净偏差（台）">'+delta(count?s.bias:null)+'</span>'+
      '<small>'+note.join('　·　')+'</small></div>';
  }
  function create({request,context,load,escape,num,pct,delta}){
    let dialog,list,form,notice,storage,timer,plans=[],busy=false,generation=0,snapshot='';
    const selections=new Map();
    const button=()=>{
      const c=context();
      return (savable(c)?'<button type="button" data-saved-save>保存 '+c.slot+'</button>':'')+
        '<button type="button" data-saved-open>我的方案</button>';
    };
    function history(plan){
      const results=plan.history||[];
      if(!results.length)return '';
      const selected=results.find(h=>h.revision===selections.get(plan.id))||results[0];
      const options=results.map((h,i)=>'<option value="'+i+'"'+(h===selected?' selected':'')+'>'+
        (i?'':'最近 · ')+escape(stamp(h.validatedAt)||h.revision)+'</option>').join('');
      return '<div class="saved-batch"><span>数据截至 '+escape(selected.cutoff)+'</span>'+
        '<label>验证批次<select aria-label="验证批次" title="'+escape(selected.revision)+'">'+options+'</select></label></div>'+
        '<div class="saved-columns"><span>可比活动</span><span>A 加权准确率</span><span>本方案</span>'+
        '<span>较 A（百分点）</span><span>净偏差（台）</span></div>'+
        renderSample('全部历史',selected.all,{num,pct,delta})+
        renderSample('保存后新开',selected.future,{num,pct,delta});
    }
    function card(p,i){
      return '<article data-index="'+i+'"><div class="saved-row"><h3>'+escape(p.name)+'</h3>'+
        '<span class="'+(p.status==='error'?'worse':pending(p)?'saved-active':'muted')+'">'+escape(p.unverified&&p.status==='done'?'已回算':statuses[p.status]||p.status)+'</span></div>'+
        '<div class="saved-row"><span>'+escape(target(p))+'</span><small>保存于 '+escape(stamp(p.createdAt))+'</small></div>'+
        sampleScope(p)+
        (p.message?'<p class="'+(p.status==='error'?'worse':'muted')+'">'+escape(p.message)+'</p>':'')+
        '<div class="saved-results">'+history(p)+'</div><div class="saved-actions">'+
        '<button data-saved-delete>删除</button>'+(p.status==='error'?'<button data-saved-retry>重试验证</button>':'')+
        '<button data-saved-load="B">载入 B</button><button data-saved-load="C">载入 C</button></div></article>';
    }
    function sampleScope(p){
      const {history,future}=scopeLabels(p);
      return (p.unverified?'<p class="worse">仅供试算 · 原寻优验证未通过</p>':'')+
        '<div class="saved-scope"><strong>'+escape(history)+'</strong><span>全部历史 · 仅与 A 配对</span>'+
        '<span>保存后新开 · '+escape(future)+'</span></div>';
    }
    function schedule(){
      clearTimeout(timer);
      if(dialog.open&&!document.hidden&&!busy&&plans.some(pending))timer=setTimeout(()=>sync('list'),5000);
    }
    function lock(value){
      busy=value;
      for(const b of dialog.querySelectorAll('form button,article button'))b.disabled=value;
    }
    async function sync(action,body){
      if(busy)return;
      const key=++generation;
      clearTimeout(timer);
      if(action!=='list')lock(true);
      try{
        const result=await request(action,body);
        if(key!==generation||!dialog.open)return;
        plans=result.plans;
        storage.textContent=result.local?'仅此浏览器':'';
        // Keep the name field and the selected historical revision intact while polling.
        const html=plans.map(card).join('')||'<p class="muted saved-empty">暂无已保存方案</p>';
        if(snapshot!==html){
          list.innerHTML=html;
          snapshot=html;
        }
        if(action==='save'){
          form.hidden=true;
          list.scrollTop=0;
        }
        notice.textContent=action==='save'?'方案已保存':action==='delete'?'方案已删除':'';
        notice.classList.remove('worse');
      }catch(error){
        if(key!==generation)return;
        notice.textContent=error.message||'方案读取失败';
        notice.classList.add('worse');
      }finally{
        if(key===generation){lock(false);schedule()}
      }
    }
    function close(){dialog?.close()}
    function open(save=false){
      if(!dialog)mount();
      const c=context();
      form.hidden=!(save&&savable(c));
      if(!form.hidden){
        form.querySelector('strong').textContent='保存方案 '+c.slot+' · '+target(c);
        form.querySelector('.saved-preview').innerHTML=sampleScope(c);
        form.elements.name.value=defaultName(c);
      }
      plans=[];
      selections.clear();
      list.replaceChildren();
      snapshot='';
      storage.textContent='';
      notice.classList.remove('worse');
      notice.textContent='正在读取方案…';
      dialog.showModal();
      if(!form.hidden)form.elements.name.select();
      sync('list');
    }
    function mount(){
      if(dialog)return;
      dialog=document.createElement('dialog');
      dialog.id='saved-plans';
      dialog.setAttribute('aria-labelledby','saved-title');
      dialog.innerHTML='<div class="drawer-title"><h2 id="saved-title">我的方案</h2><small></small>'+
        '<button data-saved-close>关闭</button></div>'+
        '<form hidden><strong></strong><div class="saved-preview"></div><input name="name" required maxlength="40" placeholder="方案名称" aria-label="方案名称">'+
        '<button class="main">保存</button></form><p role="status"></p><div class="saved-list"></div>';
      document.body.append(dialog);
      form=dialog.querySelector('form');
      storage=dialog.querySelector('small');
      notice=dialog.querySelector('[role=status]');
      list=dialog.querySelector('.saved-list');
      document.addEventListener('click',event=>{
        const b=event.target.closest('[data-saved-open],[data-saved-save]');
        if(b)open(b.hasAttribute('data-saved-save'));
      });
      document.addEventListener('visibilitychange',schedule);
      dialog.addEventListener('close',()=>{
        if(dialog.open)return;
        clearTimeout(timer);
        generation++;
        lock(false);
      });
      dialog.querySelector('[data-saved-close]').onclick=close;
      form.onsubmit=event=>{
        event.preventDefault();
        const name=form.elements.name.value.trim();
        if(!name){notice.textContent='请输入方案名称';form.elements.name.focus();return}
        sync('save',{name});
      };
      list.onchange=event=>{
        const row=event.target.closest('article');
        if(!row)return;
        const p=plans[row.dataset.index],selected=p.history[event.target.value];
        if(selected===p.history[0])selections.delete(p.id);
        else selections.set(p.id,selected.revision);
        row.querySelector('.saved-results').innerHTML=history(p);
        row.querySelector('select').focus({preventScroll:true});
      };
      list.onclick=async event=>{
        const b=event.target.closest('button');
        if(!b||busy)return;
        const p=plans[b.closest('article').dataset.index];
        if('savedDelete' in b.dataset){
          if(confirm('删除「'+p.name+'」及其全部验证记录？'))sync('delete',{id:p.id});
        }else if('savedRetry' in b.dataset)sync('retry',{id:p.id});
        else if(b.dataset.savedLoad){
          const key=++generation;
          lock(true);
          try{
            const loaded=await load(p,b.dataset.savedLoad);
            if(loaded!==false&&key===generation)close();
          }catch(error){
            if(key===generation){notice.textContent=error.message||'载入失败';notice.classList.add('worse')}
          }finally{
            if(key===generation){lock(false);schedule()}
          }
        }
      };
    }
    return {button,mount,open,close,list:async()=> (await request('list')).plans};
  }
  return {create,renderSample,scopeLabels};
})();
if(typeof module==='object')module.exports=SavedPlans;
