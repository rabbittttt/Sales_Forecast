// Injected only into an isolated, as-of replay. Never edit the selected
// workspace references or the user's sandbox weights.
(() => {
  'use strict';
  const scoreFactors = {
    '价格权重 ×1.5':['price'],
    '车系年款权重 ×1.5':['series'],
    '全程斜率权重 ×1.5':['slope'],
    '小订量级权重 ×1.5':['d1','size'],
    '分时斜率权重 ×1.5':['hour_slope']
  };
  const mixes = {
    '参考车 60/40':[60,40],
    '参考车 70/30':[70,30],
    '参考车 按评分比例':null,
    '参考车 前三等权':[1,1,1]
  };
  const count = n => Number.isSafeInteger(n) && n >= 0;

  function rescore(rows, keys) {
    // ForecastMath already removed missing evidence. Scaling one nonzero
    // factor cannot admit previously ineligible models.
    return rows.map(row => {
      let weighted=0, total=0;
      for (const part of row.parts) {
        const weight=part.weight*(keys.includes(part.key) ? 1.5 : 1);
        weighted+=part.value*weight;
        total+=weight;
      }
      return {...row, score:weighted/total};
    }).sort((a,b)=>b.score-a.score);
  }

  function select(rows, target, math, weights) {
    if (!rows.length) return [];
    if (weights === undefined) {
      // Same-series-year priority is part of the current default, not a
      // candidate improvement in its own right.
      const boost=rows.length>1 && math.vehicleMatch(target,rows[0].item).sameSeriesYear &&
        !math.vehicleMatch(target,rows[1].item).sameSeriesYear;
      weights=boost ? [80,20] : [70,30];
    } else {
      if (rows.length<(weights?.length??2)) return null;
      if (!weights) weights=rows.slice(0,2).map(r=>r.score);
      if (weights.some(n=>!(n>0))) return null;
    }
    return rows.slice(0,weights.length).map(({item},i)=>({item,weight:weights[i]}));
  }

  function hourlyMix(fit, hours, cumulativeWeight) {
    const {start,last,curve,observed}=fit;
    if (last-start<3 || last>=23) return null;
    const cut=curve[last], delta=cut-curve[last-3];
    if (!(delta>0 && cut<1)) return null;
    const recent=hours.filter(row=>row.hour>last-3 && row.hour<=last);
    if (new Set(recent.map(row=>row.hour)).size!==3) return null;
    const cumulativeScale=observed/cut;
    const recentScale=recent.reduce((n,row)=>n+row.orders,0)/delta;
    const scale=cumulativeWeight*cumulativeScale+(1-cumulativeWeight)*recentScale;
    return observed+Math.max(0,Math.round(scale*(1-cut)));
  }

  function variants(root, checkpoint) {
    const s=root._tuneSmallInputs, published=root._smallForecastResult;
    const hourly=Number.isInteger(checkpoint.hourEnd);
    if (!s || !published || published.error || s.extended || !count(published.total) ||
        !count(s.actualTotal) || published.stage!==(hourly?'d1':'active') ||
        published.name!==checkpoint.model || published.date!==checkpoint.asOf ||
        (!hourly && s.checked.expected!==checkpoint.day)) return {};
    const {target,targetDays,actualTotal}=s;
    const math=window.ForecastMath;
    const day=hourly?1:s.checked.expected;
    const progress=s.ranked('progress').filter(({item,eligible})=>eligible &&
      s.stageEligible(item,{key:'active'}) &&
      s.rebasedForecastCompletionCurve(item,'small_progress',targetDays).some(Number.isFinite));
    const timed=hourly?s.ranked('hourly').filter(r=>r.eligible):[];
    if ([...progress,...timed].some(({item})=>!item.total_complete || !item.small_end_date ||
        item.small_end_date>=checkpoint.asOf || item.model===target.name)) return {};
    const bucket=hourly?s.hourlyContext():null;
    if (hourly && (!s.hourly || s.hourly.last!==checkpoint.hourEnd)) return {};
    const completions=new Map(progress.map(({item})=>[item,s.rebasedForecastCompletion(item,'small_progress',day,targetDays).value]));
    const primary=s.selectedRefs('progress');
    const clock=hourly?s.selectedRefs('hourly'):[];
    function estimate(refs, hourRefs, cumulativeWeight) {
      if (!refs?.length) return null;
      const share=math.weightedObserved(refs.map(r=>({weight:r.weight,value:completions.get(r.item)})));
      if (!(share>0)) return null;
      let observed=actualTotal;
      if (hourly) {
        if (!hourRefs?.length) return null;
        const fit=hourRefs===clock?s.hourly:math.smallHourlyForecast({...bucket,references:hourRefs});
        if (fit.error) return null;
        const d1=cumulativeWeight==null?fit.total:hourlyMix(fit,bucket.hours,cumulativeWeight);
        if (!count(d1)) return null;
        observed=Math.max(d1,actualTotal);
      }
      // At a daily close the replay contains no observations from tomorrow.
      const total=Math.round(hourly && targetDays===1 ? observed : Math.max(observed,observed/share));
      return count(total)?total:null;
    }
    if (estimate(primary,clock)!==published.total) return {};
    const results={};
    for (const [name,weights] of Object.entries(mixes)) {
      const refs=select(progress,target,math,weights);
      const hourRefs=hourly?select(timed,target,math,weights):[];
      results[name]=estimate(refs,hourRefs);
    }
    for (const [name,keys] of Object.entries(scoreFactors)) {
      const hasEvidence=rows=>rows.some(row=>row.parts.some(p=>keys.includes(p.key) && p.weight>0));
      const daily=hasEvidence(progress), hours=hasEvidence(timed);
      if (!daily && !hours) continue;
      const refs=daily?select(rescore(progress,keys),target,math):primary;
      const hourRefs=hours?select(rescore(timed,keys),target,math):clock;
      results[name]=estimate(refs,hourRefs);
    }
    if (hourly && hourlyMix(s.hourly,bucket.hours,.5)===s.hourly.total) {
      results['累计/近3小时 70/30']=estimate(primary,clock,.7);
      results['累计/近3小时 30/70']=estimate(primary,clock,.3);
    }
    return results;
  }

  window.tuneSmall=(root,checkpoint)=>({'小订预测':{small_orders:variants(root,checkpoint)}});
})();
