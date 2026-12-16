'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {readSmallResult} = require('../small.cjs');

const model = '回测样车';
const d1 = '2025-03-02';
const controls = {
  '[data-small-ref]': [{value: '累计参考'}, {value: ''}],
  '[data-small-hourly-ref]': [{value: '分时参考'}],
};

function read(checkpoint, forecast) {
  const root = {
    _smallForecastResult: {name: model, date: checkpoint.asOf, ...forecast},
    querySelector: () => null,
    querySelectorAll: selector => controls[selector],
  };
  return readSmallResult(root, {model, ...checkpoint})[0];
}

test('相对首笔与固定时钟均按D1分时回放，零点是有效截点', () => {
  for (const checkpoint of [{asOf: d1, hourEnd: 0, hours: 1}, {asOf: d1, hourEnd: 11}]) {
    const row = read(checkpoint, {stage: 'd1', total: 230});
    assert.equal(row.prediction, 230);
    assert.deepEqual(row.hourlyRefs, ['分时参考']);
    assert.deepEqual(row.progressRefs, ['累计参考']);
    assert.equal(row.blind, '未标注');
  }
});

test('日收盘读取次日工作区预测，无有效分时参考参与终值计算', () => {
  const row = read({asOf: '2025-03-03'}, {stage: 'active', total: 0});
  assert.equal(row.prediction, 0);
  assert.deepEqual(row.hourlyRefs, []);
});

test('分时缺测与结束后回填均记录原因，缺测不记为零单', () => {
  const checkpoint = {asOf: d1, hourEnd: 2, hours: 3};
  const missing = read(checkpoint, {stage: 'd1', total: null, error: '分时数据缺失'});
  assert.deepEqual([missing.prediction, missing.reason], [null, '分时数据缺失']);
  const closed = read({asOf: '2025-03-07'}, {stage: 'ended', total: 917});
  assert.equal(closed.prediction, null);
  assert.match(closed.reason, /已结束/);
});

test('pre-opening estimates can only use the pre-opening stage', ()=>{
  const c={asOf:d1,preOpen:true};
  assert.equal(read(c,{stage:'before',total:480}).prediction,480);
  assert.throws(()=>read(c,{stage:'d1',total:480}),/时点不匹配/);
});
