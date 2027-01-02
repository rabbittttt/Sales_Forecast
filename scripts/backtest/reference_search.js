// Training only. The inspector holds one as-of workspace. Only score weights
// from the fitted ranking enter a normal replay or a saved plan.
const ReferenceSearch=(()=>{
  'use strict';
  const valid=q=>Number.isSafeInteger(q)&&q>=0;
  const same=(a,b)=>a.length===b.length&&a.every((k,i)=>k===b[i]);
  const total=xs=>xs.reduce((a,b)=>a+b,0);
  const dot=(a,b)=>total(a.map((x,i)=>x*b[i]));

  function selector(rows,selects,key,update,distance=()=>0){
    if(selects.length!==2)return null;
    // The reservation card disables the current partner in the other slot.
    // Test both slots as a pair, then let that card rebuild its exclusion flags.
    const allowed=selects.map((s,i)=>new Set([...s.options].filter(o=>o.value&&
      (!o.disabled||(s.hasAttribute?.('data-small-ref')&&o.value===selects[1-i].value))).map(o=>o.value)));
    const labels=new Map([...selects[0].options].map(o=>[o.value,o.textContent]));
    const pool=new Map();
    for(const row of rows){
      const id=key(row.item);
      if(!allowed.every(s=>s.has(id))||pool.has(id))continue;
      const label=labels.get(id)||row.item.model;
      pool.set(id,{id,label,distance:distance(row.item),parts:(row.summary||row).parts});
    }
    const current=()=>selects.map(s=>s.value).filter(Boolean);
    return {pool,current,choose(pair){
      if(pair.length!==2||pair[0]===pair[1]||pair.some(id=>!pool.has(id)))throw Error('参考车不满足截点资格');
      selects.forEach((s,i)=>s.value=pair[i]);
      update();
      if(!same(pair,current()))throw Error('回放未保留指定的参考车组合');
    }};
  }

  // Try all ordered pairs for small pools. For larger ones anchor to A's
  // auxiliary, refine the winning primary's auxiliary, check swapping the pair
  // when both share a tier, and run one alternating primary pass if error > 0.
  // A tie keeps A. Hour-distance tiers are a hard priority in both rankers.
  async function findPair(control,read,actual,start,pause){
    const {pool,choose}=control,original=control.current();
    if(original.length!==2||!original.every(id=>pool.has(id)))return null;
    const tier=original.map(id=>pool.get(id).distance);
    const slots=tier.map(d=>[...pool.values()].filter(v=>v.distance===d).map(v=>v.id));
    const bounded=slots[0].length*(slots[1].length-(tier[0]===tier[1]?1:0))>30;
    const trials=new Map();
    let best={pair:original,q:start,error:Math.abs(start-actual)},last=original;
    trials.set(JSON.stringify(original),best);
    async function visit(main,aux){
      if(main===aux||!main||!aux)return;
      const pair=[main,aux],key=JSON.stringify(pair);
      if(trials.has(key))return;
      await pause();
      choose(pair);
      last=pair;
      const q=read();
      if(!valid(q))return;
      const trial={pair,q,error:Math.abs(q-actual)};
      trials.set(key,trial);
      if(trial.error<best.error)best=trial;
    }
    const anchorAux=original[1];
    for(const main of slots[0]){
      if(bounded)await visit(main,main===anchorAux?slots[1].find(id=>id!==main):anchorAux);
      else for(const aux of slots[1])await visit(main,aux);
    }
    if(bounded){
      const primary=best.pair[0];
      for(const aux of slots[1])await visit(primary,aux);
      if(tier[0]===tier[1])await visit(best.pair[1],best.pair[0]);
      if(best.error>0&&best.pair[1]!==anchorAux){
        const prevMain=best.pair[0],fixedAux=best.pair[1];
        for(const main of slots[0])await visit(main,fixedAux);
        if(best.pair[0]!==prevMain){
          const nextMain=best.pair[0];
          for(const aux of slots[1])await visit(nextMain,aux);
          if(tier[0]===tier[1])await visit(best.pair[1],best.pair[0]);
        }
      }
    }
    if(!same(last,best.pair))choose(best.pair);
    if(read()!==best.q)throw Error('参考车组合复算结果不一致');
    return {original,best,trials:[...trials.values()],bounded};
  }

  // Learn the order of the two slots. Compare primaries at their best
  // observed error, then compare auxiliaries with the winning main fixed.
  // A tied (or missing) outcome supplies no preference.
  function preferences(result,pool,weights,importance){
    const {best,trials}=result,keys=Object.keys(weights);
    const features=id=>{
      const parts=pool.get(id).parts;
      return keys.map(k=>{
        const part=parts.find(p=>p.key===k);
        if(!weights[k]||!Number.isFinite(part?.value))return 0;
        const scale=(part.appliedWeight??part.weight)*100/weights[k];
        return (part.value-.5)*(Number.isFinite(scale)?scale:1);
      });
    };
    const pairs=[];
    for(const slot of [0,1]){
      const winner=best.pair[slot],errors=new Map();
      for(const t of trials){
        if(slot===1&&t.pair[0]!==best.pair[0])continue;
        const id=t.pair[slot];
        errors.set(id,Math.min(t.error,errors.get(id)??Infinity));
      }
      const good=features(winner);
      for(const [id,error] of errors){
        if(error<=best.error)continue;
        const bad=features(id);
        const diff=good.map((v,i)=>v-bad[i]);
        if(diff.some(v=>v!==0))pairs.push({diff,weight:(error-best.error)*importance/Math.max(1,errors.size-1)});
      }
    }
    return pairs;
  }

  // Pairwise logistic loss with a pull toward A across multiple sharpness
  // regimes so satisfied easy pairs do not drown out misranked targets.
  // Project onto the bounded simplex in thousandths of a percentage point.
  // Disabled criteria stay off.
  function fit(weights,pairs,small){
    if(!pairs.length)return [];
    const keys=Object.keys(weights),base=Object.values(weights).map(v=>Math.round(v*1000));
    const budget=total(base),mass=total(pairs.map(p=>p.weight));
    if(!(mass>0&&budget>0))return [];
    const limit=small?10000:30000;
    const lo=base.map(v=>v?Math.max(1,v-limit):0),hi=base.map(v=>v?Math.min(budget,v+limit):0);
    function project(vector){
      let left=Math.min(...vector)-budget,right=Math.max(...vector);
      const clamp=(v,i)=>Math.min(hi[i],Math.max(lo[i],v));
      for(let j=0;j<48;j++){
        const shift=(left+right)/2;
        if(total(vector.map((v,i)=>clamp(v-shift,i)))>budget)left=shift;
        else right=shift;
      }
      const clamped=vector.map((v,i)=>clamp(v-right,i));
      const out=clamped.map(Math.floor);
      let spare=budget-total(out);
      const order=clamped.map((v,i)=>({i,frac:v-out[i]}))
        .sort((a,b)=>b.frac-a.frac||a.i-b.i);
      for(const {i} of order){
        if(spare<=0)break;
        if(out[i]<hi[i]){out[i]+=1;spare-=1;}
      }
      for(let i=0;spare>0&&i<out.length;i++){
        const extra=Math.min(spare,hi[i]-out[i]);
        out[i]+=extra;
        spare-=extra;
      }
      return out;
    }
    const collected=[],seen=new Set();
    const record=vec=>{
      if(same(vec,base))return;
      const sig=JSON.stringify(vec);
      if(seen.has(sig))return;
      seen.add(sig);
      const dist=total(vec.map((v,i)=>Math.abs(v-base[i])));
      collected.push({vec,dist,order:collected.length});
    };
    const sweep=(beta,reg,stepScale,steps,marks)=>{
      let x=base;
      for(let step=1;step<=steps;step++){
        const gradient=x.map((v,i)=>reg*(base[i]-v)/budget);
        for(const {diff,weight} of pairs){
          const z=Math.max(-40,Math.min(40,beta*dot(x,diff)/budget));
          const scale=weight/mass/(1+Math.exp(z));
          diff.forEach((d,i)=>gradient[i]+=scale*d);
        }
        x=project(x.map((v,i)=>v+budget*stepScale*gradient[i]));
        if(marks.includes(step))record(x);
      }
    };
    sweep(10,0.08,0.6,32,[1,4,12,32]);
    sweep(28,0.03,0.5,small?24:36,small?[8,24]:[8,20,36]);
    if(!small)sweep(60,0.01,0.45,36,[16,36]);
    collected.sort((a,b)=>a.dist-b.dist||a.order-b.order);
    return collected.map(({vec})=>Object.fromEntries(keys.map((k,i)=>[k,vec[i]/1000])));
  }

  // The calculator receives identifiers and cutoff only. Actuals never
  // enter the workspace, and no validation row is sent to this routine.
  const point=({stage,activity,model,asOf,cutoff,hourEnd,preOpen})=>({stage,activity,model,asOf,cutoff,hourEnd,preOpen});
  const names=(control,pair)=>pair.map(id=>control.pool.get(id)?.label||id);
  async function infer({samples,scores,inspect,small,check,progress}){
    const groups=Object.keys(scores),targets=new Map(),helperTargets=new Map();
    const pairs=new Map(groups.map(g=>[g,[]]));
    const report={cases:[],helperCases:[],tried:0,bounded:0,improved:0,skipped:0};
    let anyImproved=false;
    let last=Date.now();
    async function pause(){
      if(Date.now()-last>=35){
        await new Promise(resolve=>setTimeout(resolve,0));
        last=Date.now();
      }
      check();
    }
    for(const [index,{row,baseline,importance,helper}] of samples.entries()){
      progress({probing:true,done:index,total:samples.length});
      await pause();
      const mount=await inspect(point(row),{});
      const read=()=>mount.read()[row.method+'/'+row.metric]?.prediction;
      if(read()!==baseline)throw Error('训练截点与方案 A 核对不一致 · '+row.model+' '+row.label);
      const entry={index,groups:[],q:baseline};
      const helperGroups=[];
      for(const g of groups){
        const control=mount.tasks[g]?.();
        if(!control)continue;
        const result=await findPair(control,read,row.actual,entry.q,pause);
        if(!result||result.trials.length<2)continue;
        const {best,original,trials,bounded}=result;
        pairs.get(g).push(...preferences(result,control.pool,scores[g],importance));
        entry.q=best.q;
        const detail={g,before:names(control,original),target:names(control,best.pair),count:trials.length,bounded};
        if(helper){
          helperGroups.push(detail);
          helperTargets.set(detail,best.pair);
          continue;
        }
        report.tried+=trials.length;
        if(bounded)report.bounded++;
        entry.groups.push(detail);
        targets.set(detail,best.pair);
      }
      if(entry.q!==baseline)anyImproved=true;
      if(helper){
        if(helperGroups.length){
          report.helperCases.push({index,model:row.model,label:row.label,actual:row.actual,groups:helperGroups,q:entry.q});
        }
        continue;
      }
      if(!entry.groups.length){report.skipped++;continue}
      if(entry.q!==baseline)report.improved++;
      report.cases.push(entry);
    }
    const paths=groups.map(g=>[g,fit(scores[g],pairs.get(g),small)]).filter(([,path])=>path.length);
    const choices=[],seen=new Set();
    function add(items,pick){
      const scores=Object.fromEntries(items.map(([g,path])=>[g,path[pick(path)]]));
      const key=JSON.stringify(scores);
      if(items.length&&!seen.has(key)){seen.add(key);choices.push({scores})}
    }
    if(anyImproved){
      if(paths.length===1){
        const list=paths[0][1];
        for(let i=0;i<list.length;i++)add(paths,()=>i);
      }else if(paths.length>1){
        const maxLen=Math.max(...paths.map(([,p])=>p.length));
        const syncSteps=Math.min(maxLen,5);
        for(let i=0;i<syncSteps;i++){
          add(paths,path=>Math.round(i*(path.length-1)/Math.max(1,syncSteps-1)));
        }
        for(const item of paths)add([item],path=>path.length-1);
      }
    }
    async function trace(config,values){
      report.matches=0;
      report.compared=targets.size;
      for(const entry of report.cases){
        await pause();
        const {row}=samples[entry.index];
        const mount=await inspect(point(row),config);
        if(mount.read()[row.method+'/'+row.metric]?.prediction!==values[entry.index]){
          throw Error('候选参考车与回放结果不一致 · '+row.model+' '+row.label);
        }
        for(const item of entry.groups){
          const control=mount.tasks[item.g]?.();
          item.chosen=control?names(control,control.current()):[];
          if(control&&same(control.current(),targets.get(item)))report.matches++;
        }
      }
      if(!report.cases.length&&report.helperCases.length){
        for(const entry of report.helperCases){
          await pause();
          const {row}=samples[entry.index];
          const mount=await inspect(point(row),config);
          if(mount.read()[row.method+'/'+row.metric]?.prediction!==values[entry.index]){
            throw Error('候选参考车与回放结果不一致 · '+row.model+' '+row.label);
          }
          for(const item of entry.groups){
            const control=mount.tasks[item.g]?.();
            item.chosen=control?names(control,control.current()):[];
            item.matched=Boolean(control&&same(control.current(),helperTargets.get(item)));
          }
        }
      }
    }
    return {
      choices,
      paths:anyImproved?paths.map(([group,candidates])=>({group,candidates})):[],
      report,
      trace
    };
  }
  return {infer,selector};
})();
if(typeof module!=='undefined'&&module.exports)module.exports=ReferenceSearch;
