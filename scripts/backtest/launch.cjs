const {evaluate} = require('./workspace.cjs');

async function readLaunch(root, {hasSmall}) {
  const results = [];
  const scenarioNames = {progress: '进度法', parameter: '参数法'};
  const fields = {small_to_big: 'small', direct: 'direct', gross: 'gross'};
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
  // Run each one-factor scenario through the editable page input. This includes
  // its actual-count floors, rounding, and daily allocation checks.
  const control = root.querySelector('[data-forecast-input="direct"]');
  async function atShare(share) {
    if (!(share >= 0 && share < 1)) return null;
    const previous = root._forecastComparison;
    control.value = (share * 100).toFixed(6);
    control.dispatchEvent(new Event('input', {bubbles: true}));
    const expires = Date.now() + 5000;
    while (root._forecastComparison === previous) {
      if (Date.now() >= expires) throw new Error('直接大定占比场景计算超时');
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    const scenario = root._forecastComparison.scenarios.parameter;
    return scenario.available && !scenario.bridgeError && Number.isFinite(scenario.gross) ? scenario.gross : null;
  }
  gross.gross_minus_5pp = await atShare(base.requestedShare - .05);
  gross.gross_plus_5pp = await atShare(base.requestedShare + .05);
  return results;
}

async function run({data, target, checkpoint}) {
  if (!checkpoint.cutoff || !target.end_date || checkpoint.cutoff >= target.end_date) {
    throw new Error('首销回测必须早于首销结束日，避免将收官实绩算入预测');
  }
  return evaluate({data, target, checkpoint}, readLaunch, {hasSmall: target.has_small !== false});
}

module.exports = {run, readLaunch};
