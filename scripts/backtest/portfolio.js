// One column = one target and one method. Use the same paired samples as the plan cards.
const Portfolio=(()=>{
  'use strict';
  const year=r=>/^(\d{4})-\d\d-\d\d$/.exec(r.stage==='steady'?r.periodStart:r.start)?.[1]||'未知年度';
  const brand=r=>r.brand?.trim()||'未知品牌';
  const matches=(r,b,y)=>(!b||brand(r)===b)&&(!y||year(r)===y);
  function buckets(rows){
    const grid=new Map();
    for(const r of rows){
      for(const b of ['',brand(r)]){
        if(!grid.has(b))grid.set(b,new Map());
        const row=grid.get(b);
        for(const y of ['',year(r)]){
          if(!row.has(y))row.set(y,[]);
          row.get(y).push(r);
        }
      }
    }
    return grid;
  }
  function result(stat,index,mode){
    const v=stat.values[index];
    if(mode==='volume')return stat.checks[index].totalAccuracy;
    if(mode!=='gain')return v.accuracy;
    const base=stat.values[0].accuracy;
    return v.accuracy==null||base==null?null:Math.round((v.accuracy-base)*10)/10;
  }
  function family(label){
    if(label.startsWith('结束前'))return 'closing';
    if(label.includes('+'))return 'elapsed';
    if(label.includes(':'))return 'clock';
    return 'close';
  }
  function create({escape,num,pct,delta,paired}){
    let selectedBrand='',selectedYear='',mode='weighted';
    let groups=[],column='',picks=[];
    const filtered=()=>!!(selectedBrand||selectedYear);
    const visible=r=>matches(r,selectedBrand,selectedYear);
    function clear(){selectedBrand=selectedYear=''}
    function select(columns,matrix,method,active){
      groups=columns.map((c,k)=>({label:c.label,rows:matrix[k].filter(r=>r.method===method)}));
      column=active;
    }
    function caption(model){
      return [model||selectedBrand||'鸿蒙智行',selectedYear].filter(Boolean).join(' · ');
    }
    function handle(btn){
      const d=btn.dataset;

      if('fleetMode' in d)mode=d.fleetMode;
      if('fleetReset' in d)clear();
      const pick=picks[d.fleetPick];
      if(!pick)return;
      if(pick.scope)[selectedBrand,selectedYear]=pick.scope;
      return pick;
    }
    function html({plans,active,amount,model,codes,inks,waiting,focus}){
      const source=groups.find(g=>g.label===column)?.rows||[];
      picks=[];
      if(!source.length)return {chart:'',annual:'',switcher:''};
      const index=plans.indexOf(active);
      const current=!active&&mode==='gain'?'weighted':mode;
      const gain=current==='gain';
      const valueText=v=>gain?delta(v):pct(v);
      const calc=rs=>paired(rs,plans,amount);
      const options=[['weighted','加权准确率'],['volume','总量准确率']];
      if(active)options.push(['gain','较 A 提升（百分点）']);
      const switcher='<div class="measure" role="group" aria-label="全系指标">'+options.map(([id,label])=>
        '<button type="button" data-fleet-mode="'+id+'" aria-pressed="'+(id===current)+'">'+label+'</button>').join('')+'</div>';
      function target(rows,label,scope){
        const row=!scope&&focus?rows.find(r=>r.activity===focus.activity):rows.find(r=>!r.pending&&!r.skip&&!r.mismatch&&plans.every(i=>Number.isFinite(amount(r,i)))&&Number.isFinite(r.actual))||rows[0];
        if(!row)return ' disabled';
        return ' data-fleet-pick="'+(picks.push({id:row.id,column:label,scope})-1)+'"';
      }
      const grid=buckets(source);
      const years=[...grid.get('').keys()].sort((a,b)=>!a?-1:!b?1:a==='未知年度'?1:b==='未知年度'?-1:b.localeCompare(a));
      const names=[...grid.keys()].sort((a,b)=>!a?-1:!b?1:a==='未知品牌'?1:b==='未知品牌'?-1:a.localeCompare(b,'zh-CN'));
      function cell(b,y){
        const rows=grid.get(b).get(y);
        if(!rows)return '<td>—</td>';
        const stat=calc(rows),v=stat.values[index],check=stat.checks[index];
        const val=result(stat,index,current),selected=b===selectedBrand&&y===selectedYear;
        const partial=rows.some(r=>plans.some(i=>waiting(r,i)));
        const reason=stat.count?(stat.total?'':'实绩合计为零'):rows.every(r=>r.pending)?'待结算':
          rows.every(r=>!Number.isFinite(r.actual))?'缺实绩':partial?'待试算':
          rows.every(r=>r.mismatch)?'核对异常':'无共同出数';
        const hint=[b||model||'鸿蒙智行',y||'全部年度',column,'方案 '+codes[active],
          '可比 '+stat.count+' / '+rows.length+(partial?' · 未算完':''),
          '加权准确率 '+pct(v.accuracy)+'　总量准确率 '+pct(check.totalAccuracy),
          '预测 '+num(stat.count?stat.total+v.bias:null)+' 台　实绩 '+num(stat.count?stat.total:null)+' 台',
          '净偏差 '+delta(v.bias)+' 台',active?'同批 A '+pct(stat.values[0].accuracy):'',reason].filter(Boolean).join('\n');
        const rounded=Math.round(val*10)/10;
        const tone=val==null?'empty':gain?(val>0?'under':val<0?'over':'exact'):
          rounded>=95?'best':rounded>=85?'good':rounded>=70?'fair':rounded>=50?'poor':'crit';
        return '<td><button type="button" class="'+tone+'"'+target(rows,column,[b,y])+' aria-pressed="'+selected+
          '" title="'+escape(hint)+'" aria-label="'+escape(hint)+'">'+valueText(val)+
          '<small>'+stat.count+'/'+rows.length+(partial?'*':'')+'</small></button></td>';
      }
      const table='<div class="scroll fleet-table"><table aria-label="年度品牌准确率"><thead><tr><th>品牌</th>'+
        years.map(y=>'<th scope="col">'+escape(y||'全部年度')+'</th>').join('')+'</tr></thead><tbody>'+
        names.map(b=>'<tr><th scope="row">'+escape(b||model||'鸿蒙智行')+'</th>'+years.map(y=>cell(b,y)).join('')+'</tr>').join('')+
        '</tbody></table></div>';
      const points=groups.map(g=>{
        const rows=g.rows.filter(visible),stat=calc(rows);
        const partial=rows.some(r=>plans.some(i=>waiting(r,i)));
        return {label:g.label,rows,partial,n:stat.count,values:plans.map((_,k)=>result(stat,k,current))};
      });
      const lines=gain?plans.filter(i=>i!==0):plans;
      const selected=points.find(p=>p.label===column);
      const legend=lines.map(i=>'<span><i class="plan-dot" style="--ink-plan:'+inks[i]+'"></i>'+codes[i]+' '+
        valueText(selected.values[plans.indexOf(i)])+'</span>').join('');
      const title='<div class="fleet-legend"><strong>各时点'+(gain?'较 A 提升':current==='volume'?'总量准确率':'加权准确率')+'</strong>'+legend+'</div>';
      const plot=trend(points,lines.map(i=>({id:codes[i],index:plans.indexOf(i),ink:inks[i]})),gain,column,target,valueText,escape);
      const note=(source[0].stage==='steady'?'目标窗口开始年':'活动开始年')+' · 可比 / 记录'+
        ((points.some(p=>p.partial)||source.some(r=>plans.some(i=>waiting(r,i))))?' · * 未算完':'');
      const annual='<div class="fleet annual"><div class="fleet-head"><b>'+escape(column)+' · 方案 '+codes[active]+
        '</b><small>'+note+' · 点击任意格子同步筛选上方并下钻至车型影响</small>'+(filtered()?'<button type="button" data-fleet-reset>清除筛选</button>':'')+'</div>'+table+'</div>';
      const chart='<div class="fleet overview-plot">'+title+plot+'<small>可比活动数 · 各时点独立取样'+(points.some(p=>p.partial)?' · * 未算完':'')+'</small></div>';
      return {annual,chart,switcher};
    }
    return {select,visible,filtered,clear,caption,html,handle,
      scope:()=>[selectedBrand,selectedYear],setScope:(b,y)=>{selectedBrand=b;selectedYear=y},
      mode:()=>mode,atColumn:()=>groups.find(g=>g.label===column)?.rows||[]};
  }
  function trend(points,lines,gain,column,target,format,escape){
    const values=points.flatMap(p=>p.values).filter(Number.isFinite);
    // Keep every time selectable when the first plan has no comparable samples yet.
    const radius=Math.max(1,Math.ceil(Math.max(...values.map(Math.abs))));
    const top=gain?radius:100,bottom=gain?-radius:Math.min(80,Math.floor(Math.min(...values)/10)*10);
    const y=value=>(top-value)*100/(top-bottom);
    const axis=[top,(top+bottom)/2,bottom].map(v=>'<span>'+format(v)+'</span>').join('');
    const paths=lines.map(({index,ink})=>{
      let path='';
      points.forEach((p,i)=>{
        const value=p.values[index];
        if(value==null)return;
        // Closing offsets, elapsed hours and wall clocks have different origins.
        const prev=points[i-1],join=prev?.values[index]!=null&&family(prev.label)===family(p.label);
        path+=(join?'L':'M')+((i+.5)*100/points.length)+' '+y(value);
      });
      return '<path d="'+path+'" stroke="'+ink+'" fill="none" stroke-width="2.3" '+(index===0&&lines.length>1?'stroke-dasharray="5 3"':'')+' vector-effect="non-scaling-stroke"/>';
    }).join('');
    const cols=points.map(p=>{
      const hint=[p.label,...lines.map(l=>l.id+' '+format(p.values[l.index])),'可比 '+p.n+' 个活动'+(p.partial?' · 未算完':'')].join('\n');
      const dots=lines.map(l=>p.values[l.index]==null?'':'<i style="background:'+l.ink+';top:'+y(p.values[l.index])+'%"></i>').join('');
      const label=p.label.replace(' 收盘','').replace('D1 +','+').replace('D1 ','').replace('结束前','余');
      return '<button type="button"'+target(p.rows,p.label)+' title="'+escape(hint)+'" aria-label="'+escape(hint)+
        '" aria-pressed="'+(p.label===column)+'">'+dots+'<span>'+escape(label)+'<small>'+p.n+(p.partial?'*':'')+'</small></span></button>';
    }).join('');
    return '<div class="fleet-trend"><div class="fleet-axis">'+axis+'</div><div class="fleet-strip">'+
      '<div class="fleet-plot" style="min-width:'+(points.length*42)+'px"><svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">'+
      paths+'</svg>'+cols+'</div></div></div>';
  }
  return {create,buckets,year,brand,matches,result};
})();
if(typeof module==='object')module.exports=Portfolio;
