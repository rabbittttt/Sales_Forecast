const {test} = require('node:test');
const assert = require('node:assert/strict');
const m = require('../../generate_html/templates/forecast-math.js');
const close = (a,b) => assert.ok(Math.abs(a-b)<1e-10, a+' != '+b);
const repeat = (n,value) => Array(n).fill(value);

test('D7 of a 14-day launch compares with the midpoint of a closed 28-day launch', () => {
  const current = m.launchCumulativeRate(7,repeat(7,40),1400);
  close(current,.2);
  close(m.alignedLaunchRate(7,repeat(28,20),1400,28,14,28),current);
  close(m.alignedLaunchRate(7,repeat(28,40),1400,28,14,28),.4);
  // The previous absolute D7 baseline is still available in research.
  close(m.launchCumulativeRate(7,repeat(28,40),1400),current);
});

test('direct share aligns counts on both sides, preserving two opening and two closing days', () => {
  const direct = [5,8,7,10,12,6,2,9], gross = [100,100,100,200,60,70,70,80];
  close(m.alignedLaunchRate(3,direct,gross,8,6,8),30/500);
  const adjusted = m.alignedLaunchDaily(direct,8,6,6,8);
  assert.equal(adjusted.length,6);
  [5,8,17,18,2,9].forEach((v,i)=>close(adjusted[i],v));
  // D7 is a valid target date even though its reference has only six days.
  close(m.alignedLaunchRate(7,adjusted,100,6,8,6),.50);
  close(m.alignedLaunchRate(8,adjusted,100,6,8,6),.59);
  // An invalid raw daily share must not be concealed by resampling.
  assert.ok(Number.isNaN(m.alignedLaunchRate(3,direct,[100,100,6,200,60,70,70,80],8,6,8)));
});

test('equal windows use the closed prefix, unequal windows require every source day', () => {
  const orders = [2,3,5,7,9,11];
  close(m.alignedLaunchRate(3,[2,3,5,null],100,6,6,3),.1);
  close(m.alignedLaunchRate(3,[2,3,5,999],100,6,6,3),.1);
  for (const args of [
    [orders,6,6,3,2], [orders,6,7,3,5], [orders.slice(0,5),6,7,3,6],
    [[2,3,5,7,null,11],6,7,3,6], [[2,,5,7,9,11],6,6,3,6],
    [[2,3,5,7,-1,11],6,7,3,6], [orders,4,7,3,4], [orders,6,4,3,6],
    [orders,6,7,8,6], [orders,6,6,3,NaN]
  ]) {
    const [values,source,target,n,closed] = args;
    assert.deepEqual(m.alignedLaunchDaily(...args),[]);
    assert.ok(Number.isNaN(m.alignedLaunchRate(n,values,100,source,target,closed)));
  }
  const zeros = repeat(6,0);
  assert.deepEqual(m.alignedLaunchDaily(zeros,6,9,4,6),repeat(4,0));
  assert.equal(m.alignedLaunchRate(4,zeros,orders,6,9,6),0);
  assert.ok(Number.isNaN(m.alignedLaunchRate(4,zeros,zeros,6,9,6)));
  assert.ok(Number.isNaN(m.alignedLaunchRate(4,orders,1,6,9,6)));
  assert.ok(Number.isNaN(m.alignedLaunchRate(2,orders,100,6,6,6)));
});

test('retention and lock ratios use equal-age actuals and permit delayed orders', () => {
  assert.equal(m.launchOutcomeRate(1,[0],[12]),0);
  close(m.launchOutcomeRate(2,[1,7,null],[9,1,null]),.8);
  for (const [values,gross] of [
    [[0,0],[0,0]], [[4,8],[9,1]], [[2,null],[9,1]], [[2,-1],[9,1]],
    [[0,1],[9]], [[0,1],[9,'']], [[false,2],[5,4]]
  ]) assert.ok(Number.isNaN(m.launchOutcomeRate(2,values,gross)));
});

test('launch weights interpolate at each age and redistribute to mature observed evidence', () => {
  for (const [d1,d2,shape,level] of [
    ['earlySmall','smallSlope','dnSmallShape','cumulativeConversion'],
    ['earlyDirect','directSlope','dnDirectShape','cumulativeDirectShare']
  ]) {
    const specs = [[d1,.165],[d2,.145],[shape,.05],[level,.2],['recentDailySlope',.15],['series',.05]]
      .map(([key,w])=>Object.freeze([key,key,w]));
    for (const [n,first,second] of [[3,.165,.145],[5,.1475,.1325],[7,.13,.12],[14,.09,.08],[21,.06,.05],[50,.06,.05]]) {
      const weights = Object.fromEntries(m.adjustLaunchWeights(specs,n).map(([,key,w])=>[key,w]));
      close(weights[d1],first);
      close(weights[d2],second);
      close(weights.series,.05);
      close(weights[level]/weights[shape],4);
      close(weights.recentDailySlope/weights[shape],3);
      close(Object.values(weights).reduce((a,b)=>a+b),.76);
    }
  }
});

test('manual ratios, disabled terms and partially observed slopes survive aging', () => {
  const specs = [['','earlySmall',.33],['','smallSlope',0],['','dnSmallShape',.1],
    ['','cumulativeConversion',0],['','recentDailySlope',.05]];
  const weights = m.adjustLaunchWeights(specs,7,1/3).map(row=>row[2]);
  [.26,0,.17,0,.05].forEach((value,i)=>close(weights[i],value));
  const noRecipient = specs.filter(([,key])=>key!=='dnSmallShape');
  assert.deepEqual(m.adjustLaunchWeights(noRecipient,7,1/3),noRecipient);
});

test('all candidates share the target ceiling and missing evidence contributes no coverage', () => {
  const parts = [
    {key:'series',weight:.05,value:1},{key:'tier',weight:.04,value:0},
    {key:'price',weight:.08,value:NaN},{key:'size',weight:0,value:1}
  ];
  const partial = m.fixedWeightEvidence(parts,.17);
  close(partial.configuredWeight,.17);
  close(partial.effectiveWeight,.09);
  close(partial.missingWeight,.08);
  close(partial.neutralPoints,4);
  close(partial.score,.09);
  close(partial.coverage,9/17);
  assert.deepEqual(partial.parts.map(p=>p.contribution),[5,0]);
  const full = m.fixedWeightEvidence(parts.map(p=>({...p,value:1})),.17);
  close(full.score,.17);
  close(full.coverage,1);
  close(full.neutralPoints,0);
  close(m.fixedWeightEvidence([],0).score,0);
});
