const assert=require('node:assert/strict');
const {test}=require('node:test');
const {paired}=require('../comparison.js');
const {year,brand,matches,buckets,result}=require('../portfolio.js');

const amount=(r,i)=>r.p[i];

test('year follows activity start or target window, independent of model year and issue date',()=>{
  const car={model:'智界 R7 2026款',brand:' 智界 ',start:'2025-12-15',end:'2026-01-31'};
  for(const stage of ['small','launch'])assert.equal(year({...car,stage}),'2025');
  const weekly={...car,stage:'steady',asOf:'2025-12-29',metric:'W2',periodStart:'2026-01-05'};
  assert.equal(year(weekly),'2026');
  assert.equal(year({...weekly,metric:'4W',periodStart:'2025-12-29',periodEnd:'2026-01-25'}),'2025');
  assert.equal(year({...weekly,periodStart:null}),'未知年度');
  assert.equal(brand(weekly),'智界');
  assert.equal(brand({...weekly,brand:''}),'未知品牌');
  assert.ok(matches(weekly,'智界','2026'));
  assert.ok(!matches(weekly,'智界','2025'));
  assert.ok(!matches(weekly,'问界','2026'));
});

test('brand and year margins retain unknowns and score each activity once per column',()=>{
  const a={activity:'a',brand:'问界',start:'2025-05-01',actual:100,p:[120]};
  const b={activity:'b',brand:'智界',start:'2025-06-01',actual:300,p:[280]};
  const c={activity:'c',brand:'问界',start:'2026-02-01',actual:200,p:[190]};
  const unknown={activity:'d',actual:20,p:[10]};
  const grid=buckets([a,{...a},b,c,unknown]);
  const score=(name,y)=>paired(grid.get(name).get(y),[0],amount);
  assert.equal(score('','').total,620);
  assert.equal(score('问界','').count,2);
  assert.equal(score('问界','2025').total,100);
  assert.equal(score('未知品牌','未知年度').total,20);
  const annual=score('','2025');
  assert.equal(annual.count,2);
  assert.equal(result(annual,0,'weighted'),90);
  assert.equal(result(annual,0,'volume'),100);
  assert.equal(annual.values[0].bias,0);
});

test('A and C use identical settled rows for both accuracies and percentage-point gains',()=>{
  const rows=[
    {actual:100,p:[120,null,104]}, {actual:300,p:[270,null,299]},
    {actual:900,p:[900,null,null]}, {actual:null,p:[11,null,8]},
    ...[{pending:true},{skip:'缺分时'},{mismatch:true}].map(flags=>({...flags,actual:200,p:[0,null,200]}))
  ];
  const stat=paired(rows,[0,2],amount);
  assert.equal(stat.count,2);
  assert.equal(stat.total,400);
  assert.equal(stat.values[0].bias,-10);
  assert.equal(result(stat,0,'weighted'),87.5);
  assert.equal(result(stat,0,'volume'),97.5);
  assert.equal(result(stat,1,'weighted'),98.75);
  assert.equal(result(stat,1,'gain'),11.3);
});

test('real zeros contribute errors, zero denominators stay blank and accuracies floor at zero',()=>{
  const zero={actual:0,p:[25,0]};
  const empty=paired([zero],[0,1],amount);
  assert.equal(empty.count,1);
  assert.equal(empty.values[0].bias,25);
  for(const mode of ['weighted','volume','gain'])assert.equal(result(empty,1,mode),null);
  const mixed=paired([zero,{actual:100,p:[100,250]}],[0,1],amount);
  for(const mode of ['weighted','volume']){
    assert.equal(result(mixed,0,mode),75);
    assert.equal(result(mixed,1,mode),0);
  }
  assert.equal(result(mixed,1,'gain'),-75);
});
