'use strict';

// Natural weeks as displayed by the steady workspace, including a partial
// first week when steady sales start after Monday. The truth reader must
// require every date in these same inclusive intervals.
const DAY = 86_400_000;
const addDays = (stamp, days) => new Date(stamp + days * DAY).toISOString().slice(0, 10);

function periods(asOf, steadyStart) {
  const first = steadyStart > asOf ? steadyStart : asOf;
  const start = Date.parse(first + 'T00:00:00Z');
  const monday = start - ((new Date(start).getUTCDay() + 6) % 7) * DAY;
  const weeks = Array.from({length: 4}, (_, i) => {
    const weekStart = addDays(monday, i * 7);
    return {
      metric: 'W' + (i + 1),
      periodStart: steadyStart > weekStart ? steadyStart : weekStart,
      periodEnd: addDays(monday, i * 7 + 6),
    };
  });
  return [...weeks, {metric: '4W', periodStart: weeks[0].periodStart, periodEnd: weeks[3].periodEnd}];
}

function aggregate(window, daily) {
  let sum = 0;
  for (let date = window.periodStart; date <= window.periodEnd; date = addDays(Date.parse(date + 'T00:00:00Z'), 1)) {
    const value = daily.get(date);
    if (!Number.isSafeInteger(value) || value < 0) return null;
    sum += value;
  }
  return sum;
}

async function run({data, target, checkpoint}) {
  const {evaluate} = require('./workspace.cjs');
  const snapshot = await evaluate({data, target, checkpoint}, root => {
    const workspace = root.querySelector('[data-steady-workspace]');
    const basis = workspace?._steadyBasis;
    const variations = {};
    const inputs = root._tuneSteady;
    if (inputs && workspace?._steadyDaily?.length && basis?.actualWeight < 1) {
      const {ranked,weights,selects,update,itemKey} = inputs;
      const pool = ranked().filter(r=>r.eligible);
      const controls = [...selects,...weights];
      const prior = controls.map(control=>control.value);
      const take = (name, rows, mix) => {
        if (rows.length < 2 || selects.length < 2 || weights.length < 2) return;
        const active = rows.slice(0,2);
        if (!active.every(({item},i)=>Array.from(selects[i].options).some(o=>!o.disabled && o.value===itemKey(item)))) return;
        active.forEach(({item},i)=>{selects[i].value=itemKey(item);weights[i].value=String(mix[i])});
        update();
        variations[name] = workspace._steadyDaily || [];
      };
      try {
        take('参考车 70/30',pool,[70,30]);
        take('参考车 60/40',pool,[60,40]);
        if (pool.length>1 && pool[1].score>0) take('参考车 按评分比例',pool,pool.map(r=>100*r.score));
        for (const [key,label] of [['series','车系年款'],['price','价格'],['launch_shape','首销走势'],['steady_shape','平销走势']]) {
          if (!pool.some(r=>r.parts.some(p=>p.key===key && p.weight>0))) continue;
          const score = row => {
            const w = p=>p.weight*(p.key===key?1.5:1);
            return row.parts.reduce((s,p)=>s+w(p)*p.value,0)/row.parts.reduce((s,p)=>s+w(p),0);
          };
          take(label+'权重 ×1.5', [...pool].sort((a,b)=>score(b)-score(a)),prior.slice(selects.length));
        }
      } finally {
        controls.forEach((control,i)=>{control.value=prior[i]});
        update();
      }
    }
    return {
      variations, daily: workspace?._steadyDaily || [],
      reason: workspace?.querySelector('[data-steady-source]')?.textContent || '平销页面尚未生成预测',
      path: basis?.trendSource || null,
      ownWeight: basis?.actualWeight ?? null,
      weeklyRatio: Number.isFinite(basis?.ratio) ? basis.ratio : null,
      references: Array.from(workspace?.querySelectorAll('[data-steady-ref]') || [],
        select => select.selectedOptions[0]?.dataset.model || select.value).filter(Boolean),
    };
  });
  const rows = new Map();
  for (const row of snapshot.daily) {
    rows.set(row.date, rows.has(row.date) ? null : row.lock);
  }
  const scenarios = Object.entries(snapshot.variations || {}).map(([name,days]) => {
    const values = new Map();
    for (const r of days) values.set(r.date,values.has(r.date)?null:r.lock);
    return [name,values];
  });
  const start = target.steady_start_date || data.target?.steady_start_date;
  if (!start) throw new Error('平销回测缺少平销开始日');
  return periods(checkpoint.asOf, start).map(window => {
    const prediction = aggregate(window, rows);
    return {
      ...window, method: '滚动平销', prediction,
      node:snapshot.node,hasPrice:snapshot.hasPrice,blindFlag:snapshot.blindFlag,
      variants:Object.fromEntries(scenarios.map(([name,values])=>[name,aggregate(window,values)])),
      path: prediction === null ? null : snapshot.path,
      reason: prediction === null ? snapshot.reason : '',
      ownWeight: snapshot.ownWeight, weeklyRatio: snapshot.weeklyRatio,
      references: snapshot.references, refs: snapshot.refs,
    };
  });
}

module.exports = {run};
