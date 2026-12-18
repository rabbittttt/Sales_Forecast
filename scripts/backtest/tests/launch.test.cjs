const test = require('node:test');
const assert = require('node:assert/strict');
const {launchParameterTerminal} = require('../../generate_html/templates/forecast-math.js');
const {readLaunch} = require('../launch.cjs');
const {timestamp} = require('../workspace.cjs');

test('the workspace timestamp reflects the final observed hour or next-day midnight', () => {
  const asOf = '2026-10-01';
  assert.equal(timestamp({asOf, hourEnd: 0}), asOf + 'T00:59:59');
  assert.equal(timestamp({asOf, hourEnd: 9}), asOf + 'T09:59:59');
  assert.equal(timestamp({asOf, hourEnd: 23}), asOf + 'T23:59:59');
  assert.equal(timestamp({asOf}), asOf + 'T00:00:00');
  assert.throws(() => timestamp({asOf, hourEnd: 24}));
});

// Use the real parameter calculator for the editable control, without starting a browser.
function workspace(share, directFloor) {
  const applied = [];
  const progress = {available: false};
  function calculate(value) {
    const result = launchParameterTerminal({componentsReady: true, hasSmall: true, small: 1000,
      baseConversion: .1, baseShare: value, anchorSmall: 0, anchorDirect: directFloor});
    const small = Math.round(result.small), direct = Math.round(result.direct);
    return {scenarios: {progress, parameter: {...result, small, direct, gross: small + direct,
      requestedConversion: .1, requestedShare: value}}};
  }
  const control = {dispatchEvent() {
    const value = Number(this.value) / 100;
    applied.push(value);
    root._forecastComparison = calculate(value);
  }};
  const root = {
    _forecastComparison: calculate(share),
    querySelector(selector) {
      if (selector.includes('data-forecast-input')) return control;
      return {textContent: 'D1参考累计完成率不足'};
    },
    querySelectorAll() {return [{value: '历史车型甲'}, {value: ''}];},
  };
  return {root, applied};
}

test('zero share retains observed floor without rewriting forecast controls', async () => {
  const {root, applied} = workspace(0, 20);
  const rows = await readLaunch(root, {hasSmall: true});
  const gross = rows.find(r => r.method === '参数法' && r.metric === 'gross');
  assert.equal(gross.prediction, 120);
  assert.equal(gross.direct_share, 0);
  assert.equal('gross_minus_5pp' in gross, false);
  assert.equal('gross_plus_5pp' in gross, false);
  assert.deepEqual(applied, []);
  assert.equal(gross.direct_share_refs, '历史车型甲');
  assert.ok(rows.filter(r => r.method === '进度法').every(r =>
    r.prediction === null && r.reason === 'D1参考累计完成率不足'));
});

test('high share is left unchanged and a real zero remains scoreable', async () => {
  const {root, applied} = workspace(.95, 0);
  root._forecastComparison.scenarios.progress = {available: true, small: 0, direct: 7, gross: 7};
  const rows = await readLaunch(root, {hasSmall: true});
  const gross = rows.find(r => r.method === '参数法' && r.metric === 'gross');
  assert.equal(gross.direct_share, .95);
  assert.deepEqual(applied, []);
  assert.deepEqual(rows[0], {method: '进度法', metric: 'small_to_big', prediction: 0, predictedParts: {small_to_big: 0, direct: 7, gross: 7, lock: null}, reason: ''});
});

test('both methods read the workspace lock total, including observed floors, zero and missing', async () => {
  const {root} = workspace(.2, 0);
  const scenarios = root._forecastComparison.scenarios;
  scenarios.progress = {available: true, small: 12, direct: 90, gross: 102, lock: 0};
  scenarios.parameter.lock = 83;
  const rows = await readLaunch(root, {hasSmall: true});
  assert.deepEqual(rows.filter(r => r.metric === 'lock').map(r => [r.method, r.prediction]),
    [['进度法', 0], ['参数法', 83]]);
  scenarios.parameter.lock = NaN;
  const missing = (await readLaunch(root, {hasSmall: true})).filter(r => r.method === '参数法');
  assert.equal(missing.find(r => r.metric === 'gross').prediction, 125);
  const lock = missing.find(r => r.metric === 'lock');
  assert.equal(lock.prediction, null);
  assert.match(lock.reason, /大定到锁单率/);
});

test('no reservation stage has no conversion forecast or share stress', async () => {
  const {root, applied} = workspace(0, 0);
  const rows = await readLaunch(root, {hasSmall: false});
  assert.deepEqual(applied, []);
  assert.ok(rows.filter(r => r.metric === 'small_to_big').every(r =>
    r.prediction === null && r.reason.includes('不适用')));
  assert.ok(rows.find(r => r.method === '参数法' && r.metric === 'direct').prediction === 0);
});
