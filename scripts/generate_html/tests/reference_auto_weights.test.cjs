'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const math = require('../templates/forecast-math.js');

const source = fs.readFileSync(path.join(__dirname, '../templates/forecast-views.js'), 'utf8');
const start = source.indexOf('  function syncReferenceWeights(');
const end = source.indexOf('  function renderLifecycleReferenceCard(', start);
assert.ok(start >= 0 && end > start);
const sync = new Function('window', 'forecastDraftControlKey',
  source.slice(start, end) + '\nreturn syncReferenceWeights;')({ForecastMath:math}, control => control.key);

function group() {
  const root = {_forecastTouched:new Set()};
  const weights = [{key:'main-weight', value:'70'}, {key:'aux-weight', value:'30'}];
  const selects = [{key:'main'}, {key:'aux'}];
  const card = {querySelectorAll:selector => selector.includes('weight') ? weights : selects};
  function choose(models, useEventKey = false) {
    const rows = models.map((model, i) => ({item:{model, event_id:'event-' + i}}));
    const key = useEventKey ? item => item.event_id : item => item.model;
    selects.forEach((control, i) => { control.value = rows[i] ? key(rows[i].item) : ''; });
    sync(root, {name:'问界 M9 2026款'}, card, rows, useEventKey ? key : undefined);
    return weights.map(control => control.value);
  }
  return {root, weights, choose};
}

test('only a unique same-series, different-year main reference gets the boost', () => {
  const {choose} = group();
  assert.deepEqual(choose(['问界 M9 2025款', '问界 M8 2025款']), ['80','20']);
  assert.deepEqual(choose(['问界 M9 2025款', '问界 M9 2024款']), ['70','30']);
  assert.deepEqual(choose(['问界 M9 2025款', '问界 M9 Ultimate 2026款'], true), ['80','20']);
  assert.deepEqual(choose(['问界 M9 2025款']), ['70','30']);
  assert.deepEqual(choose(['问界 M9 Ultimate 2026款', '问界 M9 2024款']), ['70','30']);
});

test('manual choices and restored zero weights take precedence over automatic suggestions', () => {
  const {root, weights, choose} = group();
  const pair = ['问界 M9 2025款', '问界 M8 2025款'];
  assert.deepEqual(choose(pair), ['80','20']);
  root._forecastTouched.add('main');
  assert.deepEqual(choose(pair), ['70','30']);
  root._forecastTouched.clear();
  assert.deepEqual(choose(pair), ['80','20']);
  weights[0].value = '0';
  root._forecastTouched.add('main-weight');
  assert.deepEqual(choose(['问界 M8 2025款', '问界 M9 2025款']), ['0','20']);
});
