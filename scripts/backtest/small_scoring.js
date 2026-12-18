// Research C only. Injected inside bindSmallOrderForecast after the existing
// eligibility checks, observation cutoff and configurable scores are defined.
function adaptiveSmallScore(task,item,target,current){
  const base=scoreResult(item,target,current);
  if(task==='slope')return base;
  const math=window.ForecastMath,weights={...scoreWeights};
  const available=new Set(math.vehicleMatch(target,target).parts.map(p=>p.key));
  for(const key of ['tier','node','energy']){
    if(math.isKnownAttribute(target[key]))available.add(key);
  }
  const days=Number(target.smallDays),orders=current.completedOrders||[];
  if(Number.isInteger(days)&&days>0)available.add('days');
  if(orders.length||current.d1Hours)available.add('d1');
  if(orders.length>=2){
    available.add('size');
    const usable=i=>{
      const factor=current.factor(target.smallStartDate,i);
      return Number.isFinite(factor)&&factor>0;
    };
    if(typeof current.factor==='function'&&context.calendarType(target.smallStartDate,0).date&&
       orders.some((v,i)=>i>0&&i<days&&orders[i-1]>0&&Number.isFinite(v)&&usable(i-1)&&usable(i))){
      available.add('slope');
    }
  }

  const raw=base.parts.slice();
  if(task==='daily'){
    // Move half of the two volume weights to duration and the published
    // calendar structure. Never re-enable a manually disabled duration.
    const moved=(weights.d1+weights.size)/2;
    weights.d1/=2;
    weights.size/=2;
    weights.calendar=weights.days>0?moved/2:moved;
    weights.days+=moved-weights.calendar;
    const profile=(start,length)=>{
      if(!Number.isInteger(length)||length<=0||!context.calendarType(start,0).date)return null;
      const value=context.calendarProfile(start,length);
      return value.covered?value:null;
    };
    const left=profile(target.smallStartDate,days);
    if(left&&weights.calendar>0){
      available.add('calendar');
      const right=profile(item.small_start_date||item.dates?.[0],Number(item.days));
      const value=right?context.calendarSimilarity(left,right):NaN;
      if(Number.isFinite(value))raw.push({key:'calendar',value});
    }
  }

  const parts=[];
  for(const part of raw){
    const key=part.key,weight=weights[key];
    if(!(weight>0)||!available.has(key))continue;
    let value=part.value;
    if(key==='energy'){
      const types=s=>new Set(String(s).split(/[\s/、,，+|]+/).filter(Boolean));
      const left=types(target.energy),right=types(item.energy);
      if(!left.size||!right.size)continue;
      const shared=[...left].filter(name=>right.has(name)).length;
      value=.55+.45*shared/(left.size+right.size-shared);
    }
    parts.push({...part,value,weight,appliedWeight:weight,contribution:value*weight*100});
  }

  // A future metric is absent from both numerator and denominator. A missing
  // candidate attribute is neutral, never extra weight on its stronger items.
  const possible=[...available].reduce((sum,key)=>sum+weights[key],0);
  const effectiveWeight=parts.reduce((sum,p)=>sum+p.weight,0);
  const missingWeight=Math.max(0,possible-effectiveWeight);
  const score=parts.reduce((sum,p)=>sum+p.value*p.weight,missingWeight*.5);
  const dynamic=['d1','size','slope'];
  const required=dynamic.some(key=>available.has(key)&&weights[key]>0);
  const eligible=base.eligible&&(!required||parts.some(p=>dynamic.includes(p.key)));
  return {...base,parts,score,eligible,effectiveWeight,evidenceCount:parts.length,
    missingWeight,coverage:possible?Math.min(1,effectiveWeight/possible):0};
}
