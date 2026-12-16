const assert=require('node:assert/strict');
const {test}=require('node:test');
const {relativeWeek,paired,isQuick}=require('../comparison.js');

test('relative weeks at year boundary, weekly origins independent of dates',()=>{
  assert.equal(relativeWeek('2025-12-31','2025-12-31'),1);
  assert.equal(relativeWeek('2025-12-31','2026-01-04'),1);
  assert.equal(relativeWeek('2025-12-31','2026-01-05'),2);
  assert.equal(relativeWeek('2024-07-01','2024-07-08'),2);
  assert.equal(relativeWeek('2026-01-04','2026-01-05'),2);
});
test('paired sample is identical across 3 plans, excludes unsettled and missing records',()=>{
  const rows=[
    {actual:100,p:[120,109,101]}, {actual:300,p:[270,327,296]},
    {actual:1000,p:[1000,900,null]}, {actual:0,p:[0,0,0]},
    {actual:null,p:[27,27,27]}, {actual:500,p:[70,80,90],pending:true}
  ];
  const pick=(r,i)=>r.p[i];
  const result=paired(rows,[0,1,2],pick);
  assert.equal(result.count,3);
  assert.deepEqual(result.values[0],{accuracy:87.5,bias:-10});
  assert.deepEqual(result.values[1],{accuracy:91,bias:36});
  assert.equal(paired(rows,[0,2],pick).values[1].accuracy,98.75);
  assert.deepEqual(paired([{actual:0,p:[5]}],[0],pick).values[0],{accuracy:null,bias:5});
  assert.deepEqual(paired([],[0],pick).values[0],{accuracy:null,bias:null});
});
test('preview retains long campaigns and separates intraday and missing time slots',()=>{
  for(const day of [1,3,7,14,21,28])assert.equal(isQuick({stage:'launch',day}),true);
  for(const day of [2,29,35])assert.equal(isQuick({stage:'small',day}),false);
  assert.equal(isQuick({stage:'small',day:1,hourEnd:0}),false);
  assert.equal(isQuick({stage:'small',day:1,hourEnd:null,hours:3}),false);
  assert.equal(isQuick({stage:'steady',week:4,day:22}),true);
  assert.equal(isQuick({stage:'steady',week:5,day:30}),false);
});
