const {evaluate} = require('./workspace.cjs');

async function readLaunch(root, {hasSmall}) {
  const results = [];
  const scenarioNames = {progress: '进度法', parameter: '参数法'};
  const fields = {small_to_big: 'small', direct: 'direct', gross: 'gross', lock: 'lock'};
  const chosen = task => [...root.querySelectorAll('[data-forecast-ref="' + task + '"]')]
    .map(control => control.value).filter(Boolean).join(' / ');
  for (const [key, method] of Object.entries(scenarioNames)) {
    const scenario = root._forecastComparison.scenarios[key];
    const predictedParts = Object.fromEntries(Object.entries(fields).map(([metric, field]) => [
      metric, (hasSmall || field !== 'small') && scenario.available && !scenario.bridgeError
        && Number.isFinite(scenario[field]) ? scenario[field] : null,
    ]));
    const reason = scenario.bridgeError || root.querySelector('[data-forecast-method-status="' + key + '"]')?.textContent?.trim();
    for (const [metric, field] of Object.entries(fields)) {
      const applicable = hasSmall || field !== 'small';
      const prediction = predictedParts[metric];
      let missing = '';
      if (prediction === null) {
        if (!applicable) missing = '无小订阶段，小转大不适用';
        else if (!scenario.available || scenario.bridgeError) missing = reason || method + '未取得有效预测输入';
        else if (metric === 'lock') missing = '大定到锁单率缺失或无效';
        else missing = method + '未返回有效的分项数量';
      }
      results.push({method, metric, prediction, predictedParts, reason: missing});
    }
  }
  const base = root._forecastComparison.scenarios.parameter;
  const gross = results.find(row => row.method === '参数法' && row.metric === 'gross');
  if (!hasSmall || gross.prediction === null) return results;
  gross.direct_share = base.requestedShare;
  gross.conversion = base.requestedConversion;
  gross.conversion_refs = chosen('conversion');
  gross.direct_share_refs = chosen('direct_share');
  return results;
}

async function run({data, target, checkpoint}) {
  if (!checkpoint.cutoff || !target.end_date || (checkpoint.cutoff >= target.end_date && !(Number.isInteger(checkpoint.hourEnd) && checkpoint.cutoff === target.end_date && checkpoint.hourEnd < 23))) {
    throw new Error('首销回测必须早于首销结束日，避免将收官实绩算入预测');
  }
  const rows = await evaluate({data, target, checkpoint}, readLaunch, {hasSmall: target.has_small !== false});
  return checkpoint.preOpen ? rows.filter(r => r.method === '参数法') : rows;
}

module.exports = {run, readLaunch};
