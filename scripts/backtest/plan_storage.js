// Online plans use a random browser credential. The portal scope is a namespace only.
const PlanStorage=(()=>{
  'use strict';
  const file=location.protocol==='file:';
  const scope=(()=>{
    if(file)return '';
    try{
      const value=(document.querySelector('meta[name="forecast-storage-scope"]')||
        parent.document.querySelector('meta[name="forecast-storage-scope"]'))?.content;
      if(/^[a-f0-9]{64}$/.test(value))return value;
    }catch{/* No cross-origin storage sharing. */}
    return location.pathname.startsWith('/hima-apps/')?null:'';
  })();
  const namespace=scope||location.pathname;
  const random=()=>Array.from(crypto.getRandomValues(new Uint8Array(32)),v=>v.toString(16).padStart(2,'0')).join('');
  const session=scope===null?random():namespace;
  const today=()=>{
    const d=new Date();
    return new Date(+d-d.getTimezoneOffset()*60000).toISOString().slice(0,19);
  };
  function client({data,rows,context,freeze,predict,paired}){
    const link=document.querySelector('a[href$="方法对比.csv"]')?.getAttribute('href')||'';
    const revision=link.split('/').at(-2)||'';
    const cutoff=document.querySelector('.report-meta')?.textContent.match(/实绩截至 (\d{4}-\d\d-\d\d)/)?.[1]||'';
    const batch=data.inputs?.key+'/'+rows[0]?.params;
    const prefix='forecast-plans-v1/'+namespace+'/';
    async function online(action,payload){
      if(scope===null)throw Error('当前工作台缺少账号存储标识');
      const key=prefix+'credential';
      if(!localStorage.getItem(key))localStorage.setItem(key,random());
      const response=await fetch(new URL('../api/backtest',location.href),{
        method:'POST',cache:'no-store',headers:{'Content-Type':'application/json','X-Forecast-Report':'plans'},
        body:JSON.stringify({...payload,action,scope,revision,token:localStorage.getItem(key)})
      });
      const result=await response.json();
      if(!response.ok||result.error)throw Error(result.error||'方案请求失败');
      return result;
    }
    // Static reports have no server. Validate when a new batch is opened.
    const list=()=>Object.keys(localStorage).filter(k=>k.startsWith(prefix))
      .map(k=>JSON.parse(localStorage.getItem(k))).filter(Boolean).sort((a,b)=>b.createdAt.localeCompare(a.createdAt));
    const write=p=>localStorage.setItem(prefix+p.id,JSON.stringify(p));
    const active=new Set();
    async function verify(plan){
      if(!localStorage.getItem(prefix+plan.id)){active.delete(plan.id);return}
      try{
        if(!data.inputs)throw Error(data.inputIssue||'当前报告没有试算输入');
        const source=rows.filter(r=>r.stage===plan.stage&&r.method===plan.method&&r.metric===plan.metric&&r.label===plan.label);
        if(!source.length)throw Error('本批没有对应时点');
        const forecasts=new Map();
        for(const r of source){
          if(!r.pending&&!r.mismatch&&!r.skip&&Number.isFinite(r.actual)&&Number.isFinite(r.prediction)){
            forecasts.set(r,await predict(r,plan.config));
            await new Promise(resolve=>setTimeout(resolve,0));
          }
        }
        function stats(items){
          const sample=paired(items,[0,1],(r,i)=>i?forecasts.get(r):r.prediction);
          const [base,trial]=sample.values;
          const pending=items.filter(r=>r.pending).length;
          return {count:sample.count,total:sample.total,base:base.accuracy,accuracy:trial.accuracy,
            baseBias:base.bias,bias:trial.bias,wins:trial.win,ties:trial.tie,losses:trial.loss,
            pending,missing:items.length-sample.count-pending};
        }
        const future=source.filter(r=>r.start>plan.createdAt.slice(0,10)&&!plan.knownActivities.includes(r.model));
        plan.history.unshift({revision,validatedAt:today(),cutoff,all:stats(source),future:stats(future)});
        plan.status='done';plan.message='';
      }catch(error){plan.status='error';plan.message=error.message}
      finally{active.delete(plan.id)}
      const latest=JSON.parse(localStorage.getItem(prefix+plan.id)||'null');
      if(latest?.batch===batch)write(plan);
    }
    let queue=Promise.resolve();
    function schedule(){
      for(const plan of list()){
        if(plan.batch!==batch){plan.batch=batch;plan.status='waiting';plan.message='';write(plan)}
        if(plan.status==='waiting'&&!active.has(plan.id)){
          active.add(plan.id);
          queue=queue.then(()=>verify(plan)).catch(()=>active.delete(plan.id));
        }
      }
    }
    function offline(action,payload){
      if(action==='save'){
        if(list().some(p=>p.name===payload.name))throw Error('已有同名方案，请换一个名称');
        const knownActivities=[...new Set(rows.filter(r=>r.stage===payload.stage).map(r=>r.model))];
        write({...payload,knownActivities,id:random(),createdAt:today(),history:[],status:'waiting',batch});
        schedule();
      }else if(action==='delete')localStorage.removeItem(prefix+payload.id);
      else if(action==='retry'){
        const plan=list().find(p=>p.id===payload.id);
        if(!plan)throw Error('方案已删除');
        write({...plan,status:'waiting'});schedule();
      }
      return {revision,local:true,plans:list()};
    }
    if(file)setTimeout(()=>{try{schedule()}catch{/* Storage availability is reported on open. */}},0);
    return async(action,body={})=>{
      if(action==='save'){
        const c=context();
        if(!c.config)throw Error('请先选择要保存的整体试算方案');
        body={...body,...c,config:await freeze(c)};
      }
      return file?offline(action,body):online(action,body);
    };
  }
  return {client,session};
})();
