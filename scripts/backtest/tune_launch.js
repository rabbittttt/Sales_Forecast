// Available only inside a censored replay. The workspace supplies its own
// candidate evidence, eligibility checks, adapted curves and live cutoff.
(function (host) {
  'use strict';

  const tests = [
    ['参考车 70/30', [0.7, 0.3]],
    ['参考车 60/40', [0.6, 0.4]],
    ['参考车 按评分比例', 'scores'],
    ['参考车 前三等权', [1, 1, 1]],
    ['价格权重 ×1.5', ['price']],
    ['车系年款权重 ×1.5', ['series']],
    ['全程斜率权重 ×1.5', ['dnSmallShape', 'dnDirectShape']],
    ['小订量级权重 ×1.5', ['size']],
  ];

  function tuneLaunch(root, checkpoint) {
    const math = host.ForecastMath;
    const c = root?._tuneLaunch?.();
    const shown = root?._forecastComparison;
    if (!c || c.target.name !== checkpoint.model || shown?.name !== checkpoint.model ||
        checkpoint.stage !== 'launch' || c.stageInfo.key !== 'active' || c.partial ||
        c.effectiveDays !== checkpoint.day || !(checkpoint.day > 0) || c.rawDataError ||
        !c.historyComplete || !c.componentsReady || c.endedComplete) return {};

    // Keep the score computations linear in candidate count. Only reweight
    // evidence already known at this checkpoint, once per scoring task.
    const pool = new Map();
    function candidates(task) {
      if (!pool.has(task)) {
        const stage = ['conversion','direct_share'].includes(task) && !c.actualSignals(c.target).d1
          ? 'before' : c.stageInfo.key;
        const specs = c.scoreSpecsForStage(task, stage, c.target);
        const rows = c.scoredForTask(task, c.target).filter(({item}) =>
          item.model !== checkpoint.model && item.end_date && item.end_date < checkpoint.asOf &&
          item.terminal_available !== false);
        pool.set(task, {rows, specs});
      }
      return pool.get(task);
    }

    function references(task, rule) {
      const {rows, specs} = candidates(task);
      const factors = Array.isArray(rule) && typeof rule[0] === 'string' ? rule : [];
      const ranked = [];
      let supported = false;
      for (const {item, summary} of rows) {
        let scores = summary;
        const part = summary.parts.find(p => factors.includes(p.key));
        const configured = specs.find(([,key]) => factors.includes(key));
        if (part && part.weight > 0) {
          supported = true;
          const extra = part.weight * 0.5;
          const total = summary.effectiveWeight + extra;
          scores = {...summary, score:(summary.score * summary.effectiveWeight + part.value * extra) / total,
            coverage:total / (summary.configuredWeight + extra)};
        } else if (configured && configured[1] !== 'price') {
          // An unavailable price is excluded from the original denominator.
          scores = {...summary, coverage:summary.effectiveWeight / (summary.configuredWeight + configured[2] * 0.5)};
        }
        if (c.scoreEligibility(task, c.target, item, scores).eligible) ranked.push({item, score:scores.score});
      }
      ranked.sort((a,b) => b.score - a.score);
      const [first, second] = ranked;
      const boost = first && second && math.vehicleMatch(c.target, first.item).sameSeriesYear &&
        !math.vehicleMatch(c.target, second.item).sameSeriesYear;
      let weights = boost ? [0.8,0.2] : [0.7,0.3];
      if (rule === 'scores') weights = ranked.slice(0,2).map(r => r.score);
      else if (rule && !factors.length) weights = rule;
      if (!rule) {
        const original = (c.refs[task] || []).filter(Boolean);
        if (original.length !== Math.min(2, ranked.length) ||
            original.some((item,i) => item.model !== ranked[i].item.model ||
              Math.abs(c.slotWeight(i, task) - weights[i]) > 1e-9)) return null;
      }
      if (rule && !factors.length && ranked.length < (rule === 'scores' ? 2 : weights.length)) return null;
      const used = ranked.slice(0,weights.length).map(({item},i) => ({item, weight:weights[i]}));
      return {used, supported:!factors.length || supported};
    }

    function estimate(task, rule) {
      const refs = references(task, rule);
      if (!refs) return null;
      const {used, supported} = refs;
      if (task === 'conversion' || task === 'direct_share') {
        const raw = math.referenceParameter(used, task).value;
        // Production fills a percentage control rounded to one decimal.
        return {value:Number((raw * 100).toFixed(1)) / 100, supported};
      }
      const day = c.effectiveDays;
      const inputs = used.map(({item,weight}) => {
        if (task === 'daily') {
          const orders = c.adaptedDailyOrders(item, c.target.days);
          return {weight, value:orders[0] / orders.reduce((sum,v) => sum + v,0)};
        }
        if (day === 1 && item.d1_valid === false ||
            day === 2 && (item.d2_valid === false || item.d12_valid === false)) return {};
        return {weight, value:c.rebasedForecastCompletion(item,task,day,c.target.days).value};
      }).filter(r => Number.isFinite(r.value) && r.value > 0 && r.weight > 0);
      const raw = math.weightedObserved(inputs);
      return {value:task === 'daily' ? raw : math.protectCompletion(raw).applied, supported};
    }

    function predict(progress, rule) {
      const tasks = progress ? (c.hasSmall ? ['small_progress','direct_progress'] : ['direct_progress'])
        : c.hasSmall ? ['conversion','direct_share'] : ['daily'];
      const inputs = Object.fromEntries(tasks.map(task => [task,estimate(task,rule)]));
      if (Object.values(inputs).some(row => !row || !Number.isFinite(row.value))) return null;
      const result = progress ? math.launchProgressTerminal({...c,
        smallCompletion:inputs.small_progress?.value, directCompletion:inputs.direct_progress.value,
        anchorSmall:c.actualSmall, anchorDirect:c.actualDirect})
        : math.launchParameterTerminal({...c, baseConversion:inputs.conversion?.value,
          baseShare:inputs.direct_share?.value, d1Ratio:inputs.daily?.value});
      if (!result.available) return null;
      const small = Math.round(result.small), direct = Math.round(result.direct);
      const smallSupport = (inputs.small_progress || inputs.conversion)?.supported;
      const directSupport = (inputs.direct_progress || inputs.direct_share || inputs.daily)?.supported ||
        (!progress && smallSupport);
      return {small_to_big:smallSupport ? small : null, direct:directSupport ? direct : null,
        gross:smallSupport || directSupport ? small + direct : null};
    }

    const out = {};
    for (const [name,key] of [['进度法','progress'],['参数法','parameter']]) {
      const actual = shown.scenarios[key];
      if (!actual?.available || actual.bridgeError) continue;
      const base = predict(key === 'progress',null);
      if (!base || base.gross !== actual.gross || base.direct !== actual.direct ||
          (c.hasSmall && base.small_to_big !== actual.small)) continue;
      const fields = out[name] = {gross:{},direct:{},small_to_big:{}};
      for (const [label,rule] of tests) {
        const prediction = predict(key === 'progress',rule);
        for (const [metric,values] of Object.entries(fields)) values[label] = prediction?.[metric] ?? null;
      }
    }
    return out;
  }

  host.tuneLaunch = tuneLaunch;
})(globalThis);
