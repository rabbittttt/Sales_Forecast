'use strict';

// Runs inside the same workspace that the forecast page uses. The runner supplies
// a fresh, censored payload for every cutoff, including intraday hourly buckets.
function readSmallResult(root, checkpoint) {
  const forecast = root._smallForecastResult;
  if (!forecast || forecast.name !== checkpoint.model || forecast.date !== checkpoint.asOf) {
    throw new Error('小订工作区结果与回测车型或日期不一致');
  }
  const selections = selector => Array.from(root.querySelectorAll(selector), control => control.value).filter(Boolean);
  const blind = root.querySelector('[data-small-input="blind"]')?.value;
  const intraday = Number.isInteger(checkpoint.hourEnd);
  const row = {
    method: '小订预测',
    metric: 'small_orders',
    prediction: null,
    blind: blind === 'yes' ? '有盲订' : blind === 'no' ? '无盲订' : '未标注',
    progressRefs: selections('[data-small-ref]'),
    hourlyRefs: intraday ? selections('[data-small-hourly-ref]') : [],
  };
  if (forecast.stage === 'ended') return [{...row, reason: '小订已结束，不把真实终值计入回测'}];
  if (forecast.error) return [{...row, reason: forecast.error}];
  const expectedStage = checkpoint.preOpen ? 'before' : intraday ? 'd1' : 'active';
  if (forecast.stage !== expectedStage) throw new Error(`小订回测时点不匹配：${forecast.stage} / ${expectedStage}`);
  if (!Number.isSafeInteger(forecast.total) || forecast.total < 0) {
    throw new Error('小订工作区未返回有效的预测数量');
  }
  return [{...row, prediction: forecast.total}];
}

async function run(input) {
  const {evaluate} = require('./workspace.cjs');
  return evaluate(input, readSmallResult, input.checkpoint);
}

module.exports = {run, readSmallResult};
